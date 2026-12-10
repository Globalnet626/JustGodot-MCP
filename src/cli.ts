#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { compareVector } from "./oracle.js";
import { Host } from "./host.js";
import { exitCodeFor, fail, succeed, type ToolResult } from "./result.js";
import { runAcceptance } from "./acceptance.js";
import { runXrProbe } from "./xr-probe.js";
import { registeredSceneIds } from "./registry.js";

const argv = process.argv.slice(2);
const parsed = parseArgs(argv);
let code = 1;
let output: string;

try {
  const result = await dispatch(parsed);
  output = `${JSON.stringify(result, null, 2)}\n`;
  code = exitCodeFor(result);
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  const invalid = message.startsWith("Missing --") || message.startsWith("Expected true or false") || message.startsWith("Expected finite number") || message.startsWith("Expected string value");
  output = `${JSON.stringify(fail(invalid ? "INVALID_REQUEST" : "INTERNAL", message, false), null, 2)}\n`;
  code = invalid ? 2 : 3;
}

// Exit only once the JSON has drained; a bare process.exit() can truncate output
// that is still queued when stdout is a pipe.
process.exitCode = code;
process.stdout.write(output, () => process.exit(code));

async function dispatch(args: Parsed): Promise<ToolResult> {
  const command = args.positionals[0] ?? "";
  if (command === "check-displacement") return checkDisplacement(args.flags);
  if (command === "acceptance") return runAcceptance();
  if (command === "xr-probe") return runXrProbe();
  const host = new Host(loadConfig({ detachProcesses: true, killOnClose: false }));
  try {
    return await route(host, args);
  } finally {
    await host.close();
  }
}

async function route(host: Host, args: Parsed): Promise<ToolResult> {
  const [command, sub] = args.positionals;
  const unknown = unknownFlags(command, sub, args.flags);
  if (unknown.length > 0) {
    return fail("INVALID_REQUEST", `Unknown arguments: ${unknown.join(", ")}`, false);
  }
  if (command === "projects") {
    const roots = args.flags.roots ? String(args.flags.roots).split(";").filter(Boolean) : undefined;
    return host.call("godot_projects", roots ? { roots } : {});
  }
  if (command === "validate") return host.call("godot_validate", { project_id: required(args, "project-id") });
  if (command === "test") {
    return host.call("godot_test", {
      project_id: required(args, "project-id"),
      ...(args.flags.suites ? { suites: String(args.flags.suites).split(",").filter(Boolean) } : {}),
      ...(args.flags["allow-xr-launch"] !== undefined ? { allow_xr_launch: boolFlag(args, "allow-xr-launch") } : {}),
      ...(args.flags["timeout-ms"] !== undefined ? { timeout_ms: numberFlag(args, "timeout-ms") } : {}),
    });
  }
  if (command === "session") return session(host, sub, args);
  if (command === "state") {
    return host.call("godot_state", {
      session_id: required(args, "session-id"),
      ...(args.flags.sections ? { sections: String(args.flags.sections).split(",") } : {}),
      ...(args.flags["after-event"] ? { after_event: numberFlag(args, "after-event") } : {}),
      ...(args.flags["event-limit"] ? { event_limit: numberFlag(args, "event-limit") } : {}),
    });
  }
  if (command === "scenario") return scenario(host, sub, args);
  if (command === "sequence") return sequence(host, sub, args);
  if (command === "replay") return runReplay(host, args);
  if (command === "intent") return intent(host, args);
  if (command === "capture") {
    return host.call("godot_capture", {
      session_id: required(args, "session-id"),
      ...(args.flags.lease !== undefined ? { lease: stringValue(args.flags.lease, "lease") } : {}),
      expected_epoch: numberFlag(args, "expected-epoch"),
      targets: String(required(args, "targets")).split(","),
      ...(args.flags["expected-tick"] ? { expected_tick: numberFlag(args, "expected-tick") } : {}),
    });
  }
  if (command === "artifact") {
    return host.call("godot_artifact", {
      artifact_id: required(args, "artifact-id"),
      ...(args.flags.offset !== undefined ? { offset: numberFlag(args, "offset") } : {}),
      ...(args.flags.length !== undefined ? { length: numberFlag(args, "length") } : {}),
      ...(args.flags["compare-artifact-id"] !== undefined ? { compare_artifact_id: stringValue(args.flags["compare-artifact-id"], "compare-artifact-id") } : {}),
      ...(args.flags["channel-threshold"] !== undefined ? { channel_threshold: numberFlag(args, "channel-threshold") } : {}),
      ...(args.flags["as-image"] !== undefined ? { as_image: boolFlag(args, "as-image") } : {}),
    });
  }
  return fail("INVALID_REQUEST", "Unknown command. See tools/godot-mcp/README.md.", false);
}

