import fs from "node:fs";
import path from "node:path";
import { packageRootFromHere, loadConfig } from "./config.js";
import { Host } from "./host.js";
import { COLD_SCENARIO, COLD_SEED, compareVector } from "./oracle.js";
import {
  COCKPIT_ACCELERATION_MPS2,
  COCKPIT_BOOST_60_POSITION_M,
  COCKPIT_BOOST_60_VELOCITY_MPS,
  COCKPIT_BOOST_ACCELERATION_MPS2,
  COCKPIT_BOOST_RECHARGE_DELAY_SECONDS,
  COCKPIT_BOOST_RECHARGE_SECONDS,
  COCKPIT_BOOST_RESERVE_SECONDS,
  COCKPIT_BOOST_SPEED_MPS,
  COCKPIT_BRAKING_MPS2,
  COCKPIT_DT_SECONDS,
  COCKPIT_FORWARD_60_POSITION_M,
  COCKPIT_FORWARD_60_VELOCITY_MPS,
  COCKPIT_INPUT_DEADZONE,
  COCKPIT_MAX_SPEED_MPS,
  COCKPIT_MOTION_MODEL,
  COCKPIT_STRAFE_30_POSITION_M,
  COCKPIT_STRAFE_30_VELOCITY_MPS,
  MOVE_DISPLACEMENT_TOLERANCE_M,
  VELOCITY_TOLERANCE_MPS,
  ZERO_DISPLACEMENT_TOLERANCE_M,
} from "./cockpit-oracle.js";
import { differingPixelFraction, inspectPng, isBlack, isNonblank, maxChannelValue, type PngInspection } from "./png.js";
import { pidAlive } from "./lock.js";
import { COCKPIT_PROJECT_NAME, registeredTestSuites, resolveRegisteredScene } from "./registry.js";
import { runRegisteredTestSuite } from "./test-runner.js";
import { fail, succeed, type ToolResult } from "./result.js";

const COLD_POWERED_INSTRUMENT = 0.08;
const COLD_POWERED_COCKPIT = 0.012;
const POWERED_MOVED_INSTRUMENT = 0.015;
const POWERED_MOVED_COCKPIT = 0.015;

interface Shot {
  label: string;
  tick: number;
  epoch: number;
  cockpit: { path: string; sha256: string; width: number; height: number; meanRgb: number[]; artifact_id: string };
  instrument: { path: string; sha256: string; width: number; height: number; meanRgb: number[]; artifact_id: string };
  cockpit_png: Buffer;
  instrument_png: Buffer;
}

class SmokeError extends Error {
  constructor(message: string, readonly details: unknown = null, readonly code = "ASSERTION_FAILED") {
    super(message);
  }
}

