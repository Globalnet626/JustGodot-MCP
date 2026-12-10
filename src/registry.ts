import fs from "node:fs";
import path from "node:path";

/**
 * Scene ids, launch resolutions, and resource-check lists are explicit host
 * metadata. Callers pass a scene id. The host does not accept a res:// path
 * from the request.
 *
 * Projects are matched by project.godot config/name, not by directory, so an
 * acceptance copy of the fixture still resolves fixture_main at 320x180.
 * Keep these resource lists identical to each project's check_resources.gd.
 */

export interface RegisteredScene {
  sceneId: string;
  resPath: string;
  width: number;
  height: number;
  instrumentWidth: number;
  instrumentHeight: number;
}

export interface RegisteredTestSuite {
  suiteId: string;
  scriptResPath: string;
  passMarker: string;
  jsonPrefix?: string;
  description: string;
}

export interface RegisteredProject {
  projectName: string;
  resources: string[];
  scenes: RegisteredScene[];
  scenarios: string[];
  captureTargets: string[];
  intentIds: string[];
  testSuites: RegisteredTestSuite[];
  supportsObserveVr: boolean;
}

export const FIXTURE_PROJECT_NAME = "Godot MCP Fixture";
export const COCKPIT_PROJECT_NAME = "Cockpit Test";

const FIXTURE_RESOURCES = [
  "res://scenes/fixture.tscn",
  "res://scripts/fixture_main.gd",
  "res://scripts/fixture_sim.gd",
  "res://addons/agent_bridge/agent_bridge.gd",
];

const COCKPIT_RESOURCES = [
  "res://scenes/cockpit_test.tscn",
  "res://scripts/cockpit_main.gd",
  "res://scripts/practice_range.gd",
  "res://scripts/cockpit_sim.gd",
  "res://scripts/cockpit_graybox.gd",
  "res://scripts/logic_test.gd",
  "res://scripts/skate_motion.gd",
  "res://scripts/chassis_motor.gd",
  "res://scripts/motion_test.gd",
  "res://scripts/physics_test.gd",
  "res://scripts/cockpit_interaction.gd",
  "res://scripts/cockpit_audio.gd",
  "res://scripts/sim_facade.gd",
  "res://scripts/input_recorder.gd",
  "res://scripts/interaction_test.gd",
  "res://scripts/build_action_map.gd",
  "res://scripts/renderer_probe.gd",
  "res://openxr/cockpit_action_map.tres",
  "res://addons/agent_bridge/agent_bridge.gd",
  "res://assets/models/combloc_cockpit_shell.glb",
  "res://assets/models/combloc_hosas_stick.glb",
  "res://assets/models/combloc_mech_upper.glb",
  "res://assets/models/combloc_mech_fore.glb",
  "res://assets/models/combloc_mech_hand.glb",
  "res://assets/models/combloc_mech_shoulder.glb",
  "res://assets/models/combloc_mech_elbow.glb",
  "res://assets/models/combloc_range_apc.glb",
  "res://assets/models/combloc_range_apc_husk.glb",
  "res://assets/models/vtas_helmet_sight.glb",
  "res://assets/audio/practice/cannon_fire.wav",
  "res://assets/audio/practice/target_punch.wav",
  "res://assets/audio/practice/surface_impact.wav",
  "res://assets/audio/practice/target_explosion.wav",
  "res://assets/textures/practice/explosion_burst.png",
  "res://assets/textures/practice/smoke_puff.png",
  "res://assets/audio/hydraulics/hyd_accel_load.wav",
  "res://assets/audio/hydraulics/hyd_brake_load.wav",
  "res://assets/audio/hydraulics/hyd_land_light.wav",
  "res://assets/audio/hydraulics/hyd_land_heavy.wav",
  "res://assets/audio/hydraulics/hyd_land_bottom_out.wav",
  "res://assets/audio/hydraulics/hyd_recover.wav",
];

