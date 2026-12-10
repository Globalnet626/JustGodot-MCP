/**
 * Child-process environment policy.
 *
 * The engine is a complete application that runs with the invoking user's
 * privileges. Inheriting the ambient environment hands it every secret the MCP
 * client, the shell, or a CI job happened to export. Only the variables Godot,
 * .NET, the platform loader, and the GPU/OpenXR stack need are passed through;
 * anything else has to be named explicitly as an override.
 *
 * This is an allowlist on purpose. A blocklist of known-secret names fails
 * open on the next credential format nobody has invented yet.
 */

const PASSTHROUGH_EXACT = new Set([
  // Process launch and platform basics.
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  // Profile and data directories, needed for Godot's user:// and .NET paths.
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)",
  "COMMONPROGRAMW6432",
  "ALLUSERSPROFILE",
  "PUBLIC",
  // Machine shape, read by job and thread defaults.
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
  "PROCESSOR_LEVEL",
  "PROCESSOR_REVISION",
  "OS",
  // Locale and display.
  "LANG",
  "LANGUAGE",
  "TERM",
  "TZ",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "XDG_SESSION_TYPE",
  // Runtime selection for XR and graphics drivers.
  "XR_RUNTIME_JSON",
  "VK_ICD_FILENAMES",
  "VK_DRIVER_FILES",
  "VK_LAYER_PATH",
  "MESA_LOADER_DRIVER_OVERRIDE",
]);

const PASSTHROUGH_PREFIXES = ["GODOT_", "DOTNET_", "LC_", "SDL_", "OPENXR_"];

/**
 * Build the environment for an engine child process.
 *
 * @param overrides values this host sets deliberately, such as the session
 *   token or a per-process OpenXR runtime manifest. An override of `undefined`
 *   removes the variable instead of setting it.
 */
export function childEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (PASSTHROUGH_EXACT.has(upper) || PASSTHROUGH_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}