function session(host: Host, sub: string | undefined, args: Parsed): Promise<ToolResult> {
  if (sub === "list") {
    return host.call("godot_session", {
      action: "list",
      ...(args.flags["include-ended"] !== undefined ? { include_ended: boolFlag(args, "include-ended") } : {}),
    });
  }
  if (sub === "start") {
    return host.call("godot_session", {
      action: "start",
      project_id: required(args, "project-id"),
      validation_id: required(args, "validation-id"),
      scene_id: required(args, "scene-id"),
      mode: required(args, "mode"),
      controlled: boolFlag(args, "controlled"),
      ...(args.flags["observe-only"] !== undefined ? { observe_only: boolFlag(args, "observe-only") } : {}),
      ...(args.flags["allow-shutdown"] !== undefined ? { allow_shutdown: boolFlag(args, "allow-shutdown") } : {}),
    });
  }
  if (sub === "status") return host.call("godot_session", { action: "status", session_id: required(args, "session-id") });
  if (sub === "marker") {
    return host.call("godot_session", {
      action: "marker",
      session_id: required(args, "session-id"),
      label: required(args, "label"),
      ...(args.flags.note !== undefined ? { note: stringValue(args.flags.note, "note") } : {}),
    });
  }
  if (sub === "report") {
    return host.call("godot_session", {
      action: "report",
      session_id: required(args, "session-id"),
      ...(args.flags["after-event"] !== undefined ? { after_event: numberFlag(args, "after-event") } : {}),
      ...(args.flags["event-limit"] !== undefined ? { event_limit: numberFlag(args, "event-limit") } : {}),
    });
  }
  if (sub === "recordings") {
    return host.call("godot_session", { action: "recordings" });
  }
  if (sub === "prune") {
    return host.call("godot_session", {
      action: "prune",
      ...(args.flags["max-age-hours"] !== undefined ? { max_age_hours: numberFlag(args, "max-age-hours") } : {}),
      ...(args.flags["keep-last-runs"] !== undefined ? { keep_last_runs: numberFlag(args, "keep-last-runs") } : {}),
      ...(args.flags["dry-run"] !== undefined ? { dry_run: boolFlag(args, "dry-run") } : {}),
    });
  }
  if (sub === "claim") {
    return host.call("godot_session", { action: "claim", session_id: required(args, "session-id"), owner_label: required(args, "owner") });
  }
  if (sub === "renew" || sub === "release") {
    return host.call("godot_session", {
      action: sub,
      session_id: required(args, "session-id"),
      lease: required(args, "lease"),
    });
  }
  if (sub === "stop") {
    return host.call("godot_session", {
      action: "stop",
      session_id: required(args, "session-id"),
      ...(typeof args.flags.lease === "string" && args.flags.lease.length > 0 ? { lease: args.flags.lease } : {}),
    });
  }
  return Promise.resolve(fail("INVALID_REQUEST", "Unknown session action.", false));
}

