import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { childEnv } from "./env.js";
import { CodedError } from "./result.js";

export interface EngineRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export function runEngine(
  exe: string,
  args: string[],
  options: { cwd?: string; timeoutMs: number; logPath?: string; env?: NodeJS.ProcessEnv },
): Promise<EngineRun> {
  return new Promise((resolve) => {
    const child = spawn(exe, args, {
      cwd: options.cwd,
      env: options.env ?? childEnv(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let settled = false;
    let exitCode: number | null = null;
    let exited = false;
    let drainTimer: NodeJS.Timeout | null = null;
    let timeoutCloseTimer: NodeJS.Timeout | null = null;
    const cap = 2_000_000;
    const take = (current: string, chunk: Buffer): string => {
      if (current.length >= cap) {
        truncated = true;
        return current;
      }
      const next = current + chunk.toString("utf8");
      if (next.length > cap) {
        truncated = true;
        return next.slice(0, cap);
      }
      return next;
    };
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      if (timeoutCloseTimer) clearTimeout(timeoutCloseTimer);
      if (options.logPath) {
        try {
          const logged = readTextIfExists(options.logPath, cap, true);
          if (logged.truncated) truncated = true;
          const normStdout = stdout.replace(/\r\n/g, "\n");
          const normLog = logged.text.replace(/\r\n/g, "\n");
          const trimmedLog = normLog.trim();
          if (trimmedLog.length > 0 && !normStdout.includes(trimmedLog)) {
            const trimmedStdout = normStdout.trim();
            if (trimmedStdout.length > 0 && normLog.includes(trimmedStdout)) {
              stdout = normLog;
            } else {
              const remaining = Math.max(0, cap - stdout.length);
              if (remaining > 0) {
                const suffix = (stdout.length > 0 ? "\n" : "") + normLog;
                if (suffix.length > remaining) {
                  stdout += suffix.slice(suffix.length - remaining);
                  truncated = true;
                } else {
                  stdout += suffix;
                }
              } else {
                truncated = true;
              }
            }
          }
        } catch {
          // Ignore missing or unreadable log file on failed launch.
        }
      }
      resolve({ code, stdout, stderr, timedOut, truncated });
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = take(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = take(stderr, chunk);
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      if (settled || exited) return;
      timedOut = true;
      if (child.pid) killProcessTree(child.pid);
      timeoutCloseTimer = setTimeout(() => finish(exitCode), 1500);
      timeoutCloseTimer.unref();
    }, options.timeoutMs);
    child.on("error", (err) => {
      stderr += `\n${err.message}`;
      finish(null);
    });
    child.on("close", (code) => {
      finish(code ?? exitCode);
    });
    child.on("exit", (code) => {
      exited = true;
      exitCode = code;
      clearTimeout(timer);
      if (!settled) {
        drainTimer = setTimeout(() => finish(code), 500);
        drainTimer.unref();
      }
    });
  });
}

export interface SpawnedEngine {
  child: ChildProcess;
  pid: number;
  logPath: string;
}

export function spawnEngine(
  exe: string,
  args: string[],
  options: { cwd: string; logPath: string; env?: NodeJS.ProcessEnv; detached?: boolean },
): SpawnedEngine {
  const child = spawn(exe, args, {
    cwd: options.cwd,
    env: options.env ?? childEnv(),
    windowsHide: true,
    stdio: ["ignore", "ignore", "ignore"],
    detached: options.detached ?? false,
  });
  // A failed spawn reports through an async 'error' event. Without a listener that
  // event is unhandled and takes the whole MCP server down, so it is always
  // attached before the pid check below can throw.
  let spawnError: Error | null = null;
  child.on("error", (err) => {
    spawnError = err;
  });
  if (!child.pid) {
    throw new CodedError(
      "PROCESS_FAILED",
      spawnError ? `Could not start the engine: ${(spawnError as Error).message}` : "The engine process did not receive a pid.",
      false,
    );
  }
  return { child, pid: child.pid, logPath: options.logPath };
}

export function killProcessTree(pid: number): void {
  spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
}

let cachedSelfStartIdentity: string | null = null;

export function parentPid(pid: number): number | null {
  const result = spawnSync("powershell", [
    "-NoProfile",
    "-Command",
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId`,
  ], { encoding: "utf8", windowsHide: true });
  const value = Number((result.stdout || "").trim());
  return Number.isInteger(value) && value > 0 ? value : null;
}

export function processStartIdentity(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid === process.pid && cachedSelfStartIdentity) return cachedSelfStartIdentity;
  const result = spawnSync("powershell", [
    "-NoProfile",
    "-Command",
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($null -eq $p) { '' } else { $p.CreationDate.ToUniversalTime().ToString('o') }`,
  ], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  const text = (result.stdout || "").trim();
  if (pid === process.pid && text) cachedSelfStartIdentity = text;
  return text || null;
}

export function processImageName(pid: number): string {
  const result = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const match = (result.stdout || "").trim().match(/^"([^"]+)"/);
  return match?.[1] ?? "";
}

export function readTextIfExists(file: string, limit = 2_000_000, fromEnd = false): { text: string; truncated: boolean } {
  if (!fs.existsSync(file)) return { text: "", truncated: false };
  const stat = fs.statSync(file);
  const truncated = stat.size > limit;
  const fd = fs.openSync(file, "r");
  try {
    const length = Math.min(stat.size, limit);
    const position = fromEnd ? Math.max(0, stat.size - length) : 0;
    const buffer = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, position);
    return { text: buffer.subarray(0, bytesRead).toString("utf8"), truncated };
  } finally {
    fs.closeSync(fd);
  }
}
