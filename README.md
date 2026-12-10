# Just Godot MCP

[![CI](https://github.com/Globalnet626/JustGodot-MCP/actions/workflows/ci.yml/badge.svg)](https://github.com/Globalnet626/JustGodot-MCP/actions/workflows/ci.yml)

An MCP host for Godot 4 projects. It gives a coding agent a way to check its work: validate GDScript, launch a registered scene, read structured state, queue semantic intents, step a controlled scenario, and get logs or PNG files back with an exit code.

A project opts in by shipping a small bridge addon and getting an entry in the host's registry. Agents still edit source with their own tools. The host does not evaluate GDScript, call arbitrary methods, or write node properties.

## What the host reports

- validation: engine import, then a parse check per script, bound to a source digest
- launch: an authenticated handshake, or a named failure code
- behaviour: committed tick numbers, section state, and displacement after queued intents
- visuals: registered capture targets written as PNG artifacts, diffable by pixel
- regressions: registered headless test suites with per-suite exit codes

Every result is one JSON envelope:

```json
{
  "ok": false,
  "request_id": "req_...",
  "artifacts": [],
  "error": { "code": "EPOCH_MISMATCH", "message": "...", "retryable": true, "details": null },
  "epoch": 3,
  "tick": 60
}
```

`error.retryable` is the field a recovery loop reads. `request_id` correlates the call with the run logs.

## How it works

```
MCP client (stdio)  ->  godot-mcp host  ->  127.0.0.1 bridge  ->  your scene's sim facade
                        validates,          token-authenticated     implements the facade
                        leases, artifacts   newline-JSON over TCP
```

The host owns the process, the lease and the artifacts. Your project owns the simulation. The interface between them is the facade in Plug 2.

## Requirements

| Piece | Value |
| --- | --- |
| Platform | Windows only. Process identity uses PowerShell CIM, cleanup uses `tasklist`/`taskkill`, and OpenXR discovery reads the registry. `loadConfig` throws a named error on other platforms. |
| Node.js | `>=22.13.0`. The unit suite passes on 24.22.3 LTS and on 25.9.0. |
| Godot | 4.7.2 stable, Windows executable. Resolved from `GODOT_MCP_ENGINE`, then the workspace layout, then `PATH`. |
| MCP SDK | `@modelcontextprotocol/sdk@1.32.2`, stdio, protocol `2025-11-25` with older revisions accepted |

## Install

```powershell
git clone https://github.com/Globalnet626/JustGodot-MCP.git
cd JustGodot-MCP
npm ci
npm run build
node --test dist/unit.test.js    # no engine launch required
```

`dist/` is not committed. `npm run build` writes it, and `dist/mcp-stdio.js` is the MCP entry point.

[`client.mcp.json`](client.mcp.json) is a starting point for your client:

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

| Variable | Default | Meaning |
| --- | --- | --- |
| `GODOT_MCP_WORKSPACE` | discovered | Workspace root. Otherwise found upward from the package, checking six levels for `godot.cmd` or a `.godot-mcp-workspace` marker. |
| `GODOT_MCP_ENGINE` | workspace layout, then `PATH` | Absolute path to the Godot executable. |
| `GODOT_MCP_ALLOWED_ROOTS` | the workspace | Semicolon-separated roots that discovery may enter. |
| `GODOT_MCP_ARTIFACT_ROOT` | `<workspace>/artifacts/godot-mcp` | Runs, artifacts, state and locks. |
| `GODOT_MCP_RUN_ID` | generated per process | Pins one run id. Needed for multi-invocation CLI use. |
| `GODOT_MCP_LEASE_TTL_MS` | `30000` | Mutation lease lifetime. |
| `GODOT_MCP_IMPORT_MS`, `_LAUNCH_MS`, `_REQUEST_MS`, `_ADVANCE_MS`, `_CAPTURE_MS`, `_STOP_MS` | `120000`, `30000`, `5000`, `15000`, `15000`, `5000` | Per-phase deadlines. |
| `GODOT_MCP_MAX_ARTIFACTS`, `GODOT_MCP_MAX_ARTIFACT_TOTAL_BYTES` | `512`, `67108864` | Artifact quota per run. |

Protocol JSON goes to stdout and diagnostics to stderr. A domain failure is an MCP tool error whose text is the same JSON the CLI prints. A malformed argument is a JSON-RPC `InvalidParams` error at the transport layer.

## Plugging in a project

Five parts, in dependency order. `fixtures/godot-mcp-fixture` demonstrates Plugs 1 to 4.

### Plug 1: the bridge addon

Copy `addons/agent_bridge/` into your project as `res://addons/agent_bridge/agent_bridge.gd` and register it as an autoload in `project.godot`:

```
[autoload]
AgentBridge="*res://addons/agent_bridge/agent_bridge.gd"
```

The addon listens on `127.0.0.1` only, reads the session token from `GODOT_MCP_TOKEN` at startup and then removes the variable, and requires an authenticated `handshake` before any other method. It forwards allowlisted methods to your scene and returns `UNKNOWN_METHOD` for anything else. Observe-only sessions get `OBSERVE_ONLY` for every mutation. Each mutating call carries `expected_epoch`, and a mismatch is refused by the engine.

### Plug 2: connecting a scene

Your scene root connects itself to the addon and exposes four members:

```gdscript
func _ready() -> void:
    get_node("/root/AgentBridge").bind_scene(self)

func simulation() -> Node:            # returns the facade below
    return $Sim

func renderer_name() -> String:
    return "forward_plus"

func begin_capture(params: Dictionary) -> Dictionary:   # kick off the capture
    ...
```

When the frame is ready, the scene calls `get_node("/root/AgentBridge").finish_capture(result, error)`.

### Plug 3: sim facade

The addon calls a sim object, which `simulation()` returns:

| Member | Kind | Purpose |
| --- | --- | --- |
| `snapshot(after_event: int, limit: int)` | method | Return `epoch`, `tick`, section objects and an event page. Must be safe to call at any time. |
| `reset_scenario(scenario_id: String, seed: int)` | method | Deterministic cold state. Returns the new `epoch`. |
| `enqueue(intent_id: String, values: Dictionary, hold_ticks: int)` | method | Queue one intent. Bump `epoch` when the intent changes whether other inputs are valid. |
| `advance(ticks: int)` | method | Run exactly `ticks` steps at a fixed `1/60 s`, independent of the frame clock. |
| `resume()` | method | Leave the paused state without touching queued input. |
| `clear_inputs(new_lease: bool)` | method | Drop queued and held input, then pause the scenario. |
| `epoch`, `tick`, `paused` | properties | Read on every dispatch. |
| `record_marker(label: String, note: String)` | optional | Annotate the timeline. Absent, and the method returns `UNSUPPORTED_CAPABILITY`. |
| `set_replay_tracking(payload: Dictionary)` | optional | Accept recorded input for replay. Absent, and the method returns `supported: false`. |

Return `{ok: true, ...}`, or `{ok: false, error: {code, message, retryable}}`. The host returns that result unchanged.

### Plug 4: scene and suite registration

`src/registry.ts` holds host metadata; callers never supply it. Projects are matched by the `config/name` in `project.godot`.

```ts
{
  projectName: "My Game",
  resources: [
    "res://scenes/arena.tscn",
    "res://addons/agent_bridge/agent_bridge.gd",
  ],
  scenes: [{
    sceneId: "arena_test",
    resPath: "res://scenes/arena_test.tscn",
    width: 1280, height: 720,
    instrumentWidth: 512, instrumentHeight: 256,
  }],
  scenarios: ["cold_start_v1"],
  captureTargets: [...],
  intentIds: [...],
  testSuites: [{
    suiteId: "logic_test",
    scriptResPath: "res://scripts/logic_test.gd",
    passMarker: "LOGIC_TEST_PASS",
    jsonPrefix: "LOGIC_TEST_JSON ",   // optional structured block after the marker
    description: "Pure logic assertions, no rendering.",
  }],
  supportsObserveVr: false,           // true allows mode observe_vr
}
```

Adding a project means either editing this file or dropping a local overlay beside it, then running `npm run build`. The registry lists are reported to the agent as `capabilities` on the session, and the facade decides what a scenario id means.

The overlay keeps project-specific data out of the repository you clone:

```powershell
# registry.local.json next to package.json, or point GODOT_MCP_REGISTRY_FILE at any path
[ { "projectName": "My Game", "resources": ["res://scenes/arena.tscn"], "scenes": [ { "sceneId": "arena_test", "resPath": "res://scenes/arena_test.tscn", "width": 1280, "height": 720, "instrumentWidth": 512, "instrumentHeight": 256 } ], "scenarios": ["cold_start_v1"], "captureTargets": ["primary"], "intentIds": ["move"], "testSuites": [], "supportsObserveVr": false } ]
```

The file is a JSON array of the same objects, validated on load, and `registry.local.json` is gitignored so a project's asset paths and scene sizes stay local. A malformed overlay fails at startup with the file and index named.

Two vocabularies are not registry data. Intent ids and capture targets are enumerated in `src/contract.ts` and therefore in the published schema, so every caller sees the same fixed sets. Adding an intent or a capture target means editing that file, regenerating `schemas/tools.schema.json` with `node dist/emit-schemas.js`, and teaching the facade the new name.

### Renamed vocabulary in 0.1.1

Two capture targets and one intent were renamed. The old names are still accepted and rewritten to the current ones before validation, so a call built against an earlier schema keeps working:

| Deprecated | Current |
| --- | --- |
| capture target `cockpit` | `primary` |
| capture target `instrument_primary` | `instrument` |
| intent `cockpit_command` | `command` |

The rewrite also applies to `intent_id` inside `godot_sequence` steps. The published schema lists only the current names. Expect the aliases to be dropped in a later release, after the deprecation has been out for a while.

`resources` is reported during validation; it is not compared automatically against `check_resources.gd`, so keep the two in step yourself.

### Plug 5: resource checker and suites

`res://addons/agent_bridge/check_resources.gd` loads every resource your scene needs and prints `CHECK_RESOURCES_DONE`; missing resources print `RESOURCE_LOAD_FAIL`. This catches a broken `.tscn` that would otherwise exit 0.

Any GDScript runner works as a suite if it quits non-zero on failure and prints its `passMarker`, with an optional JSON block after `jsonPrefix`. Register it as above and call it with `godot_test`.

## Sessions and modes

| Mode | `controlled` | Engine window | Lease | Use |
| --- | --- | --- | --- | --- |
| `headless` | true or false | none | yes | Validation, logic, and any check that needs no pixels |
| `rendered` | true | yes | yes | Deterministic stepping plus capture |
| `observe_vr` | false | yes, XR | no | Watching a live headset session |

`advance` requires a controlled session. `capture` requires `rendered`; headless returns `UNSUPPORTED_CAPABILITY`. Lease-free monitoring also works with `observe_only: true` regardless of `supportsObserveVr`.

Calls within a session are serialized, including lease expiry. Two simultaneous claims grant one lease, and reset, advance and capture cannot interleave. A session holds at most 32 active or queued calls and returns `QUEUE_FULL` beyond that.

The host keeps the OS session lock until it stops the session or exits, including while idle. A second process gets `HOST_BUSY` and never renews a lease it read from an old file. A new `Host` fails closed when the run lock is already owned.

The MCP server kills its engines on exit. The CLI detaches them and leaves them running, and a session cannot be driven by both at once.

## Agent playbook

The loop, with placeholder ids:

```
1. projects      -> project_id under the allowed roots
2. validate      -> validation_id, bound to the source digest
3. session start -> session_id, epoch, tick and a lease (none for observe_only)
4. state         -> epoch, tick, sections, events
5. sequence run  -> intents and advances in one leased call
6. capture       -> PNG artifacts, rendered sessions only
7. artifact      -> bytes, pixel diff, or an inline image
8. session stop  -> release engine, lease and lock
```

Steps 5 to 7 belong in one call or one process. A dropped socket clears queued input, so an intent queued by one CLI invocation is gone before the next one advances. Use `godot_sequence {action: "run"}` with a steps file, which holds a reset, intents and advances under one lease:

```json
[
  { "kind": "reset", "scenario_id": "cold_start_v1", "seed": 12345 },
  { "kind": "intent", "intent_id": "move", "values": { "forward": 1, "strafe": 0 }, "hold_ticks": 60 },
  { "kind": "advance", "ticks": 60, "label": "settle" },
  { "kind": "sample", "label": "after_move" }
]
```

Limits: 1 to 64 steps, at most 2400 advance ticks and 120 samples per sequence.

### Epoch and lease

Both values come back from the host and go back unchanged. `expected_epoch` identifies the scenario generation; a reset bumps it, so a stale epoch returns `EPOCH_MISMATCH`. The `lease` is a short-lived mutation credential, hashed at rest, which expires and pauses the scenario. The host revalidates it immediately before each mutating RPC, including across a reconnect. Auto-renew exists for long sequences only.

### CLI caveats

Each CLI invocation is its own host process, with its own run directory and artifact index. Set `GODOT_MCP_RUN_ID` when you want artifact ids from one call to resolve in the next. Start with `--mode rendered --controlled true` if you plan to capture, and take `epoch` from the `session start` result instead of assuming zero.

### Failure codes

| Code | Meaning | What to do |
| --- | --- | --- |
| `INVALID_REQUEST`, `SCHEMA` | Bad shape, unknown flag, or a value outside its enum | Fix the call. Exit 2. |
| `SCENE_NOT_REGISTERED` | Scene id is not in the registry | Add it to `src/registry.ts`. Exit 2. |
| `NOT_FOUND` | Unknown project, session, artifact or validation id | Re-discover. |
| `VALIDATION_FAILED` | The stored validation did not pass | Read `diagnostics` and the log artifacts, fix the source, validate again. |
| `SOURCE_CHANGED`, `ENGINE_CHANGED` | Digest or engine version moved since validation | Validate again. |
| `STALE_SESSION` | Session record no longer matches the engine | Stop it and start a new session. |
| `EPOCH_MISMATCH`, `TICK_MISMATCH` | Caller state is older or newer than the runtime | Re-read `godot_state` and retry with current values. |
| `LEASE_REQUIRED`, `LEASE_EXPIRED` | Missing or expired credential | Claim again. Input held before expiry was cleared. |
| `LEASE_BUSY` | Another owner holds the lease | Release it or wait for expiry. |
| `PAUSED` | Scenario is paused | `resume`. |
| `CONTROLLED_REQUIRED` | `advance` on a real-time session | Start a controlled session. |
| `OBSERVE_ONLY` | Mutation in a monitoring session | Read-only tools only. |
| `QUEUE_FULL` | More than 32 outstanding calls on one session | Serialize. |
| `HOST_BUSY` | Another host holds the session or run lock | Wait or stop the other host. Do not delete a lock file whose pid is alive. |
| `PORT_IN_USE` | Bridge port was taken | Start again; a new port is chosen. |
| `UNSUPPORTED_CAPABILITY` | The scene cannot do that, such as headless capture | Start a `rendered` session for capture. |
| `NOT_READY`, `CAPTURE_FAILED` | The bridge or scene had not finished starting, or the capture failed | Read the log artifact and retry once. |
| `ARTIFACT_QUOTA` | Run hit the artifact count or byte budget | Prune, or raise the quota. |
| `SHUTDOWN_DISABLED` | Remote stop is off for this session | Stop it from the host side. |
| `ENGINE_FAILED`, `TIMEOUT`, `PROCESS_FAILED`, `PROCESS_CRASHED`, `PROTOCOL_ERROR`, `HANDSHAKE_REJECTED`, `INTERNAL` | Engine, bridge or transport failed | Read the log artifact. Exit 3 for most of these. |

Exit codes: `0` pass, `1` any domain failure not listed below, `2` `INVALID_REQUEST`, `SCHEMA` or `SCENE_NOT_REGISTERED`, `3` `TIMEOUT`, `PROCESS_FAILED`, `PROCESS_CRASHED`, `PORT_IN_USE`, `HANDSHAKE_REJECTED`, `ENGINE_FAILED`, `NOT_READY`, `PROTOCOL_ERROR`, `INTERNAL`, and the XR codes.

## Tool reference

| Tool | Actions | Returns | Call it when |
| --- | --- | --- | --- |
| `godot_projects` | none | `project_id`, path, name, engine availability | First step |
| `godot_validate` | none | diagnostics, resource check, digest-bound `validation_id` | Before a launch, and after edits |
| `godot_test` | none | per-suite pass or fail, exit codes, log artifacts | After edits |
| `godot_session` | `list` `start` `status` `claim` `renew` `release` `marker` `report` `recordings` `prune` `stop` | session records, lease, reports | Lifecycle |
| `godot_state` | none | snapshot plus one event page, `sections_available` and `sections_absent` | Reading current truth |
| `godot_scenario` | `reset` `resume` `advance` | committed `epoch` and `tick`, displacement, system states | Making time pass |
| `godot_intent` | none | acceptance, applied values | Acting |
| `godot_capture` | none | PNG artifact references per target | Visual evidence |
| `godot_artifact` | none | bytes, pixel delta, inline image | Diffing frames or reading logs |
| `godot_sequence` | `run` `replay` | per-step trace, events, loss flags | Multi-step plans in one lease |

There is no node introspection, so `godot_state` is the only window into scene state.

Input and result schemas are in [`schemas/tools.schema.json`](schemas/tools.schema.json), regenerated with `node dist/emit-schemas.js`. The unit suite asserts the committed file matches its generator.

### Reading evidence

`godot_state` takes `sections`, and scenes report which sections they have. `godot_sequence` returns `trace`, `events` and the flags `events_incomplete`, `events_dropped` and `events_page_truncated`; when a flag is set, report the trace as incomplete.

`godot_artifact as_image` attaches PNGs inline up to 3.75 MiB, and the CLI prints metadata only. `compare_artifact_id` returns a pixel-diff fraction with a channel threshold.

## Validation

A launch needs a stored validation whose digest still matches the project. Validation runs three engine passes:

1. `--headless --path <project> --import`
2. `--headless --path <project> --check-only --script <res://...>` for every `.gd` file
3. `--headless --path <project> --script res://addons/agent_bridge/check_resources.gd`

Step 2 launches one engine process per script with a 30 s timeout each, so a large project takes a while. `--import` can rewrite `.import` and `.uid` files in the project.

A recognized `Parse Error` fails validation even when the engine exits 0. The resource checker must print `CHECK_RESOURCES_DONE` and must not print `RESOURCE_LOAD_FAIL`.

The digest covers every file with an extension in the validation set: `.gd`, scenes, resources, shaders, config, `.import` sidecars and common media types. It skips `.godot/`, `.git/` and `.tooling/` at any depth, and `artifacts/` and `node_modules/` at the project root. `.cs` files are not digested.

A missing .NET SDK is a warning (`DOTNET_SDK_ABSENT`) when the project has no `.cs` or `.csproj` files, and an error when it does.

## Discovery

`godot_projects` walks the allowed roots and stops at the first `project.godot`. It skips directories named `tools`, `artifacts`, `.godot`, `node_modules`, `.git` and `.tooling` at any depth, so a project under a `tools/` directory is never discovered; pass its parent as an explicit root instead.

## Security and data handling

Engine processes receive an allowlisted environment: system, locale, profile directories, GPU and OpenXR variables, `GODOT_*`, `DOTNET_*`, `SDL_*` and `OPENXR_*`, plus the session bridge token. An engine runs with your privileges and does not need your shell's credentials.

The bridge binds to loopback only and authenticates with a 32-byte random token compared in full. The host runs no HTTP server. The recovery token file is written `0600` and `private/` is `0700`; on Windows the effective boundary is the artifact root ACL.

Engine output is redacted before storage or return. The filter covers `--mcp-token=`, `--lease=`, `--auth=`, `--token=`, `GODOT_MCP_TOKEN=` and JSON `lease`, `token`, `expired_lease_token` and `authorization` fields. It matches the `=` form only, so a flag written with a space is not redacted. Log lines still contain paths.

Leases appear in CLI flags and tool results, so they end up in shell history and transcripts. Recordings and captures hold input traces, timed state and free-text notes. Keep run directories out of releases and support bundles.

## Limits

- No arbitrary eval, method call, property write or node introspection.
- Headless sessions cannot capture images and return `UNSUPPORTED_CAPABILITY`.
- `advance` runs a fixed `1/60 s` simulation step. It makes no claim about engine physics or cross-platform determinism.
- Real-time sessions reject `advance` and exact-tick capture.
- Process identity, `taskkill`, engine version probing and OpenXR discovery are synchronous, with deadlines up to 30 s, so they block other sessions while they run.
- Shutdown drains in-flight calls for at most three seconds and does not cancel validation or test subprocesses.
- Metadata reads and writes skip the containment and bounded-read policy used for session reads, and persisted records are read without schema validation.
- A lock file that is empty, corrupt, or owned by a process whose identity cannot be read is never reclaimed automatically. Confirm the pid is dead and delete the file.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Could not find a workspace root` | No marker in the package directory or its five parents | Set `GODOT_MCP_WORKSPACE` |
| `Godot executable was not found` | Not on `PATH`, or an unexpected layout | Set `GODOT_MCP_ENGINE` |
| `HOST_BUSY` on the first call | Stale lock or a live host | Check `locks/`. A lock whose pid is dead is reclaimed by compare-and-swap. |
| `SOURCE_CHANGED` right after a good validate | Files changed | Validate again |
| Artifact id not found in a later CLI call | New run directory per invocation | Pin `GODOT_MCP_RUN_ID` |
| Fails on a non-Windows host | Platform guard | Expected |

## License

MIT, see [LICENSE](LICENSE). Third-party licenses are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
