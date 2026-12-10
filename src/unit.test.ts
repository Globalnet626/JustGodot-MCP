import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { z } from "zod";
import { parseRuntimeRegistry } from "./xr-discovery.js";
import { classifyXrProbe } from "./xr-probe-result.js";
import { asToolError, CodedError, exitCodeFor, fail, getMcpImage } from "./result.js";
import { ArtifactStore, isSafeId } from "./artifacts.js";
import { BridgeSocket } from "./bridge.js";
import { parseToolInput, RESULT_SCHEMA, toolAdvertisedDescription, toolAdvertisedZod, toolInputJsonSchema, TOOLS } from "./contract.js";
import { loadConfig, VALIDATION_OPTIONS } from "./config.js";
import { discoverProjects, listGdScripts, projectIdFor, sourceDigest, trySourceDigest } from "./discover.js";
import { hasBlockingDiagnostic, parseGodotOutput, resourceCheckError } from "./diagnostics.js";
import { comparePngs, differingPixelFraction, decodePng, encodeSolidPng, inspectPng, isNonblank } from "./png.js";
import { REGISTERED_PROJECTS, registeredTestSuites, resolveRegisteredScene } from "./registry.js";
import { parsePrefixedJson, runRegisteredTestSuite } from "./test-runner.js";
import { Host } from "./host.js";
import { acquireLock, mayTerminateProcess, pidAlive } from "./lock.js";
import { fixtureMarker } from "./oracle.js";
import { trapezoidRamp } from "./cockpit-oracle.js";
import { processStartIdentity, readTextIfExists, runEngine, spawnEngine } from "./engine.js";
import { fixtureRootCandidates, fixtureRootOrNull, repoRootFromPackage } from "./layout.js";

test("cockpit ramp oracle stays separate from the fixture's immediate 2 m", () => {
  const forward = trapezoidRamp(60, 8, 8, 1 / 60);
  const strafe = trapezoidRamp(30, 8, 8, 1 / 60);
  const boost = trapezoidRamp(60, 16, 18, 1 / 60);
  assert.ok(Math.abs(forward.distance - 4) < 1e-9);
  assert.ok(Math.abs(forward.speed - 8) < 1e-9);
  assert.ok(Math.abs(strafe.distance - 1) < 1e-9);
  assert.ok(Math.abs(strafe.speed - 4) < 1e-9);
  assert.ok(Math.abs(boost.distance - 8) < 1e-9);
  assert.ok(Math.abs(boost.speed - 16) < 1e-9);
  const boostHold = parseToolInput("godot_intent", {
    session_id: "s",
    lease: "l",
    expected_epoch: 1,
    intent_id: "boost",
    hold_ticks: 60,
    values: { active: true },
  });
  assert.equal(boostHold.ok, true);
  const boostRelease = parseToolInput("godot_intent", {
    session_id: "s",
    lease: "l",
    expected_epoch: 1,
    intent_id: "boost",
    values: { active: false },
  });
  assert.equal(boostRelease.ok, true);
  const thumbClick = parseToolInput("godot_intent", {
    session_id: "s",
    lease: "l",
    expected_epoch: 1,
    intent_id: "thumbstick",
    values: { side: "left", x: 0, y: 1, pose_valid: true, click: true },
  });
  assert.equal(thumbClick.ok, true);
  const grip = parseToolInput("godot_intent", {
    session_id: "s",
    lease: "l",
    expected_epoch: 1,
    intent_id: "hand_grip",
    values: { side: "left", pressed: true, pose_valid: true, x: 0, y: 1, z: -0.2 },
  });
  assert.equal(grip.ok, true);
  const far = parseToolInput("godot_intent", {
    session_id: "s",
    lease: "l",
    expected_epoch: 1,
    intent_id: "hand_grip",
    values: { side: "left", pressed: true, pose_valid: true, x: 3, y: 0, z: 0 },
  });
  assert.equal(far.ok, false);
  const yaw = parseToolInput("godot_intent", {
    session_id: "s",
    lease: "l",
    expected_epoch: 1,
    intent_id: "yaw",
    hold_ticks: 30,
    values: { yaw: 1 },
  });
  assert.equal(yaw.ok, true);
  const head = parseToolInput("godot_intent", {
    session_id: "s",
    lease: "l",
    expected_epoch: 1,
    intent_id: "head_sample",
    values: { yaw: 0.2, pitch: 0.1, roll: 0, valid: true },
  });
  assert.equal(head.ok, true);
  const turned = parseToolInput("godot_intent", {
    session_id: "s",
    lease: "l",
    expected_epoch: 1,
    intent_id: "turn_mode",
    values: { mode: "head" },
  });
  assert.equal(turned.ok, true);
});

test("OpenXR enumerable runtimes do not imply a selected default", () => {
  const available = "    C:\\Program Files\\VD\\runtime.json    REG_DWORD    0x0\n    C:\\Disabled.json    REG_DWORD    0x1";
  const absent = parseRuntimeRegistry(available, "");
  assert.equal(absent.activeRuntimePath, null);
  assert.equal(absent.entries[0]?.enumerable, true);
  assert.equal(absent.entries[1]?.enumerable, false);
  const selected = parseRuntimeRegistry(available, "    ActiveRuntime    REG_SZ    C:\\Other Runtime\\runtime.json\n");
  assert.equal(selected.activeRuntimePath, "C:\\Other Runtime\\runtime.json");
});

test("XR readiness requires a focused session and confirmed renderer, not initialization alone", () => {
  const base = { code: 0, timedOut: false, truncated: false, mobileSupported: true };
  const initialized = "XR_INTERFACE_INITIALIZED\nXR_RENDERER Windows/mobile\n";
  assert.equal(classifyXrProbe({ ...base, text: initialized }).status, "interface_only");
  assert.equal(classifyXrProbe({ ...base, text: initialized + "XR_SESSION_READY\n" }).status, "session_not_focused");
  const ready = initialized + "XR_SESSION_READY\nXR_SESSION_FOCUSED\n";
  assert.equal(classifyXrProbe({ ...base, text: ready }).ok, true);
  assert.equal(classifyXrProbe({ ...base, text: ready, code: 1 }).ok, false);
  assert.equal(classifyXrProbe({ ...base, text: ready, timedOut: true }).error_code, "TIMEOUT");
  assert.equal(classifyXrProbe({ ...base, text: ready, truncated: true }).ok, false);
  assert.equal(classifyXrProbe({ ...base, text: ready + "SCRIPT ERROR: test" }).ok, false);
  assert.equal(classifyXrProbe({ ...base, text: ready.replace("Windows/mobile", "Windows/gl_compatibility") }).error_code, "RENDERER_UNVERIFIED");
  assert.equal(classifyXrProbe({ ...base, text: ready, mobileSupported: false }).ok, false);
  assert.equal(classifyXrProbe({ ...base, text: "XR_SESSION_READY\nXR_RENDERER Windows/mobile\n" }).ok, false);
  const absent = classifyXrProbe({ ...base, code: 1, text: "XR_ERROR_FORM_FACTOR_UNAVAILABLE\nXR_INIT_FAILED\nXR_RENDERER Windows/mobile\n" });
  assert.equal(absent.status, "headset_unavailable");
  assert.equal(exitCodeFor(fail(absent.error_code!, absent.message, true)), 3);
});

test("fixture marker is a stable uint32 LCG step", () => {
  assert.equal(fixtureMarker(12345), fixtureMarker(12345));
  assert.notEqual(fixtureMarker(12345), fixtureMarker(999));
  assert.equal(fixtureMarker(12345), (Math.imul(1664525, 12345) + 1013904223) >>> 0);
});

test("schemas reject additional properties and out-of-range movement", () => {
  const extra = parseToolInput("godot_projects", { roots: [], unexpected: true });
  assert.equal(extra.ok, false);
  const range = parseToolInput("godot_intent", {
    session_id: "s",
    lease: "l",
    expected_epoch: 1,
    intent_id: "move",
    hold_ticks: 10,
    values: { forward: 1.5, strafe: 0 },
  });
  assert.equal(range.ok, false);
  const hold = parseToolInput("godot_intent", {
    session_id: "s",
    lease: "l",
    expected_epoch: 1,
    intent_id: "aux_power",
    hold_ticks: 2,
    values: { enabled: true },
  });
  assert.equal(hold.ok, false);
  for (const tool of TOOLS) {
    const schema = toolInputJsonSchema(tool);
    const serialized = JSON.stringify(schema);
    assert.match(serialized, /additionalProperties":false/);
  }
});

test("parse errors survive a zero-looking diagnostic and dotnet absence is not blocking", () => {
  const text = [
    "ERROR: .NET Sdk not found. The required version is '10.0.8'.",
    "SCRIPT ERROR: Parse Error: Expected closing \")\" after function parameters.",
    "   at: GDScript::reload (res://bad.gd:3)",
    "ERROR: Failed to load script \"res://bad.gd\" with error \"Parse error\".",
  ].join("\n");
  const diagnostics = parseGodotOutput(text, "check");
  assert.equal(diagnostics.some((item) => item.code === "DOTNET_SDK_ABSENT" && item.severity === "warning"), true);
  const parse = diagnostics.find((item) => item.code === "PARSE_ERROR");
  assert.equal(parse?.file, "res://bad.gd");
  assert.equal(parse?.line, 3);
  assert.equal(parse?.column, null);
  assert.equal(hasBlockingDiagnostic(diagnostics), true);
});

test("png decoder reads dimensions and a nonblank color", () => {
  const png = encodeSolidPng(4, 3, [240, 10, 180]);
  const image = inspectPng(png);
  assert.deepEqual([image.width, image.height], [4, 3]);
  assert.equal(isNonblank(image), true);
  assert.ok(image.meanRgb[0]! > 200);
  const other = encodeSolidPng(4, 3, [10, 10, 10]);
  assert.equal(differingPixelFraction(png, png), 0);
  assert.ok(differingPixelFraction(png, other) > 0.9);
});

test("scene registry is project-scoped and keeps the fixture resolution", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "godot-mcp-registry-"));
  const fixtureCopy = path.join(root, "fixture-copy");
  fs.mkdirSync(fixtureCopy);
  fs.writeFileSync(path.join(fixtureCopy, "project.godot"), 'config/name="Godot MCP Fixture"\n');
  const fixtureScene = resolveRegisteredScene(fixtureCopy, "fixture_main");
  assert.equal(fixtureScene?.resPath, "res://scenes/fixture.tscn");
  assert.deepEqual([fixtureScene?.width, fixtureScene?.height], [320, 180]);
  assert.equal(resolveRegisteredScene(fixtureCopy, "cockpit_test"), null);
  fs.writeFileSync(path.join(fixtureCopy, "project.godot"), 'config/name="Cockpit Test"\n');
  const cockpitScene = resolveRegisteredScene(fixtureCopy, "cockpit_test");
  assert.equal(cockpitScene?.resPath, "res://scenes/cockpit_test.tscn");
  assert.deepEqual([cockpitScene?.width, cockpitScene?.height], [1280, 720]);
  assert.ok((cockpitScene?.instrumentWidth ?? 0) >= 512);
  assert.ok((cockpitScene?.instrumentHeight ?? 0) >= 256);
  assert.equal(resolveRegisteredScene(fixtureCopy, "fixture_main"), null);
  const realFixtureRoot = fixtureRootOrNull();
  if (realFixtureRoot) {
    const realFixture = resolveRegisteredScene(realFixtureRoot, "fixture_main");
    assert.equal(realFixture?.width, 320);
    assert.equal(realFixture?.height, 180);
  } else {
    // Standalone checkouts may omit the sample project; say so rather than pass silently.
    assert.ok(fixtureRootCandidates().length > 0);
  }
});

test("discovery prunes artifacts and tools but accepts an explicit project root", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "godot-mcp-discover-"));
  fs.mkdirSync(path.join(root, "projects", "a"), { recursive: true });
  fs.writeFileSync(path.join(root, "projects", "a", "project.godot"), 'config/name="A"\n');
  fs.mkdirSync(path.join(root, "artifacts", "b"), { recursive: true });
  fs.writeFileSync(path.join(root, "artifacts", "b", "project.godot"), 'config/name="B"\n');
  fs.mkdirSync(path.join(root, "tools", "c"), { recursive: true });
  fs.writeFileSync(path.join(root, "tools", "c", "project.godot"), 'config/name="C"\n');
  const found = discoverProjects([root], [root]);
  assert.deepEqual(found.map((item) => item.name), ["A"]);
  const explicit = discoverProjects([path.join(root, "artifacts", "b")], [root]);
  assert.deepEqual(explicit.map((item) => item.name), ["B"]);
  const empty = fs.mkdtempSync(path.join(root, "empty-"));
  assert.deepEqual(discoverProjects([empty], [root]), []);
});

test("digest changes when source changes and artifacts stay inside one run", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "godot-mcp-digest-"));
  fs.writeFileSync(path.join(root, "project.godot"), "config/name=\"D\"\n");
  fs.writeFileSync(path.join(root, "main.gd"), "extends Node\n");
  const first = sourceDigest(root, "engine", { pipeline: "v0" });
  fs.appendFileSync(path.join(root, "main.gd"), "# touch\n");
  assert.notEqual(sourceDigest(root, "engine", { pipeline: "v0" }), first);
  const runA = path.join(root, "run-a");
  const runB = path.join(root, "run-b");
  const storeA = new ArtifactStore(runA, "run_a_test", 1024);
  const record = storeA.put("log", Buffer.from("hello"), "text/plain");
  const storeB = new ArtifactStore(runB, "run_b_test", 1024);
  assert.equal(storeB.get(record.artifact_id), undefined);
  assert.equal(storeA.get("../secret"), undefined);
});

test("missing source is unknown instead of the previous digest", () => {
  const missing = path.join(os.tmpdir(), "godot-mcp-missing-source");
  const result = trySourceDigest(missing, "4.7.2", { pipeline: "v0" });
  assert.equal(result.unknown, true);
  assert.equal(result.digest, null);
  assert.notEqual(result.digest, "previously-stored-digest");
});

test("resource timeout and truncation fail even when success text is present", () => {
  const text = "RESOURCE_LOAD_OK res://scenes/fixture.tscn\nCHECK_RESOURCES_DONE\n";
  assert.equal(resourceCheckError({ timedOut: true, truncated: false, code: 0, text })?.code, "TIMEOUT");
  assert.equal(resourceCheckError({ timedOut: false, truncated: true, code: 0, text })?.code, "TRUNCATED");
  assert.equal(resourceCheckError({ timedOut: false, truncated: false, code: 0, text }), null);
});

test("artifact writes reject junctions and keep required evidence", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "godot-mcp-artifact-"));
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  const run = path.join(root, "run");
  const store = new ArtifactStore(run, "run_junction", 1024);
  fs.rmSync(path.join(run, "files"), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(run, "files"), "junction");
  assert.throws(() => store.put("log", Buffer.from("escape"), "text/plain"), (err: unknown) => (err as { code?: string }).code === "ARTIFACT_FORBIDDEN");
  assert.deepEqual(fs.readdirSync(outside), []);

  const planted = path.join(root, "planted");
  fs.mkdirSync(planted);
  fs.symlinkSync(outside, path.join(planted, "files"), "junction");
  assert.throws(() => new ArtifactStore(planted, "run_planted", 1024));
  assert.deepEqual(fs.readdirSync(outside), []);

  const indexed = path.join(root, "indexed");
  fs.mkdirSync(path.join(indexed, "files"), { recursive: true });
  const secret = path.join(outside, "secret.txt");
  fs.writeFileSync(secret, "secret");
  fs.writeFileSync(path.join(indexed, "artifact-index.json"), JSON.stringify([{
    artifact_id: "art_outside",
    kind: "log",
    sha256: "abc",
    byte_length: 6,
    media_type: "text/plain",
    file: secret,
    extra: {},
    required: true,
  }]));
  const loaded = new ArtifactStore(indexed, "run_indexed", 1024);
  assert.equal(loaded.get("art_outside"), undefined);
  assert.throws(() => loaded.read("art_outside", 0, 4));
  assert.equal(fs.readFileSync(secret, "utf8"), "secret");

  const quota = path.join(root, "quota");
  const limited = new ArtifactStore(quota, "run_quota", 1024, { maxCount: 1, maxTotalBytes: 1024 });
  const kept = limited.put("validation-log", Buffer.from("keep"), "text/plain", { required: true });
  assert.throws(() => limited.put("capture", Buffer.from("drop-me"), "image/png"), (err: unknown) => (err as { code?: string }).code === "ARTIFACT_QUOTA");
  assert.equal(fs.readFileSync(kept.file, "utf8"), "keep");
  const evicting = new ArtifactStore(path.join(root, "evict"), "run_evict", 1024, { maxCount: 1 });
  const old = evicting.put("debug", Buffer.from("old"), "text/plain");
  const next = evicting.put("debug", Buffer.from("new"), "text/plain");
  assert.equal(fs.existsSync(old.file), false);
  assert.equal(fs.readFileSync(next.file, "utf8"), "new");
  assert.equal(evicting.evictions[0]?.artifact_id, old.artifact_id);
  assert.equal(evicting.evictions[0]?.reason, "quota");
});

test("bridge matches ids, bounds frames, and drops late replies", async () => {
  const identity = { protocol: 1, sessionId: "sess", instanceId: "inst" };
  const unrelated = await frameServer((socket) => {
    socket.on("data", () => socket.write(`${envelope("unrelated-old-response", { stolen: true })}\n`));
  });
  try {
    const bridge = new BridgeSocket(1024, identity);
    await bridge.open(unrelated.port, 1000);
    await assert.rejects(
      () => bridge.call("expected-request", { v: 1, id: "expected-request" }, 200),
      (err: unknown) => (err as { code?: string }).code === "TIMEOUT",
    );
    assert.equal(bridge.connected, false);
    await assert.rejects(
      () => bridge.call("later-request", { v: 1, id: "later-request" }, 200),
      (err: unknown) => (err as { code?: string }).code === "NOT_READY",
    );
  } finally {
    await unrelated.close();
  }

  let firstSocket: net.Socket | null = null;
  const late = await frameServer((socket) => {
    if (!firstSocket) {
      firstSocket = socket;
      socket.on("data", () => {
        setTimeout(() => {
          socket.write(`${envelope("later-request", { late: true })}\n`);
        }, 250);
      });
      return;
    }
    socket.on("data", (chunk) => {
      if (chunk.toString("utf8").includes("later-request")) socket.write(`${envelope("later-request", { fresh: true })}\n`);
    });
  });
  try {
    const first = new BridgeSocket(1024, identity);
    await first.open(late.port, 1000);
    await assert.rejects(() => first.call("expected-request", { v: 1, id: "expected-request" }, 80), (err: unknown) => (err as { code?: string }).code === "TIMEOUT");
    const second = new BridgeSocket(1024, identity);
    await second.open(late.port, 1000);
    const fresh = await second.call("later-request", { v: 1, id: "later-request" }, 1000);
    assert.equal(fresh.result?.fresh, true);
    assert.equal(fresh.result?.late, undefined);
    second.close();
  } finally {
    await late.close();
  }

  const coalesced = await frameServer((socket) => {
    let pending = "";
    socket.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      if (pending.includes("one") && pending.includes("two")) {
        socket.write(`${envelope("one", { n: 1 })}\n${envelope("two", { n: 2 })}\n`);
      }
    });
  });
  try {
    const bridge = new BridgeSocket(1024, identity);
    await bridge.open(coalesced.port, 1000);
    const [left, right] = await Promise.all([
      bridge.call("one", { v: 1, id: "one" }, 1000),
      bridge.call("two", { v: 1, id: "two" }, 1000),
    ]);
    assert.equal(left.result?.n, 1);
    assert.equal(right.result?.n, 2);
    bridge.close();
  } finally {
    await coalesced.close();
  }

  const split = await frameServer((socket) => {
    socket.on("data", () => {
      const bytes = Buffer.from(`${envelope("expected-request", { note: "你" })}\n`, "utf8");
      const mark = bytes.indexOf(Buffer.from("你"));
      socket.write(bytes.subarray(0, mark + 1));
      setTimeout(() => socket.write(bytes.subarray(mark + 1)), 30);
    });
  });
  try {
    const bridge = new BridgeSocket(1024, identity);
    await bridge.open(split.port, 1000);
    const reply = await bridge.call("expected-request", { v: 1, id: "expected-request" }, 1000);
    assert.equal(reply.result?.note, "你");
    bridge.close();
  } finally {
    await split.close();
  }

  const raw = await frameServer((socket) => {
    let pending = "";
    socket.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      if (!pending.includes("RELEASE")) return;
      socket.write(`${envelope("diag-raw", { raw: true })}\n${envelope("expected-request", { call: true })}\n`);
    });
  });
  try {
    const bridge = new BridgeSocket(1024, identity);
    await bridge.open(raw.port, 1000);
    const call = bridge.call("expected-request", { v: 1, id: "expected-request" }, 1000);
    const diagnostic = bridge.readOne(1000);
    await bridge.sendRaw("RELEASE\n");
    const [called, seen] = await Promise.all([call, diagnostic]);
    assert.equal(called.result?.call, true);
    assert.equal(seen.id, "diag-raw");
    assert.equal(seen.result?.raw, true);
    bridge.close();
  } finally {
    await raw.close();
  }

  const mismatch = await frameServer((socket) => {
    socket.on("data", () => socket.write(`${envelope("expected-request", { ok: true }, "other-session")}\n`));
  });
  try {
    const bridge = new BridgeSocket(64, identity);
    await bridge.open(mismatch.port, 1000);
    await assert.rejects(() => bridge.call("expected-request", { v: 1, id: "expected-request" }, 1000), (err: unknown) => (err as { code?: string; outcome?: string }).code === "PROTOCOL_ERROR" && (err as { outcome?: string }).outcome === "unknown");
    assert.equal(bridge.connected, false);
  } finally {
    await mismatch.close();
  }
});

test("locks stay with an idle owner and ignore partial files", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "godot-mcp-lock-"));
  const lockPath = path.join(root, "session.lock");
  const emptyPath = path.join(root, "empty.lock");
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `
    import { acquireLock } from ${JSON.stringify(pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "lock.js")).href)};
    const held = await acquireLock(process.env.LOCK_PATH, { other: "busy", waitMs: 1000 }, { hostId: "idle-owner" });
    process.stdout.write("HELD\\n");
    await new Promise((resolve) => process.stdin.once("data", () => resolve(undefined)));
    await held.release();
    process.stdout.write("RELEASED\\n");
  `], { env: { ...process.env, LOCK_PATH: lockPath }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  try {
    await waitForText(holder, "HELD");
    await assert.rejects(
      () => acquireLock(lockPath, { other: "busy", waitMs: 200 }, { hostId: "rival" }),
      (err: unknown) => (err as { code?: string }).code === "HOST_BUSY",
    );
    assert.equal(holder.exitCode, null);
    const metadata = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number };
    assert.equal(metadata.pid, holder.pid);
  } finally {
    holder.stdin?.write("stop\n");
    holder.kill();
  }

  const empty = await fs.promises.open(emptyPath, "wx");
  try {
    await assert.rejects(
      () => acquireLock(emptyPath, { other: "busy", waitMs: 200 }, { hostId: "rival" }),
      (err: unknown) => (err as { code?: string }).code === "HOST_BUSY",
    );
    assert.equal(fs.statSync(emptyPath).size, 0);
  } finally {
    await empty.close();
  }
});

test("process termination requires pid and start identity", async () => {
  const start = processStartIdentity(process.pid);
  assert.ok(start);
  assert.equal(mayTerminateProcess({ pid: process.pid, expectedStart: "not-this-process", launchedByThisHost: true, authenticatedRecovery: false }), false);
  assert.equal(mayTerminateProcess({ pid: process.pid, expectedStart: start, launchedByThisHost: false, authenticatedRecovery: false }), false);
  assert.equal(mayTerminateProcess({ pid: process.pid, expectedStart: start, launchedByThisHost: true, authenticatedRecovery: false }), true);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "godot-mcp-proc-"));
  const exe = path.join(root, "godot-lookalike.exe");
  fs.copyFileSync(process.execPath, exe);
  const child = spawn(exe, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore", windowsHide: true });
  const childStart = processStartIdentity(child.pid ?? 0);
  assert.ok(child.pid);
  assert.ok(childStart);
  const artifact = path.join(root, "artifacts");
  const previousArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const previousRun = process.env.GODOT_MCP_RUN_ID;
  process.env.GODOT_MCP_ARTIFACT_ROOT = artifact;
  process.env.GODOT_MCP_RUN_ID = "run_unit_proc_a";
  writeSession(artifact, {
    session_id: "ses_unit_proc",
    lease: { token: "lease-token", owner: "external", expires_at: Date.now() + 60_000 },
    pid: child.pid,
    process_start: "mismatched-start",
    lifecycle: "ready",
  });
  const host = new Host(loadConfig({ killOnClose: true, runId: "run_unit_proc_a" }));
  try {
    const stopped = await host.call("godot_session", { action: "stop", session_id: "ses_unit_proc", lease: "lease-token" });
    assert.equal(stopped.ok, false);
    assert.equal(stopped.error?.code, "PROCESS_FAILED");
    assert.equal(stopped.data && (stopped.data as { lifecycle?: string }).lifecycle, undefined);
    const status = await host.call("godot_session", { action: "status", session_id: "ses_unit_proc" });
    assert.notEqual((status.data as { lifecycle?: string }).lifecycle, "stopped");
    await host.close();
    assert.equal(child.exitCode, null);
  } finally {
    child.kill();
    restoreEnv(previousArtifact, previousRun);
  }
});

