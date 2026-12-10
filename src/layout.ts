/**
 * Repository layout resolution.
 *
 * The host is developed inside a monorepo (`<repo>/tools/godot-mcp`) and is
 * published as a standalone package (`<repo>` is the package root). Anything
 * that reaches for a sibling directory has to work in both shapes, or a
 * published checkout fails at test time for reasons the user cannot repair.
 *
 * Resolution is always by explicit candidate list, never by "the parent of the
 * parent probably has it". A candidate that does not exist yields `null` so the
 * caller can skip the assertion instead of asserting against a missing path.
 */

import fs from "node:fs";
import path from "node:path";
import { packageRootFromHere } from "./config.js";

/** Absolute path to the package directory that contains `package.json`. */
export function packageRoot(): string {
  return packageRootFromHere();
}

/**
 * Absolute path to the repository root.
 *
 * In the monorepo the package sits at `<repo>/tools/godot-mcp`. In the standalone
 * release the package root *is* the repository root.
 */
export function repoRootFromPackage(): string {
  const root = packageRootFromHere();
  const parent = path.dirname(root);
  if (path.basename(root) === "godot-mcp" && path.basename(parent) === "tools") {
    return path.dirname(parent);
  }
  return root;
}

/** Candidate fixture locations, in resolution order. */
export function fixtureRootCandidates(): string[] {
  const repoRoot = repoRootFromPackage();
  const candidates = [
    process.env.GODOT_MCP_FIXTURE,
    path.join(repoRoot, "fixtures", "godot-mcp-fixture"),
    path.join(repoRoot, "tests", "godot-mcp-fixture"),
  ].filter((value): value is string => Boolean(value));
  return candidates.map((candidate) => path.resolve(candidate));
}

/**
 * Absolute path to the sample Godot project used by acceptance and the fixture
 * unit tests, or `null` when this checkout does not ship one.
 */
export function fixtureRootOrNull(): string | null {
  for (const candidate of fixtureRootCandidates()) {
    if (fs.existsSync(path.join(candidate, "project.godot"))) return candidate;
  }
  return null;
}

/**
 * Absolute path to the sample Godot project. Throws with the candidate list so a
 * missing fixture is a configuration error, not a mystery.
 */
export function fixtureRoot(): string {
  const found = fixtureRootOrNull();
  if (found) return found;
  throw new Error(
    `Could not find the sample Godot project. Looked for project.godot in: ${fixtureRootCandidates().join(", ")}. Set GODOT_MCP_FIXTURE to point at one.`,
  );
}