export async function runCockpitSmoke(): Promise<ToolResult> {
  process.env.GODOT_MCP_CAPTURE_MS ??= "30000";
  process.env.GODOT_MCP_LAUNCH_MS ??= "60000";
  const packageRoot = packageRootFromHere();
  const config = loadConfig({
    detachProcesses: false,
    killOnClose: true,
    runId: `cockpit_${Date.now().toString(36)}`,
  });
  const host = new Host(config);
  host.leaseTtlMs = 180_000;
  const gameRoot = path.resolve(packageRoot, "..", "..", "game");
  const scene = resolveRegisteredScene(gameRoot, "cockpit_test");
  const report: Record<string, unknown> = {
    kind: "cockpit_smoke",
    project_name: COCKPIT_PROJECT_NAME,
    scene_id: "cockpit_test",
    run_dir: config.runDir,
    rates: {
      dt_seconds: COCKPIT_DT_SECONDS,
      speed_mps: COCKPIT_MAX_SPEED_MPS,
      boost_speed_mps: COCKPIT_BOOST_SPEED_MPS,
      acceleration_mps2: COCKPIT_ACCELERATION_MPS2,
      boost_acceleration_mps2: COCKPIT_BOOST_ACCELERATION_MPS2,
      braking_mps2: COCKPIT_BRAKING_MPS2,
      input_deadzone: COCKPIT_INPUT_DEADZONE,
      boost_reserve_seconds: COCKPIT_BOOST_RESERVE_SECONDS,
      boost_recharge_delay_seconds: COCKPIT_BOOST_RECHARGE_DELAY_SECONDS,
      boost_recharge_seconds: COCKPIT_BOOST_RECHARGE_SECONDS,
      forward_60_ticks_from_rest_m: COCKPIT_FORWARD_60_POSITION_M,
      forward_60_ticks_speed_mps: COCKPIT_FORWARD_60_VELOCITY_MPS,
      strafe_30_ticks_from_rest_m: COCKPIT_STRAFE_30_POSITION_M,
      strafe_30_ticks_speed_mps: COCKPIT_STRAFE_30_VELOCITY_MPS,
      boost_60_ticks_from_rest_m: COCKPIT_BOOST_60_POSITION_M,
      boost_60_ticks_speed_mps: COCKPIT_BOOST_60_VELOCITY_MPS,
      forward_axis: "world -Z",
      strafe_axis: "world +X",
      up_axis: "world +Y",
      displacement_tolerance_m: MOVE_DISPLACEMENT_TOLERANCE_M,
      stopped_or_rejected_tolerance_m: ZERO_DISPLACEMENT_TOLERANCE_M,
      velocity_tolerance_mps: VELOCITY_TOLERANCE_MPS,
      collision: "character_body_capsule_static_world",
      model: COCKPIT_MOTION_MODEL,
      fixture_oracle: "unchanged immediate 2 m/s, 2 m in 60 ticks",
    },
    capture_sources: {
      cockpit: "main game viewport / desktop spectator window, not a headset eye",
      instrument_primary: "cockpit instrument SubViewport, not a headset eye",
    },
    images: [] as unknown[],
  };
  let sessionId = "";
  let lease = "";
  let enginePid: number | null = null;
  try {
    if (!scene) throw new SmokeError("Cockpit Test project is not registered.", { gameRoot });
    fs.mkdirSync(path.join(config.runDir, "logs"), { recursive: true });
    const suites = new Map(registeredTestSuites(gameRoot).map((item) => [item.suiteId, item]));
    const logicSuite = suites.get("logic_test")!;
    const interactionSuite = suites.get("interaction_test")!;
    const physicsSuite = suites.get("physics_test")!;

    const logic = await runRegisteredTestSuite(config.enginePath, gameRoot, logicSuite, path.join(config.runDir, "logs", "logic-test.log"));
    report.logic = {
      exit_code: logic.exit_code,
      timed_out: logic.timed_out,
      passed: logic.passed,
      report: logic.report,
      log: logic.log_path,
    };
    if (!logic.passed) {
      throw new SmokeError("Cockpit logic test failed.", { exit_code: logic.exit_code, timed_out: logic.timed_out, tail: logic.tail, report: logic.report }, logic.timed_out ? "TIMEOUT" : "ASSERTION_FAILED");
    }

    const interaction = await runRegisteredTestSuite(config.enginePath, gameRoot, interactionSuite, path.join(config.runDir, "logs", "interaction-test.log"));
    report.interaction = {
      exit_code: interaction.exit_code, timed_out: interaction.timed_out,
      truncated: interaction.truncated, passed: interaction.passed, log: interaction.log_path,
    };
    if (!interaction.passed) {
      throw new SmokeError("Cockpit interaction regression gate failed.", {
        exit_code: interaction.exit_code, timed_out: interaction.timed_out,
        truncated: interaction.truncated, tail: interaction.tail,
      }, interaction.timed_out ? "TIMEOUT" : "ASSERTION_FAILED");
    }

    const physics = await runRegisteredTestSuite(config.enginePath, gameRoot, physicsSuite, path.join(config.runDir, "logs", "physics-test.log"));
    report.physics = {
      exit_code: physics.exit_code, timed_out: physics.timed_out,
      truncated: physics.truncated, passed: physics.passed, log: physics.log_path,
      report: physics.report,
    };
    if (!physics.passed) {
      throw new SmokeError("Cockpit scene-integrated physics test failed.", {
        exit_code: physics.exit_code, timed_out: physics.timed_out,
        truncated: physics.truncated, tail: physics.tail,
      }, physics.timed_out ? "TIMEOUT" : "ASSERTION_FAILED");
    }

    const discovered = await host.call("godot_projects", { roots: [gameRoot] });
    if (!discovered.ok) throw new SmokeError("Project discovery failed.", discovered, discovered.error?.code ?? "INTERNAL");
    const projects = (discovered.data as { projects: { project_id: string; name: string; path: string }[] }).projects;
    if (projects.length !== 1 || projects[0]?.name !== COCKPIT_PROJECT_NAME) {
      throw new SmokeError("Discovery did not return only the Cockpit Test project.", projects);
    }
    const projectId = projects[0].project_id;
    report.project_id = projectId;
    const validated = await host.call("godot_validate", { project_id: projectId });
    if (!validated.ok) throw new SmokeError("Cockpit project validation failed.", validated.error ?? validated, validated.error?.code ?? "VALIDATION_FAILED");
    const validationId = String((validated.data as { validation_id: string }).validation_id);
    const digest = String((validated.data as { digest: string }).digest);
    const coverage = (validated.data as { coverage: { resources_expected?: string[]; scripts_checked?: { script: string }[]; project_name?: string } }).coverage;
    report.validation = { validation_id: validationId, source_digest: digest, coverage };
    if (coverage.project_name !== COCKPIT_PROJECT_NAME) throw new SmokeError("Validation was not bound to Cockpit Test.", coverage);
    if (!coverage.resources_expected?.includes("res://scenes/cockpit_test.tscn")) throw new SmokeError("Resource coverage missed the cockpit scene.", coverage);
    if (!coverage.scripts_checked?.some((item) => item.script === "res://scripts/cockpit_sim.gd")) throw new SmokeError("cockpit_sim.gd was not check-only validated.", coverage);

    const wrong = await host.call("godot_session", {
      action: "start",
      project_id: projectId,
      validation_id: validationId,
      scene_id: "fixture_main",
      mode: "rendered",
      controlled: true,
    });
    if (wrong.ok || wrong.error?.code !== "SCENE_NOT_REGISTERED") throw new SmokeError("fixture_main must not launch the cockpit project.", wrong);
    if ((wrong.error?.details as { process_started?: boolean })?.process_started !== false) throw new SmokeError("Unregistered scene started a process.", wrong);

    const started = await host.call("godot_session", {
      action: "start",
      project_id: projectId,
      validation_id: validationId,
      scene_id: "cockpit_test",
      mode: "rendered",
      controlled: true,
    });
    if (!started.ok) throw new SmokeError("Rendered cockpit launch failed.", started.error ?? started, started.error?.code ?? "PROCESS_FAILED");
    sessionId = String((started.data as { session_id: string }).session_id);
    lease = String((started.data as { lease: string }).lease);
    enginePid = Number((started.data as { pid?: number }).pid ?? 0) || null;
    if ((started.data as { source_digest?: string }).source_digest !== digest) throw new SmokeError("Running digest does not match validation.", started.data);
    report.session_id = sessionId;
    report.source_digest = digest;

    let epoch = Number((started.data as { epoch: number }).epoch);
    const coldState = await stateOf(host, sessionId);
    epoch = Number(coldState.epoch);
    assertCold(coldState, "initial cold state");
    assertMotionModel(coldState);
    assertInteractionContract(coldState);
    const cold = await shoot(host, config.runDir, sessionId, lease, epoch, Number(coldState.tick), "cold", scene, { expectInstrumentBlank: true });
    report.images = [publicShot(cold)];

    await intent(host, sessionId, lease, epoch, "aux_power", { enabled: true });
    const auxAdvance = await advance(host, sessionId, lease, epoch, 1);
    epoch = Number(auxAdvance.epoch);
    const auxState = stateBody(auxAdvance);
    assertSystems(auxState, { aux_power: "on", main_power: "off", mobility: "disabled", restraint: "engaged" }, "aux-only startup");
    const auxOnly = await shoot(host, config.runDir, sessionId, lease, epoch, Number(auxState.tick), "aux_only", scene);
    (report.images as unknown[]).push(publicShot(auxOnly));
    report.cold_to_aux_only = assertImagesDiffer(cold, auxOnly, "cold", "aux_only", 0.004, COLD_POWERED_INSTRUMENT);

    await intent(host, sessionId, lease, epoch, "main_power", { enabled: true });
    await intent(host, sessionId, lease, epoch, "mobility", { enabled: true });
    await intent(host, sessionId, lease, epoch, "restraint", { engaged: false });
    const poweredAdvance = await advance(host, sessionId, lease, epoch, 1);
    epoch = Number(poweredAdvance.epoch);
    const poweredState = stateBody(poweredAdvance);
    assertSystems(poweredState, { aux_power: "on", main_power: "on", mobility: "enabled", restraint: "released" }, "powered startup");
    assertNear(positionOf(poweredState), [0, 0, 0], ZERO_DISPLACEMENT_TOLERANCE_M, "startup does not move the machine");
    const poweredTick = Number(poweredState.tick);
    const powered = await shoot(host, config.runDir, sessionId, lease, epoch, poweredTick, "powered", scene);
    (report.images as unknown[]).push(publicShot(powered));
    report.cold_to_powered = assertImagesDiffer(cold, powered, "cold", "powered", COLD_POWERED_COCKPIT, COLD_POWERED_INSTRUMENT);

    await intent(host, sessionId, lease, epoch, "move", { forward: 1, strafe: 0 }, 120);
    const movedAdvance = await advance(host, sessionId, lease, epoch, 60);
    epoch = Number(movedAdvance.epoch);
    const movedState = stateBody(movedAdvance);
    assertNear(positionOf(movedState), COCKPIT_FORWARD_60_POSITION_M, MOVE_DISPLACEMENT_TOLERANCE_M, "60 ticks of full forward from rest");
    if (Math.abs(Number(sections(movedState).motion?.heading_rad)) > 1e-4) throw new SmokeError("Forward yaw-zero oracle changed heading.", sections(movedState).motion);
    assertNear(velocityOf(movedState), COCKPIT_FORWARD_60_VELOCITY_MPS, VELOCITY_TOLERANCE_MPS, "velocity at the last forward tick");
    if (Number(movedAdvance.tick_delta) !== 60) throw new SmokeError("Forward advance tick delta was not 60.", movedAdvance);
    const moved = await shoot(host, config.runDir, sessionId, lease, epoch, Number(movedState.tick), "moved", scene);
    (report.images as unknown[]).push(publicShot(moved));
    report.powered_to_moved = assertImagesDiffer(powered, moved, "powered", "moved", POWERED_MOVED_COCKPIT, POWERED_MOVED_INSTRUMENT);

    const stoppedFrom = positionOf(movedState);
    await intent(host, sessionId, lease, epoch, "restraint", { engaged: true });
    const stoppedAdvance = await advance(host, sessionId, lease, epoch, 30);
    epoch = Number(stoppedAdvance.epoch);
    const stoppedState = stateBody(stoppedAdvance);
    assertSystems(stoppedState, { restraint: "engaged" }, "restraint latched during the hold");
    assertNear(positionOf(stoppedState), stoppedFrom, ZERO_DISPLACEMENT_TOLERANCE_M, "restraint cancels motion before another displacement");
    assertNear(velocityOf(stoppedState), [0, 0, 0], VELOCITY_TOLERANCE_MPS, "restraint stop leaves zero velocity");
    const stopped = await shoot(host, config.runDir, sessionId, lease, epoch, Number(stoppedState.tick), "stopped", scene);
    (report.images as unknown[]).push(publicShot(stopped));
    const stoppedInstrumentDelta = differingPixelFraction(moved.instrument_png, stopped.instrument_png);
    report.stopped_instrument_delta = stoppedInstrumentDelta;
    if (!(stoppedInstrumentDelta > 0.01)) throw new SmokeError("Stopped instrument did not visibly change from the moving instrument.", { stoppedInstrumentDelta });

    await intent(host, sessionId, lease, epoch, "aux_power", { enabled: false });
    const auxOffAdvance = await advance(host, sessionId, lease, epoch, 1);
    epoch = Number(auxOffAdvance.epoch);
    const auxOffState = stateBody(auxOffAdvance);
    assertSystems(auxOffState, { aux_power: "off" }, "aux power turned off from powered state");
    const auxOffShot = await shoot(host, config.runDir, sessionId, lease, epoch, Number(auxOffState.tick), "aux_off", scene, { expectInstrumentBlank: true });
    (report.images as unknown[]).push(publicShot(auxOffShot));

    const reset = await host.call("godot_scenario", {
      action: "reset",
      session_id: sessionId,
      lease,
      expected_epoch: epoch,
      scenario_id: COLD_SCENARIO,
      seed: COLD_SEED,
    });
    if (!reset.ok) throw new SmokeError("Reset failed.", reset.error ?? reset, reset.error?.code ?? "INTERNAL");
    epoch = Number((reset.data as { epoch: number }).epoch);
    const resetState = stateBody(reset.data as Record<string, unknown>);
    assertCold(resetState, "reset cold state");
    if (Number(sections(resetState).scenario?.seed) !== COLD_SEED) throw new SmokeError("Reset seed was not restored.", resetState);
    const resetShot = await shoot(host, config.runDir, sessionId, lease, epoch, Number(resetState.tick), "reset", scene, { expectInstrumentBlank: true });
    (report.images as unknown[]).push(publicShot(resetShot));
    const resetToCold = meanDistance(resetShot.instrument_png, cold.instrument_png);
    const resetToPowered = meanDistance(resetShot.instrument_png, powered.instrument_png);
    report.reset_instrument_mean_distance = { cold: resetToCold, powered: resetToPowered };
    if (!(resetToCold < resetToPowered)) throw new SmokeError("Reset instrument is not closer to the cold image than the powered image.", report.reset_instrument_mean_distance);

    const rejected = await host.call("godot_intent", {
      session_id: sessionId,
      lease,
      expected_epoch: epoch,
      intent_id: "move",
      values: { forward: 1, strafe: 0 },
      hold_ticks: 60,
    });
    if (!rejected.ok) throw new SmokeError("Cold move intent did not queue.", rejected.error ?? rejected);
    const rejectedAdvance = await advance(host, sessionId, lease, epoch, 60);
    epoch = Number(rejectedAdvance.epoch);
    const rejectedState = stateBody(rejectedAdvance);
    assertNear(positionOf(rejectedState), [0, 0, 0], ZERO_DISPLACEMENT_TOLERANCE_M, "movement with auxiliary power off");
    const reasons = eventsOf(rejectedAdvance).map((event) => String(event.reason ?? ""));
    if (!reasons.includes("auxiliary_power_off")) throw new SmokeError("Cold move did not report auxiliary_power_off.", eventsOf(rejectedAdvance));

    const again = await host.call("godot_scenario", {
      action: "reset",
      session_id: sessionId,
      lease,
      expected_epoch: epoch,
      scenario_id: COLD_SCENARIO,
      seed: COLD_SEED,
    });
    if (!again.ok) throw new SmokeError("Second reset failed.", again.error ?? again);
    epoch = Number((again.data as { epoch: number }).epoch);
    await intent(host, sessionId, lease, epoch, "aux_power", { enabled: true });
    await intent(host, sessionId, lease, epoch, "main_power", { enabled: true });
    await intent(host, sessionId, lease, epoch, "mobility", { enabled: true });
    await intent(host, sessionId, lease, epoch, "restraint", { engaged: false });
    const ready = await advance(host, sessionId, lease, epoch, 1);
    epoch = Number(ready.epoch);
    await intent(host, sessionId, lease, epoch, "move", { forward: 0, strafe: 1 }, 30);
    const strafed = await advance(host, sessionId, lease, epoch, 30);
    const strafeState = stateBody(strafed);
    assertNear(positionOf(strafeState), COCKPIT_STRAFE_30_POSITION_M, MOVE_DISPLACEMENT_TOLERANCE_M, "30 ticks of full strafe from rest");
    if (Math.abs(Number(sections(strafeState).motion?.heading_rad)) > 1e-4) throw new SmokeError("Strafe yaw-zero oracle changed heading.", sections(strafeState).motion);
    assertNear(velocityOf(strafeState), COCKPIT_STRAFE_30_VELOCITY_MPS, VELOCITY_TOLERANCE_MPS, "velocity at the last strafe tick");
    report.strafe_position_m = positionOf(strafeState);
    const arms = await captureArms(host, config.runDir, sessionId, lease, epoch, Number(strafeState.tick), scene);
    report.arms = arms.summary;
    (report.images as unknown[]).push(publicShot(arms.neutral), publicShot(arms.posed), publicShot(arms.rotated), publicShot(arms.panelContact));

    // Boosted run + reserve depletion captures (spectator + instrument).
    const boostReset = await host.call("godot_scenario", {
      action: "reset",
      session_id: sessionId,
      lease,
      expected_epoch: epoch,
      scenario_id: COLD_SCENARIO,
      seed: COLD_SEED,
    });
    if (!boostReset.ok) throw new SmokeError("Boost reset failed.", boostReset.error ?? boostReset);
    epoch = Number((boostReset.data as { epoch: number }).epoch);
    await intent(host, sessionId, lease, epoch, "aux_power", { enabled: true });
    await intent(host, sessionId, lease, epoch, "main_power", { enabled: true });
    await intent(host, sessionId, lease, epoch, "mobility", { enabled: true });
    await intent(host, sessionId, lease, epoch, "restraint", { engaged: false });
    await advance(host, sessionId, lease, epoch, 1);
    await intent(host, sessionId, lease, epoch, "move", { forward: 1, strafe: 0 }, 240);
    await intent(host, sessionId, lease, epoch, "boost", { active: true }, 240);
    const boostAdv = await advance(host, sessionId, lease, epoch, 60);
    const boostState = stateBody(boostAdv);
    assertNear(positionOf(boostState), COCKPIT_BOOST_60_POSITION_M, MOVE_DISPLACEMENT_TOLERANCE_M, "60 ticks boosted forward from rest");
    assertNear(velocityOf(boostState), COCKPIT_BOOST_60_VELOCITY_MPS, VELOCITY_TOLERANCE_MPS, "60 ticks boosted velocity");
    const boostInfo = (sections(boostState).motion?.boost ?? {}) as Record<string, unknown>;
    if (boostInfo.active !== true || !(Number(boostInfo.reserve) < 0.7)) {
      throw new SmokeError("Boost state did not report active drain at 60 ticks.", boostInfo);
    }
    const boostingShot = await shoot(host, config.runDir, sessionId, lease, epoch, Number(boostState.tick), "boosting", scene);
    (report.images as unknown[]).push(publicShot(boostingShot));
    report.boost_60 = { position_m: positionOf(boostState), velocity_mps: velocityOf(boostState), boost: boostInfo };

    const depleteAdv = await advance(host, sessionId, lease, epoch, 125);
    const depleteState = stateBody(depleteAdv);
    const depletedBoost = (sections(depleteState).motion?.boost ?? {}) as Record<string, unknown>;
    if (depletedBoost.active !== false || Number(depletedBoost.reserve) > 0.001 || depletedBoost.require_release !== true) {
      throw new SmokeError("Boost reserve did not deplete and require release.", depletedBoost);
    }
    const depletedShot = await shoot(host, config.runDir, sessionId, lease, epoch, Number(depleteState.tick), "boost_depleted", scene);
    (report.images as unknown[]).push(publicShot(depletedShot));
    report.boost_depleted = { position_m: positionOf(depleteState), velocity_mps: velocityOf(depleteState), boost: depletedBoost };

    // Registered collision test-course capture (spectator + instrument).
    const courseReset = await host.call("godot_scenario", {
      action: "reset",
      session_id: sessionId,
      lease,
      expected_epoch: epoch,
      scenario_id: "physics_course_v1",
      seed: COLD_SEED,
    });
    if (!courseReset.ok) throw new SmokeError("Physics course reset failed.", courseReset.error ?? courseReset);
    epoch = Number((courseReset.data as { epoch: number }).epoch);
    await intent(host, sessionId, lease, epoch, "aux_power", { enabled: true });
    await intent(host, sessionId, lease, epoch, "main_power", { enabled: true });
    await intent(host, sessionId, lease, epoch, "mobility", { enabled: true });
    await intent(host, sessionId, lease, epoch, "restraint", { engaged: false });
    const courseReady = await advance(host, sessionId, lease, epoch, 1);
    const courseState = stateBody(courseReady);
    const courseShot = await shoot(host, config.runDir, sessionId, lease, epoch, Number(courseState.tick), "test_course", scene);
    (report.images as unknown[]).push(publicShot(courseShot));
    report.test_course = { position_m: positionOf(courseState), physics: sections(courseState).motion?.physics };

    // Controlled pause / resume / cockpit_command reset coherence across host and bridge.
    await intent(host, sessionId, lease, epoch, "cockpit_command", { command: "pause" });
    const blockedByUserPause = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: epoch, ticks: 1 });
    if (blockedByUserPause.ok || blockedByUserPause.error?.code !== "PAUSED") {
      throw new SmokeError("User pause did not block advance.", blockedByUserPause);
    }
    await host.debugDisconnect(sessionId);
    const afterDisconnect = await stateOf(host, sessionId);
    if (afterDisconnect.paused !== true || sections(afterDisconnect).interaction?.user_paused !== true) {
      throw new SmokeError("Reconnect lost the explicit cockpit pause.", afterDisconnect);
    }
    const resumeBlockedByUserPause = await host.call("godot_scenario", { action: "resume", session_id: sessionId, lease, expected_epoch: epoch });
    if (resumeBlockedByUserPause.ok || resumeBlockedByUserPause.error?.code !== "PAUSED") {
      throw new SmokeError("scenario resume bypassed explicit user pause.", resumeBlockedByUserPause);
    }
    await intent(host, sessionId, lease, epoch, "cockpit_command", { command: "pause" });
    const afterUserUnpause = await advance(host, sessionId, lease, epoch, 1);
    if (Boolean(stateBody(afterUserUnpause).paused)) {
      throw new SmokeError("Engine remained paused after toggling cockpit_command pause.", afterUserUnpause);
    }

    // Voluntary grip release leaves ticks running; recenter still safety-pauses.
    const leftGrip = { side: "left", pressed: true, pose_valid: true, x: -0.36, y: 1.24, z: -0.28 };
    const waitingGrip = await intent(host, sessionId, lease, epoch, "hand_grip", leftGrip);
    if (waitingGrip.applied !== false || waitingGrip.gripped !== false || waitingGrip.requires_release !== true) {
      throw new SmokeError("Interrupted grip did not report that a release is required.", waitingGrip);
    }
    await intent(host, sessionId, lease, epoch, "hand_grip", { ...leftGrip, pressed: false });
    const freshGrip = await intent(host, sessionId, lease, epoch, "hand_grip", leftGrip);
    if (freshGrip.applied !== true || freshGrip.gripped !== true || freshGrip.requires_release !== false) {
      throw new SmokeError("A fresh press after releasing did not grab the stick.", freshGrip);
    }
    await intent(host, sessionId, lease, epoch, "hand_grip", { side: "left", pressed: false, pose_valid: true, x: -0.36, y: 1.24, z: -0.28 });
    await advance(host, sessionId, lease, epoch, 1);
    await intent(host, sessionId, lease, epoch, "recenter", { requested: true });
    const blockedBySafetyPause = await host.call("godot_scenario", { action: "advance", session_id: sessionId, lease, expected_epoch: epoch, ticks: 1 });
    if (blockedBySafetyPause.ok || blockedBySafetyPause.error?.code !== "PAUSED") {
      throw new SmokeError("Controlled recenter did not pause advance.", blockedBySafetyPause);
    }
    const resumedSafety = await host.call("godot_scenario", { action: "resume", session_id: sessionId, lease, expected_epoch: epoch });
    if (!resumedSafety.ok) throw new SmokeError("scenario resume failed after controlled safety pause.", resumedSafety);
    await advance(host, sessionId, lease, epoch, 1);

    // cockpit_command reset updates host epoch/paused coherently so advance with new epoch succeeds.
    const cmdReset = await host.call("godot_intent", {
      session_id: sessionId,
      lease,
      expected_epoch: epoch,
      intent_id: "cockpit_command",
      values: { command: "reset" },
    });
    if (!cmdReset.ok) throw new SmokeError("cockpit_command reset failed.", cmdReset);
    const nextEpoch = Number((cmdReset.data as { epoch?: number }).epoch ?? -1);
    if (nextEpoch !== epoch + 1) throw new SmokeError("cockpit_command reset did not advance epoch.", cmdReset);
    epoch = nextEpoch;
    const afterCmdReset = await advance(host, sessionId, lease, epoch, 1);
    if (Number(stateBody(afterCmdReset).epoch) !== epoch) {
      throw new SmokeError("Advance after cockpit_command reset did not match updated epoch.", afterCmdReset);
    }

    // A replacement lease deliberately clears the previous owner's user pause.
    await intent(host, sessionId, lease, epoch, "cockpit_command", { command: "pause" });
    const released = await host.call("godot_session", { action: "release", session_id: sessionId, lease });
    if (!released.ok) throw new SmokeError("Lease release during cockpit pause failed.", released);
    const claimed = await host.call("godot_session", { action: "claim", session_id: sessionId, owner_label: "cockpit-smoke-next-owner" });
    if (!claimed.ok) throw new SmokeError("Replacement lease did not clear the previous user pause.", claimed);
    lease = (claimed.data as { lease: string }).lease;
    await advance(host, sessionId, lease, epoch, 1);
    report.pause_epoch_coherence = { ok: true, reset_epoch: epoch, reconnect_preserves_user_pause: true, claim_clears_user_pause: true };

    await intent(host, sessionId, lease, epoch, "master_arm", { enabled: true });
    const unpoweredArm = await advance(host, sessionId, lease, epoch, 1);
    assertSystems(stateBody(unpoweredArm), { master_arm: "safe" }, "unpowered master arm");
    for (const power of ["aux_power", "main_power", "mobility", "master_arm"]) {
      await intent(host, sessionId, lease, epoch, power, { enabled: true });
    }
    await intent(host, sessionId, lease, epoch, "restraint", { engaged: false });
    await intent(host, sessionId, lease, epoch, "boost", { active: false });
    const armed = stateBody(await advance(host, sessionId, lease, epoch, 1));
    assertSystems(armed, { master_arm: "armed" }, "powered master arm");

    await intent(host, sessionId, lease, epoch, "move", { forward: 1, strafe: 0 }, 20);
    await intent(host, sessionId, lease, epoch, "yaw", { yaw: 1 }, 20);
    await intent(host, sessionId, lease, epoch, "boost_dodge", { forward: 1, strafe: 0 });
    const dodged = stateBody(await advance(host, sessionId, lease, epoch, 17));
    assertNear(velocityOf(dodged), [0, 0, -28], VELOCITY_TOLERANCE_MPS, "world-locked dodge while yawing");
    const carried = stateBody(await advance(host, sessionId, lease, epoch, 1));
    if (Math.abs(Math.hypot(...velocityOf(carried)) - 27.8) > VELOCITY_TOLERANCE_MPS) {
      throw new SmokeError("Dodge did not carry momentum into ordinary braking.", carried);
    }
    report.dodge = { peak_velocity_mps: velocityOf(dodged), first_coast_velocity_mps: velocityOf(carried) };

    await intent(host, sessionId, lease, epoch, "aux_power", { enabled: false });
    const safe = stateBody(await advance(host, sessionId, lease, epoch, 1));
    assertSystems(safe, { master_arm: "safe" }, "power loss safes master arm");

    const stoppedSession = await host.call("godot_session", { action: "stop", session_id: sessionId, lease });
    if (!stoppedSession.ok) throw new SmokeError("Session stop failed.", stoppedSession.error ?? stoppedSession, stoppedSession.error?.code ?? "PROCESS_FAILED");
    if (enginePid !== null && pidAlive(enginePid)) throw new SmokeError("Engine process was still alive after stop.", { pid: enginePid });
    sessionId = "";
    lease = "";
    report.ok = true;
    writeReport(config.runDir, report);
    return succeed(report, { project_id: projectId, session_id: String((started.data as { session_id: string }).session_id), source_digest: digest });
  } catch (err) {
    const wrapped = err instanceof SmokeError
      ? fail(err.code, err.message, false, { ...(report), failure: err.details })
      : fail("INTERNAL", err instanceof Error ? err.message : String(err), false, report);
    report.ok = false;
    report.failure = err instanceof Error ? err.message : String(err);
    writeReport(config.runDir, report);
    return wrapped;
  } finally {
    if (sessionId && lease) {
      await host.call("godot_session", { action: "stop", session_id: sessionId, lease }).catch(() => undefined);
    }
    await host.close();
  }
}

