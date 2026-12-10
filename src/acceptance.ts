import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { packageRootFromHere, loadConfig } from "./config.js";
import { Host, type StartOptions } from "./host.js";
import { runMcpSmoke } from "./mcp-smoke.js";
import {
  COLD_SCENARIO,
  COLD_SEED,
  MOVE_DISPLACEMENT_TOLERANCE_M,
  VELOCITY_TOLERANCE_MPS,
  ZERO_DISPLACEMENT_TOLERANCE_M,
  compareVector,
  fixtureMarker,
} from "./oracle.js";
import { inspectPng, isNonblank } from "./png.js";
import { pidAlive } from "./lock.js";
import { childEnv } from "./env.js";
import { fixtureRoot } from "./layout.js";
import { fail, succeed, type ToolResult } from "./result.js";

interface CaseResult {
  name: string;
  ok: boolean;
  error?: string;
}

export async function runAcceptance(): Promise<ToolResult> {
  const packageRoot = packageRootFromHere();
  const config = loadConfig({
    detachProcesses: false,
    killOnClose: true,
    runId: `accept_${Date.now().toString(36)}`,
  });
  const host = new Host(config);
  host.leaseTtlMs = 120_000;
  const cases: CaseResult[] = [];
  const evidence: Record<string, unknown> = { run_dir: config.runDir };
  const fixtureSrc = fixtureRoot();
  const copy = path.join(config.runDir, "scratch", "fixture");
  try {
    await run(cases, "mcp_smoke", async () => {
      evidence.mcp = await runMcpSmoke();
    });
    await run(cases, "schema_and_empty_discovery", async () => {
      const empty = path.join(config.runDir, "scratch", "empty-root");
      fs.mkdirSync(empty, { recursive: true });
      const discovered = await host.call("godot_projects", { roots: [empty] });
      assert(discovered.ok, "empty discovery should succeed", discovered);
      const projects = (discovered.data as { projects: unknown[] }).projects;
      assert(projects.length === 0, "empty root must not invent a project", discovered.data);
      const extra = await host.call("godot_projects", { roots: [empty], extra: true });
      assert(!extra.ok && extra.error?.code === "INVALID_REQUEST", "additional properties are rejected", extra);
      const range = await cli(packageRoot, ["intent", "--session-id", "sess", "--lease", "lease", "--expected-epoch", "1", "--intent-id", "move", "--forward", "2", "--strafe", "0", "--hold-ticks", "10"]);
      assert(range.code === 2, "out-of-range intent exits 2", range);
      const bad = compareVector([0, 0, -2], [1, 0, 0], MOVE_DISPLACEMENT_TOLERANCE_M);
      const child = await cli(packageRoot, ["check-displacement", "--expected", "1,0,0", "--actual", "0,0,-2", "--tolerance", "0.001"]);
      assert(child.code === 1, "wrong displacement exits 1", child);
      assert(child.stdout.includes("expected") && child.stdout.includes("actual") && child.stdout.includes("tolerance"), "assertion report names expected, actual, and tolerance", child.stdout);
      assert(!bad.ok, "in-process comparator agrees the wrong vector fails");
    });
    copyFixture(fixtureSrc, copy);
    const simPath = path.join(copy, "scripts", "fixture_sim.gd");
    const original = fs.readFileSync(simPath);
    const brokenLine = injectParseError(simPath);
    const found = await host.call("godot_projects", { roots: [copy] });
    assert(found.ok, "copied fixture should be discovered", found);
    const projectId = (found.data as { projects: { project_id: string }[] }).projects[0]?.project_id;
    assert(projectId, "discovery returned a project id", found.data);
    let failedValidation = "";
    await run(cases, "parse_error_refuses_launch", async () => {
      const validated = await host.call("godot_validate", { project_id: projectId });
      assert(!validated.ok, "parse error must fail validation", validated);
      const diagnostics = (validated.error?.details as { diagnostics?: { file: string | null; line: number | null; code: string }[] })?.diagnostics ?? [];
      const parse = diagnostics.find((item) => item.code === "PARSE_ERROR" && (item.file ?? "").endsWith("fixture_sim.gd") && item.line === brokenLine);
      assert(parse, "diagnostic includes the injected file and line", diagnostics);
      const linked = await host.call("godot_artifact", {
        artifact_id: String((parse as { raw_log_artifact_id?: string }).raw_log_artifact_id),
        offset: 0,
        length: 262144,
      });
      assert(linked.ok, "parse diagnostic links its own raw log", linked);
      const rawText = Buffer.from(String((linked.data as { data_b64?: string }).data_b64 ?? ""), "base64").toString("utf8");
      assert(rawText.includes("===== check-only res://scripts/fixture_sim.gd ====="), "raw log is the check-only output for the failing script", rawText.slice(0, 400));
      assert(rawText.includes("Parse Error") || rawText.includes("PARSE"), "raw check-only log contains the parse error", rawText.slice(0, 800));
      assert((validated.artifacts ?? []).length > 0, "raw log artifact was returned", validated.artifacts);
      failedValidation = String((validated.error?.details as { validation_id?: string })?.validation_id ?? "");
      const before = host.ownedPids().length;
      const launched = await host.call("godot_session", {
        action: "start",
        project_id: projectId,
        validation_id: failedValidation,
        scene_id: "fixture_main",
        mode: "headless",
        controlled: true,
      });
      assert(!launched.ok && launched.error?.code === "VALIDATION_FAILED", "failed validation cannot launch", launched);
      assert((launched.error?.details as { process_started?: boolean })?.process_started === false, "no engine process was started", launched);
      assert(host.ownedPids().length === before, "owned pid set did not grow");
    });
    let validationId = "";
    let sessionId = "";
    let lease = "";
    await run(cases, "repair_stale_validation_and_ready", async () => {
      fs.writeFileSync(simPath, original);
      const repaired = await host.call("godot_validate", { project_id: projectId });
      assert(repaired.ok, "repaired project validates", repaired);
      const firstId = String((repaired.data as { validation_id: string }).validation_id);
      const firstDigest = String((repaired.data as { digest: string }).digest);
      fs.appendFileSync(simPath, "\n# digest touch\n");
      const stale = await host.startSession({
        project_id: projectId!,
        validation_id: firstId,
        scene_id: "fixture_main",
        mode: "headless",
        controlled: true,
      });
      assert(!stale.ok && stale.error?.code === "SOURCE_CHANGED", "stale validation is rejected", stale);
      assert((stale.error?.details as { process_started?: boolean })?.process_started === false, "stale launch starts no process", stale);
      const fresh = await host.call("godot_validate", { project_id: projectId });
      assert(fresh.ok, "revalidation passes", fresh);
      validationId = String((fresh.data as { validation_id: string }).validation_id);
      const digest = String((fresh.data as { digest: string }).digest);
      assert(digest !== firstDigest, "source edit changed the digest");
      const started = await start(host, {
        project_id: projectId!,
        validation_id: validationId,
        scene_id: "fixture_main",
        mode: "headless",
        controlled: true,
      });
      sessionId = String((started.data as { session_id: string }).session_id);
      lease = String((started.data as { lease: string }).lease);
      assert((started.data as { fresh_state_available?: boolean }).fresh_state_available === true, "ready session is authenticated", started.data);
      assert((started.data as { source_digest?: string }).source_digest === digest, "running digest matches validation", started.data);
    });
    await run(cases, "cold_oracle_reset_and_replay", async () => {
      const cold = await stateOf(host, sessionId);
      assert((cold.sections as { systems: { aux_power: string; restraint: string } }).systems.aux_power === "off", "cold aux power is off", cold);
      assert((cold.sections as { systems: { restraint: string } }).systems.restraint === "engaged", "cold restraint is engaged", cold);
      assert((cold.sections as { scenario: { seed: number; scenario_id: string } }).scenario.seed === COLD_SEED, "cold seed", cold);
      assert((cold.sections as { scenario: { scenario_id: string } }).scenario.scenario_id === COLD_SCENARIO, "cold scenario", cold);
      const first = await playOracle(host, sessionId, lease, Number(cold.epoch));
      const reset = await host.call("godot_scenario", {
        action: "reset",
        session_id: sessionId,
        lease,
        expected_epoch: first.epoch,
        scenario_id: COLD_SCENARIO,
        seed: COLD_SEED,
      });
      assert(reset.ok, "reset for replay", reset);
      const secondEpoch = Number((reset.data as { epoch: number }).epoch);
      const second = await playOracle(host, sessionId, lease, secondEpoch);
      assert(second.trace === first.trace, "replay event trace matches", { first: first.trace, second: second.trace });
      const other = await host.call("godot_scenario", {
        action: "reset",
        session_id: sessionId,
        lease,
        expected_epoch: second.epoch,
        scenario_id: COLD_SCENARIO,
        seed: 999,
      });
      assert(other.ok, "different seed reset", other);
      const marker = Number((other.data as { marker: number }).marker);
      assert(marker === fixtureMarker(999), "marker matches the documented LCG", { marker, expected: fixtureMarker(999) });
      assert(marker !== fixtureMarker(COLD_SEED), "different seed changes the marker");
      const staleEpoch = await host.call("godot_scenario", {
        action: "advance",
        session_id: sessionId,
        lease,
        expected_epoch: second.epoch,
        ticks: 1,
      });
      assert(!staleEpoch.ok && staleEpoch.error?.code === "EPOCH_MISMATCH", "pre-reset epoch is rejected", staleEpoch);
    });
    await run(cases, "readers_writers_and_lease_expiry", async () => {
      const [left, right] = await Promise.all([
        host.call("godot_state", { session_id: sessionId }),
        host.call("godot_state", { session_id: sessionId }),
      ]);
      assert(left.ok && right.ok, "two readers can observe state", { left, right });
      const idleRival = await cli(packageRoot, ["session", "renew", "--session-id", sessionId, "--lease", lease]);
      assert(idleRival.code !== 0 && idleRival.stdout.includes("HOST_BUSY"), "a second host cannot renew while the owner is idle", idleRival);
      const stillOwned = await host.call("godot_state", { session_id: sessionId });
      assert(stillOwned.ok, "the idle owner's session stays alive after the rival exits", stillOwned);
      const ownerRenew = await host.call("godot_session", { action: "renew", session_id: sessionId, lease });
      assert(ownerRenew.ok, "the idle owner can still renew", ownerRenew);
      const busy = await host.call("godot_session", { action: "claim", session_id: sessionId, owner_label: "rival" });
      assert(!busy.ok && busy.error?.code === "LEASE_BUSY", "second writer is rejected", busy);
      await host.withSessionLock(sessionId, async () => {
        const child = await cli(packageRoot, ["session", "claim", "--session-id", sessionId, "--owner", "other-process"]);
        assert(child.code !== 0 && child.stdout.includes("HOST_BUSY"), "a second host process is rejected", child);
      });
      host.leaseTtlMs = 400;
      const released = await host.call("godot_session", { action: "release", session_id: sessionId, lease });
      assert(released.ok, "release lease", released);
      const contenders = await Promise.all(["expiry", "concurrent-rival"].map((owner_label) =>
        host.call("godot_session", { action: "claim", session_id: sessionId, owner_label })));
      const winners = contenders.filter((result) => result.ok);
      assert(winners.length === 1, "simultaneous claims grant exactly one mutation lease", contenders);
      assert(contenders.some((result) => result.error?.code === "LEASE_BUSY"), "the losing simultaneous claim is rejected", contenders);
      const claimed = winners[0]!;
      lease = String((claimed.data as { lease: string }).lease);
      const current = await stateOf(host, sessionId);
      const queued = await host.call("godot_intent", {
        session_id: sessionId,
        lease,
        expected_epoch: current.epoch,
        intent_id: "move",
        values: { forward: 1, strafe: 0 },
        hold_ticks: 30,
      });
      assert(queued.ok, "movement queued before expiry", queued);
      await delay(700);
      const expired = await host.call("godot_scenario", {
        action: "advance",
        session_id: sessionId,
        lease,
        expected_epoch: current.epoch,
        ticks: 1,
      });
      assert(!expired.ok && expired.error?.code === "LEASE_EXPIRED", "expired lease is rejected", expired);
      host.leaseTtlMs = 120_000;
      const again = await host.call("godot_session", { action: "claim", session_id: sessionId, owner_label: "resumed" });
      assert(again.ok, "lease can be claimed again", again);
      lease = String((again.data as { lease: string }).lease);
      const after = await stateOf(host, sessionId);
      const held = (after.sections as { motion: { held_move: unknown } }).motion.held_move;
      assert(held === null, "expiry cleared held movement", after.sections);
    });
    await run(cases, "lease_handoff_interlocks_and_bounds", async () => {
      lease = await exerciseCorrections(host, sessionId, lease);
    });
    await run(cases, "failure_boundaries", async () => {
      const before = await stateOf(host, sessionId);
      fs.appendFileSync(simPath, "\n# edited while running\n");
      const changed = await stateOf(host, sessionId);
      assert(changed.source_stale === true, "running session reports stale source", changed);
      assert(changed.hot_reload_claimed === false, "stale source is not described as a hot reload", changed);
      assert(changed.tick === before.tick, "source edit does not advance the fixture", changed);
      const malformed = await host.debugSendRaw(sessionId, "not-json\n");
      assert(malformed.ok === false, "malformed frame is rejected", malformed);
      const still = await stateOf(host, sessionId);
      assert(typeof still.tick === "number", "session survives a malformed frame", still);
      await host.debugSendRaw(sessionId, `${"A".repeat(1_200_000)}`);
      await delay(300);
      const reconnected = await stateOf(host, sessionId);
      assert(typeof reconnected.tick === "number", "session survives an oversized frame", reconnected);
      const mismatch = await host.debugSendRaw(sessionId, `${JSON.stringify({
        v: 1,
        id: "bad",
        session_id: sessionId,
        instance_id: "",
        method: "handshake",
        params: { token: "wrong-token", project_id: "wrong-project", protocol: 1, instance_id: "not-this-process" },
      })}\n`);
      assert(mismatch.ok === false && (mismatch.error?.code === "HANDSHAKE_REJECTED" || mismatch.error?.code === "INSTANCE_MISMATCH"), "handshake identity mismatch is rejected", mismatch);
      const alive = await stateOf(host, sessionId);
      assert(typeof alive.tick === "number", "bad handshake does not kill the process", alive);
      const headlessCapture = await host.call("godot_capture", {
        session_id: sessionId,
        lease,
        expected_epoch: alive.epoch,
        targets: ["cockpit"],
        expected_tick: alive.tick,
      });
      assert(!headlessCapture.ok && headlessCapture.error?.code === "UNSUPPORTED_CAPABILITY", "headless capture is unsupported", headlessCapture);
      const bridgeCapture = await host.debugRpc(sessionId, "capture", { expected_epoch: alive.epoch, targets: ["cockpit"], expected_tick: alive.tick });
      assert(bridgeCapture.ok === false && bridgeCapture.error?.code === "UNSUPPORTED_CAPABILITY", "bridge also rejects headless capture", bridgeCapture);
      const status = await host.call("godot_session", { action: "status", session_id: sessionId });
      const epochNow = Number((status.data as { epoch: number }).epoch);
      const floodReset = await host.call("godot_scenario", {
        action: "reset",
        session_id: sessionId,
        lease,
        expected_epoch: epochNow,
        scenario_id: "event_flood_v1",
        seed: COLD_SEED,
      });
      assert(floodReset.ok, "event flood reset", floodReset);
      let floodEpoch = Number((floodReset.data as { epoch: number }).epoch);
      for (let i = 0; i < 17; i += 1) {
        const step = await host.call("godot_scenario", {
          action: "advance",
          session_id: sessionId,
          lease,
          expected_epoch: floodEpoch,
          ticks: 600,
        });
        assert(step.ok, "flood advance", step);
      }
      const gap = await host.call("godot_state", { session_id: sessionId, after_event: 0, event_limit: 10 });
      assert(gap.ok && (gap.data as { event_gap?: boolean }).event_gap === true, "event ring reports a gap", gap.data);
    });
    await run(cases, "port_timeout_crash_restart_stop", async () => {
      const graceful = await host.call("godot_session", { action: "stop", session_id: sessionId, lease });
      assert(graceful.ok, "graceful stop", graceful);
      assert((graceful.data as { pid_alive?: boolean }).pid_alive === false, "graceful stop exits", graceful.data);
      assert((graceful.data as { escalated?: boolean }).escalated === false, "graceful stop does not escalate", graceful.data);
      const renewed = await host.call("godot_validate", { project_id: projectId });
      assert(renewed.ok, "revalidate after the in-run source edit", renewed);
      validationId = String((renewed.data as { validation_id: string }).validation_id);
      const occupied = await listenOn();
      const portTry = await host.startSession({
        project_id: projectId!,
        validation_id: validationId,
        scene_id: "fixture_main",
        mode: "headless",
        controlled: true,
        bindPort: occupied.port,
      });
      assert(!portTry.ok && portTry.error?.code === "PORT_IN_USE", "occupied port is reported", portTry);
      assert(occupied.bytes === 0, "host did not send a handshake to the foreign listener", { connections: occupied.connections, bytes: occupied.bytes });
      await occupied.close();
      const timeout = await host.startSession({
        project_id: projectId!,
        validation_id: validationId,
        scene_id: "fixture_main",
        mode: "headless",
        controlled: true,
        listenDelayMs: 4000,
        launchDeadlineMs: 800,
      });
      assert(!timeout.ok && timeout.error?.code === "TIMEOUT", "startup timeout is explicit", timeout);
      const crash = await start(host, {
        project_id: projectId!,
        validation_id: validationId,
        scene_id: "fixture_main",
        mode: "headless",
        controlled: true,
        debugFaults: true,
        disableCrashHandler: true,
      });
      const crashId = String((crash.data as { session_id: string }).session_id);
      const crashLease = String((crash.data as { lease: string }).lease);
      const crashEpoch = Number((crash.data as { epoch: number }).epoch);
      await host.debugRpc(crashId, "debug_arm_crash", {});
      const crashed = await host.call("godot_scenario", {
        action: "advance",
        session_id: crashId,
        lease: crashLease,
        expected_epoch: crashEpoch,
        ticks: 5,
      });
      assert(!crashed.ok, "advance fails when the process dies", crashed);
      await delay(300);
      const crashStatus = await host.call("godot_session", { action: "status", session_id: crashId });
      assert((crashStatus.data as { lifecycle?: string }).lifecycle === "crashed" || (crashStatus.data as { pid_alive?: boolean }).pid_alive === false, "crash retains a dead process", crashStatus.data);
      assert(String((crashStatus.data as { log_tail?: string }).log_tail ?? crashed.error?.details ?? "").length > 0, "crash keeps a log or error detail", crashStatus.data);
      const realtime = await start(host, {
        project_id: projectId!,
        validation_id: validationId,
        scene_id: "fixture_main",
        mode: "headless",
        controlled: false,
      });
      const realtimeId = String((realtime.data as { session_id: string }).session_id);
      const realtimeLease = String((realtime.data as { lease: string }).lease);
      const rejected = await host.call("godot_scenario", {
        action: "advance",
        session_id: realtimeId,
        lease: realtimeLease,
        expected_epoch: (realtime.data as { epoch: number }).epoch,
        ticks: 1,
      });
      assert(!rejected.ok && rejected.error?.code === "CONTROLLED_REQUIRED", "real-time mode rejects advance", rejected);
      await host.call("godot_session", { action: "stop", session_id: realtimeId, lease: realtimeLease });
      const restart = await start(host, {
        project_id: projectId!,
        validation_id: validationId,
        scene_id: "fixture_main",
        mode: "headless",
        controlled: true,
      });
      const restartId = String((restart.data as { session_id: string }).session_id);
      const restartLease = String((restart.data as { lease: string }).lease);
      const restartPid = Number((restart.data as { pid: number }).pid);
      const restartEpoch = Number((restart.data as { epoch: number }).epoch);
      await host.call("godot_intent", {
        session_id: restartId,
        lease: restartLease,
        expected_epoch: restartEpoch,
        intent_id: "move",
        values: { forward: 1, strafe: 0 },
        hold_ticks: 5,
      });
      const tickBefore = Number((await stateOf(host, restartId)).tick);
      await host.abandonSession(restartId);
      const restarted = new Host(loadConfig({
        detachProcesses: false,
        killOnClose: true,
        runId: `restart_${Date.now().toString(36)}`,
      }));
      try {
        const stale = await restarted.call("godot_session", { action: "status", session_id: restartId });
        assert((stale.data as { fresh_state_available?: boolean }).fresh_state_available === false, "restart does not treat the cached snapshot as fresh", stale.data);
        assert((stale.data as { pid_alive?: boolean }).pid_alive === true, "restart does not kill the living engine", stale.data);
        const reconciled = await restarted.call("godot_state", { session_id: restartId });
        assert(reconciled.ok, "matching instance can reconnect", reconciled);
        assert(Number((reconciled.data as { tick?: number }).tick) === tickBefore, "reconnect does not replay time", reconciled.data);
        const motion = ((reconciled.data as { sections?: { motion?: { held_move?: unknown } } }).sections?.motion?.held_move);
        assert(motion === null, "disconnect cleared queued movement", reconciled.data);
        assert(pidAlive(restartPid), "status and reconnect left the process alive");
        await restarted.call("godot_session", { action: "stop", session_id: restartId, lease: restartLease });
      } finally {
        await restarted.close();
      }
      const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
      const escalation = await start(host, {
        project_id: projectId!,
        validation_id: validationId,
        scene_id: "fixture_main",
        mode: "headless",
        controlled: true,
        ignoreStop: true,
        stopDeadlineMs: 600,
      });
      const escalationId = String((escalation.data as { session_id: string }).session_id);
      const escalationLease = String((escalation.data as { lease: string }).lease);
      const stoppedHard = await host.call("godot_session", { action: "stop", session_id: escalationId, lease: escalationLease });
      assert(stoppedHard.ok, "escalated stop returns", stoppedHard);
      assert((stoppedHard.data as { escalated?: boolean }).escalated === true, "ignored shutdown escalates", stoppedHard.data);
      assert((stoppedHard.data as { pid_alive?: boolean }).pid_alive === false, "escalation stops the owned engine", stoppedHard.data);
      assert(other.pid !== undefined && pidAlive(other.pid), "escalation does not kill an unrelated process");
      other.kill();
    });
    await run(cases, "rendered_capture_and_artifact_isolation", async () => {
      const rendered = await start(host, {
        project_id: projectId!,
        validation_id: validationId,
        scene_id: "fixture_main",
        mode: "rendered",
        controlled: true,
        launchDeadlineMs: 45_000,
      });
      const renderedId = String((rendered.data as { session_id: string }).session_id);
      const renderedLease = String((rendered.data as { lease: string }).lease);
      const renderedEpoch = Number((rendered.data as { epoch: number }).epoch);
      const captured = await host.call("godot_capture", {
        session_id: renderedId,
        lease: renderedLease,
        expected_epoch: renderedEpoch,
        targets: ["cockpit", "instrument_primary"],
        expected_tick: 0,
      });
      assert(captured.ok, "rendered capture", captured);
      const manifests = (captured.data as { manifests: Record<string, unknown>[] }).manifests;
      assert(manifests.length === 2, "both targets were captured", manifests);
      const decoded = [];
      for (const manifest of manifests) {
        assert(manifest.headset_eye === false, "capture is not labeled as a headset eye image", manifest);
        const read = await host.call("godot_artifact", { artifact_id: manifest.artifact_id, offset: 0, length: 262144 });
        assert(read.ok, "artifact chunk", read);
        const png = Buffer.from(String((read.data as { data_b64: string }).data_b64), "base64");
        const image = inspectPng(png);
        assert(image.width === Number(manifest.width) && image.height === Number(manifest.height), "decoded dimensions match the manifest", { image, manifest });
        assert(isNonblank(image), "capture is not blank", image);
        decoded.push({ id: manifest.artifact_id, sha: String(manifest.sha256), image });
      }
      assert(decoded[0]?.sha !== decoded[1]?.sha, "cockpit and instrument captures differ", decoded);
      evidence.captures = manifests.map((manifest) => path.join(config.runDir, "files", String(manifest.artifact_id)));
      const traversal = await host.call("godot_artifact", { artifact_id: "../secret" });
      assert(!traversal.ok && traversal.error?.code === "ARTIFACT_FORBIDDEN", "path traversal is rejected", traversal);
      const otherRun = new Host(loadConfig({
        detachProcesses: false,
        killOnClose: false,
        runId: `other_${Date.now().toString(36)}`,
      }));
      const foreign = await otherRun.call("godot_artifact", { artifact_id: String(manifests[0]?.artifact_id) });
      assert(!foreign.ok && foreign.error?.code === "ARTIFACT_FORBIDDEN", "another run cannot read this artifact", foreign);
      await otherRun.close();
      await host.call("godot_session", { action: "stop", session_id: renderedId, lease: renderedLease });
    });
  } finally {
    await host.close();
  }
  const failed = cases.filter((item) => !item.ok);
  const summary = { cases, evidence, failed: failed.length };
  fs.writeFileSync(path.join(config.runDir, "acceptance-report.json"), JSON.stringify(summary, null, 2));
  if (failed.length > 0) {
    return fail("ASSERTION_FAILED", `${failed.length} acceptance cases failed.`, false, summary);
  }
  return succeed(summary);
}

