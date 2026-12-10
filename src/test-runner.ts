import fs from "node:fs";
import path from "node:path";
import { runEngine } from "./engine.js";
import type { RegisteredTestSuite } from "./registry.js";

export interface SuiteExecutionResult {
  suite_id: string;
  script: string;
  passed: boolean;
  exit_code: number | null;
  timed_out: boolean;
  truncated: boolean;
  duration_ms: number;
  report: unknown;
  log_path: string;
  log_text: string;
  tail: string;
}

export function parsePrefixedJson(text: string, prefix: string): unknown {
  const line = text.split(/\r?\n/).find((item) => item.startsWith(prefix));
  if (!line) return null;
  try {
    return JSON.parse(line.slice(prefix.length));
  } catch {
    return line;
  }
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function resolveContainedScript(projectPath: string, scriptResPath: string): { ok: true; canonicalRoot: string } | { ok: false; reason: string } {
  if (!scriptResPath.startsWith("res://")) {
    return { ok: false, reason: "Registered test script must use res://." };
  }
  const relParts = scriptResPath.slice("res://".length).split("/").filter(Boolean);
  if (relParts.length === 0 || relParts.some((part) => part === "." || part === ".." || part.includes("\\") || part.includes(":"))) {
    return { ok: false, reason: "Registered test script path segments are invalid." };
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(projectPath) : fs.realpathSync(projectPath);
  } catch {
    return { ok: false, reason: "Project root does not exist or cannot be resolved." };
  }
  let cursor = canonicalRoot;
  for (const part of relParts) {
    cursor = path.join(cursor, part);
    if (!fs.existsSync(cursor)) {
      return { ok: false, reason: `Test script ${scriptResPath} does not exist inside project.` };
    }
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink()) {
      return { ok: false, reason: `Test script ${scriptResPath} traverses a symlink or junction.` };
    }
    let realCursor: string;
    try {
      realCursor = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(cursor) : fs.realpathSync(cursor);
    } catch {
      return { ok: false, reason: `Test script ${scriptResPath} could not be canonicalized.` };
    }
    if (!samePath(cursor, realCursor)) {
      return { ok: false, reason: `Test script ${scriptResPath} resolves through a reparse point.` };
    }
    const relCheck = path.relative(canonicalRoot, realCursor);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      return { ok: false, reason: `Test script ${scriptResPath} escaped the canonical project root.` };
    }
  }
  if (!fs.statSync(cursor).isFile()) {
    return { ok: false, reason: `Test script ${scriptResPath} is not a regular file.` };
  }
  return { ok: true, canonicalRoot };
}

function redactHostPaths(text: string, pathsToRedact: string[]): string {
  let out = text;
  for (const raw of pathsToRedact) {
    if (!raw) continue;
    for (const variant of new Set([raw, raw.replace(/\\/g, "/"), raw.replace(/\//g, "\\")])) {
      if (variant.length >= 3) {
        out = out.split(variant).join("<path>");
      }
    }
  }
  return out;
}

export async function runRegisteredTestSuite(
  enginePath: string,
  projectPath: string,
  suite: RegisteredTestSuite,
  logPath: string,
  timeoutMs = 120_000,
): Promise<SuiteExecutionResult> {
  const checked = resolveContainedScript(projectPath, suite.scriptResPath);
  if (!checked.ok) {
    return {
      suite_id: suite.suiteId,
      script: suite.scriptResPath,
      passed: false,
      exit_code: null,
      timed_out: false,
      truncated: false,
      duration_ms: 0,
      report: null,
      log_path: "",
      log_text: checked.reason,
      tail: checked.reason,
    };
  }
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const started = Date.now();
  const run = await runEngine(
    enginePath,
    [
      "--headless",
      "--path",
      projectPath,
      "--script",
      suite.scriptResPath,
      "--log-file",
      logPath,
    ],
    { cwd: projectPath, timeoutMs, logPath },
  );
  const combined = `${run.stdout}\n${run.stderr}`;
  const passed = run.code === 0
    && !run.timedOut
    && !run.truncated
    && !/SCRIPT ERROR|Parse Error/.test(combined)
    && combined.includes(suite.passMarker);
  const report = suite.jsonPrefix ? parsePrefixedJson(combined, suite.jsonPrefix) : null;
  const tail = redactHostPaths(combined.slice(-2000), [projectPath, checked.canonicalRoot, path.dirname(enginePath), enginePath]);
  return {
    suite_id: suite.suiteId,
    script: suite.scriptResPath,
    passed,
    exit_code: run.code,
    timed_out: run.timedOut,
    truncated: run.truncated,
    duration_ms: Date.now() - started,
    report,
    log_path: logPath,
    log_text: combined,
    tail,
  };
}