function writeReport(runDir: string, report: Record<string, unknown>): void {
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "cockpit-report.json"), JSON.stringify(report, null, 2));
}

async function stateOf(host: Host, sessionId: string): Promise<Record<string, unknown>> {
  const result = await host.call("godot_state", { session_id: sessionId });
  if (!result.ok) throw new SmokeError("State request failed.", result.error ?? result, result.error?.code ?? "INTERNAL");
  return result.data as Record<string, unknown>;
}

async function intent(host: Host, sessionId: string, lease: string, epoch: number, intentId: string, values: Record<string, unknown>, holdTicks?: number): Promise<Record<string, unknown>> {
  const result = await host.call("godot_intent", {
    session_id: sessionId,
    lease,
    expected_epoch: epoch,
    intent_id: intentId,
    values,
    ...(holdTicks !== undefined ? { hold_ticks: holdTicks } : {}),
  });
  if (!result.ok) throw new SmokeError(`Intent ${intentId} was rejected.`, result.error ?? result, result.error?.code ?? "INTERNAL");
  return result.data as Record<string, unknown>;
}

async function advance(host: Host, sessionId: string, lease: string, epoch: number, ticks: number): Promise<Record<string, unknown>> {
  const result = await host.call("godot_scenario", {
    action: "advance",
    session_id: sessionId,
    lease,
    expected_epoch: epoch,
    ticks,
  });
  if (!result.ok) throw new SmokeError(`Advance ${ticks} failed.`, result.error ?? result, result.error?.code ?? "INTERNAL");
  return result.data as Record<string, unknown>;
}

