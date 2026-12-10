import fs from "node:fs";
import path from "node:path";
import { packageRootFromHere } from "./config.js";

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

const FIXTURE_RESOURCES = [
  "res://scenes/fixture.tscn",
  "res://scripts/fixture_main.gd",
  "res://scripts/fixture_sim.gd",
  "res://addons/agent_bridge/agent_bridge.gd",
];

const SAMPLE_PROJECTS: RegisteredProject[] = [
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
    captureTargets: ["primary", "instrument"],
    intentIds: ["aux_power", "main_power", "mobility", "restraint", "move"],
    testSuites: [],
    supportsObserveVr: false,
  },
];

/**
 * Register a project without editing this file.
 *
 * Put a JSON array of RegisteredProject objects in `registry.local.json` next to
 * package.json, or point `GODOT_MCP_REGISTRY_FILE` at one. The overlay is a local
 * file on purpose: project registrations carry asset paths and scene sizes that
 * belong to the project, and a shipped default would be wrong for everyone else.
 */
export function loadProjectOverlay(file?: string): RegisteredProject[] {
  const target = file ?? process.env.GODOT_MCP_REGISTRY_FILE ?? path.join(packageRootFromHere(), "registry.local.json");
  if (!fs.existsSync(target)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  } catch (err) {
    throw new Error(`Registry overlay ${target} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const list = Array.isArray(parsed) ? parsed : [];
  return list.map((entry, index) => validateProjectEntry(entry, `${target}[${index}]`));
}

function validateProjectEntry(entry: unknown, where: string): RegisteredProject {
  const fail = (what: string): never => {
    throw new Error(`Registry overlay ${where} ${what}`);
  };
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return fail("must be an object.");
  const record = entry as Record<string, unknown>;
  if (typeof record.projectName !== "string" || record.projectName.length === 0) fail("needs a projectName.");
  const scenesRaw = record.scenes;
  if (!Array.isArray(scenesRaw) || scenesRaw.length === 0) fail("needs at least one scene.");
  const scenes = (scenesRaw as unknown[]).map((scene, index) => {
    if (!scene || typeof scene !== "object") return fail(`scenes[${index}] must be an object.`);
    const s = scene as Record<string, unknown>;
    if (typeof s.sceneId !== "string" || typeof s.resPath !== "string") fail(`scenes[${index}] needs sceneId and resPath.`);
    if (typeof s.width !== "number" || typeof s.height !== "number") fail(`scenes[${index}] needs numeric width and height.`);
    return {
      sceneId: String(s.sceneId),
      resPath: String(s.resPath),
      width: Number(s.width),
      height: Number(s.height),
      instrumentWidth: Number(s.instrumentWidth ?? 0),
      instrumentHeight: Number(s.instrumentHeight ?? 0),
    };
  });
  const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
  const suites = Array.isArray(record.testSuites)
    ? record.testSuites.map((suite, index) => {
      const t = (suite ?? {}) as Record<string, unknown>;
      if (typeof t.suiteId !== "string" || typeof t.scriptResPath !== "string" || typeof t.passMarker !== "string") {
        fail(`testSuites[${index}] needs suiteId, scriptResPath and passMarker.`);
      }
      return {
        suiteId: String(t.suiteId),
        scriptResPath: String(t.scriptResPath),
        passMarker: String(t.passMarker),
        ...(typeof t.jsonPrefix === "string" ? { jsonPrefix: t.jsonPrefix } : {}),
        description: String(t.description ?? ""),
      };
    })
    : [];
  return {
    projectName: String(record.projectName),
    resources: strings(record.resources),
    scenes,
    scenarios: strings(record.scenarios),
    captureTargets: strings(record.captureTargets),
    intentIds: strings(record.intentIds),
    testSuites: suites,
    supportsObserveVr: record.supportsObserveVr === true,
  };
}

export const REGISTERED_PROJECTS: RegisteredProject[] = [...SAMPLE_PROJECTS, ...loadProjectOverlay()];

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
