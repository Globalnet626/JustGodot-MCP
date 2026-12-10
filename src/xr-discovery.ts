import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface OpenXrRuntimeFact {
  file_name: string;
  active: boolean;
  enumerable: boolean;
  exists: boolean;
  runtime_name: string | null;
  file_format_version: string | null;
  path: string | null;
  path_redacted: boolean;
}

export interface OpenXrDiscovery {
  loader: "windows_openxr_registry";
  active_runtime_value_present: boolean;
  available_runtime_count: number;
  runtimes: OpenXrRuntimeFact[];
  virtual_desktop_streamer_exe_present: boolean;
  virtual_desktop_xr_json_present: boolean;
  streamer_process_running: boolean;
  notes: string[];
}

const PROGRAM_FILES = process.env.ProgramW6432 || process.env.ProgramFiles || "C:\\Program Files";
const VD_JSON = path.join(PROGRAM_FILES, "Virtual Desktop Streamer", "OpenXR", "virtualdesktop-openxr.json");
const VD_EXE = path.join(PROGRAM_FILES, "Virtual Desktop Streamer", "VirtualDesktop.Streamer.exe");

export function discoverOpenXr(): OpenXrDiscovery {
  const registry = readAvailableRuntimes();
  const runtimes = registry.entries.map((entry) => describeRuntime(entry.path, sameRuntime(entry.path, registry.activeRuntimePath), entry.enumerable));
  if (registry.activeRuntimePath && !registry.entries.some((entry) => sameRuntime(entry.path, registry.activeRuntimePath))) {
    runtimes.unshift(describeRuntime(registry.activeRuntimePath, true, false));
  }
  if (!runtimes.some((runtime) => runtime.file_name.toLowerCase() === "virtualdesktop-openxr.json")) {
    runtimes.push(describeRuntime(VD_JSON, false, false));
  }
  return {
    loader: "windows_openxr_registry",
    active_runtime_value_present: registry.activeRuntimePath !== null,
    available_runtime_count: registry.entries.length,
    runtimes,
    virtual_desktop_streamer_exe_present: fs.existsSync(VD_EXE),
    virtual_desktop_xr_json_present: fs.existsSync(VD_JSON),
    streamer_process_running: imageRunning("VirtualDesktop.Streamer.exe"),
    notes: [
      "AvailableRuntimes DWORD 0 means enumerable, not active. ActiveRuntime REG_SZ selects the Windows default; absent selection is not inferred from installed runtimes.",
      "XR_RUNTIME_JSON selects a runtime for one process and overrides the registry for that process only.",
      "No device identifiers or account tokens are included.",
    ],
  };
}

export function virtualDesktopRuntimePath(): string | null {
  return fs.existsSync(VD_JSON) ? VD_JSON : null;
}

function readAvailableRuntimes(): ReturnType<typeof parseRuntimeRegistry> {
  const query = spawnSync("reg", ["query", "HKLM\\SOFTWARE\\Khronos\\OpenXR\\1\\AvailableRuntimes"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const activeKey = spawnSync("reg", ["query", "HKLM\\SOFTWARE\\Khronos\\OpenXR\\1", "/v", "ActiveRuntime"], {
    encoding: "utf8",
    windowsHide: true,
  });
  return parseRuntimeRegistry(query.stdout ?? "", activeKey.status === 0 ? activeKey.stdout ?? "" : "");
}

export function parseRuntimeRegistry(available: string, active: string): { activeRuntimePath: string | null; entries: { path: string; enumerable: boolean }[] } {
  const entries: { path: string; enumerable: boolean }[] = [];
  for (const line of available.split(/\r?\n/)) {
    const match = line.match(/^\s+(.+?)\s+REG_DWORD\s+0x([0-9a-fA-F]+)\s*$/);
    if (!match?.[1]) continue;
    entries.push({ path: match[1].trim(), enumerable: parseInt(match[2]!, 16) === 0 });
  }
  return {
    activeRuntimePath: active.match(/^\s*ActiveRuntime\s+REG_SZ\s+(.+?)\s*$/im)?.[1] ?? null,
    entries,
  };
}

function sameRuntime(runtimePath: string, other: string | null): boolean {
  return other !== null && runtimePath.replace(/\//g, "\\").toLowerCase() === other.replace(/\//g, "\\").toLowerCase();
}

function describeRuntime(runtimePath: string, active: boolean, enumerable: boolean): OpenXrRuntimeFact {
  const safePath = isPublicProgramPath(runtimePath);
  let runtimeName: string | null = null;
  let format: string | null = null;
  const exists = fs.existsSync(runtimePath);
  if (exists) {
    try {
      const parsed = JSON.parse(fs.readFileSync(runtimePath, "utf8")) as {
        file_format_version?: string;
        runtime?: { name?: string };
      };
      runtimeName = typeof parsed.runtime?.name === "string" ? parsed.runtime.name : null;
      format = typeof parsed.file_format_version === "string" ? parsed.file_format_version : null;
    } catch {
      runtimeName = null;
    }
  }
  return {
    file_name: runtimePath.split(/[\\/]/).pop() ?? runtimePath,
    active,
    enumerable,
    exists,
    runtime_name: runtimeName,
    file_format_version: format,
    path: safePath ? runtimePath : null,
    path_redacted: !safePath,
  };
}

function isPublicProgramPath(runtimePath: string): boolean {
  if (!path.isAbsolute(runtimePath)) return false;
  if (/^[A-Za-z]:\\Program Files( \(x86\))?\\/i.test(runtimePath)) return true;
  const normalizedRoot = `${path.resolve(PROGRAM_FILES)}\\`.toLowerCase();
  return path.resolve(runtimePath).toLowerCase().startsWith(normalizedRoot);
}

function imageRunning(image: string): boolean {
  const listed = spawnSync("tasklist", ["/FI", `IMAGENAME eq ${image}`, "/NH"], {
    encoding: "utf8",
    windowsHide: true,
  });
  return `${listed.stdout ?? ""}`.toLowerCase().includes(image.toLowerCase());
}
