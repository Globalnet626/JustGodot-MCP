import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { newId } from "./result.js";

export interface Deadlines {
  importMs: number;
  launchMs: number;
  requestMs: number;
  advanceMs: number;
  captureMs: number;
  stopMs: number;
}

export interface AppConfig {
  packageRoot: string;
  workspaceRoot: string;
  enginePath: string;
  allowedRoots: string[];
  artifactRoot: string;
  runId: string;
  runDir: string;
  deadlines: Deadlines;
  leaseTtlMs: number;
  maxFrameBytes: number;
  maxArtifactBytes: number;
  maxArtifactCount: number;
  maxArtifactTotalBytes: number;
  maxLogBytes: number;
  eventPageDefault: number;
  eventPageMax: number;
  eventRing: number;
  bridgeProtocol: number;
  detachProcesses: boolean;
  killOnClose: boolean;
}

export function packageRootFromHere(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

export function loadConfig(options?: {
  detachProcesses?: boolean;
  killOnClose?: boolean;
  runId?: string;
  leaseTtlMs?: number;
}): AppConfig {
  assertSupportedPlatform();
  const packageRoot = packageRootFromHere();
  const workspaceRoot = path.resolve(process.env.GODOT_MCP_WORKSPACE ?? findWorkspace(packageRoot));
  const enginePath = path.resolve(process.env.GODOT_MCP_ENGINE ?? defaultEnginePath(workspaceRoot));
  const allowedRoots = (process.env.GODOT_MCP_ALLOWED_ROOTS
    ? process.env.GODOT_MCP_ALLOWED_ROOTS.split(";").filter(Boolean)
    : [workspaceRoot]
  ).map((root) => path.resolve(root));
  const artifactRoot = path.resolve(process.env.GODOT_MCP_ARTIFACT_ROOT ?? path.join(workspaceRoot, "artifacts", "godot-mcp"));
  const runId = options?.runId ?? process.env.GODOT_MCP_RUN_ID ?? newId("run");
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(runId)) {
    throw new Error("GODOT_MCP_RUN_ID must be 8 to 80 characters of letters, numbers, underscores, or hyphens.");
  }
  const deadlines: Deadlines = {
    importMs: numberEnv("GODOT_MCP_IMPORT_MS", 120_000),
    launchMs: numberEnv("GODOT_MCP_LAUNCH_MS", 30_000),
    requestMs: numberEnv("GODOT_MCP_REQUEST_MS", 5_000),
    advanceMs: numberEnv("GODOT_MCP_ADVANCE_MS", 15_000),
    captureMs: numberEnv("GODOT_MCP_CAPTURE_MS", 15_000),
    stopMs: numberEnv("GODOT_MCP_STOP_MS", 5_000),
  };
  const leaseTtlMs = options?.leaseTtlMs ?? numberEnv("GODOT_MCP_LEASE_TTL_MS", 30_000);
  const maxArtifactCount = numberEnv("GODOT_MCP_MAX_ARTIFACTS", 512);
  const maxArtifactTotalBytes = numberEnv("GODOT_MCP_MAX_ARTIFACT_TOTAL_BYTES", 64 * 1024 * 1024);
  const runDir = path.join(artifactRoot, "runs", runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(path.join(artifactRoot, "state"), { recursive: true });
  // Recovery tokens live here; keep the directory owner-only where the platform
  // honours POSIX modes (Windows inherits the artifact root ACL instead).
  fs.mkdirSync(path.join(artifactRoot, "private"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(artifactRoot, "locks"), { recursive: true });
  return {
    packageRoot,
    workspaceRoot,
    enginePath,
    allowedRoots,
    artifactRoot,
    runId,
    runDir,
    deadlines,
    leaseTtlMs,
    maxFrameBytes: 1_048_576,
    maxArtifactBytes: 16_777_216,
    maxArtifactCount,
    maxArtifactTotalBytes,
    maxLogBytes: 2_000_000,
    eventPageDefault: 100,
    eventPageMax: 1000,
    eventRing: 10_000,
    bridgeProtocol: 1,
    detachProcesses: options?.detachProcesses ?? false,
    killOnClose: options?.killOnClose ?? true,
  };
}

function numberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a positive integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer.`);
  return value;
}

/** Engines are located by explicit override, then workspace layout, then PATH. */
function defaultEnginePath(workspaceRoot: string): string {
  const workspaceEngine = path.join(
    workspaceRoot,
    "tools",
    "godot",
    "4.7.2-stable",
    "Godot_v4.7.2-stable_mono_win64",
    "Godot_v4.7.2-stable_mono_win64.exe",
  );
  if (fs.existsSync(workspaceEngine)) return workspaceEngine;
  return whichOnPath([
    "Godot_v4.7.2-stable_mono_win64.exe",
    "Godot_v4.7.2-stable_win64.exe",
    "godot.exe",
    "godot",
  ]) ?? workspaceEngine;
}

function whichOnPath(names: string[]): string | null {
  const extensions = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean);
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const exact = path.join(dir, name);
      if (fs.existsSync(exact)) return exact;
      if (name.endsWith(".exe")) continue;
      for (const extension of extensions) {
        const candidate = path.join(dir, `${name}${extension.toLowerCase()}`);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

/**
 * A workspace root is whatever holds the Godot launcher or an explicit marker.
 * The standalone release uses the marker; the monorepo uses `godot.cmd`.
 */
const WORKSPACE_MARKERS = ["godot.cmd", ".godot-mcp-workspace"];

function findWorkspace(start: string): string {
  let dir = start;
  for (let i = 0; i < 6; i += 1) {
    if (WORKSPACE_MARKERS.some((marker) => fs.existsSync(path.join(dir, marker)))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`Could not find a workspace root (looked for ${WORKSPACE_MARKERS.join(" or ")}). Set GODOT_MCP_WORKSPACE.`);
}

/**
 * v0 targets Windows only. Failing here with a named reason beats discovering it
 * later as a misleading HOST_BUSY or a silently skipped run lock.
 */
function assertSupportedPlatform(): void {
  if (process.platform === "win32") return;
  throw new Error(
    `Godot MCP v0 supports Windows only (detected ${process.platform}). Process identity uses PowerShell CIM, engine cleanup uses tasklist/taskkill, and OpenXR discovery reads the Windows registry.`,
  );
}

export const VALIDATION_OPTIONS = {
  pipeline: "v1",
  import: true,
  check_only: true,
  resource_checker: "res://addons/agent_bridge/check_resources.gd",
  exclude: [".godot/", "*.uid"],
  dotnet_sdk_policy: "nonblocking_when_no_csharp_sources",
} as const;