test("an idle owner keeps the lease a second host loaded from disk", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "godot-mcp-host-"));
  const previousArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const previousRun = process.env.GODOT_MCP_RUN_ID;
  process.env.GODOT_MCP_ARTIFACT_ROOT = root;
  process.env.GODOT_MCP_RUN_ID = "run_unit_owner_a";
  const sessionId = "ses_unit_owner";
  const token = "tok-original";
  const expires = Date.now() + 60_000;
  writeSession(root, {
    session_id: sessionId,
    lease: { token, owner: "owner", expires_at: expires },
    lifecycle: "ready",
    pid: null,
  });
  const owner = new Host(loadConfig({ killOnClose: true, runId: "run_unit_owner_a" }));
  const rival = new Host(loadConfig({ killOnClose: true, runId: "run_unit_owner_b" }));
  try {
    const status = await owner.call("godot_session", { action: "status", session_id: sessionId });
    assert.equal(status.ok, true);
    assert.equal((status.data as { source_digest_unknown?: boolean }).source_digest_unknown, true);
    assert.equal((status.data as { source_stale?: boolean }).source_stale, true);
    assert.equal((status.data as { current_source_digest?: string | null }).current_source_digest, null);
    const stolen = await rival.call("godot_session", { action: "renew", session_id: sessionId, lease: token });
    assert.equal(stolen.ok, false);
    assert.equal(stolen.error?.code, "HOST_BUSY");
    const still = readSession(root, sessionId);
    assert.equal(still.lease?.token, token);
    const released = await owner.call("godot_session", { action: "release", session_id: sessionId, lease: token });
    assert.equal(released.ok, true);
    assert.equal(readSession(root, sessionId).lease, null);
    const afterRelease = await rival.call("godot_session", { action: "renew", session_id: sessionId, lease: token });
    assert.equal(afterRelease.ok, false);
    assert.equal(afterRelease.error?.code, "HOST_BUSY");
    await owner.close();
    const adopted = await rival.call("godot_session", { action: "renew", session_id: sessionId, lease: token });
    assert.equal(adopted.ok, false);
    assert.equal(adopted.error?.code, "LEASE_REQUIRED");
    assert.equal(readSession(root, sessionId).lease, null);
  } finally {
    await owner.close();
    await rival.close();
    restoreEnv(previousArtifact, previousRun);
  }
});

test("digest covers GLB and .import assets, and registry matches check_resources.gd", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "godot-mcp-asset-digest-"));
  fs.writeFileSync(path.join(root, "project.godot"), 'config/name="AssetCheck"\n');
  fs.writeFileSync(path.join(root, "mesh.glb"), Buffer.from([1, 2, 3, 4]));
  fs.writeFileSync(path.join(root, "mesh.glb.import"), "[remap]\nimporter=\"scene\"\n");
  const d1 = sourceDigest(root, "4.7.2", { pipeline: "v0" });
  fs.writeFileSync(path.join(root, "mesh.glb"), Buffer.from([1, 2, 3, 5]));
  const d2 = sourceDigest(root, "4.7.2", { pipeline: "v0" });
  assert.notEqual(d2, d1);
  fs.appendFileSync(path.join(root, "mesh.glb.import"), "force/disable_compression=true\n");
  const d3 = sourceDigest(root, "4.7.2", { pipeline: "v0" });
  assert.notEqual(d3, d2);

  const repoRoot = repoRootFromPackage();
  const fixture = fixtureRootOrNull();
  for (const [projectName, checkerPath] of [
    ["Cockpit Test", path.join(repoRoot, "game", "addons", "agent_bridge", "check_resources.gd")],
    ["Godot MCP Fixture", fixture ? path.join(fixture, "addons", "agent_bridge", "check_resources.gd") : null],
  ] as const) {
    if (!checkerPath || !fs.existsSync(checkerPath)) continue;
    const checker = fs.readFileSync(checkerPath, "utf8");
    const paths = [...checker.matchAll(/"(res:\/\/[^"]+)"/g)].map((m) => m[1]);
    const reg = REGISTERED_PROJECTS.find((p) => p.projectName === projectName);
    assert.ok(reg, `registered project ${projectName}`);
    assert.deepEqual(reg.resources, paths, `${projectName} registry matches check_resources.gd`);
  }
});

test("readTextIfExists tail mode reads the end of oversized logs and PNG bounds reject oversized headers", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "godot-mcp-tail-"));
  const logFile = path.join(root, "big.log");
  fs.writeFileSync(logFile, `${"A".repeat(4096)}MARKER_TAIL_END\n`);
  const tail = readTextIfExists(logFile, 64, true);
  assert.equal(tail.truncated, true);
  assert.ok(tail.text.includes("MARKER_TAIL_END"));

  const valid = encodeSolidPng(4, 4, [10, 20, 30]);
  const badDim = Buffer.from(valid);
  badDim.writeUInt32BE(20000, 16);
  badDim.writeUInt32BE(20000, 20);
  assert.throws(() => decodePng(badDim), /safety bounds/);
});

test("scenario resume contract validates and persisted sessions hash lease tokens", () => {
  const resumeOk = parseToolInput("godot_scenario", {
    action: "resume",
    session_id: "ses_1",
    lease: "lease_1",
    expected_epoch: 1,
  });
  assert.equal(resumeOk.ok, true);
  const resumeExtra = parseToolInput("godot_scenario", {
    action: "resume",
    session_id: "ses_1",
    lease: "lease_1",
    expected_epoch: 1,
    ticks: 1,
  });
  assert.equal(resumeExtra.ok, false);
});

test("schema file matches contract and both agent_bridge.gd copies are byte-identical", () => {
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const repoRoot = path.resolve(packageRoot, "..", "..");
  const expected = `${JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Godot MCP v0 tool inputs",
    tools: Object.fromEntries(TOOLS.map((tool) => [tool.name, {
      description: tool.description,
      input: toolInputJsonSchema(tool),
    }])),
    result: RESULT_SCHEMA,
  }, null, 2)}\n`;
  const actual = fs.readFileSync(path.join(packageRoot, "schemas", "tools.schema.json"), "utf8").replace(/\r\n/g, "\n");
  assert.equal(actual, expected);

  // The monorepo ships the bridge twice (fixture copy and game copy) and requires
  // them byte-identical. The standalone release ships only the fixture copy.
  const fixtureForBridge = fixtureRootOrNull();
  const fixtureBridgePath = fixtureForBridge ? path.join(fixtureForBridge, "addons", "agent_bridge", "agent_bridge.gd") : null;
  const gameBridgePath = path.join(repoRoot, "game", "addons", "agent_bridge", "agent_bridge.gd");
  if (fixtureBridgePath && fs.existsSync(fixtureBridgePath) && fs.existsSync(gameBridgePath)) {
    const fixtureBridge = fs.readFileSync(fixtureBridgePath);
    const gameBridge = fs.readFileSync(gameBridgePath);
    assert.equal(
      createHash("sha256").update(fixtureBridge).digest("hex"),
      createHash("sha256").update(gameBridge).digest("hex"),
    );
  }
});

test("advertised tool schemas expose non-empty object shapes and cross-field rules validate", () => {
  for (const tool of TOOLS) {
    const advertised = toolAdvertisedZod(tool.name);
    assert.ok(Object.keys(advertised.shape).length > 0, `${tool.name} advertised shape should be non-empty`);
  }
  const samples: Array<{ tool: string; input: Record<string, unknown> }> = [
    { tool: "godot_session", input: { action: "list", include_ended: true } },
    { tool: "godot_session", input: { action: "start", project_id: "p_1", validation_id: "val_1", scene_id: "fixture_main", mode: "headless", controlled: true } },
    { tool: "godot_scenario", input: { action: "reset", session_id: "ses_1", lease: "l", expected_epoch: 0, scenario_id: "cold_start_v1", seed: 1 } },
    { tool: "godot_scenario", input: { action: "resume", session_id: "ses_1", lease: "l", expected_epoch: 1 } },
    { tool: "godot_scenario", input: { action: "advance", session_id: "ses_1", lease: "l", expected_epoch: 1, ticks: 10 } },
    { tool: "godot_state", input: { session_id: "ses_1", sections: ["systems", "audio"] } },
    { tool: "godot_intent", input: { session_id: "ses_1", lease: "l", expected_epoch: 1, intent_id: "boost", hold_ticks: 30, values: { active: true } } },
    { tool: "godot_intent", input: { session_id: "ses_1", lease: "l", expected_epoch: 1, intent_id: "boost", values: { active: false } } },
    { tool: "godot_intent", input: { session_id: "ses_1", lease: "l", expected_epoch: 1, intent_id: "hand_grip", values: { side: "left", pressed: true, pose_valid: true, x: 0, y: 1, z: -0.2, yaw: 0.1, pitch: 0.2, roll: -0.1 } } },
    { tool: "godot_intent", input: { session_id: "ses_1", lease: "l", expected_epoch: 1, intent_id: "recenter", values: { requested: true } } },
    { tool: "godot_intent", input: { session_id: "ses_1", lease: "l", expected_epoch: 1, intent_id: "turn_mode", values: { mode: "head" } } },
  ];
  for (const sample of samples) {
    assert.equal(toolAdvertisedZod(sample.tool).safeParse(sample.input).success, true, `${sample.tool} advertised schema failed on valid input`);
    assert.equal(parseToolInput(sample.tool, sample.input).ok, true, `${sample.tool} parseToolInput failed on valid input`);
  }

  assert.equal(parseToolInput("godot_intent", { session_id: "ses_1", lease: "l", expected_epoch: 1, intent_id: "boost", values: { active: true } }).ok, false);
  assert.equal(parseToolInput("godot_intent", { session_id: "ses_1", lease: "l", expected_epoch: 1, intent_id: "boost", hold_ticks: 5, values: { active: false } }).ok, false);
  assert.equal(parseToolInput("godot_intent", { session_id: "ses_1", lease: "l", expected_epoch: 1, intent_id: "hand_grip", values: { side: "left", pressed: true, pose_valid: true, x: 0, y: 1, z: 0, yaw: 0.1 } }).ok, false);
  assert.equal(parseToolInput("godot_intent", { session_id: "ses_1", lease: "l", expected_epoch: 1, intent_id: "recenter", values: { requested: false } }).ok, false);

  assert.equal(parseToolInput("godot_state", { session_id: "ses_1", sections: ["systems", "objective", "performance", "mfd"] }).ok, true);
  assert.equal(parseToolInput("godot_state", { session_id: "ses_1", sections: ["Bad-Name"] }).ok, false);
  assert.equal(parseToolInput("godot_state", { session_id: "ses_1", sections: [""] }).ok, false);
  assert.equal(parseToolInput("godot_state", { session_id: "a/../../../x" }).ok, false);
  assert.equal(parseToolInput("godot_state", { session_id: "CON" }).ok, false);
  assert.equal(parseToolInput("godot_validate", { project_id: "nul" }).ok, false);
  assert.equal(parseToolInput("godot_artifact", { artifact_id: "../secret" }).ok, true);
  assert.equal(isSafeId("CON"), false);
  assert.equal(isSafeId("LPT1"), false);
  assert.equal(isSafeId("COM0"), false);
  assert.equal(isSafeId("LPT0"), false);
  assert.equal(isSafeId("ses_ok_1"), true);

  const intentDesc = toolAdvertisedDescription("godot_intent");
  for (const name of ["boost", "hand_grip", "head_sample", "set_tuning", "recenter"]) {
    assert.ok(intentDesc.includes(name), `advertised description must include ${name}`);
  }
  const advertisedJson = z.toJSONSchema(toolAdvertisedZod("godot_intent")) as {
    properties: {
      intent_id?: { description?: string };
      values?: { properties?: Record<string, { description?: string }> };
    };
  };
  const intentIdDesc = advertisedJson.properties.intent_id?.description ?? "";
  assert.ok(intentIdDesc.includes("head_sample") && intentIdDesc.includes("recenter"));
  const yawDesc = advertisedJson.properties.values?.properties?.yaw?.description ?? "";
  assert.ok(yawDesc.includes("[yaw]") && yawDesc.includes("[head_sample]"));

  const intentJson = toolInputJsonSchema(TOOLS.find((tool) => tool.name === "godot_intent")!) as {
    oneOf: Array<{ allOf?: unknown[]; properties: Record<string, { const?: unknown; properties?: Record<string, { const?: unknown }>; dependentRequired?: Record<string, string[]> }> }>;
  };
  const boostVariant = intentJson.oneOf.find((variant) => variant.properties.intent_id?.const === "boost");
  const gripVariant = intentJson.oneOf.find((variant) => variant.properties.intent_id?.const === "hand_grip");
  const recenterVariant = intentJson.oneOf.find((variant) => variant.properties.intent_id?.const === "recenter");
  assert.ok(Array.isArray(boostVariant?.allOf) && boostVariant.allOf.length > 0);
  assert.deepEqual(gripVariant?.properties.values?.dependentRequired?.yaw, ["pitch", "roll"]);
  assert.equal(recenterVariant?.properties.values?.properties?.requested?.const, true);
});

