# Godot MCP v0.1.0

A small MCP host that gives a coding agent a real feedback loop against a Godot 4
project: validate GDScript, launch a registered scene, read structured state, queue
semantic intents, step a controlled scenario, and get logs or PNG evidence back with
a failure status that is not a guess.

v0 is **Windows only** and deliberately narrow. It does not eval GDScript, call
arbitrary methods, or write node properties. What is registered is host metadata
(`src/registry.ts`), never caller input.

## Requirements

- Windows. Process identity uses PowerShell CIM; engine cleanup uses `tasklist`/`taskkill`.
- Node.js >= 22.13.0.
- Godot 4.7.2 Windows executable. Found via `GODOT_MCP_ENGINE`, then the workspace layout, then `PATH`.

## Install

```powershell
git clone https://github.com/Globalnet626/JustGodot-MCP.git
cd godot-mcp
npm ci
npm run build
node --test dist/unit.test.js
```

`dist/` is not committed; `npm run build` writes it. The MCP client entry point is
`dist/mcp-stdio.js` — see `client.mcp.json` for a stdio configuration to copy, and
replace `<repo>` and `<workspace>`.

A workspace root is whatever holds `godot.cmd`, or one carrying a
`.godot-mcp-workspace` marker, or whatever `GODOT_MCP_WORKSPACE` names. Artifacts
default to `<workspace>/artifacts/godot-mcp`.

## What is in this release

Ten MCP tools: `godot_projects`, `godot_validate`, `godot_test`, `godot_session`,
`godot_state`, `godot_scenario`, `godot_sequence`, `godot_intent`, `godot_capture`,
`godot_artifact`. Input and result schemas are published in `schemas/tools.schema.json`
and the unit suite asserts the file matches its generator.

The sample project in `fixtures/godot-mcp-fixture` is the reference harness: a 320x180
immediate-velocity oracle, a seeded marker shared with `src/oracle.ts`, and a
resource-checker script.

## Security posture

- Engine children receive an **allowlisted environment**, not `process.env`. Ambient
  credentials of the shell, MCP client, or CI job are not handed to the engine.
- The Godot bridge is loopback-only (`127.0.0.1` hardcoded), 32-byte token, full comparison.
  There is no HTTP endpoint.
- The recovery token file is written `0600` and `private/` is `0700`. On Windows the
  effective boundary is the artifact root ACL.
- Engine output is redacted for `--mcp-token`, `--lease`, `--auth`, `GODOT_MCP_TOKEN`
  and JSON `lease`/`token`/`authorization` fields before storage or return.
- **Recordings are personal data.** Timed head/hand poses, control history and free-text
  notes. Keep them out of releases and support bundles.
- **Mutation leases appear in CLI flags** (`--lease`) and in tool results, so they land
  in shell history and transcripts. Treat one as a session credential.

## Fixed before this release

- Stale-lock reclamation is compare-and-swap on lock content; a failed process-identity
  read is `unknown`, not staleness. Two contenders can no longer delete a fresh lock.
- `Host` construction fails closed when the run lock is owned by another process.
- Mutating RPCs revalidate the lease after a reconnect, so a mutation cannot execute
  after its lease expired mid-recovery.
- The source digest covers the same `addons/tools` scripts that validation checks, and
  the script inventory is collected after import.
- `artifact-index.json` is the single authoritative commit; the manifest is derived, so
  a failed manifest write cannot leave metadata pointing at deleted files.
- A failed engine spawn reports `PROCESS_FAILED` instead of crashing the host with an
  unhandled child `error` event.
- Sequence event pagination advances only to consumed events and reports loss flags.
- The CLI drains stdout before exiting and classifies malformed input as exit 2.
- `cross-spawn` pinned to 7.1.2 through `overrides` (7.0.6 carried three Windows advisories).

## Known limitations

Documented in full in the README's *Known limitations and roadmap*: `src/host.ts` is
still a god object awaiting extraction, authorization bookkeeping is spread across
handlers and reconnect recovery, metadata I/O bypasses the containment layer used by
session reads, several process probes are synchronous, shutdown does not cancel
in-flight validation, and persisted records are cast rather than schema-parsed.

These are structural, not behavioural surprises. No cross-platform support, no
headset validation, no physics determinism claim.

## Verification for this tag

- `tsc` clean, 44/44 unit tests on the source tree, `node dist/cli.js acceptance`
  reported `failed: 0`.
- Standalone checkout: 43 pass, 1 skipped (the monorepo-only launcher test).
- Schema regenerated with `emit-schemas` and byte-identical to the committed file.

Licensed MIT. Third-party licenses are listed in `THIRD_PARTY_NOTICES.md`.
