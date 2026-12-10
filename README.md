# Just Godot MCP

Small agent feedback loop for registered Godot projects: validate GDScript, launch a registered scene, read structured state, queue semantic intents, reset and advance a controlled scenario, and return logs or PNG evidence with a real failure status.

Agents still edit source with their own filesystem tools. This host does not eval GDScript, call arbitrary methods, or write arbitrary node properties.

What is registered is host metadata, not caller input: a project must match a named entry in `src/registry.ts` (scene ids, launch sizes, resource-check lists, test suites, scenario ids). The shipped sample project is `fixtures/godot-mcp-fixture`, matched by its `project.godot` name `Godot MCP Fixture`, so a copied fixture still resolves.

## Tested runtime

| Piece | Value |
| --- | --- |
| MCP SDK | `@modelcontextprotocol/sdk@1.32.2` (MIT), stdio |
| Negotiated protocol | `2025-11-25`, negotiated by the SDK's own stdio client in `npm run smoke`. The SDK also accepts `2025-06-18`, `2025-03-26`, `2024-11-05`, and `2024-10-07`. |
| Cursor IDE | Not verified. The example config below is a candidate for Cursor's stdio MCP client. This repository has not attached the server to Cursor or completed an IDE tool call. |
| Zod | `zod@4.6.7` (MIT). Direct `zod@3.25.76` was replaced because [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/ghsa-mrhx-c7xc-m3w5) is patched in 4.6.6 and later. The SDK peer range `^3.25 \|\| ^4.0` accepts 4.6.7. |
| Dependencies | `npm audit --omit=dev` reports no advisories. `cross-spawn` is pinned to `7.1.2` by `overrides`; 7.0.6 carried three Windows advisories. Only the SDK's stdio *client* (used by `npm run smoke`) imports it. |
| Node.js | `engines` is `>=22.13.0`. Full acceptance passed on Node.js **24.22.3 LTS** and on the installed **v25.9.0**. |
| Godot | `4.7.2.stable.mono.official` |
| Platform | Windows only (see below) |

The host launches the non-console Windows executable, not the `_console` wrapper: in a probe the console wrapper's process id differed from `OS.get_process_id()` inside the engine, while the non-console executable's id matched and `--headless` still returned script output on stdout.

## Platform

v0 is **Windows only**. Process identity uses PowerShell CIM (`Get-CimInstance Win32_Process`), engine cleanup uses `tasklist`/`taskkill`, and OpenXR runtime discovery reads the Windows registry. `loadConfig` fails immediately with a named error on other platforms rather than degrading into a misleading `HOST_BUSY`.

The engine is found in this order: `GODOT_MCP_ENGINE`, then `<workspace>/tools/godot/4.7.2-stable/Godot_v4.7.2-stable_mono_win64/Godot_v4.7.2-stable_mono_win64.exe`, then `PATH`.

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Setup

From the repository root:

```powershell
npm ci
npm run build
node --test dist/unit.test.js
node dist/cli.js acceptance
```

`npm ci` installs the lockfile. `tsc` writes `dist/` and is required before the CLI or MCP server will run; `dist/` is not committed. Acceptance copies the fixture into the run's scratch directory, so it does not leave a parse error in `fixtures/godot-mcp-fixture`. `npm run cockpit-smoke` and the cockpit launchers exist only in the internal monorepo this package came from and are not part of a standalone checkout.

A workspace root is required: it is the directory that holds `godot.cmd`, or one carrying a `.godot-mcp-workspace` marker, or whatever `GODOT_MCP_WORKSPACE` names. Artifacts default to `<workspace>/artifacts/godot-mcp`. The sample fixture is found through `GODOT_MCP_FIXTURE`, `fixtures/godot-mcp-fixture`, or (in the monorepo) `tests/godot-mcp-fixture`.

Exit codes: `0` pass, `1` validation or assertion failure, `2` invalid request, `3` engine, bridge, process, or timeout failure.

Unit checks that do not launch Godot:

```powershell
node --test dist/unit.test.js
```

## MCP client