function stateBody(data: Record<string, unknown>): Record<string, unknown> {
  const state = data.state;
  if (state && typeof state === "object") return state as Record<string, unknown>;
  return data;
}

function sections(state: Record<string, unknown>): Record<string, Record<string, unknown>> {
  return (state.sections ?? {}) as Record<string, Record<string, unknown>>;
}

function positionOf(state: Record<string, unknown>): number[] {
  const position = sections(state).motion?.position_m as { x: number; y: number; z: number } | undefined;
  return [Number(position?.x), Number(position?.y), Number(position?.z)];
}

function velocityOf(state: Record<string, unknown>): number[] {
  const velocity = sections(state).motion?.velocity_mps as { x: number; y: number; z: number } | undefined;
  return [Number(velocity?.x), Number(velocity?.y), Number(velocity?.z)];
}

function eventsOf(data: Record<string, unknown>): Record<string, unknown>[] {
  const events = data.produced_events;
  return Array.isArray(events) ? events as Record<string, unknown>[] : [];
}

function assertMotionModel(state: Record<string, unknown>): void {
  const capabilities = sections(state).capabilities ?? {};
  const diagnostics = sections(state).diagnostics ?? {};
  if (capabilities.physics !== "character_body_sweep_fixed_dt") throw new SmokeError("Cockpit physics label was not character_body_sweep_fixed_dt.", capabilities);
  if (Number(capabilities.acceleration_mps2) !== COCKPIT_ACCELERATION_MPS2) throw new SmokeError("Acceleration capability was not 8 m/s^2.", capabilities);
  if (Number(capabilities.boost_acceleration_mps2) !== COCKPIT_BOOST_ACCELERATION_MPS2) throw new SmokeError("Boost acceleration capability was not 16 m/s^2.", capabilities);
  if (Number(capabilities.braking_mps2) !== COCKPIT_BRAKING_MPS2) throw new SmokeError("Braking capability was not 12 m/s^2.", capabilities);
  if (Number(capabilities.input_deadzone) !== COCKPIT_INPUT_DEADZONE) throw new SmokeError("Deadzone capability was not 0.12.", capabilities);
  if (Number(capabilities.speed_mps) !== COCKPIT_MAX_SPEED_MPS) throw new SmokeError("Speed cap was not 8 m/s.", capabilities);
  if (Number(capabilities.boost_speed_mps) !== COCKPIT_BOOST_SPEED_MPS) throw new SmokeError("Boost speed cap was not 18 m/s.", capabilities);
  if (capabilities.collision !== "character_body_capsule_static_world") throw new SmokeError("Collision was not reported as character_body_capsule_static_world.", capabilities);
  if (capabilities.physics_body !== "CharacterBody3D") throw new SmokeError("Physics body was not CharacterBody3D.", capabilities);
  if (Math.abs(Number(capabilities.max_yaw_rate_deg_s) - 45) > 0.001) throw new SmokeError("Default yaw rate was not 45 deg/s.", capabilities);
  const motion = sections(state).motion ?? {};
  if (Math.abs(Number(motion.heading_rad)) > 1e-6 || Math.abs(Number(motion.yaw_rate_rad_s)) > 1e-6) {
    throw new SmokeError("The yaw-zero oracle was not at rest.", motion);
  }
  if (typeof diagnostics.dropped_realtime_seconds !== "number") throw new SmokeError("Dropped realtime seconds were not reported.", diagnostics);
}