async function runReplay(host: Host, args: Parsed): Promise<ToolResult> {
  const mode = args.flags.mode === undefined
    ? "rendered"
    : args.flags.mode === "headless" || args.flags.mode === "rendered"
      ? args.flags.mode
      : null;
  if (!mode) {
    return fail("INVALID_REQUEST", "Expected headless or rendered for --mode.", false);
  }
  if (args.flags.file === true) {
    return fail("INVALID_REQUEST", "Expected string value for --file.", false);
  }
  const fileArg = typeof args.flags.file === "string" && args.flags.file.length > 0 ? args.flags.file : "latest";
  const recDir = path.resolve(host.config.artifactRoot, "recordings");
  let recordingId = "";
  if (fileArg === "latest") {
    const listed = await host.call("godot_session", { action: "recordings" });
    if (!listed.ok) return listed;
    const recordings = ((listed.data as { recordings?: { recording_id: string }[] }).recordings) ?? [];
    if (recordings.length === 0) {
      return fail("NOT_FOUND", `No gameplay recordings were found in ${recDir}. Start a session that records input, then list recordings again.`, false);
    }
    recordingId = recordings[0]!.recording_id;
  } else if (fileArg.includes("/") || fileArg.includes("\\")) {
    const resolvedArg = path.resolve(fileArg);
    const parentArg = path.dirname(resolvedArg);
    const realRecDir = fs.existsSync(recDir)
      ? (typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(recDir) : fs.realpathSync(recDir))
      : recDir;
    const sameDir = (a: string, b: string) =>
      process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!sameDir(parentArg, recDir) && !sameDir(parentArg, realRecDir)) {
      return fail("ARTIFACT_FORBIDDEN", "Recording file path must live inside the artifact recordings directory.", false, { file: fileArg });
    }
    if (!resolvedArg.toLowerCase().endsWith(".json")) {
      return fail("INVALID_REQUEST", "Recording file path must end with .json.", false, { file: fileArg });
    }
    const stem = path.basename(resolvedArg).slice(0, -5);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(stem)) {
      return fail("INVALID_REQUEST", "Invalid recording id or path.", false, { file: fileArg });
    }
    if (!fs.existsSync(resolvedArg)) {
      return fail("NOT_FOUND", `Recording file was not found: ${stem}.json`, false, { recording_id: stem });
    }
    recordingId = stem;
  } else {
    const stem = fileArg.toLowerCase().endsWith(".json") ? fileArg.slice(0, -5) : fileArg;
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(stem)) {
      return fail("INVALID_REQUEST", "Invalid recording id or path.", false, { file: fileArg });
    }
    const candidate = path.join(recDir, `${stem}.json`);
    if (!fs.existsSync(candidate)) {
      return fail("NOT_FOUND", `Recording file was not found: ${stem}.json`, false, { recording_id: stem });
    }
    recordingId = stem;
  }
  // Replay works against any registered project. An explicit id wins; otherwise a
  // workspace holding exactly one project is used, so a single-project checkout
  // needs no flags at all.
  const explicitProject = args.flags["project-id"] === undefined ? null : String(args.flags["project-id"]);
  const explicitScene = args.flags["scene-id"] === undefined ? null : String(args.flags["scene-id"]);
  const roots = args.flags["project-root"] === undefined ? [host.config.workspaceRoot] : [String(args.flags["project-root"])];
  const projRes = await host.call("godot_projects", { roots });
  if (!projRes.ok) return projRes;
  const projects = (projRes.data as { projects: { project_id: string; path: string }[] }).projects;
  const project = explicitProject
    ? projects.find((item) => item.project_id === explicitProject)
    : projects.length === 1 ? projects[0] : undefined;
  if (!project) {
    return fail(
      "INVALID_REQUEST",
      explicitProject
        ? `Project ${explicitProject} was not found under the searched roots.`
        : "replay needs --project-id when the workspace does not hold exactly one project.",
      false,
      { candidates: projects.map((item) => ({ project_id: item.project_id, path: item.path })) },
    );
  }
  const sceneId = explicitScene ?? registeredSceneIds(project.path)[0];
  if (!sceneId) {
    return fail("INVALID_REQUEST", "replay needs --scene-id: this project registers no scenes.", false, { project_id: project.project_id });
  }
  const valRes = await host.call("godot_validate", { project_id: project.project_id });
  if (!valRes.ok) return valRes;
  const validationId = String((valRes.data as { validation_id: string }).validation_id);
  const started = await host.call("godot_session", {
    action: "start",
    project_id: project.project_id,
    validation_id: validationId,
    scene_id: sceneId,
    mode,
    controlled: true,
  });
  if (!started.ok) return started;
  const startData = started.data as { session_id: string; lease: string; epoch: number };
  const sessionId = startData.session_id;
  const lease = startData.lease;
  try {
    const hasExplicitMaxTicks = args.flags["max-ticks"] !== undefined;
    let startStep = args.flags["start-step"] !== undefined ? numberFlag(args, "start-step") : 0;
    let currentEpoch = startData.epoch;
    let chunks = 0;
    let completedSteps = 0;
    let consumedSteps = 0;
    let consumedTicks = 0;
    const allEvents: unknown[] = [];
    let lastData: Record<string, unknown> = {};
    while (true) {
      const replayed = await host.call("godot_sequence", {
        action: "replay",
        session_id: sessionId,
        lease,
        expected_epoch: currentEpoch,
        recording_id: recordingId,
        start_step: startStep,
        ...(args.flags["sample-every"] !== undefined ? { sample_every: numberFlag(args, "sample-every") } : {}),
        ...(hasExplicitMaxTicks ? { max_ticks: numberFlag(args, "max-ticks") } : {}),
        ...(args.flags.sections ? { sections: String(args.flags.sections).split(",").filter(Boolean) } : { sections: ["systems", "motion", "objective"] }),
        include_events: args.flags["include-events"] !== undefined ? boolFlag(args, "include-events") : false,
      });
      if (!replayed.ok) return replayed;
      const data = replayed.data as Record<string, unknown>;
      lastData = data;
      chunks += 1;
      currentEpoch = Number(data.epoch ?? currentEpoch);
      completedSteps += Number(data.completed_steps ?? 0);
      consumedSteps += Number(data.consumed_steps ?? 0);
      consumedTicks += Number(data.consumed_ticks ?? 0);
      if (Array.isArray(data.events)) {
        for (const evt of data.events) {
          if (allEvents.length < 500) allEvents.push(evt);
        }
      }
      const complete = data.complete !== false;
      const nextStart = typeof data.next_start_step === "number" ? data.next_start_step : null;
      if (complete || nextStart === null || hasExplicitMaxTicks) {
        break;
      }
      startStep = nextStart;
    }
    return succeed({
      recording_id: recordingId,
      mode,
      ...lastData,
      completed_steps: completedSteps,
      consumed_steps: consumedSteps,
      consumed_ticks: consumedTicks,
      chunks_replayed: chunks,
      ...(args.flags["include-events"] === "true" || args.flags["include-events"] === true ? { events: allEvents } : {}),
    }, { project_id: project.project_id, session_id: sessionId });
  } finally {
    await host.call("godot_session", { action: "stop", session_id: sessionId, lease }).catch(() => undefined);
  }
}