async function exerciseCorrections(host: Host, sessionId: string, lease: string): Promise<string> {
  const before = await stateOf(host, sessionId);
  const cold = await host.call("godot_scenario", {
    action: "reset",
    session_id: sessionId,
    lease,
    expected_epoch: Number(before.epoch),
    scenario_id: COLD_SCENARIO,
    seed: COLD_SEED,
  });
  assert(cold.ok, "correction reset", cold);
  const epoch = Number((cold.data as { epoch: number }).epoch);
  for (const intent of [
    { intent_id: "aux_power", values: { enabled: true } },
    { intent_id: "main_power", values: { enabled: true } },
    { intent_id: "mobility", values: { enabled: true } },
    { intent_id: "restraint", values: { engaged: false } },
  ]) {
    const queued = await host.call("godot_intent", { session_id: sessionId, lease, expected_epoch: epoch, ...intent });
    assert(queued.ok, "startup latch queues", queued);
  }
  const powered = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: epoch, ticks: 1 });
  assert(powered.ok, "startup latches apply", powered);
  assert(systemOf(stateFrom(powered.data), "aux_power") === "on", "aux is on before the handoff", powered.data);

  host.leaseTtlMs = 350;
  const shortened = await host.call("godot_session", { action: "renew", session_id: sessionId, lease });
  assert(shortened.ok, "owner can shorten the lease without clearing input", shortened);
  const off = await host.call("godot_intent", {
    session_id: sessionId,
    lease,
    expected_epoch: epoch,
    intent_id: "aux_power",
    values: { enabled: false },
  });
  assert(off.ok, "aux off queues on the short lease", off);
  const offSeq = Number((off.data as { command_seq: number }).command_seq);
  await delay(500);
  host.leaseTtlMs = 120_000;
  const claimed = await host.call("godot_session", { action: "claim", session_id: sessionId, owner_label: "handoff" });
  assert(claimed.ok, "replacement claim after expiry", claimed);
  lease = String((claimed.data as { lease: string }).lease);
  const handed = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: epoch, ticks: 1 });
  assert(handed.ok, "fresh owner can advance", handed);
  const handedState = stateFrom(handed.data);
  assert(systemOf(handedState, "aux_power") === "on", "expired queued aux off did not apply", handedState);
  assert(Number(diagnosticOf(handedState, "last_applied_command_sequence")) !== offSeq, "expired command sequence was not applied", handedState);
  assert(Number(diagnosticOf(handedState, "pending_commands")) === 0, "expired queue was cleared", handedState);

  host.leaseTtlMs = 400;
  const movingLease = await host.call("godot_session", { action: "renew", session_id: sessionId, lease });
  assert(movingLease.ok, "renew before the held-move expiry", movingLease);
  const heldMove = await host.call("godot_intent", {
    session_id: sessionId,
    lease,
    expected_epoch: epoch,
    intent_id: "move",
    values: { forward: 1, strafe: 0 },
    hold_ticks: 30,
  });
  assert(heldMove.ok, "held move queues", heldMove);
  const moving = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: epoch, ticks: 5 });
  assert(moving.ok, "held move starts", moving);
  assert(compareVector(velocityOf(stateFrom(moving.data)), [0, 0, -2], VELOCITY_TOLERANCE_MPS).ok, "movement is active before expiry", moving.data);
  await delay(700);
  const watched = await stateOf(host, sessionId);
  assert(compareVector(velocityOf(watched), [0, 0, 0], VELOCITY_TOLERANCE_MPS).ok, "reader sees velocity cleared without an expired-owner call", watched);
  assert((watched.sections as { motion: { held_move: unknown } }).motion.held_move === null, "reader sees the hold cleared", watched);
  const watchedStatus = await host.call("godot_session", { action: "status", session_id: sessionId });
  assert(watchedStatus.ok && (watchedStatus.data as { paused?: boolean }).paused === true, "host pause matches the cleared runtime", watchedStatus.data);
  assert((watched.paused as boolean) === true, "runtime pause matches the host", watched);
  host.leaseTtlMs = 120_000;
  const resumed = await host.call("godot_session", { action: "claim", session_id: sessionId, owner_label: "after-reader" });
  assert(resumed.ok, "fresh claim resumes after reader expiry", resumed);
  lease = String((resumed.data as { lease: string }).lease);

  await host.debugDisconnect(sessionId);
  await delay(200);
  const reconnected = await stateOf(host, sessionId);
  const reconnectStatus = await host.call("godot_session", { action: "status", session_id: sessionId });
  assert(reconnectStatus.ok, "status after reconnect", reconnectStatus);
  assert((reconnectStatus.data as { paused?: boolean }).paused === Boolean(reconnected.paused), "reconnect pause metadata matches the runtime", {
    host: (reconnectStatus.data as { paused?: boolean }).paused,
    runtime: reconnected.paused,
  });
  const continued = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: epoch, ticks: 1 });
  assert(continued.ok, "advance after reconnect is not a paused failure against an unpaused claim", continued);
  assert(compareVector(velocityOf(stateFrom(continued.data)), [0, 0, 0], VELOCITY_TOLERANCE_MPS).ok, "disconnect cleared the held move", continued.data);
  const wrongResumeEpoch = await host.debugRpc(sessionId, "resume", { expected_epoch: epoch + 1 });
  assert(!wrongResumeEpoch.ok && wrongResumeEpoch.error?.code === "EPOCH_MISMATCH", "bridge rejects a resume for the wrong epoch", wrongResumeEpoch);

  for (const trip of [
    { intent_id: "restraint", values: { engaged: true }, reason: "restraint_engaged", restore: { intent_id: "restraint", values: { engaged: false } } },
    { intent_id: "mobility", values: { enabled: false }, reason: "mobility_disabled", restore: { intent_id: "mobility", values: { enabled: true } } },
    { intent_id: "aux_power", values: { enabled: false }, reason: "auxiliary_power_off", restore: { intent_id: "aux_power", values: { enabled: true } } },
  ]) {
    const started = await host.call("godot_intent", {
      session_id: sessionId,
      lease,
      expected_epoch: epoch,
      intent_id: "move",
      values: { forward: 1, strafe: 0 },
      hold_ticks: 20,
    });
    assert(started.ok, "interlock move queues", started);
    const rolling = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: epoch, ticks: 3 });
    assert(rolling.ok, "interlock move is active", rolling);
    const position = positionOf(stateFrom(rolling.data));
    const blocking = await host.call("godot_intent", { session_id: sessionId, lease, expected_epoch: epoch, intent_id: trip.intent_id, values: trip.values });
    assert(blocking.ok, "interlock latch queues", blocking);
    const stopped = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: epoch, ticks: 1 });
    assert(stopped.ok, "interlock advance", stopped);
    const stoppedState = stateFrom(stopped.data);
    const events = (stopped.data as { produced_events?: { type?: string; reason?: string }[] }).produced_events ?? [];
    assert(events.some((event) => event.type === "input_cancelled" && event.reason === trip.reason), "active hold cancellation names the interlock", events);
    assert(compareVector(velocityOf(stoppedState), [0, 0, 0], VELOCITY_TOLERANCE_MPS).ok, "interlock zeroes velocity", { trip, stoppedState });
    assert(compareVector(positionOf(stoppedState), position, 0.00001).ok, "interlock adds no further displacement", { trip, position, actual: positionOf(stoppedState) });
    const restored = await host.call("godot_intent", { session_id: sessionId, lease, expected_epoch: epoch, intent_id: trip.restore.intent_id, values: trip.restore.values });
    assert(restored.ok, "interlock restore queues", restored);
    const back = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: epoch, ticks: 1 });
    assert(back.ok, "interlock restore applies", back);
  }

  let filled = 0;
  let rejected: ToolResult | null = null;
  for (let i = 0; i < 40; i += 1) {
    const queued = await host.call("godot_intent", {
      session_id: sessionId,
      lease,
      expected_epoch: epoch,
      intent_id: "aux_power",
      values: { enabled: i % 2 === 0 },
    });
    if (!queued.ok) {
      rejected = queued;
      break;
    }
    filled += 1;
  }
  assert(rejected?.error?.code === "QUEUE_FULL", "a full intent queue returns an error", rejected);
  assert(filled === 32, "the queue keeps the commands already accepted", { filled });
  const full = await stateOf(host, sessionId);
  assert(Number(diagnosticOf(full, "pending_commands")) === 32, "full queue was not silently trimmed", full);
  const cleared = await host.call("godot_scenario", {
    action: "reset",
    session_id: sessionId,
    lease,
    expected_epoch: epoch,
    scenario_id: COLD_SCENARIO,
    seed: COLD_SEED,
  });
  assert(cleared.ok, "reset clears the bounded queue", cleared);
  return lease;
}