function assertInteractionContract(state: Record<string, unknown>): void {
  const interaction = sections(state).interaction ?? {};
  if (interaction.contract !== "cockpit_interaction_v1") throw new SmokeError("Interaction contract was missing.", interaction);
  if (interaction.reference_space !== "local") throw new SmokeError("Reference space was not local.", interaction);
  if (interaction.recenter_policy !== "runtime_local_space_no_center_on_hmd") throw new SmokeError("Recenter policy changed.", interaction);
  if (interaction.head_pose_written !== false) throw new SmokeError("Head pose was marked written.", interaction);
  if (Number(interaction.center_on_hmd_calls) !== 0) throw new SmokeError("center_on_hmd was called.", interaction);
  if (interaction.input_mode !== "grip_pose") throw new SmokeError("Default arm input was not grip_pose.", interaction);
  const mapping = (interaction.mapping ?? {}) as Record<string, unknown>;
  if (mapping.selected !== "ground_hosas") throw new SmokeError("Selected mapping was not ground HOSAS.", mapping);
  if (mapping.locomotion !== "left_thumbstick_only") throw new SmokeError("Locomotion was not limited to the left thumbstick.", mapping);
  if (mapping.arm_gesture_commands_translation !== false || mapping.stick_tilt_commands_translation !== false) {
    throw new SmokeError("Arm or stick tilt was allowed to translate the vehicle.", mapping);
  }
  if (mapping.right_thumbstick !== "yaw_stick_mode") throw new SmokeError("Right thumbstick was not the stick-mode yaw control.", mapping);
  if (mapping.boost !== "left_thumbstick_hold_or_double_click") throw new SmokeError("Boost mapping did not report hold and double-click.", mapping);
  if (interaction.turn_mode !== "stick") throw new SmokeError("Head yaw was active before the pilot selected it.", interaction);
  const tuning = (interaction.tuning ?? {}) as Record<string, unknown>;
  if (Number(tuning.arm_motion_gain) !== 4) throw new SmokeError("Arm motion gain did not default to 4.", tuning);
  if (mapping.mfd_thumbsticks !== "unsupported_until_mfd_context") throw new SmokeError("MFD thumbsticks were repurposed or omitted.", mapping);
  if (interaction.vehicle_mode !== "ground" || interaction.input_context !== "ground_hosas") throw new SmokeError("Pilot context was not ground HOSAS.", interaction);
  if (interaction.flight_hotas !== "intended_later" || interaction.hmcs !== "intended_later_no_weapons_in_this_milestone") throw new SmokeError("Later flight or HMCS intent was dropped.", interaction);
  if (interaction.head_commands_translation !== false || interaction.head_commands_weapons !== false) throw new SmokeError("Head tracking was coupled to movement or weapons.", interaction);
}