export const REGISTERED_PROJECTS: RegisteredProject[] = [
  {
    projectName: FIXTURE_PROJECT_NAME,
    resources: FIXTURE_RESOURCES,
    scenes: [
      {
        sceneId: "fixture_main",
        resPath: "res://scenes/fixture.tscn",
        width: 320,
        height: 180,
        instrumentWidth: 160,
        instrumentHeight: 90,
      },
    ],
    scenarios: ["cold_start_v1", "event_flood_v1"],
    captureTargets: ["cockpit", "instrument_primary"],
    intentIds: ["aux_power", "main_power", "mobility", "restraint", "move"],
    testSuites: [],
    supportsObserveVr: false,
  },
  {
    projectName: COCKPIT_PROJECT_NAME,
    resources: COCKPIT_RESOURCES,
    scenes: [
      {
        sceneId: "cockpit_test",
        resPath: "res://scenes/cockpit_test.tscn",
        width: 1280,
        height: 720,
        instrumentWidth: 512,
        instrumentHeight: 256,
      },
    ],
    scenarios: ["cold_start_v1", "event_flood_v1", "physics_course_v1", "pad_drill_v1"],
    captureTargets: ["cockpit", "instrument_primary"],
    intentIds: [
      "aux_power",
      "main_power",
      "master_arm",
      "mobility",
      "restraint",
      "move",
      "yaw",
      "boost",
      "boost_dodge",
      "hand_grip",
      "thumbstick",
      "tracking",
      "xr_focus",
      "recenter",
      "arm_input_mode",
      "stick_tilt",
      "cockpit_command",
      "set_tuning",
      "turn_mode",
      "head_sample",
    ],
    testSuites: [
      {
        suiteId: "logic_test",
        scriptResPath: "res://scripts/logic_test.gd",
        passMarker: "COCKPIT_LOGIC_PASS",
        jsonPrefix: "COCKPIT_LOGIC_JSON ",
        description: "Headless cockpit state machine, boost, yaw, sway, and tuning logic suite.",
      },
      {
        suiteId: "interaction_test",
        scriptResPath: "res://scripts/interaction_test.gd",
        passMarker: "INTERACTION_TEST_PASS",
        jsonPrefix: "INTERACTION_TEST_JSON ",
        description: "Headless VR interaction, grip, neutral gate, focus, recenter, and panel switch suite.",
      },
      {
        suiteId: "physics_test",
        scriptResPath: "res://scripts/physics_test.gd",
        passMarker: "PHYSICS_TEST_PASS",
        jsonPrefix: "PHYSICS_TEST_JSON ",
        description: "Headless CharacterBody3D slope, corner, wall-slide, and anti-tunneling sweep suite.",
      },
    ],
    supportsObserveVr: true,
  },
];

export function registeredTestSuites(projectPath: string): RegisteredTestSuite[] {
  return registrationForPath(projectPath)?.testSuites ?? [];
}

export function projectCapabilities(projectPath: string): {
  project_name: string;
  registered_scenarios: string[];
  registered_capture_targets: string[];
  registered_intents: string[];
  registered_test_suites: { suite_id: string; script: string; description: string }[];
  supports_observe_vr: boolean;
} | null {
  const project = registrationForPath(projectPath);
  if (!project) return null;
  return {
    project_name: project.projectName,
    registered_scenarios: [...project.scenarios],
    registered_capture_targets: [...project.captureTargets],
    registered_intents: [...project.intentIds],
    registered_test_suites: project.testSuites.map((suite) => ({
      suite_id: suite.suiteId,
      script: suite.scriptResPath,
      description: suite.description,
    })),
    supports_observe_vr: project.supportsObserveVr,
  };
}

export function readProjectNameFromPath(projectPath: string): string {
  try {
    const text = fs.readFileSync(path.join(projectPath, "project.godot"), "utf8");
    return text.match(/config\/name="([^"]*)"/)?.[1] ?? "";
  } catch {
    return "";
  }
}

export function registrationForPath(projectPath: string): RegisteredProject | null {
  const name = readProjectNameFromPath(projectPath);
  return REGISTERED_PROJECTS.find((project) => project.projectName === name) ?? null;
}

export function resolveRegisteredScene(projectPath: string, sceneId: string): RegisteredScene | null {
  const project = registrationForPath(projectPath);
  return project?.scenes.find((scene) => scene.sceneId === sceneId) ?? null;
}

export function registeredSceneIds(projectPath: string): string[] {
  return registrationForPath(projectPath)?.scenes.map((scene) => scene.sceneId) ?? [];
}