Example for Cursor, also saved at [client.mcp.json](client.mcp.json). Replace `<repo>` with this checkout and `<workspace>` with the directory whose projects you want to expose:

```json
{
  "mcpServers": {
    "godot-mcp": {
      "type": "stdio",
      "command": "node",
      "args": ["<repo>/dist/mcp-stdio.js"],
      "env": { "GODOT_MCP_WORKSPACE": "<workspace>" }
    }
  }
}
```

Protocol JSON stays on stdout. Diagnostics stay on stderr. A domain failure is an MCP tool error whose text is the same JSON object the CLI prints. Schema violations are SDK `InvalidParams` protocol errors.

Published input and result schemas: [schemas/tools.schema.json](schemas/tools.schema.json). Regenerate with `node dist/emit-schemas.js` after changing `src/contract.ts`; the unit suite asserts the committed file matches the generator.

## CLI

```powershell
node dist/cli.js projects --roots "<repo>/fixtures/godot-mcp-fixture"
node dist/cli.js validate --project-id <id>
node dist/cli.js test --project-id <id> --suites logic_test,interaction_test,physics_test
node dist/cli.js session list --include-ended true
node dist/cli.js session start --project-id <id> --validation-id <id> --scene-id fixture_main --mode headless --controlled true
node dist/cli.js session start --project-id <id> --validation-id <id> --scene-id cockpit_test --mode observe_vr --controlled false
node dist/cli.js session marker --session-id <id> --label comfort_check --note "steady frame pacing"
node dist/cli.js session report --session-id <id>
node dist/cli.js session recordings
node dist/cli.js session prune --max-age-hours 168 --keep-last-runs 20 --dry-run true
node dist/cli.js state --session-id <id> --sections systems,motion,interaction,audio,objective,performance,recording
node dist/cli.js scenario reset --session-id <id> --lease <lease> --expected-epoch <n> --scenario-id pad_drill_v1 --seed 12345
node dist/cli.js scenario resume --session-id <id> --lease <lease> --expected-epoch <n>
node dist/cli.js scenario advance --session-id <id> --lease <lease> --expected-epoch <n> --ticks 60
node dist/cli.js sequence run --session-id <id> --lease <lease> --expected-epoch <n> --steps-file steps.json --sections systems,motion,objective
node dist/cli.js sequence replay --session-id <id> --lease <lease> --expected-epoch <n> --recording-id <id> --start-step 0 --sample-every 30 --max-ticks 3600
node dist/cli.js replay --file latest --mode rendered
node dist/cli.js intent --session-id <id> --lease <lease> --expected-epoch <n> --intent-id move --forward 1 --strafe 0 --hold-ticks 60
node dist/cli.js intent --session-id <id> --lease <lease> --expected-epoch <n> --intent-id boost --active true --hold-ticks 60
node dist/cli.js intent --session-id <id> --lease <lease> --expected-epoch <n> --intent-id yaw --yaw 1 --hold-ticks 30
node dist/cli.js capture --session-id <id> --lease <lease> --expected-epoch <n> --targets cockpit,instrument_primary --expected-tick 0
node dist/cli.js artifact --artifact-id <id> --offset 0 --length 262144
node dist/cli.js artifact --artifact-id <id> --compare-artifact-id <other-id> --channel-threshold 24
node dist/cli.js artifact --artifact-id <id> --as-image true
node dist/cli.js session stop --session-id <id> --lease <lease>
```

`session start` prints the lease token (or `lease: null` for `observe_only` / `observe_vr` sessions; pass `--allow-shutdown false` to keep manual desktop close authority). Keep it for mutating sessions. The bridge token is not printed. `GODOT_MCP_RUN_ID` (8 to 80 safe chars) can pin a shared run id across separate CLI calls (such as `capture` followed by `artifact`). Other cockpit CLI intent flags include `--pitch`, `--roll`, `--click`, `--command`, `--name`, and `--value`.

## Interactive Recording, Observe-Only VR, and Replay