async function captureArms(
  host: Host,
  runDir: string,
  sessionId: string,
  lease: string,
  epoch: number,
  tick: number,
  scene: { width: number; height: number; instrumentWidth: number; instrumentHeight: number },
): Promise<{ summary: Record<string, unknown>; neutral: Shot; posed: Shot; rotated: Shot; panelContact: Shot }> {
  const before = await stateOf(host, sessionId);
  const left = handPoint(before, "left", "grab_point");
  const right = handPoint(before, "right", "grab_point");
  const neutral = await shoot(host, runDir, sessionId, lease, epoch, tick, "arms_neutral", scene);
  await intent(host, sessionId, lease, epoch, "hand_grip", { side: "left", pressed: true, pose_valid: true, ...left, yaw: -0.2, pitch: 1.45, roll: 0 });
  await intent(host, sessionId, lease, epoch, "hand_grip", { side: "left", pressed: true, pose_valid: true, x: left.x, y: left.y + 0.02, z: left.z - 0.18, yaw: -0.2, pitch: 1.45, roll: 0 });
  await intent(host, sessionId, lease, epoch, "hand_grip", { side: "right", pressed: true, pose_valid: true, ...right, yaw: 0.2, pitch: 1.45, roll: 0 });
  await intent(host, sessionId, lease, epoch, "hand_grip", { side: "right", pressed: true, pose_valid: true, x: right.x + 0.04, y: right.y + 0.06, z: right.z - 0.15, yaw: 0.2, pitch: 1.45, roll: 0 });
  const posedState = await stateOf(host, sessionId);
  if (Number(posedState.tick) !== tick) throw new SmokeError("Arm intents advanced the sim tick.", posedState);
  const posedInteraction = sections(posedState).interaction ?? {};
  const posedLeft = (posedInteraction.left ?? {}) as Record<string, unknown>;
  const posedRight = (posedInteraction.right ?? {}) as Record<string, unknown>;
  if (posedLeft.gripped !== true || posedRight.gripped !== true) throw new SmokeError("Both sticks were not gripped for the posed capture.", posedInteraction);
  const leftDelta = vectorDistance(posedLeft.arm_target, posedLeft.neutral_target);
  const rightDelta = vectorDistance(posedRight.arm_target, posedRight.neutral_target);
  if (!(leftDelta > 0.02) || !(rightDelta > 0.02)) throw new SmokeError("Posed arm targets stayed at neutral.", { leftDelta, rightDelta });
  if (posedLeft.hand_visible !== true || posedRight.hand_visible !== true) throw new SmokeError("Posed pilot hands were not visible.", posedInteraction);
  const leftIk = (posedLeft.ik ?? {}) as Record<string, unknown>;
  const rightIk = (posedRight.ik ?? {}) as Record<string, unknown>;
  if (!(Math.abs(Number(leftIk.upper_m) - 1.35) < 0.001) || !(Math.abs(Number(rightIk.fore_m) - 1.25) < 0.001)) {
    throw new SmokeError("Posed arms did not keep the two link lengths.", { leftIk, rightIk });
  }
  if (!(vectorDistance(posedLeft.arm_target, posedRight.arm_target) > 0.2)) throw new SmokeError("Left and right arm targets were not independent.", posedInteraction);
  const posed = await shoot(host, runDir, sessionId, lease, epoch, tick, "arms_posed", scene);
  const cockpitDelta = differingPixelFraction(neutral.cockpit_png, posed.cockpit_png);
  const instrumentDelta = differingPixelFraction(neutral.instrument_png, posed.instrument_png);
  if (!(cockpitDelta >= 0.004)) throw new SmokeError("Posed arms did not change the cockpit image.", { cockpitDelta, instrumentDelta });

  // Pure controller rotation at fixed hand positions: visibly articulates wrist + forearm twist.
  await intent(host, sessionId, lease, epoch, "hand_grip", { side: "left", pressed: true, pose_valid: true, x: left.x, y: left.y + 0.02, z: left.z - 0.18, yaw: 0.25, pitch: 1.1, roll: 0.85 });
  await intent(host, sessionId, lease, epoch, "hand_grip", { side: "right", pressed: true, pose_valid: true, x: right.x + 0.04, y: right.y + 0.06, z: right.z - 0.15, yaw: -0.25, pitch: 1.1, roll: -0.85 });
  const rotatedState = await stateOf(host, sessionId);
  const rotInteraction = sections(rotatedState).interaction ?? {};
  const rotLeftIk = ((rotInteraction.left as Record<string, unknown>)?.ik ?? {}) as Record<string, unknown>;
  const rotRightIk = ((rotInteraction.right as Record<string, unknown>)?.ik ?? {}) as Record<string, unknown>;
  if (!(Math.abs(Number(rotLeftIk.forearm_twist_rad)) > 0.1) || !(Math.abs(Number(rotRightIk.forearm_twist_rad)) > 0.1)) {
    throw new SmokeError("Pure hand rotation did not twist the forearms.", { rotLeftIk, rotRightIk });
  }
  if (rotLeftIk.forearm_basis_orthonormal !== true || rotLeftIk.wrist_basis_orthonormal !== true || rotRightIk.forearm_basis_orthonormal !== true || rotRightIk.wrist_basis_orthonormal !== true) {
    throw new SmokeError("Rotated arm bases were not orthonormal.", { rotLeftIk, rotRightIk });
  }
  const rotated = await shoot(host, runDir, sessionId, lease, epoch, tick, "arms_rotated", scene);
  const rotatedCockpitDelta = differingPixelFraction(posed.cockpit_png, rotated.cockpit_png);
  if (!(rotatedCockpitDelta >= 0.0005)) throw new SmokeError("Pure arm rotation did not visibly change the cockpit image.", { rotatedCockpitDelta });

  // Direct-reach panel contact evidence: release left stick, reach seated forward-pointing fingertip onto AUX toggle.
  await intent(host, sessionId, lease, epoch, "hand_grip", { side: "left", pressed: false, pose_valid: true, x: left.x, y: left.y, z: left.z, yaw: -0.2, pitch: 1.45, roll: 0 });
  const auxApproach = { side: "left", pose_valid: true, x: -0.228, y: 1.226, z: -0.561, yaw: 0, pitch: 1.5, roll: 0 };
  await intent(host, sessionId, lease, epoch, "hand_grip", { ...auxApproach, pressed: false });
  await intent(host, sessionId, lease, epoch, "hand_grip", { ...auxApproach, pressed: true });
  const contactState = await stateOf(host, sessionId);
  const contactLeft = (sections(contactState).interaction?.left ?? {}) as Record<string, unknown>;
  if (contactLeft.panel_target !== "aux_power") {
    throw new SmokeError("Direct-reach panel contact did not capture aux_power.", contactLeft);
  }
  const panelContact = await shoot(host, runDir, sessionId, lease, epoch, tick, "panel_contact", scene);

  return {
    neutral,
    posed,
    rotated,
    panelContact,
    summary: {
      tick,
      headset_eye: false,
      cockpit_delta: cockpitDelta,
      rotated_cockpit_delta: rotatedCockpitDelta,
      instrument_delta: instrumentDelta,
      left_arm_delta_m: leftDelta,
      right_arm_delta_m: rightDelta,
      left_forearm_twist_rad: Number(rotLeftIk.forearm_twist_rad),
      right_forearm_twist_rad: Number(rotRightIk.forearm_twist_rad),
      panel_contact_target: String(contactLeft.panel_target),
      note: "Instrument bytes may match because arm poses do not change the MFD. Both PNGs and manifests are still captured.",
    },
  };
}

