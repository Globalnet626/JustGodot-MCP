import fs from "node:fs";
import path from "node:path";
import { loadConfig, type AppConfig } from "./config.js";
import { runEngine } from "./engine.js";
import { childEnv } from "./env.js";
import { discoverOpenXr, virtualDesktopRuntimePath } from "./xr-discovery.js";
import { fail, succeed, type ToolResult } from "./result.js";
import { classifyXrProbe } from "./xr-probe-result.js";

const RENDERER_TIMEOUT_MS = 25_000;
const VR_TIMEOUT_MS = 30_000;

export async function runXrProbe(options: { config?: AppConfig; projectPath?: string; vrTimeoutMs?: number } = {}): Promise<ToolResult> {
  const config = options.config ?? loadConfig({ runId: `xrprobe_${Date.now().toString(36)}` });
  const gameRoot = options.projectPath ?? path.resolve(config.workspaceRoot, "game");
  const discovery = discoverOpenXr();
  const logs = path.join(config.runDir, "logs");
  fs.mkdirSync(logs, { recursive: true });
  const mobile = await rendererProbe(config.enginePath, gameRoot, logs, "mobile", ["--rendering-method", "mobile", "--rendering-driver", "vulkan"]);
  const compatibility = await rendererProbe(config.enginePath, gameRoot, logs, "compatibility", ["--rendering-method", "gl_compatibility", "--rendering-driver", "opengl3"]);
  // Allowlisted environment; the XR runtime manifest is the one explicit extra.
  const runtimeJson = virtualDesktopRuntimePath();
  const vrEnv: NodeJS.ProcessEnv = childEnv({ XR_RUNTIME_JSON: runtimeJson ?? undefined });
  const vrLog = path.join(logs, "vr-launch.log");
  const vr = await runEngine(config.enginePath, [
    "--path", gameRoot,
    "--xr-mode", "on",
    "--rendering-method", "mobile",
    "--rendering-driver", "vulkan",
    "--log-file", vrLog,
    "--",
    "--vr",
    "--vr-probe",
  ], { cwd: gameRoot, timeoutMs: options.vrTimeoutMs ?? VR_TIMEOUT_MS, logPath: vrLog, env: vrEnv });
  const vrText = `${vr.stdout}\n${vr.stderr}`;
  const initFailed = vrText.includes("XR_INIT_FAILED");
  const outcome = classifyXrProbe({
    code: vr.code,
    timedOut: vr.timedOut,
    truncated: vr.truncated,
    text: vrText,
    mobileSupported: mobile.exit_code === 0 && mobile.timed_out === false && mobile.truncated === false && mobile.done === true && mobile.method === "mobile",
  });
  const report = {
    kind: "xr_probe",
    headset_image_verified: false,
    optical_comfort_verified: false,
    runtime_json_set_for_probe: runtimeJson != null,
    discovery,
    renderers: { mobile, compatibility },
    vr: {
      exit_code: vr.code,
      timed_out: vr.timedOut,
      init_failed: initFailed,
      interface_initialized: outcome.interface_initialized,
      session_ready: outcome.session_ready,
      session_focused: outcome.session_focused,
      renderer: outcome.renderer,
      status: outcome.status,
      no_headset_image_marker: vrText.includes("XR_NO_HEADSET_IMAGE"),
      log: vrLog,
      tail: relevantLines(vrText),
    },
    interpretation: outcome.message,
  };
  fs.writeFileSync(path.join(config.runDir, "xr-probe.json"), `${JSON.stringify(report, null, 2)}\n`);
  if (!outcome.ok) return fail(outcome.error_code ?? "PROCESS_FAILED", outcome.message, true, report);
  return succeed(report);
}

async function rendererProbe(
  enginePath: string,
  gameRoot: string,
  logs: string,
  label: string,
  renderingArgs: string[],
): Promise<Record<string, unknown>> {
  const logPath = path.join(logs, `renderer-${label}.log`);
  const run = await runEngine(enginePath, [
    "--path", gameRoot,
    "--xr-mode", "off",
    ...renderingArgs,
    "--script", "res://scripts/renderer_probe.gd",
    "--log-file", logPath,
  ], { cwd: gameRoot, timeoutMs: RENDERER_TIMEOUT_MS, logPath });
  const text = `${run.stdout}\n${run.stderr}`;
  return {
    label,
    exit_code: run.code,
    timed_out: run.timedOut,
    truncated: run.truncated,
    method: matchLine(text, "RENDERER_METHOD"),
    adapter: matchLine(text, "RENDERER_ADAPTER"),
    done: text.includes("RENDERER_PROBE_DONE"),
    log: logPath,
  };
}

function matchLine(text: string, key: string): string | null {
  const line = text.split(/\r?\n/).find((item) => item.startsWith(`${key} `));
  return line ? line.slice(key.length + 1).trim() : null;
}

function relevantLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => /XR_|RENDERER_|OpenXR|ERROR|SCRIPT ERROR|Failed/.test(line)).slice(-40);
}