- **Default-on recording (monorepo-only, the launchers and the cockpit project are not part of this package):** Launching `play-cockpit.cmd` or `play-cockpit-vr.cmd` automatically passes `--record-input` and writes a `godot-mcp-recording-v1` JSON file under `artifacts/godot-mcp/recordings/` (pass `--no-record` to disable, `--record-out <path>` to override). In-game hotkeys: `F9` toggles recording on/off, `F10` records a `manual_f10` marker. Recordings capture switches, safe cockpit commands (`quick_start`, `pause`, `reset`), tunings, turn mode, and locomotion/yaw/boost inputs, plus a deadbanded 20 Hz VR `tracking` track (left/right 6-DOF hand pose, squeeze/grip/panel-reach state, mech arm IK target, thumbstick, and head pose/validity; tracking truncates early to keep total saved recordings under 7 MiB, within the 8 MiB replay bound) automatically replayed with 60 Hz interpolation during `godot_sequence { action: "replay" }`. Live VR tracking/focus safety-stop faults remain observed without forcing controlled pauses during replay. Mid-run (`F9`) recordings emit a preamble for switches, motion tunings, turn mode, and ergonomic/arm tunings (`grab_radius_m`, `arm_scale`, `arm_motion_gain`, `stick_height_m`, `seat_eye_y`).
- **Easy replay:** Run `replay-recording.cmd` (monorepo-only; the CLI equivalent is `node dist/cli.js replay [--file latest|<recording_id>] [--mode rendered|headless]`) to replay recordings inside `godot_sequence` (auto-continuing across `--start-step` chunks using `complete` / `next_start_step` until the entire recording completes unless `--max-ticks` is explicitly passed).
- **Observe-only VR (`observe_vr` / `observe_only`):** Lease-free mode for monitoring live PCVR play without risking `clear_inputs`, pause, or lease expiry on bridge disconnect. All mutating RPCs (`reset`, `enqueue_intent`, `advance`, `clear_inputs`, `resume`, `claim`) return `OBSERVE_ONLY`, while `godot_state`, lease-free `godot_capture`, `godot_session marker`, `godot_session report`, and lease-free `godot_session stop` remain available.
- **Artifacts, inline images, and pruning:** `godot_artifact` supports pairwise PNG delta inspection (`compare_artifact_id`) and inline MCP image attachment (`as_image: true`, PNG <= 3.75 MiB; stdio MCP responses include the image block while the standalone CLI prints JSON metadata only). `godot_session prune` removes stale run directories and ended session records while protecting active sessions, live host run locks, the current run, `keep_last_runs`, and `artifacts/godot-mcp/recordings/`.

## Fixture oracle

The sample project (`fixtures/godot-mcp-fixture`, or `tests/godot-mcp-fixture` in the monorepo) is a non-XR harness, not mecha handling. Boot and `cold_start_v1` with seed `12345` set tick 0, position and velocity at the origin, auxiliary and main power off, mobility disabled, and restraint engaged.

The simulation steps only when `advance` asks it to. Each tick uses `dt = 1/60` second. Accepted movement is immediate kinematic velocity: full forward is 2 m/s toward world -Z and full strafe is 2 m/s toward world +X, and only when auxiliary power, main power, and mobility are on and restraint is released. There is no acceleration and no collision. A held move starts on the next tick and lasts exactly `hold_ticks`. Switches are latches and do not take `hold_ticks`.

Forward `1` for 60 ticks therefore displaces `(0, 0, -2)` meters. Acceptance allows 0.001 m on that displacement and 0.00001 m/s on the stated velocity. Rejected movement must stay within 0.00001 m of the origin.

The seeded marker is one 32-bit LCG step, shared by `src/oracle.ts` and `fixture_sim.gd`:

```text
marker = (1664525 * (seed mod 2^32) + 1013904223) mod 2^32
```

That marker is not Godot's global RNG and is not a claim of cross-platform physics determinism. `event_flood_v1` emits one event per tick so the 10,000-event ring can be tested.

Registered scene ids come from `src/registry.ts`, matched by the `project.godot` name so a copied fixture still resolves:

| Project name | Scene id | Window | Instrument |
| --- | --- | --- | --- |
| Godot MCP Fixture | `fixture_main` | 320x180 | 160x90 |
| Cockpit Test | `cockpit_test` | 1280x720 | 512x256 |

`cockpit-smoke` (monorepo only; it needs the `game/` project) validates `game/`, launches `cockpit_test` in controlled rendered mode, and writes a report plus cockpit and instrument PNGs under the run directory. Those captures are the main viewport and the instrument SubViewport, not headset-eye images. The fixture scene remains the 320x180 oracle. Desktop play of the cockpit project is real-time and does not open the bridge; see `game/README.md`.

The cockpit sim has its own oracle in `src/cockpit-oracle.ts`: radial 8 m/s cruise / 18 m/s boost caps, deadzone 0.12, acceleration 8 / 16 m/s², braking 12 m/s², and trapezoidal 60 Hz steps with a `CharacterBody3D` capsule sweep against static world geometry. Sixty full-forward ticks from rest are `(0, 0, -4)` m at 8 m/s. Thirty full-strafe ticks are `(1, 0, 0)` m at 4 m/s. Sixty boosted forward ticks reach `(0, 0, -8)` m at 16 m/s, subject to the full-scene contact tolerances. The fixture's immediate 2 m/s oracle above is unchanged. `node dist/cli.js xr-probe` reads the Windows OpenXR runtime list and records a bounded `--vr` launch. It does not prove a headset image. The internal PCVR runbook and maintainer guide live in the monorepo this package came from and are not part of a standalone checkout.

Cockpit snapshots add `interaction` and `audio` sections. Arm and stick intents apply immediately and do not advance the sim tick. The fixture does not expose those sections.

## Validation

For each launch the host checks a stored validation whose digest still matches the project. The current validation pipeline (`pipeline: "v1"`) expands source/asset hashing over scene, `.import`, media, and addon files; existing `"v0"` validations and sessions started before upgrading report `SOURCE_CHANGED` / `source_stale` until re-validated. The pipeline, confirmed against this executable's `--help` and a probe project, is:

1. `godot --headless --path <project> --import`
2. `godot --headless --path <project> --check-only --script <res://...>` for every `.gd` file
3. `godot --headless --path <project> --script res://addons/agent_bridge/check_resources.gd`

`--import` already starts the editor and quits, so a separate `--editor` flag is not passed. A recognized `Parse Error` fails validation even if the process exits 0. That happened in a probe: `fixture_main.gd` exited 0 while reporting a dependency `SCRIPT ERROR`. The resource checker must print `CHECK_RESOURCES_DONE` and must not print `RESOURCE_LOAD_FAIL`.

The mono editor logs `.NET Sdk not found` for SDK `10.0.8` during import. When the project has no `.cs` or `.csproj` files, that diagnostic is `DOTNET_SDK_ABSENT`, severity warning, and does not fail GDScript validation. A project that contains C# sources fails validation instead. No .NET SDK is installed or required for this fixture.

## Artifacts and sessions

Evidence is written under `artifacts/godot-mcp/runs/<run_id>/`. The engine reads the bridge token from its environment and then removes the variable. The host keeps a copy under `artifacts/godot-mcp/private/` for recovery and deletes it on clean stop. Persisted session state stores lease token hashes. Artifact reads are scoped to the current run and exclude session credentials.

The host connects only after the engine log contains `AGENT_BRIDGE LISTENING`, so a busy port returns `PORT_IN_USE` without a handshake to whatever is already bound there. Readiness is the authenticated handshake, including the engine process id and its process-start time. The host that starts a session keeps the OS session lock until that host stops the session or exits, including while it is idle between calls. A second process gets `HOST_BUSY` and does not renew a lease it loaded from an older session file.

Lease expiry, release, and disconnect clear queued commands and held input and pause the scenario. A running session with a live lease resumes from zero input on reconnect. A pre-existing pause survives reconnect. A replacement lease claim clears the previous owner's pause and resumes the scenario.

Calls within one host session are serialized, including lease expiry, so simultaneous claims grant only one lease and captures/reset/advance cannot interleave. Each session admits at most 32 active or queued calls; overflow returns `QUEUE_FULL`.