function handPoint(state: Record<string, unknown>, side: "left" | "right", key: string): { x: number; y: number; z: number } {
  const hand = (sections(state).interaction?.[side] ?? {}) as Record<string, unknown>;
  const point = (hand[key] ?? {}) as { x?: number; y?: number; z?: number };
  return { x: Number(point.x), y: Number(point.y), z: Number(point.z) };
}

function vectorDistance(left: unknown, right: unknown): number {
  const a = (left ?? {}) as { x?: number; y?: number; z?: number };
  const b = (right ?? {}) as { x?: number; y?: number; z?: number };
  const dx = Number(a.x) - Number(b.x);
  const dy = Number(a.y) - Number(b.y);
  const dz = Number(a.z) - Number(b.z);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function assertCold(state: Record<string, unknown>, label: string): void {
  assertSystems(state, { aux_power: "off", main_power: "off", mobility: "disabled", restraint: "engaged" }, label);
  assertNear(positionOf(state), [0, 0, 0], ZERO_DISPLACEMENT_TOLERANCE_M, label);
  assertNear(velocityOf(state), [0, 0, 0], VELOCITY_TOLERANCE_MPS, label);
  if (Number(state.tick) !== 0) throw new SmokeError(`${label} was not tick 0.`, state);
  if (sections(state).scenario?.scenario_id !== COLD_SCENARIO) throw new SmokeError(`${label} scenario was not ${COLD_SCENARIO}.`, state);
}

function assertSystems(state: Record<string, unknown>, expected: Record<string, string>, label: string): void {
  const systems = sections(state).systems ?? {};
  for (const [key, value] of Object.entries(expected)) {
    if (systems[key] !== value) throw new SmokeError(`${label}: ${key} was ${String(systems[key])}, expected ${value}.`, systems);
  }
}

function assertNear(actual: number[], expected: number[], tolerance: number, label: string): void {
  const compared = compareVector(actual, expected, tolerance);
  if (!compared.ok) throw new SmokeError(`${label} was outside tolerance.`, compared.details);
}

async function shoot(
  host: Host,
  runDir: string,
  sessionId: string,
  lease: string,
  epoch: number,
  tick: number,
  label: string,
  scene: { width: number; height: number; instrumentWidth: number; instrumentHeight: number },
  options: { expectInstrumentBlank?: boolean } = {},
): Promise<Shot> {
  const captured = await host.call("godot_capture", {
    session_id: sessionId,
    lease,
    expected_epoch: epoch,
    expected_tick: tick,
    targets: ["cockpit", "instrument_primary"],
  });
  if (!captured.ok) throw new SmokeError(`${label} capture failed.`, captured.error ?? captured, captured.error?.code ?? "CAPTURE_FAILED");
  const manifests = (captured.data as { manifests?: Record<string, unknown>[] }).manifests ?? [];
  if (manifests.length !== 2) throw new SmokeError(`${label} capture did not return both targets.`, manifests);
  const byTarget = new Map(manifests.map((manifest) => [String(manifest.target), manifest]));
  const cockpit = await readShot(host, runDir, label, "cockpit", byTarget.get("cockpit"), epoch, tick);
  const instrument = await readShot(host, runDir, label, "instrument", byTarget.get("instrument_primary"), epoch, tick);
  if (cockpit.inspection.width !== scene.width || cockpit.inspection.height !== scene.height) {
    throw new SmokeError(`${label} cockpit capture was not ${scene.width}x${scene.height}.`, cockpit.inspection);
  }
  if (instrument.inspection.width < 512 || instrument.inspection.height < 256) {
    throw new SmokeError(`${label} instrument capture was below 512x256.`, instrument.inspection);
  }
  if (instrument.inspection.width !== scene.instrumentWidth || instrument.inspection.height !== scene.instrumentHeight) {
    throw new SmokeError(`${label} instrument capture did not match the registered instrument size.`, instrument.inspection);
  }
  if (!isNonblank(cockpit.inspection)) {
    throw new SmokeError(`${label} cockpit capture was blank.`, { cockpit: cockpit.inspection });
  }
  if (options.expectInstrumentBlank) {
    const peak = maxChannelValue(instrument.png);
    if (!isBlack(instrument.inspection) || peak !== 0) {
      throw new SmokeError(`${label} unpowered instrument was not pure black (0 RGB).`, { instrument: instrument.inspection, peak });
    }
  } else if (!isNonblank(instrument.inspection)) {
    throw new SmokeError(`${label} powered instrument capture was unexpectedly blank.`, { instrument: instrument.inspection });
  }
  return {
    label,
    tick,
    epoch,
    cockpit: publicImage(cockpit),
    instrument: publicImage(instrument),
    cockpit_png: cockpit.png,
    instrument_png: instrument.png,
  };
}

async function readShot(
  host: Host,
  runDir: string,
  label: string,
  fileStem: string,
  manifest: Record<string, unknown> | undefined,
  epoch: number,
  tick: number,
): Promise<{ path: string; png: Buffer; inspection: PngInspection; manifest: Record<string, unknown> }> {
  if (!manifest) throw new SmokeError(`${label} ${fileStem} manifest is missing.`);
  if (manifest.headset_eye !== false) throw new SmokeError(`${label} ${fileStem} was labeled as a headset eye image.`, manifest);
  const role = String(manifest.role ?? "");
  if (fileStem === "cockpit" && role !== "cockpit_spectator") throw new SmokeError(`${label} cockpit role was ${role}.`, manifest);
  if (fileStem === "instrument" && role !== "instrument_subviewport") throw new SmokeError(`${label} instrument role was ${role}.`, manifest);
  if (Number(manifest.tick) !== tick || Number(manifest.epoch) !== epoch) {
    throw new SmokeError(`${label} ${fileStem} manifest tick or epoch did not match the sim.`, manifest);
  }
  const png = await readArtifact(host, String(manifest.artifact_id));
  const inspection = inspectPng(png);
  if (inspection.width !== Number(manifest.width) || inspection.height !== Number(manifest.height)) {
    throw new SmokeError(`${label} ${fileStem} decoded size did not match the manifest.`, { inspection, manifest });
  }
  const file = path.join(runDir, `${label}-${fileStem}.png`);
  fs.writeFileSync(file, png);
  return { path: file, png, inspection, manifest };
}

async function readArtifact(host: Host, artifactId: string): Promise<Buffer> {
  const meta = await host.call("godot_artifact", { artifact_id: artifactId });
  if (!meta.ok) throw new SmokeError("Artifact metadata failed.", meta.error ?? meta);
  const total = Number((meta.data as { byte_length?: number }).byte_length ?? 0);
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < total) {
    const length = Math.min(262144, total - offset);
    const chunk = await host.call("godot_artifact", { artifact_id: artifactId, offset, length });
    if (!chunk.ok) throw new SmokeError("Artifact chunk failed.", chunk.error ?? chunk);
    parts.push(Buffer.from(String((chunk.data as { data_b64?: string }).data_b64 ?? ""), "base64"));
    offset += length;
  }
  return Buffer.concat(parts);
}