function systemOf(state: Record<string, unknown>, key: string): string {
  return String((state.sections as { systems: Record<string, string> }).systems[key]);
}

function diagnosticOf(state: Record<string, unknown>, key: string): unknown {
  return (state.sections as { diagnostics: Record<string, unknown> }).diagnostics[key];
}

async function playOracle(host: Host, sessionId: string, lease: string, epoch: number): Promise<{ epoch: number; trace: string }> {
  const trace: string[] = [];
  const rejected = await host.call("godot_intent", {
    session_id: sessionId,
    lease,
    expected_epoch: epoch,
    intent_id: "move",
    values: { forward: 1, strafe: 0 },
    hold_ticks: 60,
  });
  assert(rejected.ok, "power-off move queues", rejected);
  const advanced = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: epoch, ticks: 60 });
  assert(advanced.ok, "advance while unpowered", advanced);
  const events = (advanced.data as { produced_events: { type: string; reason?: string }[] }).produced_events;
  assert(events.some((event) => event.type === "command_rejected" && String(event.reason).includes("auxiliary_power")), "rejection names auxiliary power", events);
  const unpowered = stateFrom(advanced.data);
  assert(nearZero(positionOf(unpowered), ZERO_DISPLACEMENT_TOLERANCE_M), "unpowered position stays at the origin", unpowered);
  trace.push(...events.map(eventKey));
  let tickEpoch = epoch;
  for (const intent of [
    { intent_id: "aux_power", values: { enabled: true } },
    { intent_id: "main_power", values: { enabled: true } },
    { intent_id: "mobility", values: { enabled: true } },
  ]) {
    const queued = await host.call("godot_intent", { session_id: sessionId, lease, expected_epoch: tickEpoch, ...intent });
    assert(queued.ok, "power intent queued", queued);
    trace.push(`queue:${intent.intent_id}`);
  }
  const powered = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: tickEpoch, ticks: 1 });
  assert(powered.ok, "power latches apply", powered);
  trace.push(...((powered.data as { produced_events: { type: string; reason?: string; intent_id?: string }[] }).produced_events).map(eventKey));
  const restrainedMove = await host.call("godot_intent", {
    session_id: sessionId,
    lease,
    expected_epoch: tickEpoch,
    intent_id: "move",
    values: { forward: 1, strafe: 0 },
    hold_ticks: 30,
  });
  assert(restrainedMove.ok, "restrained move queues", restrainedMove);
  const restrained = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: tickEpoch, ticks: 1 });
  assert(restrained.ok, "restrained advance", restrained);
  const restrainedEvents = (restrained.data as { produced_events: { type: string; reason?: string }[] }).produced_events;
  assert(restrainedEvents.some((event) => event.reason === "restraint_engaged"), "restraint rejection is named", restrainedEvents);
  assert(nearZero(positionOf(stateFrom(restrained.data)), ZERO_DISPLACEMENT_TOLERANCE_M), "restraint prevents displacement", restrained.data);
  trace.push(...restrainedEvents.map(eventKey));
  const release = await host.call("godot_intent", {
    session_id: sessionId,
    lease,
    expected_epoch: tickEpoch,
    intent_id: "restraint",
    values: { engaged: false },
  });
  assert(release.ok, "restraint release queues", release);
  const released = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: tickEpoch, ticks: 1 });
  assert(released.ok, "restraint releases", released);
  const startPosition = positionOf(stateFrom(released.data));
  const move = await host.call("godot_intent", {
    session_id: sessionId,
    lease,
    expected_epoch: tickEpoch,
    intent_id: "move",
    values: { forward: 1, strafe: 0 },
    hold_ticks: 60,
  });
  assert(move.ok, "forward move queues", move);
  const moved = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: tickEpoch, ticks: 60 });
  assert(moved.ok, "movement advance", moved);
  assert(Number((moved.data as { tick_delta: number }).tick_delta) === 60, "tick delta is exactly 60", moved.data);
  const movedState = stateFrom(moved.data);
  const delta = positionOf(movedState).map((value, index) => value - (startPosition[index] ?? 0));
  const displacement = compareVector(delta, [0, 0, -2], MOVE_DISPLACEMENT_TOLERANCE_M);
  assert(displacement.ok, "forward displacement is (0, 0, -2)", displacement.details);
  const velocity = compareVector(velocityOf(movedState), [0, 0, -2], VELOCITY_TOLERANCE_MPS);
  assert(velocity.ok, "velocity matches the 2 m/s oracle", velocity.details);
  const expired = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: tickEpoch, ticks: 1 });
  assert(expired.ok, "expiry advance", expired);
  const expiredEvents = (expired.data as { produced_events: { type: string; reason?: string }[] }).produced_events;
  assert(expiredEvents.some((event) => event.type === "input_expired"), "input expiry is visible", expiredEvents);
  const stopped = compareVector(velocityOf(stateFrom(expired.data)), [0, 0, 0], VELOCITY_TOLERANCE_MPS);
  assert(stopped.ok, "velocity returns to zero after the hold", stopped.details);
  trace.push(...((moved.data as { produced_events: { type: string }[] }).produced_events).map(eventKey));
  trace.push(...expiredEvents.map(eventKey));
  const end = await stateOf(host, sessionId);
  return { epoch: Number(end.epoch), trace: trace.join("|") };
}