test("artifact errors preserve CodedError codes across asToolError", () => {
  const root = mkdtempReal("godot-mcp-art-code-");
  try {
    const store = new ArtifactStore(root, "run_art_code", 1024, { maxCount: 1, maxTotalBytes: 1024 });
    const rec = store.put("validation-log", Buffer.from("abc"), "text/plain", { required: true });
    assert.throws(() => store.read(rec.artifact_id, 999, 10), (err: unknown) => err instanceof CodedError && err.code === "INVALID_REQUEST");
    try {
      store.put("capture", Buffer.from("next"), "image/png");
      assert.fail("expected quota error");
    } catch (err) {
      const res = asToolError(err);
      assert.equal(res.error?.code, "ARTIFACT_QUOTA");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("discover expanded assets, VALIDATION_OPTIONS, and listGdScripts containment", () => {
  assert.equal((VALIDATION_OPTIONS.exclude as readonly string[]).includes("*.import"), false);
  const root = mkdtempReal("godot-mcp-discover-ext-");
  try {
    fs.writeFileSync(path.join(root, "project.godot"), 'config/name="Ext"\n');
    fs.mkdirSync(path.join(root, "addons", "my_addon", "tools"), { recursive: true });
    fs.mkdirSync(path.join(root, ".godot"), { recursive: true });
    fs.mkdirSync(path.join(root, "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(root, "addons", "my_addon", "tools", "helper.gd"), "extends Node\n");
    fs.writeFileSync(path.join(root, ".godot", "ignored.gd"), "extends Node\n");
    fs.writeFileSync(path.join(root, "artifacts", "ignored.gd"), "extends Node\n");
    assert.deepEqual(listGdScripts(root), ["addons/my_addon/tools/helper.gd"]);

    const assetFile = path.join(root, "font.ttf");
    fs.writeFileSync(assetFile, Buffer.from([1, 2, 3]));
    const d1 = sourceDigest(root, "4.7.2", VALIDATION_OPTIONS);
    fs.writeFileSync(assetFile, Buffer.from([1, 2, 4]));
    assert.notEqual(sourceDigest(root, "4.7.2", VALIDATION_OPTIONS), d1);
    const incFile = path.join(root, "common.gdshaderinc");
    fs.writeFileSync(incFile, "float f() { return 1.0; }\n");
    assert.notEqual(sourceDigest(root, "4.7.2", VALIDATION_OPTIONS), d1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("host state sections, capture preservation, project isolation, and list/token hygiene", async () => {
  const root = mkdtempReal("godot-mcp-host-hygiene-");
  const projA = path.join(root, "proj-a");
  const projB = path.join(root, "proj-b");
  const emptyDir = path.join(root, "empty");
  const outsideProj = path.join(root, "outside-proj");
  for (const dir of [projA, projB, emptyDir, outsideProj]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(projA, "project.godot"), 'config/name="Proj A"\n');
  fs.writeFileSync(path.join(projB, "project.godot"), 'config/name="Proj B"\n');
  fs.writeFileSync(path.join(outsideProj, "project.godot"), 'config/name="Outside"\n');

  const artifactRoot = path.join(root, "artifacts");
  const prevArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const prevAllowed = process.env.GODOT_MCP_ALLOWED_ROOTS;
  const prevRun = process.env.GODOT_MCP_RUN_ID;
  process.env.GODOT_MCP_ARTIFACT_ROOT = artifactRoot;
  process.env.GODOT_MCP_ALLOWED_ROOTS = `${projA};${projB};${emptyDir}`;
  process.env.GODOT_MCP_RUN_ID = "run_hygiene_a";

  const blackPng = encodeSolidPng(4, 4, [0, 0, 0]);
  const blackSha = createHash("sha256").update(blackPng).digest("hex");
  let nextImageMode: "valid" | "corrupt" = "valid";
  let rejectClearInputs = false;
  const sessionId = "ses_live_mock";
  const token = "mock-secret-token";
  const server = await frameServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const nl = buf.indexOf("\n");
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: string; method: string; params: Record<string, unknown> };
        const reply = (ok: boolean, result: Record<string, unknown> | null, error: unknown = null) => {
          socket.write(`${JSON.stringify({ v: 1, id: req.id, session_id: sessionId, instance_id: "inst_mock", ok, result, error })}\n`);
        };
        if (req.method === "handshake") {
          reply(true, { instance_id: "inst_mock", pid: process.pid, epoch: 1, tick: 3, paused: false, renderer: "Dummy/gl_compatibility" });
        } else if (req.method === "snapshot") {
          reply(true, {
            epoch: 1,
            tick: 3,
            paused: false,
            controlled: true,
            sections: {
              systems: { phase: "cold" },
              motion: { velocity_mps: { x: 0, y: 0, z: 0 } },
              scenario: { scenario_id: "cold_start_v1" },
              diagnostics: { pending_commands: 0 },
              capabilities: { controlled: true },
            },
            events: [],
          });
        } else if (req.method === "capture") {
          const payload = nextImageMode === "valid" ? blackPng : Buffer.from("not-a-png");
          const sha = createHash("sha256").update(payload).digest("hex");
          reply(true, {
            epoch: 1,
            tick: 3,
            renderer: "Dummy/gl_compatibility",
            images: [{
              id: "cap_1",
              target: "instrument_primary",
              role: "instrument_subviewport",
              camera_or_target_id: "instrument_primary",
              width: 4,
              height: 4,
              byte_length: payload.length,
              sha256: sha,
            }],
          });
        } else if (req.method === "pull_artifact") {
          const payload = nextImageMode === "valid" ? blackPng : Buffer.from("not-a-png");
          const offset = Number(req.params.offset ?? 0);
          const length = Number(req.params.length ?? payload.length);
          reply(true, {
            id: "cap_1",
            offset,
            length,
            total: payload.length,
            sha256: createHash("sha256").update(payload).digest("hex"),
            data_b64: payload.subarray(offset, offset + length).toString("base64"),
          });
        } else if (req.method === "clear_inputs") {
          if (rejectClearInputs) {
            reply(false, null, { code: "XR_OBSERVATION_ONLY", message: "blocked", retryable: false });
          } else {
            reply(true, { paused: true });
          }
        } else if (req.method === "resume") {
          reply(true, { paused: false });
        }
      }
    });
  });

  const endedId = "ses_ended_dead";
  writeSession(artifactRoot, {
    session_id: endedId,
    project_id: projectIdFor(projA),
    project_path: projA,
    lifecycle: "crashed",
    pid: 999_999,
    log_tail: "giant-tail",
    last_snapshot: { stale: true },
  });
  fs.mkdirSync(path.join(artifactRoot, "private"), { recursive: true });
  fs.writeFileSync(path.join(artifactRoot, "private", `${endedId}.json`), JSON.stringify({ token: "stale-secret", port: 1 }));
  const endedSessionFile = path.join(artifactRoot, "state", "sessions", `${endedId}.json`);
  const beforeEndedContent = fs.readFileSync(endedSessionFile, "utf8");

  writeSession(artifactRoot, {
    session_id: sessionId,
    project_id: projectIdFor(projA),
    project_path: projA,
    mode: "rendered",
    lifecycle: "ready",
    pid: process.pid,
    process_start: processStartIdentity(process.pid),
    port: server.port,
    instance_id: "inst_mock",
  });
  fs.writeFileSync(path.join(artifactRoot, "private", `${sessionId}.json`), JSON.stringify({ token, port: server.port }));

  const host = new Host(loadConfig({ killOnClose: false, runId: "run_hygiene_a" }));
  try {
    // 1. Ended session private token deleted without rewriting ended session record.
    assert.equal(fs.existsSync(path.join(artifactRoot, "private", `${endedId}.json`)), false);
    assert.equal(fs.readFileSync(endedSessionFile, "utf8"), beforeEndedContent);

    // 2. session list hides ended by default and includes compact metadata when requested.
    const activeOnly = await host.call("godot_session", { action: "list" });
    assert.equal(activeOnly.ok, true);
    const activeSessions = (activeOnly.data as { sessions: Record<string, unknown>[]; ended_omitted: number }).sessions;
    assert.equal(activeSessions.length, 1);
    assert.equal((activeOnly.data as { ended_omitted: number }).ended_omitted, 1);
    assert.equal("log_tail" in activeSessions[0]!, false);
    assert.equal("stale_snapshot" in activeSessions[0]!, false);

    const allListed = await host.call("godot_session", { action: "list", include_ended: true });
    assert.equal((allListed.data as { sessions: unknown[] }).sessions.length, 2);

    // 3. Unknown session_id leaves no lock file.
    const unknown = await host.call("godot_state", { session_id: "ses_nonexistent" });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error?.code, "NOT_FOUND");
    assert.equal(fs.existsSync(path.join(artifactRoot, "locks", "session-ses_nonexistent.lock")), false);

    // 4. Per-project discovery preserves A across B and empty root, and enforces allowedRoots.
    const discA = await host.call("godot_projects", { roots: [projA] });
    const discB = await host.call("godot_projects", { roots: [projB] });
    await host.call("godot_projects", { roots: [emptyDir] });
    assert.equal(discA.ok && discB.ok, true);
    const valA = await host.call("godot_validate", { project_id: projectIdFor(projA) });
    assert.notEqual(valA.error?.code, "NOT_FOUND");

    // Simulate legacy index entry outside allowedRoots and verify projectById rejects it.
    const outsideId = projectIdFor(outsideProj);
    fs.writeFileSync(path.join(artifactRoot, "state", "projects.json"), JSON.stringify({
      [outsideId]: { project_id: outsideId, path: outsideProj, name: "Outside" },
    }));
    const rejectedOutside = await host.call("godot_validate", { project_id: outsideId });
    assert.equal(rejectedOutside.ok, false);
    assert.equal(rejectedOutside.error?.code, "NOT_FOUND");

    // 5. Filtered state returns only present requested sections + reports absent, and capture keeps black valid & preserves last_snapshot.
    const filteredState = await host.call("godot_state", { session_id: sessionId, sections: ["systems", "audio"] });
    assert.equal(filteredState.ok, true);
    const stateData = filteredState.data as { sections: Record<string, unknown>; sections_available: string[]; sections_absent: string[] };
    assert.deepEqual(Object.keys(stateData.sections), ["systems"]);
    assert.equal(stateData.sections_absent.includes("audio"), true);
    assert.equal(stateData.sections_available.includes("motion"), true);

    const claimed = await host.call("godot_session", { action: "claim", session_id: sessionId, owner_label: "tester" });
    assert.equal(claimed.ok, true);
    const lease = String((claimed.data as { lease: string }).lease);

    const blackCap = await host.call("godot_capture", { session_id: sessionId, lease, expected_epoch: 1, targets: ["instrument_primary"] });
    assert.equal(blackCap.ok, true);
    const capManifest = (blackCap.data as { manifests: Record<string, unknown>[] }).manifests[0]!;
    assert.equal(capManifest.sha256, blackSha);
    assert.equal(capManifest.is_black, true);
    assert.equal(capManifest.nonblank, false);
    assert.equal(capManifest.max_channel, 0);

    const afterCapStatus = await host.call("godot_session", { action: "status", session_id: sessionId });
    const staleSnap = (afterCapStatus.data as { stale_snapshot?: { snapshot?: { sections?: { systems?: unknown } } } }).stale_snapshot;
    assert.ok(staleSnap?.snapshot?.sections?.systems, "capture must not overwrite last_snapshot sections");

    nextImageMode = "corrupt";
    const badCap = await host.call("godot_capture", { session_id: sessionId, lease, expected_epoch: 1, targets: ["instrument_primary"] });
    assert.equal(badCap.ok, false);
    assert.equal(badCap.error?.code, "CAPTURE_FAILED");

    // 6. release keeps inputs_need_clear=true when clear_inputs RPC fails on a live session, and status stays readable.
    rejectClearInputs = true;
    const rel = await host.call("godot_session", { action: "release", session_id: sessionId, lease });
    assert.equal(rel.ok, true);
    assert.equal((rel.data as { inputs_cleared?: boolean }).inputs_cleared, false);
    const persisted = JSON.parse(fs.readFileSync(path.join(artifactRoot, "state", "sessions", `${sessionId}.json`), "utf8")) as { inputs_need_clear?: boolean };
    assert.equal(persisted.inputs_need_clear, true);
    const postReleaseStatus = await host.call("godot_session", { action: "status", session_id: sessionId });
    assert.equal(postReleaseStatus.ok, true);

    // 7. L4: session pointing outside allowedRoots never hashes that directory on disk.
    fs.writeFileSync(path.join(outsideProj, "main.gd"), "extends Node\n");
    writeSession(artifactRoot, {
      session_id: "ses_outside_disk",
      project_id: outsideId,
      project_path: outsideProj,
      lifecycle: "stopped",
      pid: null,
    });
    const outStatus = await host.call("godot_session", { action: "status", session_id: "ses_outside_disk" });
    assert.equal(outStatus.ok, true);
    assert.equal((outStatus.data as { source_digest_unknown?: boolean }).source_digest_unknown, true);
    assert.equal((outStatus.data as { current_source_digest?: string | null }).current_source_digest, null);
    assert.ok((outStatus.data as { capabilities?: { registered_scenarios: string[] } }).capabilities);
    assert.deepEqual((outStatus.data as { capabilities: { registered_scenarios: string[] } }).capabilities.registered_scenarios, []);

    const activeCapStatus = await host.call("godot_session", { action: "status", session_id: sessionId });
    assert.equal(activeCapStatus.ok, true);
    assert.ok((activeCapStatus.data as { capabilities: { sections_available: string[] } }).capabilities.sections_available.includes("systems"));

    // 8. L6: session created on disk after startup appears immediately in session list.
    writeSession(artifactRoot, {
      session_id: "ses_cli_later",
      project_id: projectIdFor(projA),
      project_path: projA,
      lifecycle: "ready",
      pid: process.pid,
      process_start: processStartIdentity(process.pid),
    });
    const refreshedList = await host.call("godot_session", { action: "list" });
    assert.equal(refreshedList.ok, true);
    const listedIds = ((refreshedList.data as { sessions: { session_id: string }[] }).sessions).map((s) => s.session_id);
    assert.ok(listedIds.includes("ses_cli_later"));

    // 9. Point #2: godot_test validates suite allowlist & explicit xr_probe opt-in.
    assert.equal(parseToolInput("godot_test", { project_id: "p_1", suites: ["logic_test", "interaction_test"] }).ok, true);
    assert.equal(parseToolInput("godot_test", { project_id: "p_1", suites: ["Bad-Suite"] }).ok, false);
    const cockpitCopy = path.join(root, "cockpit-copy");
    fs.mkdirSync(cockpitCopy, { recursive: true });
    fs.writeFileSync(path.join(cockpitCopy, "project.godot"), 'config/name="Cockpit Test"\n');
    const prevAllowed2 = process.env.GODOT_MCP_ALLOWED_ROOTS;
    process.env.GODOT_MCP_ALLOWED_ROOTS = `${projA};${projB};${emptyDir};${cockpitCopy}`;
    const host2 = new Host(loadConfig({ killOnClose: false, runId: "run_hygiene_b" }));
    try {
      await host2.call("godot_projects", { roots: [cockpitCopy] });
      const cid = projectIdFor(cockpitCopy);
      const badSuite = await host2.call("godot_test", { project_id: cid, suites: ["acceptance"] });
      assert.equal(badSuite.ok, false);
      assert.equal(badSuite.error?.code, "INVALID_REQUEST");
      const xrDenied = await host2.call("godot_test", { project_id: cid, suites: ["xr_probe"] });
      assert.equal(xrDenied.ok, false);
      assert.equal(xrDenied.error?.code, "UNSUPPORTED_CAPABILITY");
    } finally {
      await host2.close();
      process.env.GODOT_MCP_ALLOWED_ROOTS = prevAllowed2;
      if (prevAllowed2 === undefined) delete process.env.GODOT_MCP_ALLOWED_ROOTS;
    }
  } finally {
    await host.close();
    await server.close();
    process.env.GODOT_MCP_ALLOWED_ROOTS = prevAllowed;
    if (prevAllowed === undefined) delete process.env.GODOT_MCP_ALLOWED_ROOTS;
    restoreEnv(prevArtifact, prevRun);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("cli parses new cockpit flags strictly, accepts bare booleans, and isolates artifacts", async () => {
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const distCli = path.join(packageRoot, "dist", "cli.js");
  const cliRoot = mkdtempReal("godot-mcp-cli-");
  const runCli = (args: string[]) => new Promise<{ code: number | null; stdout: string }>((resolve) => {
    const child = spawn(process.execPath, [distCli, ...args], {
      cwd: packageRoot,
      env: { ...process.env, GODOT_MCP_ARTIFACT_ROOT: cliRoot, GODOT_MCP_ALLOWED_ROOTS: cliRoot },
      windowsHide: true,
    });
    let stdout = "";
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
    child.on("close", (code) => resolve({ code, stdout }));
  });

  try {
    const wrongCmd = await runCli(["validate", "--project-id", "p_1", "--forward", "1"]);
    assert.equal(wrongCmd.code, 2);
    assert.ok(wrongCmd.stdout.includes("Unknown arguments"));

    const bareNum = await runCli(["intent", "--session-id", "ses_1", "--lease", "l", "--expected-epoch", "1", "--intent-id", "move", "--forward", "--strafe", "0", "--hold-ticks", "1"]);
    assert.equal(bareNum.code, 2);

    for (const badNum of ["0x10", "1e3", " 5 "]) {
      const bad = await runCli(["intent", "--session-id", "ses_1", "--lease", "l", "--expected-epoch", "1", "--intent-id", "move", "--forward", badNum, "--strafe", "0", "--hold-ticks", "1"]);
      assert.equal(bad.code, 2, `expected INVALID_REQUEST exit 2 for --forward=${JSON.stringify(badNum)}`);
    }

    const bareBoolList = await runCli(["session", "list", "--include-ended"]);
    assert.equal(bareBoolList.code, 0);
    assert.ok(bareBoolList.stdout.includes('"include_ended": true'));

    for (const args of [
      ["intent", "--session-id", "ses_missing", "--lease", "l", "--expected-epoch", "1", "--intent-id", "boost", "--active", "true", "--hold-ticks", "10"],
      ["intent", "--session-id", "ses_missing", "--lease", "l", "--expected-epoch", "1", "--intent-id", "set_tuning", "--name", "normal_speed_mps", "--value", "10"],
      ["intent", "--session-id", "ses_missing", "--lease", "l", "--expected-epoch", "1", "--intent-id", "head_sample", "--yaw", "0.1", "--pitch", "0", "--roll", "0", "--valid", "true"],
      ["intent", "--session-id", "ses_missing", "--lease", "l", "--expected-epoch", "1", "--intent-id", "cockpit_command", "--command", "pause"],
      ["intent", "--session-id", "ses_missing", "--lease", "l", "--expected-epoch", "1", "--intent-id", "thumbstick", "--side", "left", "--x", "0", "--y", "0", "--pose-valid", "true", "--click"],
    ]) {
      const res = await runCli(args);
      assert.equal(res.code, 1, `expected NOT_FOUND exit 1 for ${args.join(" ")}, got ${res.code}: ${res.stdout}`);
      assert.ok(res.stdout.includes("NOT_FOUND"));
    }

    const prevMax = process.env.GODOT_MCP_MAX_ARTIFACTS;
    const prevArt = process.env.GODOT_MCP_ARTIFACT_ROOT;
    try {
      process.env.GODOT_MCP_ARTIFACT_ROOT = cliRoot;
      process.env.GODOT_MCP_MAX_ARTIFACTS = "1.5";
      assert.throws(() => loadConfig(), /positive integer/);
    } finally {
      if (prevArt === undefined) delete process.env.GODOT_MCP_ARTIFACT_ROOT;
      else process.env.GODOT_MCP_ARTIFACT_ROOT = prevArt;
      if (prevMax === undefined) delete process.env.GODOT_MCP_MAX_ARTIFACTS;
      else process.env.GODOT_MCP_MAX_ARTIFACTS = prevMax;
    }
  } finally {
    fs.rmSync(cliRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("runEngine drains stdout, clears timeout on early exit, deduplicates CRLF logs, and keeps log tails", async () => {
  const root = mkdtempReal("godot-mcp-runengine-");
  try {
    const logPath = path.join(root, "engine.log");
    const run = await runEngine(process.execPath, [
      "-e",
      "const fs = require('fs'); process.stdout.write('ENV=' + (process.env.TEST_XR_OVERRIDE || '') + '\\n'); fs.writeFileSync(process.argv[1], 'LOG_TAIL_LINE\\n');",
      logPath,
    ], {
      timeoutMs: 5000,
      logPath,
      env: { ...process.env, TEST_XR_OVERRIDE: "ok_isolated" },
    });
    assert.equal(run.code, 0);
    assert.equal(run.timedOut, false);
    assert.equal(process.env.TEST_XR_OVERRIDE, undefined);
    assert.ok(run.stdout.includes("ENV=ok_isolated"));
    assert.ok(run.stdout.includes("LOG_TAIL_LINE"));

    // L1: parent exits before timeoutMs while a short-lived grandchild keeps stdout open past timeoutMs.
    const l1 = await runEngine(process.execPath, [
      "-e",
      "const { spawn } = require('child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 420)'], { stdio: ['ignore', 1, 'ignore'] }); setTimeout(() => { process.stdout.write('PARENT_DONE\\n'); process.exit(0); }, 60);",
    ], {
      timeoutMs: 220,
    });
    assert.equal(l1.code, 0);
    assert.equal(l1.timedOut, false);
    assert.ok(l1.stdout.includes("PARENT_DONE"));

    // L2: CRLF stdout matches LF log file without duplication.
    const crlfLog = path.join(root, "crlf.log");
    const crlfRun = await runEngine(process.execPath, [
      "-e",
      "const fs = require('fs'); process.stdout.write('ALPHA\\r\\nBETA\\r\\n'); fs.writeFileSync(process.argv[1], 'ALPHA\\nBETA\\n');",
      crlfLog,
    ], {
      timeoutMs: 5000,
      logPath: crlfLog,
    });
    assert.equal(crlfRun.stdout.match(/ALPHA/g)?.length, 1);

    // L2: logs over 2 MiB keep the tail rather than only the head.
    const bigLog = path.join(root, "big.log");
    fs.writeFileSync(bigLog, `HEAD_MARKER\n${"x".repeat(2_050_000)}\nTAIL_MARKER\n`);
    const bigRun = await runEngine(process.execPath, ["-e", "process.stdout.write('STDOUT_LINE\\n')"], {
      timeoutMs: 5000,
      logPath: bigLog,
    });
    assert.equal(bigRun.truncated, true);
    assert.equal(bigRun.stdout.includes("TAIL_MARKER"), true);
    assert.equal(bigRun.stdout.includes("HEAD_MARKER"), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("dead-process release allows status inspection and cleans inputs_need_clear", async () => {
  const root = mkdtempReal("godot-mcp-m1-");
  const prevArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const prevRun = process.env.GODOT_MCP_RUN_ID;
  const prevAllowed = process.env.GODOT_MCP_ALLOWED_ROOTS;
  process.env.GODOT_MCP_ARTIFACT_ROOT = root;
  process.env.GODOT_MCP_RUN_ID = "run_m1_test";
  process.env.GODOT_MCP_ALLOWED_ROOTS = root;

  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  assert.ok(child.pid);
  const childStart = processStartIdentity(child.pid);
  const sessionId = "ses_dead_release";
  writeSession(root, {
    session_id: sessionId,
    project_id: projectIdFor(root),
    project_path: root,
    lifecycle: "ready",
    pid: child.pid,
    process_start: childStart,
    lease: { token: "lease-dead", owner: "tester", expires_at: Date.now() + 60_000 },
    port: 1,
    instance_id: "inst_dead",
    last_snapshot: { tick: 7, sections: {} },
  });
  fs.mkdirSync(path.join(root, "private"), { recursive: true });
  fs.writeFileSync(path.join(root, "private", `${sessionId}.json`), JSON.stringify({ token: "dead-tok", port: 1 }));

  const host = new Host(loadConfig({ killOnClose: false, runId: "run_m1_test" }));
  try {
    child.kill();
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    const deadline = Date.now() + 2000;
    while (pidAlive(child.pid) && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 25));
    }
    const rel = await host.call("godot_session", { action: "release", session_id: sessionId, lease: "lease-dead" });
    assert.equal(rel.ok, true);
    assert.equal((rel.data as { inputs_cleared?: boolean }).inputs_cleared, false);
    const status = await host.call("godot_session", { action: "status", session_id: sessionId });
    assert.equal(status.ok, true);
    assert.equal((status.data as { lifecycle?: string }).lifecycle, "crashed");
    assert.equal((status.data as { pid_alive?: boolean }).pid_alive, false);
    assert.equal((status.data as { stale_snapshot?: { snapshot?: { tick?: number } } }).stale_snapshot?.snapshot?.tick, 7);
    const persisted = JSON.parse(fs.readFileSync(path.join(root, "state", "sessions", `${sessionId}.json`), "utf8")) as { inputs_need_clear?: boolean };
    assert.equal(persisted.inputs_need_clear, false);
    assert.equal(fs.existsSync(path.join(root, "private", `${sessionId}.json`)), false);
  } finally {
    await host.close();
    child.kill();
    process.env.GODOT_MCP_ALLOWED_ROOTS = prevAllowed;
    if (prevAllowed === undefined) delete process.env.GODOT_MCP_ALLOWED_ROOTS;
    restoreEnv(prevArtifact, prevRun);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("multi-target capture leaves no stranded artifacts when quota rejects the second target", async () => {
  const root = mkdtempReal("godot-mcp-m3-");
  const pngA = encodeSolidPng(4, 4, [10, 20, 30]);
  const pngB = encodeSolidPng(4, 4, [40, 50, 60]);
  const shaA = createHash("sha256").update(pngA).digest("hex");
  const shaB = createHash("sha256").update(pngB).digest("hex");
  const sessionId = "ses_m3_quota";
  const token = "m3-secret-token";
  const server = await frameServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const nl = buf.indexOf("\n");
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: string; method: string; params: Record<string, unknown> };
        const reply = (ok: boolean, result: Record<string, unknown> | null) => {
          socket.write(`${JSON.stringify({ v: 1, id: req.id, session_id: sessionId, instance_id: "inst_m3", ok, result, error: null })}\n`);
        };
        if (req.method === "handshake") {
          reply(true, { instance_id: "inst_m3", pid: process.pid, epoch: 1, tick: 1, paused: false, renderer: "Dummy" });
        } else if (req.method === "capture") {
          reply(true, {
            epoch: 1,
            tick: 1,
            renderer: "Dummy",
            images: [
              { id: "cap_a", target: "cockpit", role: "cockpit", camera_or_target_id: "cockpit", width: 4, height: 4, byte_length: pngA.length, sha256: shaA },
              { id: "cap_b", target: "instrument_primary", role: "instrument_subviewport", camera_or_target_id: "instrument_primary", width: 4, height: 4, byte_length: pngB.length, sha256: shaB },
            ],
          });
        } else if (req.method === "pull_artifact") {
          const payload = req.params.id === "cap_a" ? pngA : pngB;
          const sha = req.params.id === "cap_a" ? shaA : shaB;
          reply(true, { id: req.params.id, offset: 0, length: payload.length, total: payload.length, sha256: sha, data_b64: payload.toString("base64") });
        } else if (req.method === "clear_inputs" || req.method === "resume") {
          reply(true, { paused: false });
        }
      }
    });
  });

  const prevArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const prevRun = process.env.GODOT_MCP_RUN_ID;
  const prevAllowed = process.env.GODOT_MCP_ALLOWED_ROOTS;
  const prevQuota = process.env.GODOT_MCP_MAX_ARTIFACT_TOTAL_BYTES;
  process.env.GODOT_MCP_ARTIFACT_ROOT = root;
  process.env.GODOT_MCP_RUN_ID = "run_m3_quota";
  process.env.GODOT_MCP_ALLOWED_ROOTS = root;
  process.env.GODOT_MCP_MAX_ARTIFACT_TOTAL_BYTES = String(pngA.length + 10);

  writeSession(root, {
    session_id: sessionId,
    project_id: projectIdFor(root),
    project_path: root,
    mode: "rendered",
    lifecycle: "ready",
    pid: process.pid,
    process_start: processStartIdentity(process.pid),
    port: server.port,
    instance_id: "inst_m3",
    lease: { token: "lease-m3", owner: "tester", expires_at: Date.now() + 60_000 },
  });
  fs.mkdirSync(path.join(root, "private"), { recursive: true });
  fs.writeFileSync(path.join(root, "private", `${sessionId}.json`), JSON.stringify({ token, port: server.port }));

  const host = new Host(loadConfig({ killOnClose: false, runId: "run_m3_quota" }));
  try {
    const cap = await host.call("godot_capture", {
      session_id: sessionId,
      lease: "lease-m3",
      expected_epoch: 1,
      targets: ["cockpit", "instrument_primary"],
    });
    assert.equal(cap.ok, false);
    assert.equal(cap.error?.code, "ARTIFACT_QUOTA");
    assert.deepEqual(fs.readdirSync(path.join(host.config.runDir, "files")), []);
    const indexPath = path.join(host.config.runDir, "artifact-index.json");
    assert.equal(fs.existsSync(indexPath), false);
  } finally {
    await host.close();
    await server.close();
    process.env.GODOT_MCP_ALLOWED_ROOTS = prevAllowed;
    if (prevAllowed === undefined) delete process.env.GODOT_MCP_ALLOWED_ROOTS;
    process.env.GODOT_MCP_MAX_ARTIFACT_TOTAL_BYTES = prevQuota;
    if (prevQuota === undefined) delete process.env.GODOT_MCP_MAX_ARTIFACT_TOTAL_BYTES;
    restoreEnv(prevArtifact, prevRun);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("godot_sequence validates bounds, executes with partial trace on failure, and supports recording replay", async () => {
  assert.equal(parseToolInput("godot_sequence", {
    action: "run",
    session_id: "ses_1",
    lease: "l",
    expected_epoch: 1,
    steps: [
      { kind: "intent", intent_id: "boost", values: { active: true } },
    ],
  }).ok, false);
  assert.equal(parseToolInput("godot_sequence", {
    action: "run",
    session_id: "ses_1",
    lease: "l",
    expected_epoch: 1,
    steps: [
      { kind: "advance", ticks: 600 },
      { kind: "advance", ticks: 600 },
      { kind: "advance", ticks: 600 },
      { kind: "advance", ticks: 600 },
      { kind: "advance", ticks: 1 },
    ],
  }).ok, false);

  const root = mkdtempReal("godot-mcp-seq-");
  const sessionId = "ses_seq_mock";
  const token = "seq-token";
  let tick = 0;
  let epoch = 1;
  const server = await frameServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const nl = buf.indexOf("\n");
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: string; method: string; params: Record<string, unknown> };
        const reply = (ok: boolean, result: Record<string, unknown> | null, error: unknown = null) => {
          socket.write(`${JSON.stringify({ v: 1, id: req.id, session_id: sessionId, instance_id: "inst", ok, result, error })}\n`);
        };
        if (req.method === "handshake") {
          reply(true, { instance_id: "inst", pid: process.pid, epoch, tick, paused: false, renderer: "Dummy" });
        } else if (req.method === "reset") {
          epoch += 1;
          tick = 0;
          reply(true, { epoch, tick, state: { epoch, tick, sections: { systems: { phase: "cold" }, motion: { velocity_mps: { x: 0, y: 0, z: 0 } } } }, produced_events: [] });
        } else if (req.method === "enqueue_intent") {
          if (req.params.intent_id === "cockpit_command" && (req.params.values as { command?: string }).command === "exit") {
            reply(false, null, { code: "INVALID_INTENT", message: "blocked", retryable: false });
          } else {
            reply(true, { ok: true, epoch, tick, paused: false });
          }
        } else if (req.method === "advance") {
          tick += Number(req.params.ticks ?? 0);
          reply(true, { epoch, committed_tick: tick, produced_events: [{ type: "tick", tick }], state: { epoch, tick, sections: { systems: { phase: "free" }, motion: { position_m: { x: 0, y: 0, z: -tick / 10 } } } } });
        } else if (req.method === "snapshot") {
          reply(true, { epoch, tick, sections: { systems: { phase: "free" }, motion: { position_m: { x: 0, y: 0, z: -tick / 10 } } }, events: [] });
        } else if (req.method === "clear_inputs" || req.method === "resume") {
          reply(true, { paused: false });
        }
      }
    });
  });

  const prevArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const prevRun = process.env.GODOT_MCP_RUN_ID;
  const prevAllowed = process.env.GODOT_MCP_ALLOWED_ROOTS;
  process.env.GODOT_MCP_ARTIFACT_ROOT = root;
  process.env.GODOT_MCP_RUN_ID = "run_seq_test";
  process.env.GODOT_MCP_ALLOWED_ROOTS = root;
  writeSession(root, {
    session_id: sessionId,
    project_id: projectIdFor(root),
    project_path: root,
    lifecycle: "ready",
    controlled: true,
    pid: process.pid,
    process_start: processStartIdentity(process.pid),
    port: server.port,
    instance_id: "inst",
    epoch: 1,
    tick: 0,
    lease: { token: "lease-seq", owner: "tester", expires_at: Date.now() + 60_000 },
  });
  fs.mkdirSync(path.join(root, "private"), { recursive: true });
  fs.writeFileSync(path.join(root, "private", `${sessionId}.json`), JSON.stringify({ token, port: server.port }));
  fs.mkdirSync(path.join(root, "recordings"), { recursive: true });
  fs.writeFileSync(path.join(root, "recordings", "rec_unit.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [
      { kind: "intent", intent_id: "aux_power", values: { enabled: true } },
      { kind: "advance", ticks: 25 },
    ],
  }));

  const host = new Host(loadConfig({ killOnClose: false, runId: "run_seq_test" }));
  try {
    const partial = await host.call("godot_sequence", {
      action: "run",
      session_id: sessionId,
      lease: "lease-seq",
      expected_epoch: 1,
      sections: ["motion"],
      steps: [
        { kind: "advance", ticks: 20, sample_every: 10, label: "run_part" },
        { kind: "intent", intent_id: "cockpit_command", values: { command: "exit" } },
      ],
    });
    assert.equal(partial.ok, false);
    assert.equal(partial.error?.code, "INVALID_INTENT");
    const details = partial.error?.details as { failed_step_index: number; completed_steps: number; last_confirmed_tick: number; trace: unknown[] };
    assert.equal(details.failed_step_index, 1);
    assert.equal(details.completed_steps, 1);
    assert.equal(details.last_confirmed_tick, 20);
    assert.equal(details.trace.length, 2);

    const replayed = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease: "lease-seq",
      expected_epoch: 1,
      recording_id: "rec_unit",
      sample_every: 15,
      sections: ["systems", "motion"],
    });
    assert.equal(replayed.ok, true, JSON.stringify(replayed));
    const repData = replayed.data as { tick: number; epoch: number; trace_count: number };
    assert.equal(repData.epoch, 2);
    assert.equal(repData.tick, 25);
    assert.equal(repData.trace_count, 4);
  } finally {
    await host.close();
    await server.close();
    process.env.GODOT_MCP_ALLOWED_ROOTS = prevAllowed;
    if (prevAllowed === undefined) delete process.env.GODOT_MCP_ALLOWED_ROOTS;
    restoreEnv(prevArtifact, prevRun);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("observe-only session stays lease-free, rejects mutations, records markers/reports, and lists safe recordings", async () => {
  assert.equal(parseToolInput("godot_session", {
    action: "start",
    project_id: "p_1",
    validation_id: "v_1",
    scene_id: "cockpit_test",
    mode: "observe_vr",
    controlled: true,
  }).ok, false);
  assert.equal(parseToolInput("godot_session", {
    action: "start",
    project_id: "p_1",
    validation_id: "v_1",
    scene_id: "cockpit_test",
    mode: "observe_vr",
    controlled: false,
  }).ok, true);

  const root = mkdtempReal("godot-mcp-observe-");
  const sessionId = "ses_obs_test";
  const token = "secret-observe-token";
  const methodsSeen: string[] = [];
  const server = await frameServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const nl = buf.indexOf("\n");
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: string; method: string; params: Record<string, unknown> };
        methodsSeen.push(req.method);
        const reply = (ok: boolean, result: unknown, error: unknown = null) => {
          socket.write(`${JSON.stringify({ v: 1, id: req.id, session_id: sessionId, instance_id: "inst", ok, result, error })}\n`);
        };
        if (req.method === "handshake") {
          reply(true, {
            protocol: 1,
            instance_id: "inst",
            project_id: projectIdFor(root),
            session_id: sessionId,
            pid: process.pid,
            sim_ready: true,
            epoch: 1,
            tick: 12,
            paused: true,
            controlled: false,
            observe_only: true,
            renderer: "Dummy/gl_compatibility",
          });
        } else if (req.method === "clear_inputs" || req.method === "resume") {
          reply(false, null, { code: "OBSERVE_ONLY", message: "observe only", retryable: false });
        } else if (req.method === "snapshot") {
          reply(true, {
            epoch: 1,
            tick: 12,
            paused: false,
            sections: {
              systems: { phase: "powered" },
              interaction: { xr_presenting: true, session_focused: true, session_tracking_valid: true, head_tracking_confidence: "high", neutral_gate: "open", turn_mode: "stick", user_paused: false, recenter_count: 1, last_neutral_reason: "" },
              performance: { frames_sampled: 60, frame_time_ms_p50: 8.2, frame_time_ms_p95: 10.4, frame_time_ms_max: 11.0, frames_over_11_1ms: 0 },
              recording: { enabled: true, recording_id: sessionId, marker_count: 1 },
            },
            events: [
              { seq: 1, tick: 10, epoch: 1, type: "grip_acquired", side: "left" },
              { seq: 2, tick: 12, epoch: 1, type: "marker", label: "comfort_check", note: "steady" },
            ],
          });
        } else if (req.method === "record_marker") {
          reply(true, { event: { seq: 2, tick: 12, epoch: 1, type: "marker", label: req.params.label, note: req.params.note ?? "" }, epoch: 1, tick: 12 });
        } else if (req.method === "shutdown") {
          reply(true, { stopping: true });
        }
      }
    });
  });

  const prevArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const prevRun = process.env.GODOT_MCP_RUN_ID;
  const prevAllowed = process.env.GODOT_MCP_ALLOWED_ROOTS;
  process.env.GODOT_MCP_ARTIFACT_ROOT = root;
  process.env.GODOT_MCP_RUN_ID = "run_observe_test";
  process.env.GODOT_MCP_ALLOWED_ROOTS = root;
  writeSession(root, {
    session_id: sessionId,
    project_id: projectIdFor(root),
    project_path: root,
    lifecycle: "ready",
    mode: "headless",
    controlled: false,
    observe_only: true,
    pid: process.pid,
    process_start: processStartIdentity(process.pid),
    port: server.port,
    instance_id: "inst",
    epoch: 1,
    tick: 12,
    lease: null,
  });
  fs.mkdirSync(path.join(root, "private"), { recursive: true });
  fs.writeFileSync(path.join(root, "private", `${sessionId}.json`), JSON.stringify({ token, port: server.port }));

  const recDir = path.join(root, "recordings");
  fs.mkdirSync(recDir, { recursive: true });
  fs.writeFileSync(path.join(recDir, "rec_valid.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    recording_id: "rec_valid",
    mode: "vr",
    scenario_id: "cold_start_v1",
    total_ticks: 45,
    steps: [{ kind: "advance", ticks: 45 }],
    markers: [{ tick: 12, label: "start", note: "" }],
  }));
  fs.writeFileSync(path.join(recDir, "bad_json.json"), "{invalid");
  fs.writeFileSync(path.join(recDir, "not_recording.json"), JSON.stringify({ format: "other", steps: [] }));

  const host = new Host(loadConfig({ killOnClose: false, runId: "run_observe_test" }));
  try {
    const status = await host.call("godot_session", { action: "status", session_id: sessionId });
    assert.equal(status.ok, true);
    const statusData = status.data as { lease_held: boolean; capabilities: { observe_only: boolean } };
    assert.equal(statusData.lease_held, false);
    assert.equal(statusData.capabilities.observe_only, true);

    const claimed = await host.call("godot_session", { action: "claim", session_id: sessionId, owner_label: "x" });
    assert.equal(claimed.ok, false);
    assert.equal(claimed.error?.code, "OBSERVE_ONLY");

    const moved = await host.call("godot_intent", { session_id: sessionId, lease: "x", expected_epoch: 1, intent_id: "aux_power", values: { enabled: true } });
    assert.equal(moved.ok, false);
    assert.equal(moved.error?.code, "OBSERVE_ONLY");

    const scen = await host.call("godot_scenario", { action: "resume", session_id: sessionId, lease: "x", expected_epoch: 1 });
    assert.equal(scen.ok, false);
    assert.equal(scen.error?.code, "OBSERVE_ONLY");

    const seq = await host.call("godot_sequence", { action: "run", session_id: sessionId, lease: "x", expected_epoch: 1, steps: [{ kind: "sample" }] });
    assert.equal(seq.ok, false);
    assert.equal(seq.error?.code, "OBSERVE_ONLY");

    const marked = await host.call("godot_session", { action: "marker", session_id: sessionId, label: "comfort_check", note: "steady" });
    assert.equal(marked.ok, true, JSON.stringify(marked));

    const rep = await host.call("godot_session", { action: "report", session_id: sessionId });
    assert.equal(rep.ok, true, JSON.stringify(rep));
    const repData = rep.data as { report_artifact_id: string; markers: unknown[]; performance: { frame_time_ms_p95: number } };
    assert.ok(repData.report_artifact_id.startsWith("art_"));
    assert.equal(repData.markers.length, 1);
    assert.equal(repData.performance.frame_time_ms_p95, 10.4);

    await host.debugDisconnect(sessionId);
    const afterReconnect = await host.call("godot_state", { session_id: sessionId, sections: ["performance", "recording"] });
    assert.equal(afterReconnect.ok, true);
    assert.equal(methodsSeen.includes("clear_inputs"), false);
    assert.equal(methodsSeen.includes("resume"), false);
    assert.equal(parseToolInput("godot_session", { action: "stop", session_id: sessionId }).ok, true);
    const stopWithLease = await host.call("godot_session", { action: "stop", session_id: sessionId, lease: "unexpected" });
    assert.equal(stopWithLease.ok, false);
    assert.equal(stopWithLease.error?.code, "OBSERVE_ONLY");

    const recs = await host.call("godot_session", { action: "recordings" });
    assert.equal(recs.ok, true, JSON.stringify(recs));
    const recList = (recs.data as { recordings: { recording_id: string; marker_count: number }[] }).recordings;
    assert.equal(recList.length, 1);
    assert.equal(recList[0]?.recording_id, "rec_valid");
    assert.equal(recList[0]?.marker_count, 1);
  } finally {
    await host.close();
    await server.close();
    process.env.GODOT_MCP_ALLOWED_ROOTS = prevAllowed;
    if (prevAllowed === undefined) delete process.env.GODOT_MCP_ALLOWED_ROOTS;
    restoreEnv(prevArtifact, prevRun);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Point #5: comparePngs, godot_artifact diff and as_image caps, and godot_session prune protection", async () => {
  const red = encodeSolidPng(4, 4, [200, 10, 10]);
  const green = encodeSolidPng(4, 4, [10, 200, 10]);
  const wide = encodeSolidPng(6, 4, [10, 200, 10]);
  const sameDiff = comparePngs(red, red, 24);
  assert.equal(sameDiff.same_dimensions, true);
  assert.equal(sameDiff.differing_pixel_fraction, 0);
  assert.equal(sameDiff.mean_channel_delta, 0);
  assert.equal(sameDiff.max_channel_delta, 0);
  const rgbDiff = comparePngs(red, green, 24);
  assert.equal(rgbDiff.same_dimensions, true);
  assert.equal(rgbDiff.differing_pixel_fraction, 1);
  assert.equal(rgbDiff.max_channel_delta, 190);
  const sizeDiff = comparePngs(red, wide, 24);
  assert.equal(sizeDiff.same_dimensions, false);
  assert.equal(sizeDiff.differing_pixel_fraction, 1);

  assert.equal(parseToolInput("godot_artifact", { artifact_id: "art_1", as_image: true, offset: 0 }).ok, false);
  assert.equal(parseToolInput("godot_artifact", { artifact_id: "art_1", as_image: true, compare_artifact_id: "art_2" }).ok, false);
  assert.equal(parseToolInput("godot_artifact", { artifact_id: "art_1", compare_artifact_id: "art_2", length: 16 }).ok, false);
  assert.equal(parseToolInput("godot_artifact", { artifact_id: "art_1", channel_threshold: 24 }).ok, false);
  assert.equal(parseToolInput("godot_artifact", { artifact_id: "art_1", as_image: true }).ok, true);
  assert.equal(parseToolInput("godot_artifact", { artifact_id: "art_1", compare_artifact_id: "art_2", channel_threshold: 12 }).ok, true);

  const root = mkdtempReal("godot-mcp-prune-");
  const prevArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const prevRun = process.env.GODOT_MCP_RUN_ID;
  const prevAllowed = process.env.GODOT_MCP_ALLOWED_ROOTS;
  process.env.GODOT_MCP_ARTIFACT_ROOT = root;
  process.env.GODOT_MCP_RUN_ID = "run_prune_curr";
  process.env.GODOT_MCP_ALLOWED_ROOTS = root;
  const cfg = loadConfig({ killOnClose: false, runId: "run_prune_curr" });
  const store = new ArtifactStore(cfg.runDir, cfg.runId, cfg.maxArtifactBytes);
  const a1 = store.put("capture", red, "image/png", { target: "instrument_primary" });
  const a2 = store.put("capture", green, "image/png", { target: "instrument_primary" });
  const txt = store.put("validation-log", Buffer.from("log", "utf8"), "text/plain", {});
  const bigPng = store.put("capture", Buffer.concat([red, Buffer.alloc(4_000_000)]), "image/png", { target: "cockpit" });

  // Prepare runs and sessions for prune protection verification.
  const oldDate = new Date(Date.now() - 10 * 24 * 3600_000);
  const runsRoot = path.join(root, "runs");
  const runOld = path.join(runsRoot, "run_prune_old");
  const runActive = path.join(runsRoot, "run_prune_active");
  const runRecent = path.join(runsRoot, "run_prune_recent");
  for (const dir of [runOld, runActive, runRecent]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "marker.txt"), "x");
  }
  fs.utimesSync(path.join(runOld, "marker.txt"), oldDate, oldDate);
  fs.utimesSync(path.join(runActive, "marker.txt"), oldDate, oldDate);
  fs.utimesSync(runOld, oldDate, oldDate);
  fs.utimesSync(runActive, oldDate, oldDate);

  writeSession(root, {
    session_id: "ses_active",
    launched_by_run_id: "run_prune_active",
    lifecycle: "ready",
    pid: process.pid,
    process_start: processStartIdentity(process.pid),
  });
  writeSession(root, {
    session_id: "ses_ended_old",
    launched_by_run_id: "run_prune_old",
    lifecycle: "stopped",
    pid: null,
  });
  writeSession(root, {
    session_id: "ses_ended_new",
    launched_by_run_id: "run_prune_recent",
    lifecycle: "stopped",
    pid: null,
  });
  fs.utimesSync(path.join(root, "state", "sessions", "ses_active.json"), oldDate, oldDate);
  fs.utimesSync(path.join(root, "state", "sessions", "ses_ended_old.json"), oldDate, oldDate);
  fs.mkdirSync(path.join(root, "private"), { recursive: true });
  fs.writeFileSync(path.join(root, "private", "ses_ended_old.json"), JSON.stringify({ token: "old", port: 1 }));
  fs.mkdirSync(path.join(root, "recordings"), { recursive: true });
  const recKeep = path.join(root, "recordings", "rec_keep.json");
  fs.writeFileSync(recKeep, JSON.stringify({ format: "godot-mcp-recording-v1", steps: [] }));
  fs.utimesSync(recKeep, oldDate, oldDate);

  const host = new Host(cfg);
  try {
    const diffRes = await host.call("godot_artifact", {
      artifact_id: a1.artifact_id,
      compare_artifact_id: a2.artifact_id,
      channel_threshold: 24,
    });
    assert.equal(diffRes.ok, true, JSON.stringify(diffRes));
    assert.equal((diffRes.data as { differing_pixel_fraction: number }).differing_pixel_fraction, 1);

    const imgOk = await host.call("godot_artifact", { artifact_id: a1.artifact_id, as_image: true });
    assert.equal(imgOk.ok, true, JSON.stringify(imgOk));
    assert.ok(getMcpImage(imgOk)?.mime_type === "image/png");
    const allowedKeys = new Set(Object.keys((RESULT_SCHEMA as { properties: Record<string, unknown> }).properties));
    for (const k of Object.keys(imgOk)) {
      assert.ok(allowedKeys.has(k), `Unexpected root key on ToolResult: ${k}`);
    }

    const nonPng = await host.call("godot_artifact", { artifact_id: txt.artifact_id, as_image: true });
    assert.equal(nonPng.ok, false);
    assert.equal(nonPng.error?.code, "UNSUPPORTED_CAPABILITY");

    const tooBig = await host.call("godot_artifact", { artifact_id: bigPng.artifact_id, as_image: true });
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.error?.code, "ARTIFACT_TOO_LARGE");

    const dry = await host.call("godot_session", { action: "prune", max_age_hours: 24, keep_last_runs: 1, dry_run: true });
    assert.equal(dry.ok, true, JSON.stringify(dry));
    const dryData = dry.data as { pruned_runs: { run_id: string }[]; pruned_sessions: { session_id: string }[] };
    assert.deepEqual(dryData.pruned_runs.map((r) => r.run_id), ["run_prune_old"]);
    assert.deepEqual(dryData.pruned_sessions.map((s) => s.session_id), ["ses_ended_old"]);
    assert.equal(fs.existsSync(runOld), true);

    const pruned = await host.call("godot_session", { action: "prune", max_age_hours: 24, keep_last_runs: 1, dry_run: false });
    assert.equal(pruned.ok, true, JSON.stringify(pruned));
    assert.equal(fs.existsSync(runOld), false);
    assert.equal(fs.existsSync(path.join(root, "state", "sessions", "ses_ended_old.json")), false);
    assert.equal(fs.existsSync(path.join(root, "private", "ses_ended_old.json")), false);
    assert.equal(fs.existsSync(cfg.runDir), true);
    assert.equal(fs.existsSync(runActive), true);
    assert.equal(fs.existsSync(runRecent), true);
    assert.equal(fs.existsSync(path.join(root, "state", "sessions", "ses_active.json")), true);
    assert.equal(fs.existsSync(path.join(root, "state", "sessions", "ses_ended_new.json")), true);
    assert.equal(fs.existsSync(recKeep), true);
  } finally {
    await host.close();
    process.env.GODOT_MCP_ALLOWED_ROOTS = prevAllowed;
    if (prevAllowed === undefined) delete process.env.GODOT_MCP_ALLOWED_ROOTS;
    restoreEnv(prevArtifact, prevRun);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("prune honors live host run locks and refuses private directory junctions", async () => {
  const root = mkdtempReal("godot-mcp-prune-sec-");
  const outside = mkdtempReal("godot-mcp-outside-");
  const prevArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const prevRun = process.env.GODOT_MCP_RUN_ID;
  const prevAllowed = process.env.GODOT_MCP_ALLOWED_ROOTS;
  process.env.GODOT_MCP_ARTIFACT_ROOT = root;
  process.env.GODOT_MCP_RUN_ID = "run_prune_host";
  process.env.GODOT_MCP_ALLOWED_ROOTS = root;

  const oldDate = new Date(Date.now() - 10 * 86_400_000);
  const lockedRun = path.join(root, "runs", "run_locked_other");
  const prunableRun = path.join(root, "runs", "run_prunable");
  fs.mkdirSync(path.join(lockedRun, "artifacts"), { recursive: true });
  fs.mkdirSync(path.join(prunableRun, "artifacts"), { recursive: true });
  const lockedFile = path.join(lockedRun, "artifacts", "x.txt");
  const prunableFile = path.join(prunableRun, "artifacts", "y.txt");
  fs.writeFileSync(lockedFile, "locked");
  fs.writeFileSync(prunableFile, "old");
  for (const target of [lockedFile, path.join(lockedRun, "artifacts"), lockedRun, prunableFile, path.join(prunableRun, "artifacts"), prunableRun]) {
    fs.utimesSync(target, oldDate, oldDate);
  }

  const foreignLock = await acquireLock(path.join(root, "locks", "run-run_locked_other.lock"), { other: "busy", waitMs: 500 }, { hostId: "other_host" });
  const outsideKeep = path.join(outside, "ses_ended_old.json");
  fs.writeFileSync(outsideKeep, JSON.stringify({ token: "keep", port: 1 }));

  const host = new Host(loadConfig({ killOnClose: false, runId: "run_prune_host" }));
  fs.mkdirSync(path.join(root, "runs", "run_prune_host"), { recursive: true });
  const privateDir = path.join(root, "private");
  try {
    const firstPrune = await host.call("godot_session", { action: "prune", max_age_hours: 24, keep_last_runs: 1, dry_run: false });
    assert.equal(firstPrune.ok, true, JSON.stringify(firstPrune));
    assert.equal(fs.existsSync(prunableRun), false);
    assert.equal(fs.existsSync(lockedRun), true);

    writeSession(root, {
      session_id: "ses_ended_old",
      launched_by_run_id: "run_prune_host",
      lifecycle: "stopped",
      pid: null,
    });
    fs.utimesSync(path.join(root, "state", "sessions", "ses_ended_old.json"), oldDate, oldDate);
    fs.rmSync(privateDir, { recursive: true, force: true });
    fs.symlinkSync(outside, privateDir, process.platform === "win32" ? "junction" : "dir");

    const juncRes = await host.call("godot_session", { action: "prune", max_age_hours: 24, keep_last_runs: 1, dry_run: false });
    assert.equal(juncRes.ok, false);
    assert.equal(juncRes.error?.code, "ARTIFACT_FORBIDDEN");
    assert.equal(fs.existsSync(outsideKeep), true);

    const sessionsDir = path.join(root, "state", "sessions");
    const outsideLinkedSes = path.join(outside, "ses_linked_escape.json");
    fs.writeFileSync(outsideLinkedSes, JSON.stringify({
      session_id: "ses_linked_escape",
      project_id: "p_unit",
      project_path: root,
      lifecycle: "ready",
      pid: process.pid,
    }));
    fs.rmSync(sessionsDir, { recursive: true, force: true });
    fs.symlinkSync(outside, sessionsDir, process.platform === "win32" ? "junction" : "dir");
    const linkedStatus = await host.call("godot_session", { action: "status", session_id: "ses_linked_escape" });
    assert.equal(linkedStatus.ok, false);
    assert.equal(linkedStatus.error?.code, "ARTIFACT_FORBIDDEN");
  } finally {
    try {
      if (fs.lstatSync(path.join(root, "state", "sessions")).isSymbolicLink()) {
        try { fs.unlinkSync(path.join(root, "state", "sessions")); } catch { fs.rmdirSync(path.join(root, "state", "sessions")); }
      }
    } catch { /* ignore */ }
    try {
      if (fs.lstatSync(privateDir).isSymbolicLink()) {
        try { fs.unlinkSync(privateDir); } catch { fs.rmdirSync(privateDir); }
      }
    } catch { /* ignore */ }
    await foreignLock.release();
    await host.close();
    if (prevAllowed === undefined) delete process.env.GODOT_MCP_ALLOWED_ROOTS;
    else process.env.GODOT_MCP_ALLOWED_ROOTS = prevAllowed;
    restoreEnv(prevArtifact, prevRun);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("sequence enforces lease inside advance loop and refuses auto-renew on already expired lease", async () => {
  const root = mkdtempReal("godot-mcp-seq-lease-");
  const prevArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const prevRun = process.env.GODOT_MCP_RUN_ID;
  const prevAllowed = process.env.GODOT_MCP_ALLOWED_ROOTS;
  process.env.GODOT_MCP_ARTIFACT_ROOT = root;
  process.env.GODOT_MCP_RUN_ID = "run_seq_lease";
  process.env.GODOT_MCP_ALLOWED_ROOTS = root;

  const sessionId = "ses_seq_lease";
  const token = "seq-lease-tok";
  let advanceCalls = 0;
  let tick = 0;
  let handshakeDelayMs = 0;
  let activeSocket: net.Socket | null = null;
  const server = await frameServer((socket) => {
    activeSocket = socket;
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const nl = buf.indexOf("\n");
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: string; method: string; params?: { token?: string; ticks?: number } };
        if (req.method === "handshake") {
          const reply = `${envelope(req.id, { authenticated: req.params?.token === token, instance_id: "inst", pid: process.pid, epoch: 1, tick, paused: false, renderer: "Dummy" }, sessionId)}\n`;
          if (handshakeDelayMs > 0) {
            setTimeout(() => {
              if (!socket.destroyed) socket.write(reply);
            }, handshakeDelayMs);
          } else {
            socket.write(reply);
          }
        } else if (req.method === "advance") {
          advanceCalls += 1;
          tick += Number(req.params?.ticks ?? 0);
          setTimeout(() => {
            if (!socket.destroyed) {
              socket.write(`${envelope(req.id, { epoch: 1, tick, paused: false, state: { epoch: 1, tick, next_event_seq: 1, sections: { systems: {} } } }, sessionId)}\n`);
            }
          }, 90);
        } else {
          socket.write(`${envelope(req.id, { epoch: 1, tick, paused: false, events: [], sections: { systems: {} } }, sessionId)}\n`);
        }
      }
    });
  });

  writeSession(root, {
    session_id: sessionId,
    project_id: projectIdFor(root),
    project_path: root,
    lifecycle: "ready",
    pid: process.pid,
    process_start: processStartIdentity(process.pid),
    port: server.port,
    instance_id: "inst",
    epoch: 1,
    tick: 0,
  });
  fs.mkdirSync(path.join(root, "private"), { recursive: true });
  fs.writeFileSync(path.join(root, "private", `${sessionId}.json`), JSON.stringify({ token, port: server.port }));

  const host = new Host(loadConfig({ killOnClose: false, runId: "run_seq_lease" }));
  try {
    host.leaseTtlMs = 160;
    const claimed1 = await host.call("godot_session", { action: "claim", session_id: sessionId, owner_label: "t" });
    assert.equal(claimed1.ok, true);
    const lease1 = String((claimed1.data as { lease: string }).lease);

    const midExpire = await host.call("godot_sequence", {
      action: "run",
      session_id: sessionId,
      lease: lease1,
      expected_epoch: 1,
      auto_renew_lease: false,
      steps: [{ kind: "advance", ticks: 9, sample_every: 3 }],
    });
    assert.equal(midExpire.ok, false);
    assert.equal(midExpire.error?.code, "LEASE_EXPIRED");
    assert.equal(advanceCalls, 2);

    host.leaseTtlMs = 60;
    const claimed2 = await host.call("godot_session", { action: "claim", session_id: sessionId, owner_label: "t" });
    assert.equal(claimed2.ok, true);
    const lease2 = String((claimed2.data as { lease: string }).lease);
    await new Promise((r) => setTimeout(r, 110));
    advanceCalls = 0;
    const alreadyExpired = await host.call("godot_sequence", {
      action: "run",
      session_id: sessionId,
      lease: lease2,
      expected_epoch: 1,
      auto_renew_lease: true,
      steps: [{ kind: "advance", ticks: 3 }],
    });
    assert.equal(alreadyExpired.ok, false);
    assert.equal(alreadyExpired.error?.code, "LEASE_EXPIRED");
    assert.equal(advanceCalls, 0);

    host.leaseTtlMs = 150;
    const claimed3 = await host.call("godot_session", { action: "claim", session_id: sessionId, owner_label: "t" });
    assert.equal(claimed3.ok, true);
    const lease3 = String((claimed3.data as { lease: string }).lease);
    const primed = await host.call("godot_sequence", {
      action: "run",
      session_id: sessionId,
      lease: lease3,
      expected_epoch: 1,
      auto_renew_lease: true,
      steps: [{ kind: "sample" }],
    });
    assert.equal(primed.ok, true, JSON.stringify(primed));
    const sockToClose = activeSocket as net.Socket | null;
    assert.ok(sockToClose);
    await new Promise<void>((resolve) => {
      sockToClose.once("close", () => resolve());
      sockToClose.destroy();
    });
    await new Promise((r) => setTimeout(r, 15));
    handshakeDelayMs = 190;
    advanceCalls = 0;
    const reconnectExpired = await host.call("godot_sequence", {
      action: "run",
      session_id: sessionId,
      lease: lease3,
      expected_epoch: 1,
      auto_renew_lease: true,
      steps: [{ kind: "advance", ticks: 3 }],
    });
    handshakeDelayMs = 0;
    assert.equal(reconnectExpired.ok, false);
    assert.equal(reconnectExpired.error?.code, "LEASE_EXPIRED");
    assert.equal(advanceCalls, 0);
  } finally {
    await host.close();
    await server.close();
    if (prevAllowed === undefined) delete process.env.GODOT_MCP_ALLOWED_ROOTS;
    else process.env.GODOT_MCP_ALLOWED_ROOTS = prevAllowed;
    restoreEnv(prevArtifact, prevRun);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("sequence replay validates steps before RPC, supports start_step continuation, and preserves replay_end", async () => {
  const root = mkdtempReal("godot-mcp-replay-meta-");
  const prevArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const prevRun = process.env.GODOT_MCP_RUN_ID;
  const prevAllowed = process.env.GODOT_MCP_ALLOWED_ROOTS;
  process.env.GODOT_MCP_ARTIFACT_ROOT = root;
  process.env.GODOT_MCP_RUN_ID = "run_replay_meta";
  process.env.GODOT_MCP_ALLOWED_ROOTS = root;

  const sessionId = "ses_replay_meta";
  const token = "replay-meta-tok";
  let epoch = 1;
  let tick = 0;
  const rpcOps: string[] = [];
  const server = await frameServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const nl = buf.indexOf("\n");
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: string; method: string; params?: { token?: string; ticks?: number } };
        if (req.method === "handshake") {
          socket.write(`${envelope(req.id, { authenticated: req.params?.token === token, instance_id: "inst", pid: process.pid, epoch, tick, paused: false, renderer: "Dummy" }, sessionId)}\n`);
          continue;
        }
        rpcOps.push(req.method);
        if (req.method === "reset") {
          epoch += 1;
          tick = 0;
          socket.write(`${envelope(req.id, {
            epoch,
            tick,
            marker: 1,
            state: { epoch, tick, next_event_seq: 2, sections: { systems: {} } },
            produced_events: [{ seq: 1, type: "reset" }],
          }, sessionId)}\n`);
        } else if (req.method === "advance") {
          tick += Number(req.params?.ticks ?? 0);
          socket.write(`${envelope(req.id, {
            epoch,
            tick,
            paused: false,
            state: { epoch, tick, next_event_seq: 2, sections: { systems: {} } },
            produced_events: [],
          }, sessionId)}\n`);
        } else if (req.method === "snapshot") {
          socket.write(`${envelope(req.id, { epoch, tick, next_event_seq: 2, events: [], sections: { systems: {} } }, sessionId)}\n`);
        } else {
          socket.write(`${envelope(req.id, { epoch, tick, paused: false, queued: true }, sessionId)}\n`);
        }
      }
    });
  });

  writeSession(root, {
    session_id: sessionId,
    project_id: projectIdFor(root),
    project_path: root,
    lifecycle: "ready",
    pid: process.pid,
    process_start: processStartIdentity(process.pid),
    port: server.port,
    instance_id: "inst",
    epoch: 1,
    tick: 0,
  });
  fs.mkdirSync(path.join(root, "private"), { recursive: true });
  fs.writeFileSync(path.join(root, "private", `${sessionId}.json`), JSON.stringify({ token, port: server.port }));
  const recDir = path.join(root, "recordings");
  fs.mkdirSync(recDir, { recursive: true });
  fs.writeFileSync(path.join(recDir, "rec_bad_frac.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [{ kind: "advance", ticks: 1.5 }],
  }));
  fs.writeFileSync(path.join(recDir, "rec_continue.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [
      { kind: "advance", ticks: 60 },
      { kind: "intent", intent_id: "aux_power", values: { enabled: true } },
      { kind: "advance", ticks: 60 },
    ],
  }));
  fs.writeFileSync(path.join(recDir, "rec_long_trace.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [
      { kind: "advance", ticks: 245 },
      { kind: "marker", label: "replay_end" },
      { kind: "advance", ticks: 15 },
    ],
  }));

  const host = new Host(loadConfig({ killOnClose: false, runId: "run_replay_meta" }));
  try {
    const claimed = await host.call("godot_session", { action: "claim", session_id: sessionId, owner_label: "t" });
    assert.equal(claimed.ok, true);
    const lease = String((claimed.data as { lease: string }).lease);

    rpcOps.length = 0;
    const bad = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: 1,
      recording_id: "rec_bad_frac",
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.error?.code, "INVALID_REQUEST");
    assert.equal(rpcOps.length, 0);

    rpcOps.length = 0;
    const part1 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: 1,
      recording_id: "rec_continue",
      start_step: 0,
      max_ticks: 60,
    });
    assert.equal(part1.ok, true, JSON.stringify(part1));
    const d1 = part1.data as { partial: boolean; complete: boolean; next_start_step: number | null; epoch: number };
    assert.equal(d1.partial, true);
    assert.equal(d1.complete, false);
    assert.equal(d1.next_start_step, 2);
    assert.equal(rpcOps.filter((op) => op === "reset").length, 1);
    assert.equal(rpcOps.filter((op) => op === "enqueue_intent").length, 1);

    rpcOps.length = 0;
    const part2 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: d1.epoch,
      recording_id: "rec_continue",
      start_step: d1.next_start_step,
      max_ticks: 60,
    });
    assert.equal(part2.ok, true, JSON.stringify(part2));
    const d2 = part2.data as { partial: boolean; complete: boolean; next_start_step: number | null; epoch: number };
    assert.equal(d2.partial, false);
    assert.equal(d2.complete, true);
    assert.equal(d2.next_start_step, null);
    assert.equal(rpcOps.filter((op) => op === "reset").length, 0);

    const longRes = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: d2.epoch,
      recording_id: "rec_long_trace",
      sample_every: 1,
      max_ticks: 300,
    });
    assert.equal(longRes.ok, true, JSON.stringify(longRes));
    const ld = longRes.data as { trace_truncated: boolean; trace: { label?: string }[] };
    assert.equal(ld.trace_truncated, true);
    assert.equal(ld.trace.length, 240);
    assert.equal(ld.trace[239]?.label, "replay_end");
    assert.equal((ld.trace[239] as { tick?: number } | undefined)?.tick, 260);
  } finally {
    await host.close();
    await server.close();
    if (prevAllowed === undefined) delete process.env.GODOT_MCP_ALLOWED_ROOTS;
    else process.env.GODOT_MCP_ALLOWED_ROOTS = prevAllowed;
    restoreEnv(prevArtifact, prevRun);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("observe_only rendered capture works without lease and allow_shutdown honors observe_only", async () => {
  assert.equal(parseToolInput("godot_session", {
    action: "start",
    project_id: "p1",
    validation_id: "v1",
    scene_id: "cockpit_test",
    mode: "observe_vr",
    controlled: false,
    allow_shutdown: false,
  }).ok, true);
  assert.equal(parseToolInput("godot_session", {
    action: "start",
    project_id: "p1",
    validation_id: "v1",
    scene_id: "cockpit_test",
    mode: "rendered",
    controlled: false,
    observe_only: true,
    allow_shutdown: false,
  }).ok, true);
  assert.equal(parseToolInput("godot_session", {
    action: "start",
    project_id: "p1",
    validation_id: "v1",
    scene_id: "cockpit_test",
    mode: "headless",
    controlled: false,
    allow_shutdown: false,
  }).ok, false);

  const root = mkdtempReal("godot-mcp-obs-cap-");
  const prevArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const prevRun = process.env.GODOT_MCP_RUN_ID;
  const prevAllowed = process.env.GODOT_MCP_ALLOWED_ROOTS;
  process.env.GODOT_MCP_ARTIFACT_ROOT = root;
  process.env.GODOT_MCP_RUN_ID = "run_obs_cap";
  process.env.GODOT_MCP_ALLOWED_ROOTS = root;

  const dummyChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  assert.ok(dummyChild.pid);
  const childStart = processStartIdentity(dummyChild.pid);
  const png = encodeSolidPng(4, 4, [12, 34, 56]);
  const sha = createHash("sha256").update(png).digest("hex");
  const sessionId = "ses_obs_cap";
  const token = "obs-cap-tok";
  const server = await frameServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const nl = buf.indexOf("\n");
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: string; method: string; params?: { token?: string; offset?: number; length?: number } };
        if (req.method === "handshake") {
          socket.write(`${envelope(req.id, { authenticated: req.params?.token === token, instance_id: "inst", pid: dummyChild.pid, epoch: 1, tick: 12, paused: false, renderer: "gl_compatibility" }, sessionId)}\n`);
        } else if (req.method === "capture") {
          socket.write(`${envelope(req.id, {
            epoch: 1,
            tick: 12,
            renderer: "gl_compatibility",
            images: [{ id: "img1", target: "cockpit", role: "cockpit", camera_or_target_id: "c1", width: 4, height: 4, byte_length: png.length, sha256: sha }],
          }, sessionId)}\n`);
        } else if (req.method === "pull_artifact") {
          const offset = Number(req.params?.offset ?? 0);
          const length = Number(req.params?.length ?? png.length);
          socket.write(`${envelope(req.id, { data_b64: png.subarray(offset, offset + length).toString("base64") }, sessionId)}\n`);
        } else if (req.method === "shutdown") {
          socket.write(`${envelope(req.id, { epoch: 1, tick: 12 }, sessionId)}\n`);
          dummyChild.kill();
        } else {
          socket.write(`${envelope(req.id, { epoch: 1, tick: 12 }, sessionId)}\n`);
        }
      }
    });
  });

  writeSession(root, {
    session_id: sessionId,
    project_id: projectIdFor(root),
    project_path: root,
    scene_id: "cockpit_test",
    mode: "rendered",
    controlled: false,
    observe_only: true,
    lifecycle: "ready",
    pid: dummyChild.pid,
    process_start: childStart,
    port: server.port,
    instance_id: "inst",
    epoch: 1,
    tick: 12,
  });
  fs.mkdirSync(path.join(root, "private"), { recursive: true });
  fs.writeFileSync(path.join(root, "private", `${sessionId}.json`), JSON.stringify({ token, port: server.port }));

  const host = new Host(loadConfig({ killOnClose: false, runId: "run_obs_cap" }));
  try {
    const withLease = await host.call("godot_capture", {
      session_id: sessionId,
      lease: "unexpected",
      expected_epoch: 1,
      targets: ["cockpit"],
    });
    assert.equal(withLease.ok, false);
    assert.equal(withLease.error?.code, "OBSERVE_ONLY");

    const leaseFree = await host.call("godot_capture", {
      session_id: sessionId,
      expected_epoch: 1,
      targets: ["cockpit"],
    });
    assert.equal(leaseFree.ok, true, JSON.stringify(leaseFree));
    assert.equal((leaseFree.data as { manifests: unknown[] }).manifests.length, 1);

    const stopped = await host.call("godot_session", { action: "stop", session_id: sessionId });
    assert.equal(stopped.ok, true);

    const dummyChild2 = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    assert.ok(dummyChild2.pid);
    const child2Start = processStartIdentity(dummyChild2.pid);
    let shutdownRpcCount = 0;
    let lastServer2Socket: net.Socket | null = null;
    const server2 = await frameServer((socket) => {
      lastServer2Socket = socket;
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        while (buf.includes("\n")) {
          const nl = buf.indexOf("\n");
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id: string; method: string; session_id?: string; params?: { token?: string } };
          const sid = req.session_id ?? "ses_obs_no_stop";
          if (req.method === "handshake") {
            socket.write(`${envelope(req.id, { authenticated: req.params?.token === token, instance_id: "inst", pid: dummyChild2.pid, epoch: 1, tick: 3, paused: false, renderer: "gl_compatibility" }, sid)}\n`);
          } else if (req.method === "shutdown") {
            shutdownRpcCount += 1;
            const errCode = sid === "ses_obs_bridge_observe_only" ? "OBSERVE_ONLY" : "SHUTDOWN_DISABLED";
            socket.write(`${JSON.stringify({ v: 1, id: req.id, session_id: sid, instance_id: "inst", ok: false, result: null, error: { code: errCode, message: "Shutdown disabled by user", retryable: false } })}\n`);
          } else {
            socket.write(`${envelope(req.id, { epoch: 1, tick: 3 }, sid)}\n`);
          }
        }
      });
    });

    const host2 = new Host(loadConfig({ killOnClose: true, runId: "run_obs_no_stop" }));
    try {
      const noStopId = "ses_obs_no_stop";
      writeSession(root, {
        session_id: noStopId,
        project_id: projectIdFor(root),
        project_path: root,
        scene_id: "cockpit_test",
        mode: "rendered",
        controlled: false,
        observe_only: true,
        allow_shutdown: false,
        launched_by_run_id: "run_obs_no_stop",
        launched_by_tool: true,
        lifecycle: "ready",
        pid: dummyChild2.pid,
        process_start: child2Start,
        port: server2.port,
        instance_id: "inst",
        epoch: 1,
        tick: 3,
      });
      fs.writeFileSync(path.join(root, "private", `${noStopId}.json`), JSON.stringify({ token, port: server2.port }));

      const blockedHost = await host2.call("godot_session", { action: "stop", session_id: noStopId });
      assert.equal(blockedHost.ok, false);
      assert.equal(blockedHost.error?.code, "SHUTDOWN_DISABLED");
      assert.equal(shutdownRpcCount, 0);
      assert.equal(dummyChild2.exitCode, null);

      await host2.close();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(dummyChild2.exitCode, null);
      process.kill(dummyChild2.pid, 0);

      const host3 = new Host(loadConfig({ killOnClose: false, runId: "run_obs_bridge_block" }));
      try {
        const bridgeBlockId = "ses_obs_bridge_block";
        writeSession(root, {
          session_id: bridgeBlockId,
          project_id: projectIdFor(root),
          project_path: root,
          scene_id: "cockpit_test",
          mode: "rendered",
          controlled: false,
          observe_only: true,
          allow_shutdown: true,
          launched_by_run_id: "run_obs_bridge_block",
          launched_by_tool: false,
          lifecycle: "ready",
          pid: dummyChild2.pid,
          process_start: child2Start,
          port: server2.port,
          instance_id: "inst",
          epoch: 1,
          tick: 3,
        });
        fs.writeFileSync(path.join(root, "private", `${bridgeBlockId}.json`), JSON.stringify({ token, port: server2.port }));
        const blockedBridge = await host3.call("godot_session", { action: "stop", session_id: bridgeBlockId });
        assert.equal(blockedBridge.ok, false, JSON.stringify(blockedBridge));
        assert.equal(blockedBridge.error?.code, "SHUTDOWN_DISABLED");
        assert.equal(shutdownRpcCount, 1);
        assert.equal(dummyChild2.exitCode, null);
        process.kill(dummyChild2.pid, 0);

        const host4 = new Host(loadConfig({ killOnClose: false, runId: "run_obs_bridge_obs_only" }));
        try {
          const obsOnlyBridgeId = "ses_obs_bridge_observe_only";
          writeSession(root, {
            session_id: obsOnlyBridgeId,
            project_id: projectIdFor(root),
            project_path: root,
            scene_id: "cockpit_test",
            mode: "rendered",
            controlled: false,
            observe_only: true,
            allow_shutdown: true,
            launched_by_run_id: "run_obs_bridge_obs_only",
            launched_by_tool: false,
            lifecycle: "ready",
            pid: dummyChild2.pid,
            process_start: child2Start,
            port: server2.port,
            instance_id: "inst",
            epoch: 1,
            tick: 3,
          });
          fs.writeFileSync(path.join(root, "private", `${obsOnlyBridgeId}.json`), JSON.stringify({ token, port: server2.port }));
          const blockedObsBridge = await host4.call("godot_session", { action: "stop", session_id: obsOnlyBridgeId });
          assert.equal(blockedObsBridge.ok, false, JSON.stringify(blockedObsBridge));
          assert.equal(blockedObsBridge.error?.code, "SHUTDOWN_DISABLED");
          assert.equal(shutdownRpcCount, 2);
          assert.equal(dummyChild2.exitCode, null);
          process.kill(dummyChild2.pid, 0);
        } finally {
          await host4.close();
        }

        const host5 = new Host(loadConfig({ killOnClose: true, runId: "run_obs_idle_close" }));
        try {
          const idleDropId = "ses_obs_idle_drop";
          writeSession(root, {
            session_id: idleDropId,
            project_id: projectIdFor(root),
            project_path: root,
            scene_id: "cockpit_test",
            mode: "rendered",
            controlled: false,
            observe_only: true,
            allow_shutdown: true,
            launched_by_run_id: "run_obs_idle_close",
            launched_by_tool: false,
            lifecycle: "ready",
            pid: dummyChild2.pid,
            process_start: child2Start,
            port: server2.port,
            instance_id: "inst",
            epoch: 1,
            tick: 3,
          });
          fs.writeFileSync(path.join(root, "private", `${idleDropId}.json`), JSON.stringify({ token, port: server2.port }));
          const primed = await host5.call("godot_session", { action: "marker", session_id: idleDropId, label: "prime" });
          assert.equal(primed.ok, true, JSON.stringify(primed));

          const idleSock = lastServer2Socket as net.Socket | null;
          assert.ok(idleSock);
          await new Promise<void>((resolve) => {
            idleSock.once("close", () => resolve());
            idleSock.destroy();
          });
          await new Promise((r) => setTimeout(r, 20));

          const blockedIdleStop = await host5.call("godot_session", { action: "stop", session_id: idleDropId });
          assert.equal(blockedIdleStop.ok, false, JSON.stringify(blockedIdleStop));
          assert.equal(blockedIdleStop.error?.code, "SHUTDOWN_DISABLED");
          assert.equal(shutdownRpcCount, 3);
          assert.equal(dummyChild2.exitCode, null);
          process.kill(dummyChild2.pid, 0);

          const closeRefuseId = "ses_obs_close_refuse";
          writeSession(root, {
            session_id: closeRefuseId,
            project_id: projectIdFor(root),
            project_path: root,
            scene_id: "cockpit_test",
            mode: "rendered",
            controlled: false,
            observe_only: true,
            allow_shutdown: true,
            launched_by_run_id: "run_obs_idle_close",
            launched_by_tool: false,
            lifecycle: "ready",
            pid: dummyChild2.pid,
            process_start: child2Start,
            port: server2.port,
            instance_id: "inst",
            epoch: 1,
            tick: 3,
          });
          fs.writeFileSync(path.join(root, "private", `${closeRefuseId}.json`), JSON.stringify({ token, port: server2.port }));
          const primedClose = await host5.call("godot_session", { action: "marker", session_id: closeRefuseId, label: "prime_close" });
          assert.equal(primedClose.ok, true, JSON.stringify(primedClose));

          await host5.close();
          await new Promise((r) => setTimeout(r, 30));
          assert.equal(shutdownRpcCount, 4);
          assert.equal(dummyChild2.exitCode, null);
          process.kill(dummyChild2.pid, 0);
        } finally {
          await host5.close();
        }
      } finally {
        await host3.close();
      }
    } finally {
      try { dummyChild2.kill(); } catch {}
      await host2.close();
      await server2.close();
    }
  } finally {
    dummyChild.kill();
    await host.close();
    await server.close();
    if (prevAllowed === undefined) delete process.env.GODOT_MCP_ALLOWED_ROOTS;
    else process.env.GODOT_MCP_ALLOWED_ROOTS = prevAllowed;
    restoreEnv(prevArtifact, prevRun);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("test-runner rejects symlinked suite script paths and parses INTERACTION_TEST_JSON", async () => {
  // Only the monorepo ships the cockpit project; a standalone checkout still
  // exercises the parser without inventing a suite registration.
  const gameRoot = path.join(repoRootFromPackage(), "game");
  const suites = fs.existsSync(gameRoot) ? registeredTestSuites(gameRoot) : [];
  const interactionSuite = suites.find((s) => s.suiteId === "interaction_test");
  if (suites.length > 0) assert.equal(interactionSuite?.jsonPrefix, "INTERACTION_TEST_JSON ");
  assert.deepEqual(parsePrefixedJson("BOOT\nINTERACTION_TEST_JSON {\"ok\":true,\"cases\":3}\nDONE\n", "INTERACTION_TEST_JSON "), { ok: true, cases: 3 });

  const proj = mkdtempReal("godot-mcp-tr-proj-");
  const extDir = mkdtempReal("godot-mcp-tr-ext-");
  fs.writeFileSync(path.join(extDir, "logic_test.gd"), "extends SceneTree\n");
  const scriptsLink = path.join(proj, "scripts");
  fs.symlinkSync(extDir, scriptsLink, process.platform === "win32" ? "junction" : "dir");
  try {
    const res = await runRegisteredTestSuite("nonexistent-godot-bin", proj, {
      suiteId: "logic_test",
      description: "symlink containment test",
      scriptResPath: "res://scripts/logic_test.gd",
      passMarker: "LOGIC_TEST_PASS",
    }, path.join(proj, "test.log"));
    assert.equal(res.passed, false);
    assert.ok(res.tail.includes("symlink") || res.tail.includes("reparse") || res.tail.includes("escaped"), res.tail);
  } finally {
    try {
      if (fs.lstatSync(scriptsLink).isSymbolicLink()) {
        try { fs.unlinkSync(scriptsLink); } catch { fs.rmdirSync(scriptsLink); }
      }
    } catch { /* ignore */ }
    fs.rmSync(proj, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(extDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Windows launcher cmd scripts parse quoting, spaces, exclamation marks, and --no-record", {
  skip: process.platform !== "win32" || !fs.existsSync(path.join(repoRootFromPackage(), "play-cockpit.cmd")),
}, () => {
  const workspaceRoot = repoRootFromPackage();
  const tmp = mkdtempReal("godot-mcp-cmd-");
  try {
    for (const scriptName of ["play-cockpit.cmd", "play-cockpit-vr.cmd"]) {
      const src = fs.readFileSync(path.join(workspaceRoot, scriptName), "utf8");
      const patched = src
        .replace(/if not exist "%ROOT%game\\\.godot\\imported"[\s\S]*?\)\r?\n/, "")
        .replace(/start "" "%GODOT%"[^\r\n]*/g, (m) => `echo LAUNCH: ${m.replace(/start "" /, "")}`);
      const bat = path.join(tmp, scriptName);
      fs.writeFileSync(bat, patched);

      const noRec = spawnSync("cmd.exe", ["/d", "/c", `""${bat}" --no-record"`], { encoding: "utf8", windowsVerbatimArguments: true });
      assert.equal(noRec.status, 0, noRec.stderr);
      assert.equal(noRec.stdout.includes("--record-input"), false);
      assert.equal(noRec.stdout.includes(`--path "${tmp}\\game"`), true);

      const defRec = spawnSync("cmd.exe", ["/d", "/c", `""${bat}""`], { encoding: "utf8", windowsVerbatimArguments: true });
      assert.equal(defRec.status, 0, defRec.stderr);
      assert.equal(defRec.stdout.includes("--record-input"), true);
      const expectedPrefix = scriptName.includes("-vr") ? "rec_vr_" : "rec_desktop_";
      assert.match(defRec.stdout, new RegExp(`"--record-out=[^"]*${expectedPrefix}\\d{8}_\\d{6}\\.json"`), defRec.stdout);
      assert.equal(defRec.stdout.includes(`${expectedPrefix}session_`), false, defRec.stdout);

      for (const [argStr, expectedOut] of [
        ['--record-out "C:\\tmp dir\\a!b.json"', '"--record-out=C:\\tmp dir\\a!b.json"'],
        ['--record-out=C:\\tmp\\plain!1.json', '"--record-out=C:\\tmp\\plain!1.json"'],
        ['"--record-out=C:\\tmp dir\\quoted_whole!2.json"', '"--record-out=C:\\tmp dir\\quoted_whole!2.json"'],
        ['--record-out="C:\\tmp dir\\quoted_val!3.json"', '"--record-out=C:\\tmp dir\\quoted_val!3.json"'],
        ['--record-out "C:\\tmp dir\\Paren (a) & b!4.json"', '"--record-out=C:\\tmp dir\\Paren (a) & b!4.json"'],
      ] as const) {
        const res = spawnSync("cmd.exe", ["/d", "/c", `""${bat}" ${argStr}"`], { encoding: "utf8", windowsVerbatimArguments: true });
        assert.equal(res.status, 0, `${scriptName} failed for ${argStr}: ${res.stderr}`);
        assert.equal(res.stdout.includes("--record-input"), true);
        assert.equal(res.stdout.includes(expectedOut), true, `Missing ${expectedOut} in:\n${res.stdout}`);
        assert.equal(res.stdout.includes(`--path "${tmp}\\game"`), true);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Windows 8.3 short artifactRoot path preserves recordings, token auth, and prune active-run protection", { skip: process.platform !== "win32" }, async (t) => {
  const longRoot = fs.mkdtempSync(path.join(os.tmpdir(), "godot-mcp-win83-longname-"));
  const canonicalRoot = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(longRoot) : fs.realpathSync(longRoot);
  let server: { port: number; close: () => Promise<void> } | null = null;
  let host: Host | null = null;
  const prevArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const prevRun = process.env.GODOT_MCP_RUN_ID;
  const prevAllowed = process.env.GODOT_MCP_ALLOWED_ROOTS;
  try {
    const shortRes = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${canonicalRoot}") do @echo %~sI`], { encoding: "utf8", windowsVerbatimArguments: true });
    assert.equal(shortRes.status, 0, shortRes.stderr);
    const shortRoot = shortRes.stdout.trim().replace(/^"|"$/g, "");
    if (!shortRoot || shortRoot.toLowerCase() === canonicalRoot.toLowerCase()) {
      t.skip(`8.3 short paths unavailable on volume for ${canonicalRoot}`);
      return;
    }

    process.env.GODOT_MCP_ARTIFACT_ROOT = shortRoot;
    process.env.GODOT_MCP_RUN_ID = "run_win83_host";
    process.env.GODOT_MCP_ALLOWED_ROOTS = canonicalRoot;

    const sessionId = "ses_win83_active";
    const deadSessionId = "ses_win83_old_ended";
    const token = "tok-win83-secret";
    let epoch = 1;
    let tick = 0;
    server = await frameServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        while (buf.includes("\n")) {
          const nl = buf.indexOf("\n");
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id: string; method: string; params?: { token?: string; ticks?: number } };
          if (req.method === "handshake") {
            socket.write(`${envelope(req.id, { authenticated: req.params?.token === token, instance_id: "inst", pid: process.pid, epoch, tick, paused: false, renderer: "Dummy" }, sessionId)}\n`);
          } else if (req.method === "reset") {
            epoch += 1;
            tick = 0;
            socket.write(`${envelope(req.id, { epoch, tick, marker: 1, state: { epoch, tick, next_event_seq: 2, sections: { systems: {} } }, produced_events: [] }, sessionId)}\n`);
          } else if (req.method === "advance") {
            tick += Number(req.params?.ticks ?? 0);
            socket.write(`${envelope(req.id, { epoch, tick, paused: false, state: { epoch, tick, next_event_seq: 2, sections: { systems: {} } }, produced_events: [] }, sessionId)}\n`);
          } else {
            socket.write(`${envelope(req.id, { epoch, tick, events: [], sections: { systems: {} } }, sessionId)}\n`);
          }
        }
      });
    });

    const oldDate = new Date(Date.now() - 10 * 24 * 3_600_000);
    const runHostDir = path.join(canonicalRoot, "runs", "run_win83_host");
    const runActiveDir = path.join(canonicalRoot, "runs", "run_win83_old_active");
    const runDeadDir = path.join(canonicalRoot, "runs", "run_win83_old_dead");
    fs.mkdirSync(runHostDir, { recursive: true });
    fs.mkdirSync(runActiveDir, { recursive: true });
    fs.mkdirSync(runDeadDir, { recursive: true });
    const activeMarker = path.join(runActiveDir, "marker.txt");
    const deadMarker = path.join(runDeadDir, "marker.txt");
    fs.writeFileSync(activeMarker, "active");
    fs.writeFileSync(deadMarker, "dead");
    fs.utimesSync(activeMarker, oldDate, oldDate);
    fs.utimesSync(runActiveDir, oldDate, oldDate);
    fs.utimesSync(deadMarker, oldDate, oldDate);
    fs.utimesSync(runDeadDir, oldDate, oldDate);

    writeSession(canonicalRoot, {
      session_id: sessionId,
      project_id: projectIdFor(canonicalRoot),
      project_path: canonicalRoot,
      launched_by_run_id: "run_win83_old_active",
      lifecycle: "ready",
      pid: process.pid,
      process_start: processStartIdentity(process.pid),
      port: server.port,
      instance_id: "inst",
      epoch: 1,
      tick: 0,
    });
    writeSession(canonicalRoot, {
      session_id: deadSessionId,
      project_id: projectIdFor(canonicalRoot),
      project_path: canonicalRoot,
      launched_by_run_id: "run_win83_old_dead",
      lifecycle: "stopped",
      pid: null,
      process_start: null,
      port: null,
      instance_id: null,
      epoch: 1,
      tick: 0,
    });
    const deadSessionFile = path.join(canonicalRoot, "state", "sessions", `${deadSessionId}.json`);
    fs.utimesSync(deadSessionFile, oldDate, oldDate);
    fs.mkdirSync(path.join(canonicalRoot, "private"), { recursive: true });
    fs.writeFileSync(path.join(canonicalRoot, "private", `${sessionId}.json`), JSON.stringify({ token, port: server.port }));
    fs.mkdirSync(path.join(canonicalRoot, "recordings"), { recursive: true });
    fs.writeFileSync(path.join(canonicalRoot, "recordings", "rec_win83.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 1,
      steps: [{ kind: "advance", ticks: 5 }],
    }));
    fs.writeFileSync(path.join(canonicalRoot, "recordings", "rec_upper_ext.JSON"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 1,
      steps: [{ kind: "advance", ticks: 5 }],
    }));

    host = new Host(loadConfig({ killOnClose: false, runId: "run_win83_host" }));
    const recs = await host.call("godot_session", { action: "recordings" });
    assert.equal(recs.ok, true, JSON.stringify(recs));
    const recList = recs.data as { recordings: { recording_id: string }[]; count: number };
    assert.equal(recList.count, 2);
    assert.deepEqual(recList.recordings.map((r) => r.recording_id).sort(), ["rec_upper_ext", "rec_win83"]);

    const pruned = await host.call("godot_session", { action: "prune", max_age_hours: 1, keep_last_runs: 1, dry_run: true });
    assert.equal(pruned.ok, true, JSON.stringify(pruned));
    const pd = pruned.data as { pruned_runs: { run_id: string }[]; pruned_sessions: { session_id: string }[] };
    assert.deepEqual(pd.pruned_runs.map((r) => r.run_id), ["run_win83_old_dead"], JSON.stringify(pd));
    assert.deepEqual(pd.pruned_sessions.map((s) => s.session_id), [deadSessionId], JSON.stringify(pd));

    const claimed = await host.call("godot_session", { action: "claim", session_id: sessionId, owner_label: "win83" });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    const lease = String((claimed.data as { lease: string }).lease);
    const replayedUpper = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: 1,
      recording_id: "rec_upper_ext",
    });
    assert.equal(replayedUpper.ok, true, JSON.stringify(replayedUpper));
  } finally {
    await host?.close();
    await server?.close();
    if (prevAllowed === undefined) delete process.env.GODOT_MCP_ALLOWED_ROOTS;
    else process.env.GODOT_MCP_ALLOWED_ROOTS = prevAllowed;
    restoreEnv(prevArtifact, prevRun);
    fs.rmSync(canonicalRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function makeTestTrackingFrame(s: number, t: number, leftX = -0.36): Record<string, unknown> {
  return {
    s,
    t,
    focus: true,
    head: { valid: true, conf: "high", p: [0, 1.42, 0.06], yaw: 0.1, pitch: -0.05, roll: 0 },
    left: {
      valid: true,
      conf: "high",
      p: [leftX, 1.24, -0.28],
      q: [0, 0, 0, 1],
      squeeze: 0.9,
      pressed: true,
      gripped: true,
      thumb: [0, 0.5],
      arm_t: [-0.98, 0.88, -2.18],
    },
    right: {
      valid: true,
      conf: "high",
      p: [0.36, 1.24, -0.28],
      q: [0, 0, 0, 1],
      squeeze: 0,
      pressed: false,
      gripped: false,
      thumb: [0, 0],
    },
  };
}

test("recording tracking validation, listRecordings metadata, and chunked replay_tracking upload/slicing", async () => {
  const root = mkdtempReal("godot-mcp-track-");
  const prevArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const prevRun = process.env.GODOT_MCP_RUN_ID;
  const prevAllowed = process.env.GODOT_MCP_ALLOWED_ROOTS;
  process.env.GODOT_MCP_ARTIFACT_ROOT = root;
  process.env.GODOT_MCP_RUN_ID = "run_track_unit";
  process.env.GODOT_MCP_ALLOWED_ROOTS = root;

  const sessionId = "ses_track_unit";
  const token = "track-unit-tok";
  let epoch = 1;
  let tick = 0;
  let nextEventSeq = 2;
  let queuedSwitches: string[] = [];
  let paused = false;
  let gripped = false;
  let failAdvanceOnTick = -1;
  let returnUnsupported = false;
  let returnUnknownMethod = false;
  let failIntent = false;
  let extraTickOnSnapshot = 0;
  let dropOnAdvance = false;
  let resetOnAdvance = false;
  const activeSockets = new Set<net.Socket>();
  const rpcCalls: { method: string; params: Record<string, unknown> }[] = [];
  const server = await frameServer((socket) => {
    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const nl = buf.indexOf("\n");
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: string; method: string; params?: Record<string, unknown> };
        if (req.method === "handshake") {
          socket.write(`${envelope(req.id, { authenticated: req.params?.token === token, instance_id: "inst", pid: process.pid, epoch, tick, paused, renderer: "Dummy" }, sessionId)}\n`);
          continue;
        }
        rpcCalls.push({ method: req.method, params: req.params ?? {} });
        if (req.method === "reset") {
          epoch += 1;
          tick = 0;
          nextEventSeq = 2;
          queuedSwitches = [];
          paused = false;
          gripped = false;
          socket.write(`${envelope(req.id, {
            epoch,
            tick,
            paused,
            marker: 1,
            state: { epoch, tick, next_event_seq: nextEventSeq, sections: { systems: {} } },
            produced_events: [{ seq: 1, type: "reset" }],
          }, sessionId)}\n`);
        } else if (req.method === "advance") {
          if (dropOnAdvance) {
            socket.destroy();
            continue;
          }
          if (resetOnAdvance) {
            const rawSocket = socket as net.Socket & { resetAndDestroy?: () => void };
            if (typeof rawSocket.resetAndDestroy === "function") {
              rawSocket.resetAndDestroy();
            } else {
              socket.destroy();
            }
            continue;
          }
          const dt = Number(req.params?.ticks ?? 0);
          if (paused || (failAdvanceOnTick >= 0 && tick + dt >= failAdvanceOnTick)) {
            socket.write(`${JSON.stringify({ v: 1, id: req.id, session_id: sessionId, instance_id: "inst", ok: false, result: null, error: { code: "PAUSED", message: "Simulated pause", retryable: false } })}\n`);
            continue;
          }
          tick += dt;
          socket.write(`${envelope(req.id, {
            epoch,
            tick,
            paused,
            state: { epoch, tick, next_event_seq: nextEventSeq, sections: { systems: {} } },
            produced_events: [],
          }, sessionId)}\n`);
        } else if (req.method === "snapshot") {
          const snapTick = tick + extraTickOnSnapshot;
          socket.write(`${envelope(req.id, { epoch, tick: snapTick, paused, next_event_seq: nextEventSeq, events: [], sections: { systems: {}, interaction: { user_paused: paused, left: { gripped } } } }, sessionId)}\n`);
        } else if (req.method === "enqueue_intent") {
          if (failIntent) {
            socket.write(`${JSON.stringify({ v: 1, id: req.id, session_id: sessionId, instance_id: "inst", ok: false, result: null, error: { code: "INVALID_INTENT", message: "Simulated invalid intent", retryable: false } })}\n`);
            continue;
          }
          const iid = String(req.params?.intent_id ?? "");
          const producedEvents: Record<string, unknown>[] = [];
          if (["aux_power", "main_power", "mobility", "restraint"].includes(iid)) {
            queuedSwitches.push(iid);
          } else if (iid === "turn_mode") {
            queuedSwitches = [];
            producedEvents.push({ seq: nextEventSeq++, type: "turn_mode_changed", mode: String((req.params?.values as { mode?: string } | undefined)?.mode ?? "snap") });
          } else if (iid === "cockpit_command" && (req.params?.values as { command?: string } | undefined)?.command === "pause") {
            paused = !paused;
            if (paused) gripped = false;
            queuedSwitches = [];
            producedEvents.push({ seq: nextEventSeq++, type: "user_pause_changed", user_paused: paused });
          }
          socket.write(`${envelope(req.id, {
            epoch,
            tick,
            paused,
            queued: true,
            ...(producedEvents.length > 0 ? { produced_events: producedEvents } : {}),
          }, sessionId)}\n`);
        } else if (req.method === "replay_tracking") {
          if (returnUnknownMethod) {
            socket.write(`${JSON.stringify({ v: 1, id: req.id, session_id: sessionId, instance_id: "inst", ok: false, result: null, error: { code: "UNKNOWN_METHOD", message: "Method is not allowlisted.", retryable: false } })}\n`);
            continue;
          }
          if (returnUnsupported) {
            socket.write(`${envelope(req.id, { supported: false, epoch, tick }, sessionId)}\n`);
            continue;
          }
          const action = String(req.params?.action ?? "");
          const hasApply = req.params?.apply_tick !== undefined;
          const isApply = action === "apply";
          const commitPreamble = req.params?.commit_preamble === true;
          const applyTracking = req.params?.apply_tracking !== false;
          const latchEvents: Record<string, unknown>[] = [];
          if (isApply && commitPreamble && queuedSwitches.length > 0) {
            for (const sw of queuedSwitches) {
              latchEvents.push({ seq: nextEventSeq++, type: "command_applied", intent_id: sw });
            }
            queuedSwitches = [];
          }
          if (action === "clear") {
            gripped = false;
          } else if ((isApply && applyTracking) || hasApply) {
            if (!paused) gripped = true;
          }
          const didApplyTracking = isApply && applyTracking;
          socket.write(`${envelope(req.id, {
            epoch,
            tick,
            ...(action === "clear" ? { cleared: true } : isApply ? { active: true, applied: didApplyTracking, committed_latches: latchEvents.length } : { active: true }),
            ...(latchEvents.length > 0 ? { produced_events: latchEvents } : {}),
            ...((didApplyTracking || hasApply || latchEvents.length > 0) ? {
              state: {
                epoch,
                tick,
                next_event_seq: nextEventSeq,
                sections: {
                  systems: {},
                  interaction: { gripped, user_paused: paused, left: { gripped, hand_position: { x: -0.123, y: 1.2, z: -0.3 } } },
                },
              },
            } : {}),
          }, sessionId)}\n`);
        } else {
          if (req.method === "resume") paused = false;
          if (req.method === "clear_inputs") {
            gripped = false;
            queuedSwitches = [];
          }
          socket.write(`${envelope(req.id, { epoch, tick, paused, queued: true }, sessionId)}\n`);
        }
      }
    });
  });

  writeSession(root, {
    session_id: sessionId,
    project_id: projectIdFor(root),
    project_path: root,
    lifecycle: "ready",
    pid: process.pid,
    process_start: processStartIdentity(process.pid),
    port: server.port,
    instance_id: "inst",
    epoch: 1,
    tick: 0,
  });
  fs.mkdirSync(path.join(root, "private"), { recursive: true });
  fs.writeFileSync(path.join(root, "private", `${sessionId}.json`), JSON.stringify({ token, port: server.port }));
  const recDir = path.join(root, "recordings");
  fs.mkdirSync(recDir, { recursive: true });

  fs.writeFileSync(path.join(recDir, "rec_no_track.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [{ kind: "advance", ticks: 30 }],
  }));

  fs.writeFileSync(path.join(recDir, "rec_bad_ver.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [{ kind: "advance", ticks: 10 }],
    tracking: { version: 2, sample_hz: 20, frame_count: 1, truncated: false, frames: [makeTestTrackingFrame(0, 0)] },
  }));

  fs.writeFileSync(path.join(recDir, "rec_bad_mono.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [{ kind: "advance", ticks: 15 }],
    tracking: {
      version: 1,
      sample_hz: 20,
      frame_count: 2,
      truncated: false,
      frames: [makeTestTrackingFrame(0, 10), makeTestTrackingFrame(0, 5)],
    },
  }));

  fs.writeFileSync(path.join(recDir, "rec_bad_pos.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [{ kind: "advance", ticks: 10 }],
    tracking: {
      version: 1,
      sample_hz: 20,
      frame_count: 1,
      truncated: false,
      frames: [makeTestTrackingFrame(0, 0, 5.0)],
    },
  }));

  const badQuatFrame = makeTestTrackingFrame(0, 0);
  (badQuatFrame.right as Record<string, unknown>).q = [0, 0, 0, 0];
  fs.writeFileSync(path.join(recDir, "rec_bad_quat.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [{ kind: "advance", ticks: 10 }],
    tracking: {
      version: 1,
      sample_hz: 20,
      frame_count: 1,
      truncated: false,
      frames: [badQuatFrame],
    },
  }));

  fs.writeFileSync(path.join(recDir, "rec_dup_mono.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [{ kind: "advance", ticks: 10 }],
    tracking: {
      version: 1,
      sample_hz: 20,
      frame_count: 2,
      truncated: false,
      frames: [makeTestTrackingFrame(0, 0), makeTestTrackingFrame(0, 0)],
    },
  }));

  const badRotAFrame = makeTestTrackingFrame(0, 0);
  (badRotAFrame.left as Record<string, unknown>).rot_a = [0, 0, 0, 0];
  fs.writeFileSync(path.join(recDir, "rec_bad_rot_a.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [{ kind: "advance", ticks: 10 }],
    tracking: {
      version: 1,
      sample_hz: 20,
      frame_count: 1,
      truncated: false,
      frames: [badRotAFrame],
    },
  }));

  const extraFrame = makeTestTrackingFrame(0, 0);
  extraFrame.extra_top = "evil";
  (extraFrame.head as Record<string, unknown>).extra_head = 999;
  (extraFrame.left as Record<string, unknown>).rot_a = [0, 0, 0, 1];
  (extraFrame.left as Record<string, unknown>).extra_left = { nested: "drop" };
  fs.writeFileSync(path.join(recDir, "rec_extra_fields.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [{ kind: "advance", ticks: 10 }],
    tracking: {
      version: 1,
      sample_hz: 20,
      frame_count: 1,
      truncated: false,
      frames: [extraFrame],
    },
  }));

  fs.writeFileSync(path.join(recDir, "rec_trunc_seg1.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [
      { kind: "advance", ticks: 20 },
      { kind: "reset", scenario_id: "cold_start_v1", seed: 12345 },
      { kind: "advance", ticks: 10 },
      { kind: "advance", ticks: 20 },
    ],
    tracking: {
      version: 1,
      sample_hz: 20,
      frame_count: 2,
      truncated: true,
      frames: [makeTestTrackingFrame(0, 0), makeTestTrackingFrame(0, 10)],
    },
  }));

  fs.writeFileSync(path.join(recDir, "rec_lookahead_only.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [{ kind: "advance", ticks: 10 }],
    tracking: {
      version: 1,
      sample_hz: 20,
      frame_count: 1,
      truncated: false,
      frames: [makeTestTrackingFrame(0, 20)],
    },
  }));

  fs.writeFileSync(path.join(recDir, "rec_with_lookahead.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [{ kind: "advance", ticks: 10 }],
    tracking: {
      version: 1,
      sample_hz: 20,
      frame_count: 3,
      truncated: false,
      frames: [makeTestTrackingFrame(0, 0), makeTestTrackingFrame(0, 8), makeTestTrackingFrame(0, 12)],
    },
  }));

  const seg0Frames: Record<string, unknown>[] = [];
  for (let i = 0; i < 275; i += 1) {
    seg0Frames.push(makeTestTrackingFrame(0, i, -0.36 + (i * 0.0005)));
  }
  const chunkedFrames = [
    ...seg0Frames,
    makeTestTrackingFrame(1, 0, -0.36),
    makeTestTrackingFrame(1, 30, -0.30),
  ];
  fs.writeFileSync(path.join(recDir, "rec_chunked_track.json"), JSON.stringify({
    format: "godot-mcp-recording-v1",
    scenario_id: "cold_start_v1",
    seed: 12345,
    steps: [
      { kind: "advance", ticks: 274 },
      { kind: "advance", ticks: 60 },
      { kind: "reset", scenario_id: "cold_start_v1", seed: 12345 },
      { kind: "advance", ticks: 30 },
    ],
    tracking: {
      version: 1,
      sample_hz: 20,
      frame_count: chunkedFrames.length,
      truncated: false,
      frames: chunkedFrames,
    },
  }));

  const host = new Host(loadConfig({ killOnClose: false, runId: "run_track_unit" }));
  try {
    const listed = await host.call("godot_session", { action: "recordings" });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    const recList = (listed.data as { recordings: { recording_id: string; has_tracking: boolean; tracking_frame_count: number }[] }).recordings;
    const noTrack = recList.find((r) => r.recording_id === "rec_no_track");
    const badVerList = recList.find((r) => r.recording_id === "rec_bad_ver");
    const withTrack = recList.find((r) => r.recording_id === "rec_chunked_track");
    assert.equal(noTrack?.has_tracking, false);
    assert.equal(noTrack?.tracking_frame_count, 0);
    assert.equal(badVerList?.has_tracking, false);
    assert.equal(badVerList?.tracking_frame_count, 0);
    assert.equal(withTrack?.has_tracking, true);
    assert.equal(withTrack?.tracking_frame_count, 277);

    const claimed = await host.call("godot_session", { action: "claim", session_id: sessionId, owner_label: "track_unit" });
    assert.equal(claimed.ok, true);
    const lease = String((claimed.data as { lease: string }).lease);

    for (const badId of ["rec_bad_ver", "rec_bad_mono", "rec_dup_mono", "rec_bad_pos", "rec_bad_quat", "rec_bad_rot_a"]) {
      rpcCalls.length = 0;
      const bad = await host.call("godot_sequence", {
        action: "replay",
        session_id: sessionId,
        lease,
        expected_epoch: epoch,
        recording_id: badId,
      });
      assert.equal(bad.ok, false, badId);
      assert.equal(bad.error?.code, "INVALID_REQUEST", badId);
      assert.equal(rpcCalls.length, 0, `${badId} sent unexpected RPCs`);
    }

    rpcCalls.length = 0;
    const legacy = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: epoch,
      recording_id: "rec_no_track",
    });
    assert.equal(legacy.ok, true, JSON.stringify(legacy));
    const legacyData = legacy.data as { has_tracking: boolean; tracking_frames_replayed: number; total_tracking_frames: number; epoch: number };
    assert.equal(legacyData.has_tracking, false);
    assert.equal(legacyData.tracking_frames_replayed, 0);
    assert.equal(legacyData.total_tracking_frames, 0);
    assert.equal(rpcCalls.filter((c) => c.method === "replay_tracking").length, 0);

    rpcCalls.length = 0;
    const part1 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: legacyData.epoch,
      recording_id: "rec_chunked_track",
      start_step: 0,
      max_ticks: 274,
    });
    assert.equal(part1.ok, true, JSON.stringify(part1));
    const p1 = part1.data as {
      partial: boolean;
      next_start_step: number | null;
      epoch: number;
      has_tracking: boolean;
      tracking_frames_replayed: number;
      total_tracking_frames: number;
    };
    assert.equal(p1.partial, true);
    assert.equal(p1.next_start_step, 1);
    assert.equal(p1.has_tracking, true);
    assert.equal(p1.tracking_frames_replayed, 275);
    assert.equal(p1.total_tracking_frames, 277);
    const p1Trace = (part1.data as {
      trace: { label?: string; sections?: { interaction?: { left?: { hand_position?: { x?: number } } } } }[];
    }).trace;
    assert.equal(p1Trace[0]?.label, "replay_start");
    assert.equal(p1Trace[0]?.sections?.interaction?.left?.hand_position?.x, -0.123);
    assert.equal(rpcCalls[0]?.method, "reset");
    assert.equal(rpcCalls[1]?.method, "replay_tracking");
    assert.equal(rpcCalls[1]?.params.action, "load");
    assert.equal(rpcCalls[1]?.params.expected_tick, 0);
    assert.equal(rpcCalls[1]?.params.segment, 0);
    assert.equal((rpcCalls[1]?.params.frames as unknown[]).length, 250);
    assert.equal(rpcCalls[2]?.method, "replay_tracking");
    assert.equal(rpcCalls[2]?.params.action, "append");
    assert.equal((rpcCalls[2]?.params.frames as unknown[]).length, 25);
    assert.equal(rpcCalls[2]?.params.apply_tick, 0);
    for (const call of rpcCalls.filter((c) => c.method === "replay_tracking")) {
      assert.ok(Buffer.byteLength(JSON.stringify(call.params), "utf8") <= 550_000);
    }
    // Opus M1 / Sol M3: successful partial chunk skips clear so grip/pose hold smoothly into continuation.
    assert.equal(rpcCalls.some((c) => c.method === "replay_tracking" && c.params.action === "clear"), false);

    rpcCalls.length = 0;
    const part2 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: p1.epoch,
      recording_id: "rec_chunked_track",
      start_step: p1.next_start_step,
      max_ticks: 200,
    });
    assert.equal(part2.ok, true, JSON.stringify(part2));
    const p2 = part2.data as { partial: boolean; complete: boolean; tracking_frames_replayed: number; epoch: number };
    assert.equal(p2.partial, false);
    assert.equal(p2.complete, true);
    assert.equal(p2.tracking_frames_replayed, 3);
    assert.equal(rpcCalls[0]?.method, "replay_tracking");
    assert.equal(rpcCalls[0]?.params.action, "load");
    assert.equal(rpcCalls[0]?.params.expected_tick, 274);
    assert.equal(rpcCalls[0]?.params.segment, 0);
    assert.equal(rpcCalls[0]?.params.apply_tick, undefined);
    const p2Loaded = rpcCalls[0]?.params.frames as { s: number; t: number }[];
    assert.deepEqual(p2Loaded.map((f) => [f.s, f.t]), [[0, 274], [1, 0], [1, 30]]);
    assert.equal(rpcCalls[rpcCalls.length - 1]?.method, "replay_tracking");
    assert.equal(rpcCalls[rpcCalls.length - 1]?.params.action, "clear");

    // Abandoned partial replay automatically clears before a manual scenario reset.
    rpcCalls.length = 0;
    const abandoned = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: p2.epoch,
      recording_id: "rec_chunked_track",
      start_step: 0,
      max_ticks: 274,
    });
    assert.equal(abandoned.ok, true);
    assert.equal((abandoned.data as { partial: boolean }).partial, true);
    assert.equal(rpcCalls.some((c) => c.method === "replay_tracking" && c.params.action === "clear"), false);
    rpcCalls.length = 0;
    const afterAbandonReset = await host.call("godot_scenario", {
      action: "reset",
      session_id: sessionId,
      lease,
      expected_epoch: (abandoned.data as { epoch: number }).epoch,
      scenario_id: "cold_start_v1",
      seed: 12345,
    });
    assert.equal(afterAbandonReset.ok, true);
    assert.equal(rpcCalls[0]?.method, "replay_tracking");
    assert.equal(rpcCalls[0]?.params.action, "clear");
    assert.equal(rpcCalls[1]?.method, "reset");

    // Sol M5: empty tracking slice in segment 1 still verifies expected_tick on clean continuation AND rejects tick mismatch.
    rpcCalls.length = 0;
    const seg1p1 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: Number((afterAbandonReset.data as { epoch?: number }).epoch ?? p2.epoch),
      recording_id: "rec_trunc_seg1",
      start_step: 0,
      max_ticks: 25,
    });
    assert.equal(seg1p1.ok, true, JSON.stringify(seg1p1));
    const s1d = seg1p1.data as { partial: boolean; next_start_step: number | null; epoch: number };
    assert.equal(s1d.partial, true);
    assert.equal(s1d.next_start_step, 2);

    rpcCalls.length = 0;
    const seg1p2 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: s1d.epoch,
      recording_id: "rec_trunc_seg1",
      start_step: s1d.next_start_step,
      max_ticks: 50,
    });
    assert.equal(seg1p2.ok, true, JSON.stringify(seg1p2));
    assert.equal(rpcCalls[0]?.method, "replay_tracking");
    assert.equal(rpcCalls[0]?.params.action, "load");
    assert.equal(rpcCalls[0]?.params.expected_tick, 0);
    assert.equal(rpcCalls[0]?.params.segment, 1);
    assert.deepEqual(rpcCalls[0]?.params.frames, []);

    const curEpochAfterSeg1 = (seg1p2.data as { epoch: number }).epoch;
    rpcCalls.length = 0;
    const emptyTickMismatch = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: curEpochAfterSeg1,
      recording_id: "rec_trunc_seg1",
      start_step: s1d.next_start_step,
      max_ticks: 50,
    });
    assert.equal(emptyTickMismatch.ok, false);
    assert.equal(emptyTickMismatch.error?.code, "TICK_MISMATCH");
    assert.equal(rpcCalls.filter((c) => c.method === "replay_tracking").length, 0);

    // Sol M5: intervening advance before start_step > 0 fails fast with TICK_MISMATCH.
    rpcCalls.length = 0;
    const mismatched = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: curEpochAfterSeg1,
      recording_id: "rec_chunked_track",
      start_step: p1.next_start_step,
      max_ticks: 200,
    });
    assert.equal(mismatched.ok, false);
    assert.equal(mismatched.error?.code, "TICK_MISMATCH");
    assert.equal(rpcCalls.filter((c) => c.method === "replay_tracking").length, 0);

    // Sol L2: lookahead frame is not counted in tracking_frames_replayed, and lookahead-only slice uploads 0 frames.
    rpcCalls.length = 0;
    const lookOnly = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: curEpochAfterSeg1,
      recording_id: "rec_lookahead_only",
    });
    assert.equal(lookOnly.ok, true, JSON.stringify(lookOnly));
    assert.equal((lookOnly.data as { tracking_frames_replayed: number }).tracking_frames_replayed, 0);
    assert.equal(rpcCalls.filter((c) => c.method === "replay_tracking").length, 0);

    rpcCalls.length = 0;
    const withLook = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: (lookOnly.data as { epoch: number }).epoch,
      recording_id: "rec_with_lookahead",
    });
    assert.equal(withLook.ok, true, JSON.stringify(withLook));
    assert.equal((withLook.data as { tracking_frames_replayed: number }).tracking_frames_replayed, 2);
    const wlLoad = rpcCalls.find((c) => c.method === "replay_tracking" && c.params.action === "load");
    assert.equal((wlLoad?.params.frames as unknown[]).length, 3);

    // Opus M2 / Sol M3 / Sol M7: unknown frame keys are stripped while valid rot_a is preserved.
    rpcCalls.length = 0;
    const sanitized = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: (withLook.data as { epoch: number }).epoch,
      recording_id: "rec_extra_fields",
    });
    assert.equal(sanitized.ok, true, JSON.stringify(sanitized));
    const loadCall = rpcCalls.find((c) => c.method === "replay_tracking" && c.params.action === "load");
    assert.ok(loadCall);
    const sentFrame = (loadCall.params.frames as Record<string, unknown>[])[0]!;
    assert.equal("extra_top" in sentFrame, false);
    assert.equal("extra_head" in (sentFrame.head as Record<string, unknown>), false);
    const sentLeft = sentFrame.left as Record<string, unknown>;
    assert.equal("extra_left" in sentLeft, false);
    assert.deepEqual(sentLeft.rot_a, [0, 0, 0, 1]);

    // Sol L9: bridge returning { supported: false } reports 0 replayed frames and skips append/clear.
    rpcCalls.length = 0;
    returnUnsupported = true;
    const unsupported = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: (sanitized.data as { epoch: number }).epoch,
      recording_id: "rec_chunked_track",
      start_step: 0,
      max_ticks: 274,
    });
    returnUnsupported = false;
    assert.equal(unsupported.ok, true, JSON.stringify(unsupported));
    const unsupData = unsupported.data as { has_tracking: boolean; tracking_frames_replayed: number; tracking_supported?: boolean; epoch: number };
    assert.equal(unsupData.has_tracking, true);
    assert.equal(unsupData.tracking_frames_replayed, 0);
    assert.equal(unsupData.tracking_supported, false);
    assert.equal(rpcCalls.filter((c) => c.method === "replay_tracking").length, 1);

    // Sol L1: pre-feature bridge returning UNKNOWN_METHOD for replay_tracking falls back cleanly to unsupported tracking.
    rpcCalls.length = 0;
    returnUnknownMethod = true;
    const unknownMethod = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: unsupData.epoch,
      recording_id: "rec_chunked_track",
      start_step: 0,
      max_ticks: 274,
    });
    returnUnknownMethod = false;
    assert.equal(unknownMethod.ok, true, JSON.stringify(unknownMethod));
    const unkData = unknownMethod.data as { has_tracking: boolean; tracking_frames_replayed: number; tracking_supported?: boolean; epoch: number };
    assert.equal(unkData.has_tracking, true);
    assert.equal(unkData.tracking_frames_replayed, 0);
    assert.equal(unkData.tracking_supported, false);
    assert.equal(rpcCalls.filter((c) => c.method === "replay_tracking").length, 1);

    rpcCalls.length = 0;
    failAdvanceOnTick = 5;
    const failed = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: unkData.epoch,
      recording_id: "rec_chunked_track",
      start_step: 0,
      max_ticks: 300,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.error?.code, "PAUSED");
    assert.equal(rpcCalls[rpcCalls.length - 1]?.method, "replay_tracking");
    assert.equal(rpcCalls[rpcCalls.length - 1]?.params.action, "clear");
    failAdvanceOnTick = -1;

    // Round 4 / Sol M3: rejected standalone godot_intent does NOT clear parked replay_tracking_partial, while accepted intent clears it afterward.
    const parkedPart1 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: unkData.epoch + 1,
      recording_id: "rec_chunked_track",
      start_step: 0,
      max_ticks: 274,
    });
    assert.equal(parkedPart1.ok, true, JSON.stringify(parkedPart1));
    const parkedEpoch = (parkedPart1.data as { epoch: number }).epoch;

    failIntent = true;
    rpcCalls.length = 0;
    const rejectedIntent = await host.call("godot_intent", {
      session_id: sessionId,
      lease,
      expected_epoch: parkedEpoch,
      intent_id: "aux_power",
      values: { enabled: true },
    });
    failIntent = false;
    assert.equal(rejectedIntent.ok, false);
    assert.equal(rejectedIntent.error?.code, "INVALID_INTENT");
    assert.equal(rpcCalls.some((c) => c.method === "replay_tracking" && c.params.action === "clear"), false);

    rpcCalls.length = 0;
    const acceptedIntent = await host.call("godot_intent", {
      session_id: sessionId,
      lease,
      expected_epoch: parkedEpoch,
      intent_id: "aux_power",
      values: { enabled: true },
    });
    assert.equal(acceptedIntent.ok, true, JSON.stringify(acceptedIntent));
    assert.deepEqual(rpcCalls.map((c) => c.method), ["enqueue_intent", "replay_tracking"]);
    assert.equal(rpcCalls[1]?.params.action, "clear");

    // Round 4 / Sol M4 + Opus L3: silent tick drift on { supported: false } continuation is caught via snapshot with TICK_MISMATCH before any step RPCs.
    returnUnsupported = true;
    const unsupP1 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: parkedEpoch,
      recording_id: "rec_chunked_track",
      start_step: 0,
      max_ticks: 274,
    });
    assert.equal(unsupP1.ok, true, JSON.stringify(unsupP1));
    const up1Data = unsupP1.data as { epoch: number; next_start_step: number | null };
    assert.equal(up1Data.next_start_step, 1);

    extraTickOnSnapshot = 5;
    rpcCalls.length = 0;
    const driftFail = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: up1Data.epoch,
      recording_id: "rec_chunked_track",
      start_step: up1Data.next_start_step,
      max_ticks: 200,
    });
    extraTickOnSnapshot = 0;
    returnUnsupported = false;
    assert.equal(driftFail.ok, false);
    assert.equal(driftFail.error?.code, "TICK_MISMATCH");
    assert.equal(rpcCalls.some((c) => c.method === "snapshot"), true);
    assert.equal(rpcCalls.some((c) => c.method === "advance"), false);

    // Round 5 / Sol M2: wrong start_step TICK_MISMATCH preserves parked partial replay so retry with right start_step succeeds.
    const m2Part1 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: up1Data.epoch,
      recording_id: "rec_chunked_track",
      start_step: 0,
      max_ticks: 274,
    });
    assert.equal(m2Part1.ok, true, JSON.stringify(m2Part1));
    const m2Data = m2Part1.data as { epoch: number; next_start_step: number | null };
    assert.equal(m2Data.next_start_step, 1);

    rpcCalls.length = 0;
    const m2WrongStep = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: m2Data.epoch,
      recording_id: "rec_chunked_track",
      start_step: 2,
      max_ticks: 200,
    });
    assert.equal(m2WrongStep.ok, false);
    assert.equal(m2WrongStep.error?.code, "TICK_MISMATCH");
    assert.equal(rpcCalls.some((c) => c.method === "replay_tracking" && c.params.action === "clear"), false);

    rpcCalls.length = 0;
    const m2Retry = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: m2Data.epoch,
      recording_id: "rec_chunked_track",
      start_step: m2Data.next_start_step,
      max_ticks: 200,
    });
    assert.equal(m2Retry.ok, true, JSON.stringify(m2Retry));
    assert.equal((m2Retry.data as { complete: boolean }).complete, true);
    assert.equal(rpcCalls[0]?.method, "replay_tracking");
    assert.equal(rpcCalls[0]?.params.action, "load");

    // Round 5 / Sol M1 Case A: direct disconnect before continuation fails with REPLAY_INTERRUPTED (no auto-reconnect/resume/advance).
    const m1Part1A = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: (m2Retry.data as { epoch: number }).epoch,
      recording_id: "rec_chunked_track",
      start_step: 0,
      max_ticks: 274,
    });
    assert.equal(m1Part1A.ok, true, JSON.stringify(m1Part1A));
    const m1EpochA = (m1Part1A.data as { epoch: number }).epoch;
    for (const s of activeSockets) s.destroy();
    await new Promise((r) => setTimeout(r, 40));

    rpcCalls.length = 0;
    const m1FailA = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: m1EpochA,
      recording_id: "rec_chunked_track",
      start_step: 1,
      max_ticks: 200,
    });
    assert.equal(m1FailA.ok, false);
    assert.equal(m1FailA.error?.code, "REPLAY_INTERRUPTED");
    assert.equal(rpcCalls.length, 0);

    // Round 5 / Sol M1 Case B: disconnect followed by godot_state reconnect still blocks start_step > 0 with REPLAY_INTERRUPTED, while fresh start_step 0 recovers.
    const m1Part1B = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: m1EpochA,
      recording_id: "rec_chunked_track",
      start_step: 0,
      max_ticks: 274,
    });
    assert.equal(m1Part1B.ok, true, JSON.stringify(m1Part1B));
    const m1EpochB = (m1Part1B.data as { epoch: number }).epoch;
    for (const s of activeSockets) s.destroy();
    await new Promise((r) => setTimeout(r, 40));

    const reconnectedState = await host.call("godot_state", { session_id: sessionId });
    assert.equal(reconnectedState.ok, true, JSON.stringify(reconnectedState));

    rpcCalls.length = 0;
    const m1FailB = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: m1EpochB,
      recording_id: "rec_chunked_track",
      start_step: 1,
      max_ticks: 200,
    });
    assert.equal(m1FailB.ok, false);
    assert.equal(m1FailB.error?.code, "REPLAY_INTERRUPTED");
    assert.equal(rpcCalls.some((c) => c.method === "advance"), false);

    const freshRecovery = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: m1EpochB,
      recording_id: "rec_chunked_track",
      start_step: 0,
      max_ticks: 274,
    });
    assert.equal(freshRecovery.ok, true, JSON.stringify(freshRecovery));
    const freshComplete = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: (freshRecovery.data as { epoch: number }).epoch,
      recording_id: "rec_chunked_track",
      start_step: 1,
      max_ticks: 200,
    });
    assert.equal(freshComplete.ok, true, JSON.stringify(freshComplete));

    // Round 5 / Opus L1 + Sol L1: listRecordings exposes markers_truncated.
    fs.writeFileSync(path.join(recDir, "rec_markers_trunc.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      markers_truncated: true,
      steps: [{ kind: "advance", ticks: 10 }],
    }));
    const listedR5 = await host.call("godot_session", { action: "recordings" });
    assert.equal(listedR5.ok, true, JSON.stringify(listedR5));
    const listR5 = (listedR5.data as { recordings: { recording_id: string; markers_truncated?: boolean }[] }).recordings;
    assert.equal(listR5.find((r) => r.recording_id === "rec_markers_trunc")?.markers_truncated, true);
    assert.equal(listR5.find((r) => r.recording_id === "rec_chunked_track")?.markers_truncated, false);

    // Round 6 / Sol M1: checkpoint mismatch (wrong recording at same prefix tick OR wrong zero-tick step) rejects with REPLAY_MISMATCH and preserves parked checkpoint.
    fs.writeFileSync(path.join(recDir, "rec_cp_a.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      steps: [
        { kind: "advance", ticks: 20 },
        { kind: "intent", intent_id: "aux_power", values: { enabled: true } },
        { kind: "intent", intent_id: "main_power", values: { enabled: true } },
        { kind: "advance", ticks: 20 },
      ],
      tracking: {
        version: 1,
        sample_hz: 20,
        frame_count: 3,
        truncated: false,
        frames: [makeTestTrackingFrame(0, 0), makeTestTrackingFrame(0, 20), makeTestTrackingFrame(0, 40)],
      },
    }));
    fs.writeFileSync(path.join(recDir, "rec_cp_b.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      steps: [
        { kind: "advance", ticks: 20 },
        { kind: "advance", ticks: 20 },
      ],
      tracking: {
        version: 1,
        sample_hz: 20,
        frame_count: 3,
        truncated: false,
        frames: [makeTestTrackingFrame(0, 0), makeTestTrackingFrame(0, 20), makeTestTrackingFrame(0, 40)],
      },
    }));
    const cpStartEpoch = (freshComplete.data as { epoch: number }).epoch;
    const cpPart1 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: cpStartEpoch,
      recording_id: "rec_cp_a",
      start_step: 0,
      max_ticks: 20,
    });
    assert.equal(cpPart1.ok, true, JSON.stringify(cpPart1));
    const cpData = cpPart1.data as { epoch: number; next_start_step: number | null; partial: boolean };
    assert.equal(cpData.partial, true);
    assert.equal(cpData.next_start_step, 3);

    rpcCalls.length = 0;
    const wrongRecSameTick = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: cpData.epoch,
      recording_id: "rec_cp_b",
      start_step: 1,
      max_ticks: 20,
    });
    assert.equal(wrongRecSameTick.ok, false);
    assert.equal(wrongRecSameTick.error?.code, "REPLAY_MISMATCH");
    assert.equal(rpcCalls.some((c) => c.method === "replay_tracking" && c.params.action === "clear"), false);

    rpcCalls.length = 0;
    const wrongZeroTickStep = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: cpData.epoch,
      recording_id: "rec_cp_a",
      start_step: 1,
      max_ticks: 20,
    });
    assert.equal(wrongZeroTickStep.ok, false);
    assert.equal(wrongZeroTickStep.error?.code, "REPLAY_MISMATCH");
    assert.equal(rpcCalls.some((c) => c.method === "replay_tracking" && c.params.action === "clear"), false);

    const cpRetry = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: cpData.epoch,
      recording_id: "rec_cp_a",
      start_step: cpData.next_start_step,
      max_ticks: 40,
    });
    assert.equal(cpRetry.ok, true, JSON.stringify(cpRetry));
    assert.equal((cpRetry.data as { complete: boolean }).complete, true);

    // Round 7+8 / Sol M1: manual head_sample intent inside recording clamps lookahead strictly at handoff so tracking replay is chunk-invariant.
    const f2Manual = makeTestTrackingFrame(0, 2);
    (f2Manual.head as Record<string, unknown>).yaw = 0.6;
    fs.writeFileSync(path.join(recDir, "rec_manual_xr.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      steps: [
        { kind: "advance", ticks: 1 },
        { kind: "intent", intent_id: "head_sample", values: { yaw: 0.4, pitch: 0, roll: 0, valid: true } },
        { kind: "advance", ticks: 1 },
      ],
      tracking: {
        version: 1,
        sample_hz: 20,
        frame_count: 2,
        truncated: false,
        frames: [makeTestTrackingFrame(0, 0), f2Manual],
      },
    }));

    rpcCalls.length = 0;
    const manualOne = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: cpData.epoch,
      recording_id: "rec_manual_xr",
      start_step: 0,
      max_ticks: 10,
    });
    assert.equal(manualOne.ok, true, JSON.stringify(manualOne));
    const mOneData = manualOne.data as { epoch: number; tracking_frames_replayed: number };
    assert.equal(mOneData.tracking_frames_replayed, 1);
    const manualOneLoads = rpcCalls.filter((c) => c.method === "replay_tracking" && c.params.action === "load");
    assert.equal(manualOneLoads.length, 1);
    assert.deepEqual((manualOneLoads[0]!.params.frames as { t: number }[]).map((f) => f.t), [0]);
    assert.equal(rpcCalls.some((c) => c.method === "replay_tracking" && c.params.action === "clear"), false);

    rpcCalls.length = 0;
    const manualSplit1 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: mOneData.epoch,
      recording_id: "rec_manual_xr",
      start_step: 0,
      max_ticks: 1,
    });
    assert.equal(manualSplit1.ok, true, JSON.stringify(manualSplit1));
    const ms1Data = manualSplit1.data as { epoch: number; partial: boolean; next_start_step: number | null; tracking_frames_replayed: number };
    assert.equal(ms1Data.partial, true);
    assert.equal(ms1Data.next_start_step, 2);
    assert.equal(ms1Data.tracking_frames_replayed, 1);
    const manualSplitLoads = rpcCalls.filter((c) => c.method === "replay_tracking" && c.params.action === "load");
    assert.equal(manualSplitLoads.length, 1);
    assert.deepEqual((manualSplitLoads[0]!.params.frames as { t: number }[]).map((f) => f.t), [0]);
    assert.equal(rpcCalls.some((c) => c.method === "replay_tracking" && c.params.action === "clear"), false);

    rpcCalls.length = 0;
    const manualSplit2 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: ms1Data.epoch,
      recording_id: "rec_manual_xr",
      start_step: ms1Data.next_start_step,
      max_ticks: 10,
    });
    assert.equal(manualSplit2.ok, true, JSON.stringify(manualSplit2));
    const ms2Data = manualSplit2.data as { complete: boolean; tracking_frames_replayed: number };
    assert.equal(ms2Data.complete, true);
    assert.equal(ms2Data.tracking_frames_replayed, 0);
    assert.equal(rpcCalls.filter((c) => c.method === "replay_tracking").length, 0);
    assert.equal(rpcCalls.some((c) => c.method === "snapshot"), true);

    // Round 9+10 / Sol M1 + Sol R9 L1: Godot-valid pause/unpause continuation split across stepBudget preserves paused=true and gripped=false without apply_tick, while advancing while paused rejects with PAUSED.
    const pauseFillerSteps = Array.from({ length: 1996 }, () => ({
      kind: "intent",
      intent_id: "aux_power",
      values: { enabled: true },
    }));
    fs.writeFileSync(path.join(recDir, "rec_pause_cont.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      steps: [
        { kind: "advance", ticks: 2 },
        ...pauseFillerSteps,
        { kind: "intent", intent_id: "cockpit_command", values: { command: "pause" } },
        { kind: "intent", intent_id: "cockpit_command", values: { command: "pause" } },
        { kind: "advance", ticks: 2 },
      ],
      tracking: {
        version: 1,
        sample_hz: 20,
        frame_count: 3,
        truncated: false,
        frames: [
          makeTestTrackingFrame(0, 0),
          makeTestTrackingFrame(0, 2),
          makeTestTrackingFrame(0, 4),
        ],
      },
    }));
    rpcCalls.length = 0;
    const pCont1Res = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: ms1Data.epoch,
      recording_id: "rec_pause_cont",
      start_step: 0,
      max_ticks: 10,
    });
    assert.equal(pCont1Res.ok, true, JSON.stringify(pCont1Res));
    const pCont1 = pCont1Res.data as {
      epoch: number;
      partial: boolean;
      next_start_step: number | null;
      trace: { label?: string; sections?: { interaction?: { user_paused?: boolean; left?: { gripped?: boolean } } } }[];
    };
    assert.equal(pCont1.partial, true);
    assert.equal(pCont1.next_start_step, 1998);
    assert.equal(pCont1.trace[pCont1.trace.length - 1]?.label, "replay_end");
    assert.equal(pCont1.trace[pCont1.trace.length - 1]?.sections?.interaction?.user_paused, true);
    assert.equal(pCont1.trace[pCont1.trace.length - 1]?.sections?.interaction?.left?.gripped, false);
    const pCont1Status = await host.call("godot_session", { action: "status", session_id: sessionId });
    assert.equal((pCont1Status.data as { paused?: boolean }).paused, true);

    rpcCalls.length = 0;
    const pCont2Res = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: pCont1.epoch,
      recording_id: "rec_pause_cont",
      start_step: pCont1.next_start_step,
      max_ticks: 10,
    });
    assert.equal(pCont2Res.ok, true, JSON.stringify(pCont2Res));
    const pCont2Data = pCont2Res.data as {
      complete: boolean;
      trace: { label?: string; sections?: { interaction?: { user_paused?: boolean } } }[];
    };
    assert.equal(pCont2Data.complete, true);
    assert.equal(pCont2Data.trace[pCont2Data.trace.length - 1]?.sections?.interaction?.user_paused, false);
    const pCont2Status = await host.call("godot_session", { action: "status", session_id: sessionId });
    assert.equal((pCont2Status.data as { paused?: boolean }).paused, false);
    assert.equal(rpcCalls[0]?.method, "replay_tracking");
    assert.equal(rpcCalls[0]?.params.action, "load");
    assert.equal(rpcCalls[0]?.params.expected_tick, 2);
    assert.equal(rpcCalls[0]?.params.segment, 0);
    assert.equal(rpcCalls[0]?.params.apply_tick, undefined);
    assert.equal(rpcCalls[rpcCalls.length - 1]?.method, "replay_tracking");
    assert.equal(rpcCalls[rpcCalls.length - 1]?.params.action, "clear");

    fs.writeFileSync(path.join(recDir, "rec_pause_advance_fail.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      steps: [
        { kind: "advance", ticks: 2 },
        { kind: "intent", intent_id: "cockpit_command", values: { command: "pause" } },
        { kind: "advance", ticks: 2 },
      ],
      tracking: {
        version: 1,
        sample_hz: 20,
        frame_count: 2,
        truncated: false,
        frames: [makeTestTrackingFrame(0, 0), makeTestTrackingFrame(0, 4)],
      },
    }));
    const pauseAdvanceFail = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: pCont1.epoch,
      recording_id: "rec_pause_advance_fail",
      start_step: 0,
      max_ticks: 10,
    });
    assert.equal(pauseAdvanceFail.ok, false);
    assert.equal(pauseAdvanceFail.error?.code, "PAUSED");

    // Round 12 / Sol R11 Medium: F9 mid-run recordings defer tracking apply until right after the preamble finishes (both explicit preamble_step_count and legacy inferred), whereas non-F9 recordings apply immediately at reset and continuations omit apply.
    fs.writeFileSync(path.join(recDir, "rec_f9_head.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      started_mid_run: true,
      preamble_step_count: 2,
      steps: [
        { kind: "intent", intent_id: "turn_mode", values: { mode: "head" } },
        { kind: "intent", intent_id: "set_tuning", values: { name: "arm_scale", value: 1.5 } },
        { kind: "advance", ticks: 2 },
        { kind: "advance", ticks: 2 },
      ],
      tracking: {
        version: 1,
        sample_hz: 20,
        frame_count: 3,
        truncated: false,
        frames: [
          makeTestTrackingFrame(0, 0),
          makeTestTrackingFrame(0, 2),
          makeTestTrackingFrame(0, 4),
        ],
      },
    }));
    rpcCalls.length = 0;
    const f9p1 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: pCont1.epoch + 1,
      recording_id: "rec_f9_head",
      start_step: 0,
      max_ticks: 2,
    });
    assert.equal(f9p1.ok, true, JSON.stringify(f9p1));
    const f9p1Data = f9p1.data as { epoch: number; partial: boolean; next_start_step: number | null };
    assert.equal(f9p1Data.partial, true);
    assert.equal(f9p1Data.next_start_step, 3);
    const f9LoadIdx = rpcCalls.findIndex((c) => c.method === "replay_tracking" && c.params.action === "load");
    const f9TurnIdx = rpcCalls.findIndex((c) => c.method === "enqueue_intent" && c.params.intent_id === "turn_mode");
    const f9TuneIdx = rpcCalls.findIndex((c) => c.method === "enqueue_intent" && c.params.intent_id === "set_tuning");
    const f9ApplyIdx = rpcCalls.findIndex((c) => c.method === "replay_tracking" && c.params.action === "apply");
    const f9AdvIdx = rpcCalls.findIndex((c) => c.method === "advance");
    assert.ok(f9LoadIdx >= 0 && f9TurnIdx > f9LoadIdx && f9TuneIdx > f9TurnIdx && f9ApplyIdx > f9TuneIdx && f9AdvIdx > f9ApplyIdx, JSON.stringify(rpcCalls));
    assert.equal(rpcCalls[f9LoadIdx]?.params.apply_tick, undefined);
    assert.equal(rpcCalls[f9ApplyIdx]?.params.expected_tick, 0);
    assert.equal(rpcCalls[f9ApplyIdx]?.params.commit_preamble, true);

    rpcCalls.length = 0;
    const f9p2 = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: f9p1Data.epoch,
      recording_id: "rec_f9_head",
      start_step: f9p1Data.next_start_step,
      max_ticks: 10,
    });
    assert.equal(f9p2.ok, true, JSON.stringify(f9p2));
    const f9Load2 = rpcCalls.find((c) => c.method === "replay_tracking" && c.params.action === "load");
    assert.equal(f9Load2?.params.apply_tick, undefined);
    assert.equal(rpcCalls.some((c) => c.method === "replay_tracking" && c.params.action === "apply"), false);

    fs.writeFileSync(path.join(recDir, "rec_f9_legacy.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      started_mid_run: true,
      steps: [
        { kind: "intent", intent_id: "turn_mode", values: { mode: "head" } },
        { kind: "intent", intent_id: "aux_power", values: { enabled: true } },
        { kind: "intent", intent_id: "set_tuning", values: { name: "arm_scale", value: 1.5 } },
        { kind: "advance", ticks: 2 },
      ],
      tracking: {
        version: 1,
        sample_hz: 20,
        frame_count: 2,
        truncated: false,
        frames: [makeTestTrackingFrame(0, 0), makeTestTrackingFrame(0, 2)],
      },
    }));
    rpcCalls.length = 0;
    const f9Leg = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: f9p1Data.epoch,
      recording_id: "rec_f9_legacy",
      start_step: 0,
      max_ticks: 10,
    });
    assert.equal(f9Leg.ok, true, JSON.stringify(f9Leg));
    const f9LegEpoch = (f9Leg.data as { epoch: number }).epoch;
    const legLoadIdx = rpcCalls.findIndex((c) => c.method === "replay_tracking" && c.params.action === "load");
    const legTuneIdx = rpcCalls.findIndex((c) => c.method === "enqueue_intent" && c.params.intent_id === "set_tuning");
    const legApplyIdx = rpcCalls.findIndex((c) => c.method === "replay_tracking" && c.params.action === "apply");
    const legAdvIdx = rpcCalls.findIndex((c) => c.method === "advance");
    assert.ok(legLoadIdx >= 0 && legTuneIdx > legLoadIdx && legApplyIdx > legTuneIdx && legAdvIdx > legApplyIdx, JSON.stringify(rpcCalls));
    assert.equal(rpcCalls[legLoadIdx]?.params.apply_tick, undefined);

    fs.writeFileSync(path.join(recDir, "rec_normal_head.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      started_mid_run: false,
      steps: [
        { kind: "intent", intent_id: "turn_mode", values: { mode: "head" } },
        { kind: "advance", ticks: 2 },
      ],
      tracking: {
        version: 1,
        sample_hz: 20,
        frame_count: 2,
        truncated: false,
        frames: [makeTestTrackingFrame(0, 0), makeTestTrackingFrame(0, 2)],
      },
    }));
    rpcCalls.length = 0;
    const normHead = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: f9LegEpoch,
      recording_id: "rec_normal_head",
      start_step: 0,
      max_ticks: 10,
    });
    assert.equal(normHead.ok, true, JSON.stringify(normHead));
    const normEpoch = (normHead.data as { epoch: number }).epoch;
    const normLoad = rpcCalls.find((c) => c.method === "replay_tracking" && c.params.action === "load");
    assert.equal(normLoad?.params.apply_tick, 0);
    assert.equal(rpcCalls.some((c) => c.method === "replay_tracking" && c.params.action === "apply"), false);

    // Invalid preamble_step_count cases reject before any RPC.
    fs.writeFileSync(path.join(recDir, "rec_bad_pre_nonmid.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      started_mid_run: false,
      preamble_step_count: 1,
      steps: [{ kind: "intent", intent_id: "turn_mode", values: { mode: "head" } }],
    }));
    fs.writeFileSync(path.join(recDir, "rec_bad_pre_type.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      started_mid_run: true,
      preamble_step_count: "1",
      steps: [{ kind: "intent", intent_id: "turn_mode", values: { mode: "head" } }],
    }));
    fs.writeFileSync(path.join(recDir, "rec_bad_pre_adv.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      started_mid_run: true,
      preamble_step_count: 2,
      steps: [
        { kind: "intent", intent_id: "turn_mode", values: { mode: "head" } },
        { kind: "advance", ticks: 2 },
      ],
    }));
    for (const badPreId of ["rec_bad_pre_nonmid", "rec_bad_pre_type", "rec_bad_pre_adv"]) {
      rpcCalls.length = 0;
      const badPreRes = await host.call("godot_sequence", {
        action: "replay",
        session_id: sessionId,
        lease,
        expected_epoch: normEpoch,
        recording_id: badPreId,
        start_step: 0,
        max_ticks: 10,
      });
      assert.equal(badPreRes.ok, false, badPreId);
      assert.equal(badPreRes.error?.code, "INVALID_REQUEST", badPreId);
      assert.equal(rpcCalls.length, 0, badPreId);
    }

    // Round 13 / Sol R12 Medium: untracked F9 recordings still invoke action=apply with commit_preamble=true after preamble and fall back cleanly on UNKNOWN_METHOD.
    fs.writeFileSync(path.join(recDir, "rec_f9_untracked.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      started_mid_run: true,
      preamble_step_count: 2,
      steps: [
        { kind: "intent", intent_id: "turn_mode", values: { mode: "head" } },
        { kind: "intent", intent_id: "aux_power", values: { enabled: true } },
        { kind: "advance", ticks: 2 },
      ],
    }));
    rpcCalls.length = 0;
    const f9Untrack = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: normEpoch,
      recording_id: "rec_f9_untracked",
      start_step: 0,
      max_ticks: 10,
    });
    assert.equal(f9Untrack.ok, true, JSON.stringify(f9Untrack));
    const f9UntrackEpoch = (f9Untrack.data as { epoch: number }).epoch;
    assert.equal(rpcCalls.some((c) => c.method === "replay_tracking" && c.params.action === "load"), false);
    const untrackAuxIdx = rpcCalls.findIndex((c) => c.method === "enqueue_intent" && c.params.intent_id === "aux_power");
    const untrackApplyIdx = rpcCalls.findIndex((c) => c.method === "replay_tracking" && c.params.action === "apply");
    const untrackAdvIdx = rpcCalls.findIndex((c) => c.method === "advance");
    assert.ok(untrackAuxIdx >= 0 && untrackApplyIdx > untrackAuxIdx && untrackAdvIdx > untrackApplyIdx, JSON.stringify(rpcCalls));
    assert.equal(rpcCalls[untrackApplyIdx]?.params.commit_preamble, true);
    assert.equal(rpcCalls[untrackApplyIdx]?.params.expected_tick, 0);

    returnUnknownMethod = true;
    const f9UntrackLegacy = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: f9UntrackEpoch,
      recording_id: "rec_f9_untracked",
      start_step: 0,
      max_ticks: 10,
    });
    returnUnknownMethod = false;
    assert.equal(f9UntrackLegacy.ok, true, JSON.stringify(f9UntrackLegacy));
    assert.equal((f9UntrackLegacy.data as { tracking_supported?: boolean }).tracking_supported, false);
    const legacyUntrackEpoch = (f9UntrackLegacy.data as { epoch: number }).epoch;

    // Round 14 / Sol R13 Medium + Low #1: legacy baseline switch-before-turn_mode preamble ordering (tracked, paused, explicit count) flushes latches before turn_mode/pause without skipping events.
    fs.writeFileSync(path.join(recDir, "rec_f9_baseline_legacy.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      started_mid_run: true,
      steps: [
        { kind: "intent", intent_id: "aux_power", values: { enabled: true } },
        { kind: "intent", intent_id: "main_power", values: { enabled: true } },
        { kind: "intent", intent_id: "set_tuning", values: { name: "max_yaw_rate_deg_s", value: 90 } },
        { kind: "intent", intent_id: "turn_mode", values: { mode: "head" } },
        { kind: "intent", intent_id: "set_tuning", values: { name: "arm_motion_gain", value: 1.2 } },
      ],
      tracking: {
        version: 1,
        sample_hz: 20,
        frame_count: 1,
        truncated: false,
        frames: [makeTestTrackingFrame(0, 0)],
      },
    }));
    rpcCalls.length = 0;
    const f9BaseLeg = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: legacyUntrackEpoch,
      recording_id: "rec_f9_baseline_legacy",
      start_step: 0,
      include_events: true,
    });
    assert.equal(f9BaseLeg.ok, true, JSON.stringify(f9BaseLeg));
    const baseLegEpoch = (f9BaseLeg.data as { epoch: number }).epoch;
    const baseLoad = rpcCalls.find((c) => c.method === "replay_tracking" && c.params.action === "load");
    assert.equal(baseLoad?.params.apply_tick, undefined);
    const basePreFlushIdx = rpcCalls.findIndex((c) => c.method === "replay_tracking" && c.params.action === "apply" && c.params.apply_tracking === false);
    const baseTurnIdx = rpcCalls.findIndex((c) => c.method === "enqueue_intent" && c.params.intent_id === "turn_mode");
    const baseGainIdx = rpcCalls.findIndex((c) => c.method === "enqueue_intent" && c.params.intent_id === "set_tuning" && (c.params.values as { name?: string })?.name === "arm_motion_gain");
    const basePostApplyIdx = rpcCalls.findIndex((c) => c.method === "replay_tracking" && c.params.action === "apply" && c.params.apply_tracking === undefined);
    assert.ok(basePreFlushIdx >= 0 && baseTurnIdx > basePreFlushIdx && baseGainIdx > baseTurnIdx && basePostApplyIdx > baseGainIdx, JSON.stringify(rpcCalls));
    assert.equal(rpcCalls[basePreFlushIdx]?.params.commit_preamble, true);
    assert.equal(rpcCalls[basePostApplyIdx]?.params.commit_preamble, true);
    const baseEvents = ((f9BaseLeg.data as { events?: { type?: string }[] }).events ?? []).map((e) => e.type);
    assert.deepEqual(baseEvents, ["reset", "command_applied", "command_applied", "turn_mode_changed"]);

    fs.writeFileSync(path.join(recDir, "rec_f9_baseline_paused.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      started_mid_run: true,
      steps: [
        { kind: "intent", intent_id: "cockpit_command", values: { command: "pause" } },
        { kind: "intent", intent_id: "aux_power", values: { enabled: true } },
        { kind: "intent", intent_id: "turn_mode", values: { mode: "head" } },
        { kind: "intent", intent_id: "set_tuning", values: { name: "arm_motion_gain", value: 1.2 } },
      ],
    }));
    rpcCalls.length = 0;
    const f9BasePaused = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: baseLegEpoch,
      recording_id: "rec_f9_baseline_paused",
      start_step: 0,
    });
    assert.equal(f9BasePaused.ok, true, JSON.stringify(f9BasePaused));
    const basePausedEpoch = (f9BasePaused.data as { epoch: number }).epoch;
    const pausedPreFlushIdx = rpcCalls.findIndex((c) => c.method === "replay_tracking" && c.params.action === "apply" && c.params.apply_tracking === false);
    const pausedTurnIdx = rpcCalls.findIndex((c) => c.method === "enqueue_intent" && c.params.intent_id === "turn_mode");
    const pausedPostApplyIdx = rpcCalls.findIndex((c) => c.method === "replay_tracking" && c.params.action === "apply" && c.params.apply_tracking === undefined);
    assert.ok(pausedPreFlushIdx >= 0 && pausedTurnIdx > pausedPreFlushIdx && pausedPostApplyIdx > pausedTurnIdx, JSON.stringify(rpcCalls));

    fs.writeFileSync(path.join(recDir, "rec_f9_explicit_sw_first.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      started_mid_run: true,
      preamble_step_count: 2,
      steps: [
        { kind: "intent", intent_id: "aux_power", values: { enabled: true } },
        { kind: "intent", intent_id: "turn_mode", values: { mode: "head" } },
      ],
    }));
    rpcCalls.length = 0;
    const f9ExpSwFirst = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: basePausedEpoch,
      recording_id: "rec_f9_explicit_sw_first",
      start_step: 0,
    });
    assert.equal(f9ExpSwFirst.ok, true, JSON.stringify(f9ExpSwFirst));
    const expSwEpoch = (f9ExpSwFirst.data as { epoch: number }).epoch;
    const expPreFlushIdx = rpcCalls.findIndex((c) => c.method === "replay_tracking" && c.params.action === "apply" && c.params.apply_tracking === false);
    const expTurnIdx = rpcCalls.findIndex((c) => c.method === "enqueue_intent" && c.params.intent_id === "turn_mode");
    const expPostApplyIdx = rpcCalls.findIndex((c) => c.method === "replay_tracking" && c.params.action === "apply" && c.params.apply_tracking === undefined);
    assert.ok(expPreFlushIdx >= 0 && expTurnIdx > expPreFlushIdx && expPostApplyIdx > expTurnIdx, JSON.stringify(rpcCalls));

    fs.writeFileSync(path.join(recDir, "rec_f9_zero_adv_events.json"), JSON.stringify({
      format: "godot-mcp-recording-v1",
      scenario_id: "cold_start_v1",
      seed: 12345,
      started_mid_run: true,
      preamble_step_count: 2,
      steps: [
        { kind: "intent", intent_id: "turn_mode", values: { mode: "head" } },
        { kind: "intent", intent_id: "aux_power", values: { enabled: true } },
      ],
    }));
    const f9ZeroEv = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: expSwEpoch,
      recording_id: "rec_f9_zero_adv_events",
      start_step: 0,
      include_events: true,
    });
    assert.equal(f9ZeroEv.ok, true, JSON.stringify(f9ZeroEv));
    const zeroEvEpoch = (f9ZeroEv.data as { epoch: number }).epoch;
    const zeroEvTypes = ((f9ZeroEv.data as { events?: { seq?: number; type?: string }[] }).events ?? []);
    assert.deepEqual(zeroEvTypes.map((e) => e.type), ["reset", "turn_mode_changed", "command_applied"]);
    assert.deepEqual(zeroEvTypes.map((e) => e.seq), [1, 2, 3]);

    // Round 6 / Sol L3 + Round 7 / Sol L2: in-flight TCP disconnect and TCP RST (ECONNRESET) during replay advance while engine stays alive return REPLAY_INTERRUPTED with restart guidance.
    dropOnAdvance = true;
    const midDrop = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: zeroEvEpoch,
      recording_id: "rec_chunked_track",
      start_step: 0,
      max_ticks: 274,
    });
    dropOnAdvance = false;
    assert.equal(midDrop.ok, false);
    assert.equal(midDrop.error?.code, "REPLAY_INTERRUPTED");
    assert.match(midDrop.error?.message ?? "", /while the engine remained alive.*start_step 0/i);

    resetOnAdvance = true;
    const rstDrop = await host.call("godot_sequence", {
      action: "replay",
      session_id: sessionId,
      lease,
      expected_epoch: zeroEvEpoch + 1,
      recording_id: "rec_chunked_track",
      start_step: 0,
      max_ticks: 274,
    });
    resetOnAdvance = false;
    assert.equal(rstDrop.ok, false);
    assert.equal(rstDrop.error?.code, "REPLAY_INTERRUPTED");
    assert.match(rstDrop.error?.message ?? "", /while the engine remained alive.*start_step 0/i);
  } finally {
    await host.close();
    await server.close();
    if (prevAllowed === undefined) delete process.env.GODOT_MCP_ALLOWED_ROOTS;
    else process.env.GODOT_MCP_ALLOWED_ROOTS = prevAllowed;
    restoreEnv(prevArtifact, prevRun);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function envelope(id: string, result: Record<string, unknown>, sessionId = "sess"): string {
  return JSON.stringify({
    v: 1,
    id,
    session_id: sessionId,
    instance_id: "inst",
    ok: true,
    result,
    error: null,
  });
}

function frameServer(onConnection: (socket: net.Socket) => void): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      onConnection(socket);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        port,
        close: () => {
          for (const socket of sockets) socket.destroy();
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
    server.on("error", reject);
  });
}