## Security and data handling

- **Child processes get an allowlisted environment.** Engine launches receive system, locale, GPU/OpenXR and `GODOT_*`/`DOTNET_*` variables only, plus the per-session bridge token. Implementing this host with `{ ...process.env }` would hand every engine process the ambient credentials of the shell, MCP client, or CI job that started it.
- **The bridge is loopback-only.** `127.0.0.1` is hardcoded on both sides; the 32-byte token is compared in full. There is no HTTP endpoint.
- **The recovery token file is owner-read (0600) and the `private/` directory is 0700.** On Windows, effective access follows the inherited ACL of the artifact root; POSIX modes are a best-effort hint there.
- **Recordings are sensitive.** Timed head/hand poses, control history, and free-text marker notes are personal data. Keep `recordings/` out of release artifacts, support bundles, and screenshots.
- **Mutation leases travel through CLI flags** (`--lease`) and are returned in tool results, so they appear in shell history and transcripts. Treat a lease like a session credential and stop the session when you are done.
- **Engine logs pass through a redaction filter** for `--mcp-token`, `--lease`, `--auth`, `GODOT_MCP_TOKEN`, and JSON `lease`/`token`/`authorization` fields before being stored or returned. Redaction is defence in depth, not a guarantee: a log line can still quote paths.

## Known limitations and roadmap

These are known and deliberate for v0; they are not regressions.

- `Host` (`src/host.ts`) is a god object with eight independent reasons to change (discovery, validation, session lifecycle, leases, bridge RPC, recording/replay, capture, reporting/retention). The intended extraction order is `recording-codec`, `session-controller`, `session-repository`, `engine-process`/`bridge-client`, then validation and retention services.
- Authorization is revalidated immediately before each mutating RPC, but lease bookkeeping is still spread across handlers and reconnect recovery. A `session-controller` owning queue, lease, and epoch state is the structural fix.
- Metadata reads/writes in `src/host.ts` (`readJson`/`writeJson`) do not yet route through the same containment and bounded-read policy as session and recording reads.
- Process identity, `taskkill`, engine version probing, and XR registry discovery use synchronous calls with deadlines up to 15–30 s, which blocks every session's timers while they run.
- Shutdown drains in-flight calls for at most three seconds and does not cancel validation or test subprocesses.
- Persisted session records and bridge envelopes are cast to TypeScript types rather than parsed with runtime schemas.
- The JSON Schema in `schemas/` and the runtime validator are separate implementations of one contract; the schema matches the generator, but it is deliberately broader than runtime validation.

## Limits

- No Quest pairing, Android SDK install, export, or `adb forward`. The bridge listens on loopback only. A later device build would still need `INTERNET` and a per-session token.
- No C# on the headset path. The fixture and bridge are GDScript.
- No arbitrary eval, method call, or property write.
- Headless capture returns `UNSUPPORTED_CAPABILITY`. Cockpit and instrument PNGs are separate and are not headset-eye images. OpenXR composition layers are not claimed to appear in either.
- Real-time mode rejects `advance` and exact-tick capture. v0 does not step the kinematic fixture from the frame clock.
- This 60 Hz kinematic loop does not validate RigidBody physics, and a fixed frame rate is not used as proof of determinism.
- `--import` can refresh caches in the portable `editor_data` directory because the engine is self-contained. The host does not edit those files itself.
- A dropped authenticated socket clears queued movement. Short CLI processes do not keep that socket open, so queue an intent and advance it in the same process, or use the long-lived MCP server.
- Windows file ACLs are not a confidentiality boundary for the private token file. The token is kept out of tool results and ordinary logs.
- Artifact quota defaults to 512 items / 64 MiB per run and can be raised with `GODOT_MCP_MAX_ARTIFACTS` and `GODOT_MCP_MAX_ARTIFACT_TOTAL_BYTES`.
- SDK stdio smoke is the compatibility check that was actually run (including non-empty advertised `inputSchema` properties and a discriminated tool call). Cursor IDE integration was not.
