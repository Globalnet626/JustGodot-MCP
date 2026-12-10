import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CodedError } from "./result.js";

const PRUNE = new Set(["tools", "artifacts", ".godot", "node_modules", ".git", ".tooling"]);

/**
 * Prune policy for validation coverage and the source digest.
 *
 * These two must describe the same file set: the digest is what invalidates a
 * stored validation, and `listGdScripts` is what validation actually checks. A
 * narrower digest walk lets an edited checked script keep its old fingerprint.
 * Cache and VCS directories are pruned anywhere; artifact and dependency trees
 * only at the project root, exactly as the script walk does.
 */
const SOURCE_PRUNE_ANY = new Set([".godot", ".git", ".tooling"]);
const SOURCE_PRUNE_ROOT = new Set(["artifacts", "node_modules"]);

export interface ProjectHit {
  project_id: string;
  path: string;
  name: string;
}

export function projectIdFor(canonicalPath: string): string {
  return `p_${createHash("sha256").update(canonicalPath.toLowerCase()).digest("hex").slice(0, 16)}`;
}

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function discoverProjects(roots: string[], allowedRoots: string[]): ProjectHit[] {
  const hits: ProjectHit[] = [];
  const seen = new Set<string>();
  for (const requested of roots) {
    const canonical = canonicalizeAllowed(requested, allowedRoots);
    walk(canonical, canonical, hits, seen);
  }
  hits.sort((a, b) => a.path.localeCompare(b.path));
  return hits;
}

function realpathNative(target: string): string {
  return typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(target) : fs.realpathSync(target);
}

export function canonicalizeAllowed(requested: string, allowedRoots: string[]): string {
  const absolute = path.resolve(requested);
  let real = absolute;
  if (fs.existsSync(absolute)) {
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      throw new CodedError("INVALID_REQUEST", "Discovery root is a reparse point.", false, { path: absolute });
    }
    real = realpathNative(absolute);
  }
  const allowed = allowedRoots.some((root) => {
    const realRoot = fs.existsSync(root) ? realpathNative(root) : path.resolve(root);
    return isInside(realRoot, real);
  });
  if (!allowed) {
    throw new CodedError("INVALID_REQUEST", "Discovery root is outside the allowed roots.", false, { path: absolute });
  }
  return real;
}

function walk(dir: string, scanRoot: string, hits: ProjectHit[], seen: Set<string>): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  let real = dir;
  try {
    real = realpathNative(dir);
  } catch {
    return;
  }
  if (!isInside(scanRoot, real)) return;
  const projectFile = path.join(dir, "project.godot");
  if (fs.existsSync(projectFile) && !fs.lstatSync(projectFile).isSymbolicLink()) {
    const canonical = realpathNative(dir);
    if (seen.has(canonical)) return;
    seen.add(canonical);
    const text = fs.readFileSync(projectFile, "utf8");
    const name = text.match(/config\/name="([^"]*)"/)?.[1] ?? path.basename(canonical);
    hits.push({ project_id: projectIdFor(canonical), path: canonical, name });
    return;
  }
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (!entry.isDirectory()) continue;
    if (PRUNE.has(entry.name)) continue;
    walk(path.join(dir, entry.name), scanRoot, hits, seen);
  }
}

export function listSourceFiles(root: string): { rel: string; abs: string }[] {
  const out: { rel: string; abs: string }[] = [];
  const include = new Set([
    ".gd", ".tscn", ".tres", ".res", ".scn", ".cfg", ".godot", ".json", ".gdshader", ".shader", ".gdshaderinc",
    ".glb", ".gltf", ".bin", ".obj", ".fbx", ".png", ".webp", ".svg", ".jpg", ".jpeg",
    ".wav", ".ogg", ".mp3", ".ttf", ".otf", ".gdextension", ".csv", ".import",
  ]);
  const realRoot = fs.existsSync(root) ? realpathNative(root) : path.resolve(root);
  const walkFiles = (dir: string, depth: number): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        if (SOURCE_PRUNE_ANY.has(lower) || (depth === 0 && SOURCE_PRUNE_ROOT.has(lower))) continue;
        let real = abs;
        try {
          real = realpathNative(abs);
        } catch {
          continue;
        }
        if (!isInside(realRoot, real)) continue;
        walkFiles(abs, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!include.has(ext) || entry.name.toLowerCase().endsWith(".uid")) continue;
      out.push({ rel: path.relative(root, abs).split(path.sep).join("/"), abs });
    }
  };
  walkFiles(root, 0);
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

const SCRIPT_PRUNE_ANY = new Set([".godot", ".git", ".tooling"]);
const SCRIPT_PRUNE_ROOT = new Set(["artifacts", "node_modules"]);

/** Lists .gd scripts under a project root while enforcing realpath containment. */
export function listGdScripts(root: string): string[] {
  const out: string[] = [];
  const realRoot = fs.existsSync(root) ? realpathNative(root) : path.resolve(root);
  const walkScripts = (dir: string, depth: number): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        if (SCRIPT_PRUNE_ANY.has(lower) || (depth === 0 && SCRIPT_PRUNE_ROOT.has(lower))) continue;
        let real = abs;
        try {
          real = realpathNative(abs);
        } catch {
          continue;
        }
        if (!isInside(realRoot, real)) continue;
        walkScripts(abs, depth + 1);
        continue;
      }
      if (entry.isFile() && path.extname(entry.name).toLowerCase() === ".gd") {
        out.push(path.relative(root, abs).split(path.sep).join("/"));
      }
    }
  };
  walkScripts(root, 0);
  return out.sort();
}

export function trySourceDigest(root: string, engineVersion: string, options: unknown): { digest: string | null; unknown: boolean } {
  try {
    if (!fs.existsSync(root) || !fs.existsSync(path.join(root, "project.godot"))) {
      return { digest: null, unknown: true };
    }
    return { digest: sourceDigest(root, engineVersion, options), unknown: false };
  } catch {
    return { digest: null, unknown: true };
  }
}

export function sourceDigest(root: string, engineVersion: string, options: unknown): string {
  const hash = createHash("sha256");
  hash.update("godot-mcp-digest-v1\0");
  hash.update(engineVersion);
  hash.update("\0");
  hash.update(stableStringify(options));
  hash.update("\0");
  for (const file of listSourceFiles(root)) {
    hash.update(file.rel);
    hash.update("\0");
    hash.update(fs.readFileSync(file.abs));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

export function hasCSharpSources(root: string): boolean {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!PRUNE.has(entry.name)) stack.push(abs);
        continue;
      }
      const lower = entry.name.toLowerCase();
      if (lower.endsWith(".cs") || lower.endsWith(".csproj")) return true;
    }
  }
  return false;
}