function waitForText(child: ChildProcess, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (!buf.includes(text)) return;
      child.stdout?.off("data", onData);
      resolve();
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
    });
    child.once("exit", (code) => reject(new Error(`child exited ${code}: ${buf}`)));
  });
}

function writeSession(root: string, overrides: Record<string, unknown>): void {
  const sessionId = String(overrides.session_id);
  const dir = path.join(root, "state", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const record = {
    session_id: sessionId,
    project_id: "p_unit",
    project_path: path.join(root, "missing-project"),
    validation_id: "val_unit",
    source_digest: "previously-stored-digest",
    scene_id: "fixture_main",
    mode: "headless",
    controlled: true,
    lifecycle: "ready",
    pid: null,
    instance_id: null,
    port: null,
    engine_version: "test",
    renderer: null,
    bridge_protocol: 1,
    epoch: 1,
    tick: 0,
    launched_by_run_id: "run_unit_owner_a",
    created_at: new Date().toISOString(),
    last_heartbeat: null,
    pending_request_ids: [],
    exit_code: null,
    log_tail: "",
    log_path: "",
    lease: null,
    paused: false,
    snapshot_stale: true,
    last_snapshot: null,
    debug_faults: false,
    ignore_stop: false,
    stop_deadline_ms: 1000,
    escalated: false,
    launched_by_tool: true,
    abandoned: false,
    process_start: null,
    inputs_need_clear: false,
    expired_lease_token: null,
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, `${sessionId}.json`), JSON.stringify(record, null, 2));
}

