# Godot MCP v0.1.3

v0.1.3 updates dependencies: `@modelcontextprotocol/sdk` 1.32.3, and `hono` 4.13.28 for
the low-severity advisory GHSA-fchq-xxfc-3c5m. There are no behaviour or schema changes.

v0.1.2 is a bug fix for v0.1.1. The `replay` CLI rejected its own `--project-id`,
`--scene-id` and `--project-root` flags as unknown arguments, so replay failed in
any workspace holding more than one project. Everything below still applies.

An MCP host that lets a coding agent check its work against a Godot 4 project:
validate GDScript, launch a registered scene, read structured state, queue semantic
intents, step a controlled scenario, and get logs or PNG files back with a coded
failure status.

v0.1.1 runs on Windows only. It does not eval GDScript, call arbitrary methods, or
write node properties. Registrations are host metadata (`src/registry.ts` plus an
optional local overlay), never caller input.

## Requirements

- Windows. Process identity uses PowerShell CIM; engine cleanup uses `tasklist`/`taskkill`.
- Node.js >= 22.13.0.
- Godot 4.7.2 Windows executable. Found via `GODOT_MCP_ENGINE`, then the workspace layout, then `PATH`.

## Install

```powershell
git clone https://github.com/Globalnet626/JustGodot-MCP.git
cd JustGodot-MCP
npm ci
npm run build
node --test dist/unit.test.js
```

`dist/` is not committed; `npm run build` writes it. The MCP client entry point is
`dist/mcp-stdio.js`. See `client.mcp.json` for a stdio configuration to copy, and
replace `<repo>` and `<workspace>`.

A workspace root is whatever holds `godot.cmd`, or one carrying a
`.godot-mcp-workspace` marker, or whatever `GODOT_MCP_WORKSPACE` names. Artifacts
default to `<workspace>/artifacts/godot-mcp`.

## Upgrading from 0.1.0

0.1.1 replaces project-specific names with generic ones.

| Old name | New name | Kind |
| --- | --- | --- |
| `cockpit` | `primary` | capture target |
| `instrument_primary` | `instrument` | capture target |
| `cockpit_command` | `command` | intent id |
| `cockpit_and_instrument_subviewport` | `registered_targets` | bridge capability |

The old names still work until 0.2.0. They are accepted on input, including inside
`godot_sequence` steps, and rewritten to the new names before validation. Recordings
that already contain `cockpit_command` still replay. Only the new names appear in
results and schemas.

## What changed in 0.1.1

- Capture targets are `primary` and `instrument`. The command intent is `command`.
- The `replay` CLI takes `--project-id`, `--scene-id` and `--project-root`, and
  defaults to the only registered project and scene when there is exactly one.
- Project registrations can live in `registry.local.json` beside `package.json`, or
  in the file named by `GODOT_MCP_REGISTRY_FILE`. The overlay is validated on load
  and gitignored, so a checkout keeps its own scenes and asset paths out of this
  repository.
- The private smoke and oracle modules that only worked against the original project
  are gone.
- Package metadata pointed at a repository URL that no longer exists. It now points
  at `https://github.com/Globalnet626/JustGodot-MCP`.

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

## Known limitations

See the README's *Limits* section. In short: no arbitrary eval or property writes,
headless sessions cannot capture, `advance` uses a fixed 1/60 s step with no
determinism claim, several process probes are synchronous, shutdown does not cancel
validation subprocesses, and persisted records are read without schema validation.
There is no cross-platform support and no headset validation.

## Verification for this tag

- `tsc` clean, 43/43 unit tests (`node --test dist/unit.test.js`: 43 pass, 0 fail,
  0 skipped).
- A clean build and pack of `godot-mcp-0.1.3.tgz`, with the tarball contents checked
  for private project words and local paths.

Licensed MIT. Third-party licenses are listed in `THIRD_PARTY_NOTICES.md`.