function scenario(host: Host, sub: string | undefined, args: Parsed): Promise<ToolResult> {
  if (sub === "reset") {
    return host.call("godot_scenario", {
      action: "reset",
      session_id: required(args, "session-id"),
      lease: required(args, "lease"),
      expected_epoch: numberFlag(args, "expected-epoch"),
      scenario_id: required(args, "scenario-id"),
      seed: numberFlag(args, "seed"),
    });
  }
  if (sub === "resume") {
    return host.call("godot_scenario", {
      action: "resume",
      session_id: required(args, "session-id"),
      lease: required(args, "lease"),
      expected_epoch: numberFlag(args, "expected-epoch"),
    });
  }
  if (sub === "advance") {
    return host.call("godot_scenario", {
      action: "advance",
      session_id: required(args, "session-id"),
      lease: required(args, "lease"),
      expected_epoch: numberFlag(args, "expected-epoch"),
      ticks: numberFlag(args, "ticks"),
    });
  }
  return Promise.resolve(fail("INVALID_REQUEST", "Unknown scenario action.", false));
}

function sequence(host: Host, sub: string | undefined, args: Parsed): Promise<ToolResult> {
  const base = {
    session_id: required(args, "session-id"),
    lease: required(args, "lease"),
    expected_epoch: numberFlag(args, "expected-epoch"),
    ...(args.flags.sections ? { sections: String(args.flags.sections).split(",").filter(Boolean) } : {}),
    ...(args.flags["include-events"] !== undefined ? { include_events: boolFlag(args, "include-events") } : {}),
    ...(args.flags["auto-renew-lease"] !== undefined ? { auto_renew_lease: boolFlag(args, "auto-renew-lease") } : {}),
  };
  if (sub === "run") {
    const file = required(args, "steps-file");
    let steps: unknown;
    try {
      steps = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      return Promise.resolve(fail("INVALID_REQUEST", `Could not read --steps-file: ${err instanceof Error ? err.message : String(err)}`, false));
    }
    return host.call("godot_sequence", {
      action: "run",
      ...base,
      steps,
    });
  }
  if (sub === "replay") {
    return host.call("godot_sequence", {
      action: "replay",
      ...base,
      recording_id: required(args, "recording-id"),
      ...(args.flags["start-step"] !== undefined ? { start_step: numberFlag(args, "start-step") } : {}),
      ...(args.flags["sample-every"] !== undefined ? { sample_every: numberFlag(args, "sample-every") } : {}),
      ...(args.flags["max-ticks"] !== undefined ? { max_ticks: numberFlag(args, "max-ticks") } : {}),
    });
  }
  return Promise.resolve(fail("INVALID_REQUEST", "Unknown sequence action.", false));
}