function readSession(root: string, sessionId: string): { lease: { token?: string } | null } {
  return JSON.parse(fs.readFileSync(path.join(root, "state", "sessions", `${sessionId}.json`), "utf8")) as { lease: { token?: string } | null };
}

function mkdtempReal(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(dir) : fs.realpathSync(dir);
}

function restoreEnv(artifact: string | undefined, run: string | undefined): void {
  if (artifact === undefined) delete process.env.GODOT_MCP_ARTIFACT_ROOT;
  else process.env.GODOT_MCP_ARTIFACT_ROOT = artifact;
  if (run === undefined) delete process.env.GODOT_MCP_RUN_ID;
  else process.env.GODOT_MCP_RUN_ID = run;
}

test("a second host cannot open a run id that is already owned", async () => {
  const root = mkdtempReal("godot-mcp-runlock-");
  const previousArtifact = process.env.GODOT_MCP_ARTIFACT_ROOT;
  const previousRun = process.env.GODOT_MCP_RUN_ID;
  process.env.GODOT_MCP_ARTIFACT_ROOT = root;
  delete process.env.GODOT_MCP_RUN_ID;
  const first = new Host(loadConfig({ killOnClose: false, runId: "run_lock_same_id" }));
  try {
    assert.throws(
      () => new Host(loadConfig({ killOnClose: false, runId: "run_lock_same_id" })),
      (err: unknown) => (err as { code?: string }).code === "HOST_BUSY",
    );
  } finally {
    await first.close();
    restoreEnv(previousArtifact, previousRun);
  }
});