function publicImage(shot: { path: string; manifest: Record<string, unknown>; inspection: PngInspection }): Shot["cockpit"] {
  return {
    path: shot.path,
    sha256: String(shot.manifest.sha256 ?? ""),
    width: shot.inspection.width,
    height: shot.inspection.height,
    meanRgb: shot.inspection.meanRgb,
    artifact_id: String(shot.manifest.artifact_id ?? ""),
  };
}

function publicShot(shot: Shot): Record<string, unknown> {
  return {
    label: shot.label,
    epoch: shot.epoch,
    tick: shot.tick,
    cockpit: shot.cockpit,
    instrument: shot.instrument,
  };
}

function assertImagesDiffer(before: Shot, after: Shot, beforeLabel: string, afterLabel: string, cockpitMin: number, instrumentMin: number): Record<string, number> {
  if (before.cockpit.sha256 === after.cockpit.sha256 || before.instrument.sha256 === after.instrument.sha256) {
    throw new SmokeError(`${beforeLabel} and ${afterLabel} captures were identical.`, {
      cockpit: before.cockpit.sha256 === after.cockpit.sha256,
      instrument: before.instrument.sha256 === after.instrument.sha256,
    });
  }
  const cockpitDelta = differingPixelFraction(before.cockpit_png, after.cockpit_png);
  const instrumentDelta = differingPixelFraction(before.instrument_png, after.instrument_png);
  if (!(cockpitDelta >= cockpitMin) || !(instrumentDelta >= instrumentMin)) {
    throw new SmokeError(`${beforeLabel} to ${afterLabel} pixel change was too small.`, { cockpitDelta, instrumentDelta, cockpitMin, instrumentMin });
  }
  return { cockpit_delta: cockpitDelta, instrument_delta: instrumentDelta, cockpit_min: cockpitMin, instrument_min: instrumentMin };
}

function meanDistance(left: Buffer, right: Buffer): number {
  const a = inspectPng(left);
  const b = inspectPng(right);
  return Math.abs(a.meanRgb[0] - b.meanRgb[0]) + Math.abs(a.meanRgb[1] - b.meanRgb[1]) + Math.abs(a.meanRgb[2] - b.meanRgb[2]);
}