function intent(host: Host, args: Parsed): Promise<ToolResult> {
  const values: Record<string, unknown> = {};
  if (args.flags.enabled !== undefined) values.enabled = boolValue(args.flags.enabled, "enabled");
  if (args.flags.engaged !== undefined) values.engaged = boolValue(args.flags.engaged, "engaged");
  if (args.flags.forward !== undefined) values.forward = strictNumberValue(args.flags.forward, "forward");
  if (args.flags.strafe !== undefined) values.strafe = strictNumberValue(args.flags.strafe, "strafe");
  if (args.flags.yaw !== undefined) values.yaw = strictNumberValue(args.flags.yaw, "yaw");
  if (args.flags.pitch !== undefined) values.pitch = strictNumberValue(args.flags.pitch, "pitch");
  if (args.flags.roll !== undefined) values.roll = strictNumberValue(args.flags.roll, "roll");
  if (args.flags.active !== undefined) values.active = boolValue(args.flags.active, "active");
  if (args.flags.click !== undefined) values.click = boolValue(args.flags.click, "click");
  if (args.flags.command !== undefined) values.command = stringValue(args.flags.command, "command");
  if (args.flags.name !== undefined) values.name = stringValue(args.flags.name, "name");
  if (args.flags.value !== undefined) values.value = strictNumberValue(args.flags.value, "value");
  if (args.flags.side !== undefined) values.side = stringValue(args.flags.side, "side");
  if (args.flags.pressed !== undefined) values.pressed = boolValue(args.flags.pressed, "pressed");
  if (args.flags["pose-valid"] !== undefined) values.pose_valid = boolValue(args.flags["pose-valid"], "pose-valid");
  if (args.flags.x !== undefined) values.x = strictNumberValue(args.flags.x, "x");
  if (args.flags.y !== undefined) values.y = strictNumberValue(args.flags.y, "y");
  if (args.flags.z !== undefined) values.z = strictNumberValue(args.flags.z, "z");
  if (args.flags.mode !== undefined) values.mode = stringValue(args.flags.mode, "mode");
  if (args.flags.target !== undefined) values.target = stringValue(args.flags.target, "target");
  if (args.flags.focused !== undefined) values.focused = boolValue(args.flags.focused, "focused");
  if (args.flags.requested !== undefined) values.requested = boolValue(args.flags.requested, "requested");
  if (args.flags.valid !== undefined) values.valid = boolValue(args.flags.valid, "valid");
  return host.call("godot_intent", {
    session_id: required(args, "session-id"),
    lease: required(args, "lease"),
    expected_epoch: numberFlag(args, "expected-epoch"),
    intent_id: required(args, "intent-id"),
    values,
    ...(args.flags["hold-ticks"] !== undefined ? { hold_ticks: numberFlag(args, "hold-ticks") } : {}),
  });
}

/**
 * Compare two displacement vectors. Used by acceptance scripts; documented so a
 * malformed invocation is an invalid request (exit 2), not an assertion failure.
 */
function checkDisplacement(flags: Record<string, string | boolean>): ToolResult {
  const expected = vectorFlag(flags.expected);
  const actual = vectorFlag(flags.actual);
  if (!expected || !actual) {
    return fail("INVALID_REQUEST", "check-displacement requires finite --expected and --actual vectors, for example --expected 1,0,0.", false);
  }
  const tolerance = Number(flags.tolerance ?? "0.001");
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    return fail("INVALID_REQUEST", "--tolerance must be a non-negative finite number.", false);
  }
  const compared = compareVector(actual, expected, tolerance);
  if (compared.ok) return succeed({ assertion: "displacement", ...compared.details });
  return fail("ASSERTION_FAILED", "Displacement was outside the stated tolerance.", false, compared.details);
}