test("the source digest covers the same scripts that validation checks", () => {
  const root = mkdtempReal("godot-mcp-digest-tools-");
  fs.writeFileSync(path.join(root, "project.godot"), 'config/name="Digest Tools"\n');
  fs.mkdirSync(path.join(root, "addons", "tools"), { recursive: true });
  const helper = path.join(root, "addons", "tools", "helper.gd");
  fs.writeFileSync(helper, "extends Node\n");
  assert.ok(listGdScripts(root).includes("addons/tools/helper.gd"), "addon tools scripts are checked");
  const before = sourceDigest(root, "4.7.2", { pipeline: "v0" });
  fs.writeFileSync(helper, "extends Node\nvar changed := true\n");
  assert.notEqual(sourceDigest(root, "4.7.2", { pipeline: "v0" }), before, "editing a checked script invalidates validation");
});

test("a failed manifest write leaves the committed index authoritative", () => {
  const root = mkdtempReal("godot-mcp-manifest-");
  const run = path.join(root, "run");
  const store = new ArtifactStore(run, "run_manifest", 1024 * 1024);
  // Occupy the derived manifest path with a directory so its atomic rename fails.
  fs.mkdirSync(path.join(run, "manifest.json"));
  const record = store.put("log", Buffer.from("hello"), "text/plain");
  assert.ok(fs.existsSync(path.join(run, "files", record.artifact_id)), "artifact file survives");
  const index = JSON.parse(fs.readFileSync(path.join(run, "artifact-index.json"), "utf8")) as Array<{ artifact_id: string }>;
  assert.ok(index.some((item) => item.artifact_id === record.artifact_id), "index committed before the manifest");
  const reopened = new ArtifactStore(run, "run_manifest", 1024 * 1024);
  assert.ok(reopened.get(record.artifact_id), "reloaded index still resolves the stored file");
});

test("a failed engine spawn reports a coded error instead of an unhandled child error", async () => {
  const missing = path.join(os.tmpdir(), "godot-mcp-no-such-engine.exe");
  let thrown: unknown = null;
  try {
    spawnEngine(missing, ["--version"], { cwd: os.tmpdir(), logPath: path.join(os.tmpdir(), "godot-mcp-spawn.log") });
  } catch (err) {
    thrown = err;
  }
  assert.equal((thrown as { code?: string }).code, "PROCESS_FAILED");
  // Let the async 'error' event fire; an unhandled one aborts the whole runner.
  await new Promise((resolve) => setTimeout(resolve, 250));
});