async function start(host: Host, options: StartOptions): Promise<ToolResult> {
  const result = await host.startSession(options);
  assert(result.ok, "session start", result);
  return result;
}

async function stateOf(host: Host, sessionId: string): Promise<Record<string, unknown>> {
  const result = await host.call("godot_state", { session_id: sessionId });
  assert(result.ok, "state", result);
  return result.data as Record<string, unknown>;
}

function stateFrom(data: unknown): Record<string, unknown> {
  const record = data as { state?: Record<string, unknown> };
  return record.state ?? (data as Record<string, unknown>);
}

function positionOf(state: Record<string, unknown>): number[] {
  const motion = (state.sections as { motion: { position_m: { x: number; y: number; z: number } } }).motion;
  return [motion.position_m.x, motion.position_m.y, motion.position_m.z];
}

function velocityOf(state: Record<string, unknown>): number[] {
  const motion = (state.sections as { motion: { velocity_mps: { x: number; y: number; z: number } } }).motion;
  return [motion.velocity_mps.x, motion.velocity_mps.y, motion.velocity_mps.z];
}

function nearZero(vector: number[], tolerance: number): boolean {
  return compareVector(vector, [0, 0, 0], tolerance).ok;
}

function eventKey(event: { type?: string; reason?: string; intent_id?: string; tick?: number }): string {
  return `${event.type}:${event.intent_id ?? ""}:${event.reason ?? ""}:${event.tick ?? ""}`;
}