function vectorFlag(value: string | boolean | undefined): number[] | null {
  if (value === undefined || typeof value === "boolean") return null;
  const parts = String(value).split(",").map((part) => Number(part.trim()));
  if (parts.length === 0 || parts.some((part) => !Number.isFinite(part))) return null;
  return parts;
}

interface Parsed {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(args: string[]): Parsed {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    if (eq >= 0) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) flags[body] = true;
    else {
      flags[body] = next;
      i += 1;
    }
  }
  return { positionals, flags };
}

function required(args: Parsed, name: string): string {
  const value = args.flags[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing --${name}`);
  }
  return value;
}

function numberFlag(args: Parsed, name: string): number {
  return strictNumberValue(required(args, name), name);
}

function strictNumberValue(raw: string | boolean, name: string): number {
  if (typeof raw !== "string" || !/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw)) {
    throw new Error(`Expected finite number for --${name}.`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`Expected finite number for --${name}, received ${raw}.`);
  }
  return value;
}

function stringValue(raw: string | boolean, name: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(`Expected string value for --${name}.`);
  }
  return raw;
}

function boolFlag(args: Parsed, name: string): boolean {
  const value = args.flags[name];
  if (value === true) return true;
  if (value === undefined) {
    throw new Error(`Missing --${name}`);
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Expected true or false for --${name}.`);
  }
  return boolText(value);
}

function boolValue(raw: string | boolean, name: string): boolean {
  if (raw === true) return true;
  if (typeof raw !== "string") {
    throw new Error(`Expected true or false for --${name}.`);
  }
  return boolText(raw);
}

function boolText(value: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`Expected true or false, received ${value}.`);
}

function unknownFlags(command: string | undefined, sub: string | undefined, flags: Record<string, string | boolean>): string[] {
  const byCommand: Record<string, string[]> = {
    projects: ["roots"],
    validate: ["project-id"],
    test: ["project-id", "suites", "allow-xr-launch", "timeout-ms"],
    "session:list": ["include-ended"],
    "session:start": ["project-id", "validation-id", "scene-id", "mode", "controlled", "observe-only", "allow-shutdown"],
    "session:status": ["session-id"],
    "session:marker": ["session-id", "label", "note"],
    "session:report": ["session-id", "after-event", "event-limit"],
    "session:recordings": [],
    "session:prune": ["max-age-hours", "keep-last-runs", "dry-run"],
    "session:claim": ["session-id", "owner"],
    "session:renew": ["session-id", "lease"],
    "session:release": ["session-id", "lease"],
    "session:stop": ["session-id", "lease"],
    state: ["session-id", "sections", "after-event", "event-limit"],
    "scenario:reset": ["session-id", "lease", "expected-epoch", "scenario-id", "seed"],
    "scenario:resume": ["session-id", "lease", "expected-epoch"],
    "scenario:advance": ["session-id", "lease", "expected-epoch", "ticks"],
    "sequence:run": ["session-id", "lease", "expected-epoch", "steps-file", "sections", "include-events", "auto-renew-lease"],
    "sequence:replay": ["session-id", "lease", "expected-epoch", "recording-id", "start-step", "sample-every", "max-ticks", "sections", "include-events", "auto-renew-lease"],
    replay: ["file", "project-id", "scene-id", "project-root", "mode", "start-step", "sample-every", "max-ticks", "sections", "include-events"],
    intent: [
      "session-id", "lease", "expected-epoch", "intent-id", "hold-ticks",
      "enabled", "engaged", "forward", "strafe", "yaw", "pitch", "roll",
      "active", "click", "command", "name", "value", "side", "pressed",
      "pose-valid", "x", "y", "z", "mode", "target", "focused", "requested", "valid",
    ],
    capture: ["session-id", "lease", "expected-epoch", "targets", "expected-tick"],
    artifact: ["artifact-id", "offset", "length", "compare-artifact-id", "channel-threshold", "as-image"],
    "check-displacement": ["expected", "actual", "tolerance"],
    acceptance: [],
    "xr-probe": [],
  };
  const key = command === "session" || command === "scenario" || command === "sequence" ? `${command}:${sub ?? ""}` : (command ?? "");
  const allowedList = byCommand[key];
  if (!allowedList) return [];
  const allowed = new Set<string>(allowedList);
  return Object.keys(flags).filter((flag) => !allowed.has(flag));
}