function copyFixture(source: string, dest: string): void {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(source, dest, {
    recursive: true,
    filter: (from) => {
      const base = path.basename(from);
      return base !== ".godot" && !base.endsWith(".uid") && !base.endsWith(".import");
    },
  });
}

function injectParseError(file: string): number {
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  const index = lines.findIndex((line) => line.includes("PARSE_ANCHOR"));
  if (index < 0) throw new Error("PARSE_ANCHOR is missing from the fixture.");
  lines[index] = "func injected_parse_error(";
  fs.writeFileSync(file, lines.join("\n"));
  return index + 1;
}

async function cli(packageRoot: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [path.join(packageRoot, "dist", "cli.js"), ...args], {
    cwd: packageRoot,
    env: childEnv(),
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const code = await new Promise<number>((resolve) => child.on("exit", (exitCode) => resolve(exitCode ?? 1)));
  return { code, stdout, stderr };
}

function listenOn(): Promise<{ port: number; connections: number; bytes: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    let connections = 0;
    let bytes = 0;
    server.on("connection", (socket) => {
      connections += 1;
      socket.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        port,
        get connections() { return connections; },
        get bytes() { return bytes; },
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
    server.on("error", reject);
  });
}

async function run(cases: CaseResult[], name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    cases.push({ name, ok: true });
    process.stderr.write(`PASS ${name}\n`);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    cases.push({ name, ok: false, error });
    process.stderr.write(`FAIL ${name} ${error}\n`);
  }
}

function assert(condition: unknown, message: string, details?: unknown): asserts condition {
  if (!condition) {
    throw new Error(`${message}${details === undefined ? "" : ` ${JSON.stringify(details)}`}`);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
