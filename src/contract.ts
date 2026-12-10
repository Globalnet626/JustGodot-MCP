import { z, type ZodTypeAny } from "zod";
import { isSafeId } from "./artifacts.js";

interface StringField {
  kind: "string";
  description: string;
  minLength: number;
  maxLength: number;
  pattern?: string;
  optional?: boolean;
}
interface LiteralField {
  kind: "literal";
  description: string;
  value: string;
}
interface IntegerField {
  kind: "integer";
  description: string;
  minimum: number;
  maximum: number;
  optional?: boolean;
}
interface NumberField {
  kind: "number";
  description: string;
  minimum: number;
  maximum: number;
  optional?: boolean;
}
interface BoolField {
  kind: "boolean";
  description: string;
  constValue?: boolean;
  optional?: boolean;
}
interface EnumField {
  kind: "enum";
  description: string;
  values: string[];
  optional?: boolean;
}
interface ArrayField {
  kind: "array";
  description: string;
  items: Field;
  minItems: number;
  maxItems: number;
  unique?: boolean;
  optional?: boolean;
}
interface ObjectField {
  kind: "object";
  description: string;
  properties: Record<string, Field>;
  dependentRequired?: Record<string, string[]>;
  optional?: boolean;
}
interface RecordField {
  kind: "record";
  description: string;
  optional?: boolean;
}
type Field =
  | StringField
  | LiteralField
  | IntegerField
  | NumberField
  | BoolField
  | EnumField
  | ArrayField
  | ObjectField
  | RecordField;

interface Variant {
  description: string;
  properties: Record<string, Field>;
  allOf?: Record<string, unknown>[];
}

export interface ToolContract {
  name: string;
  description: string;
  discriminator?: string;
  variants: Variant[];
}

const SAFE_ID_PATTERN = "^[A-Za-z0-9_-]{1,80}$";

const id = (description: string, optional = false): StringField => ({
  kind: "string",
  description,
  minLength: 1,
  maxLength: 80,
  optional,
});
const safeId = (description: string): StringField => ({
  kind: "string",
  description,
  minLength: 1,
  maxLength: 80,
  pattern: SAFE_ID_PATTERN,
});
const literal = (value: string, description: string): LiteralField => ({
  kind: "literal",
  description,
  value,
});
const integer = (description: string, minimum: number, maximum: number, optional = false): IntegerField => ({
  kind: "integer",
  description,
  minimum,
  maximum,
  optional,
});

const sectionNamesArray = (description: string): ArrayField => ({
  kind: "array",
  description,
  items: {
    kind: "string",
    description: "State section name (lowercase ASCII and underscores, 1 to 32 chars).",
    minLength: 1,
    maxLength: 32,
    pattern: "^[a-z_]{1,32}$",
  },
  minItems: 1,
  maxItems: 32,
  unique: true,
  optional: true,
});

const leaseFields = {
  session_id: safeId("Session UUID issued by godot_session start."),
  lease: id("Opaque mutation lease token. Required for reset, intent, advance, capture, renew, release, and stop."),
};
const sessionFields = {
  ...leaseFields,
  expected_epoch: integer("Epoch the caller believes is current. Commands from before reset are rejected.", 0, 1_000_000_000),
};

const intentBase = {
  ...sessionFields,
};

function valuesObject(
  properties: Record<string, Field>,
  description: string,
  dependentRequired?: Record<string, string[]>,
): ObjectField {
  return {
    kind: "object",
    description,
    properties,
    ...(dependentRequired ? { dependentRequired } : {}),
  };
}

export const TOOLS: ToolContract[] = [
  {
    name: "godot_projects",
    description: "List Godot projects under explicit roots inside the configured allowed roots. Empty discovery is valid. Nothing is selected implicitly.",
    variants: [
      {
        description: "Project discovery.",
        properties: {
          roots: {
            kind: "array",
            description: "Absolute or workspace-relative roots to scan. Omit to scan the configured allowed roots. An empty array scans nothing.",
            items: { kind: "string", description: "Directory path.", minLength: 1, maxLength: 1024 },
            minItems: 0,
            maxItems: 32,
            optional: true,
          },
        },
      },
    ],
  },
  {
    name: "godot_validate",
    description: "Import and check a discovered project. The validation id is bound to the source digest, engine version, and validation options.",
    variants: [
      {
        description: "Validate one project.",
        properties: { project_id: safeId("Stable project id from godot_projects.") },
      },
    ],
  },
  {
    name: "godot_test",
    description: "Run registered headless GDScript test suites (such as logic_test, interaction_test, physics_test) for a project and return structured reports and log artifacts. Does not run the acceptance harness inside an active server host; xr_probe requires allow_xr_launch: true.",
    variants: [
      {
        description: "Run registered project test suites.",
        properties: {
          project_id: safeId("Project id from godot_projects."),
          suites: {
            kind: "array",
            description: "Registered suite ids to run. Omit to run all registered headless GDScript suites for this project (excluding xr_probe).",
            items: {
              kind: "string",
              description: "Registered suite id.",
              minLength: 1,
              maxLength: 40,
              pattern: "^[a-z0-9_]{1,40}$",
            },
            minItems: 1,
            maxItems: 8,
            unique: true,
            optional: true,
          },
          allow_xr_launch: {
            kind: "boolean",
            description: "Explicit opt-in required to include xr_probe because it launches the headset runtime.",
            optional: true,
          },
          timeout_ms: integer("Per-suite timeout in ms, from 5000 to 180000. Default 120000.", 5000, 180_000, true),
        },
      },
    ],
  },
  {
    name: "godot_session",
    description: "List sessions or start, inspect, lease, and stop a runtime session. Scene ids are registered names, not filesystem paths.",
    discriminator: "action",
    variants: [
      {
        description: "List known sessions.",
        properties: {
          action: literal("list", "List sessions."),
          include_ended: {
            kind: "boolean",
            description: "When true, include stopped, failed, and crashed sessions. Default false returns only active sessions.",
            optional: true,
          },
        },
      },
      {
        description: "Launch a validated project.",
        properties: {
          action: literal("start", "Start a session."),
          project_id: safeId("Project to launch."),
          validation_id: safeId("Passing validation whose digest still matches the project."),
          scene_id: id("Registered scene id for that project. The sample project registers fixture_main at 320x180. Not a filesystem path."),
          mode: {
            kind: "enum",
            description: "headless runs without a window. rendered opens a window so capture works. observe_vr attaches lease-free telemetry observation to an XR launch.",
            values: ["headless", "rendered", "observe_vr"],
          },
          controlled: { kind: "boolean", description: "When true, simulation advances only through godot_scenario. Must be false when observe_only is true or mode is observe_vr." },
          observe_only: {
            kind: "boolean",
            description: "Launch in lease-free observe-only mode (all mutating RPCs reject with OBSERVE_ONLY). Defaults true for observe_vr.",
            optional: true,
          },
          allow_shutdown: {
            kind: "boolean",
            description: "Optional override for observe_only / observe_vr sessions. When false, remote shutdown is rejected with SHUTDOWN_DISABLED (default true).",
            optional: true,
          },
        },
      },
      {
        description: "Read session status. A stale snapshot is labeled and is not fresh state.",
        properties: {
          action: literal("status", "Session status."),
          session_id: safeId("Session to inspect."),
        },
      },
      {
        description: "Record an operator marker in the session event stream and active input recording. Allowed in observe_only and normal sessions.",
        properties: {
          action: literal("marker", "Record an operator marker."),
          session_id: safeId("Ready session."),
          label: { kind: "string", description: "Short marker label (1 to 64 chars).", minLength: 1, maxLength: 64 },
          note: { kind: "string", description: "Optional note attached to the marker (up to 256 chars).", minLength: 0, maxLength: 256, optional: true },
        },
      },
      {
        description: "Generate a structured performance, tracking, interaction, and marker debrief report and store it as a session-report artifact.",
        properties: {
          action: literal("report", "Generate a session debrief report."),
          session_id: safeId("Ready session."),
          after_event: integer("Inspect events after this sequence cursor.", 0, 1_000_000_000, true),
          event_limit: integer("Maximum events to fetch into report analysis (1 to 1000). Default 100.", 1, 1000, true),
        },
      },
      {
        description: "List saved gameplay input recordings under artifacts/godot-mcp/recordings.",
        properties: {
          action: literal("recordings", "List saved gameplay recordings."),
        },
      },
      {
        description: "Clean up stale artifact run directories and ended session metadata while protecting active sessions, the current run, recent runs, and recordings.",
        properties: {
          action: literal("prune", "Prune stale runs and ended session records."),
          max_age_hours: integer("Minimum age in hours before ended runs or sessions become eligible for pruning (0 to 8760). Default 168.", 0, 8760, true),
          keep_last_runs: integer("Always keep at least the N newest run directories (1 to 100). Default 20.", 1, 100, true),
          dry_run: {
            kind: "boolean",
            description: "When true, report prune candidates without deleting files (default false).",
            optional: true,
          },
        },
      },
      {
        description: "Acquire the single mutation lease.",
        properties: {
          action: literal("claim", "Claim the mutation lease."),
          session_id: safeId("Session to claim."),
          owner_label: { kind: "string", description: "Human-readable owner label.", minLength: 1, maxLength: 80 },
        },
      },
      {
        description: "Extend the mutation lease.",
        properties: {
          action: literal("renew", "Renew the mutation lease."),
          ...leaseFields,
        },
      },
      {
        description: "Release the mutation lease.",
        properties: {
          action: literal("release", "Release the mutation lease."),
          ...leaseFields,
        },
      },
      {
        description: "Stop a session this host launched. Observe-only sessions do not have a lease and may omit lease.",
        properties: {
          action: literal("stop", "Stop the session."),
          session_id: safeId("Session UUID issued by godot_session start."),
          lease: id("Opaque mutation lease token. Required unless the session is observe_only.", true),
        },
      },
    ],
  },
  {
    name: "godot_state",
    description: "Read an atomic snapshot and a page of events. Omit sections for the full snapshot, or request bounded section names (sections_available and sections_absent report scene support). There is no arbitrary node introspection.",
    variants: [
      {
        description: "State query.",
        properties: {
          session_id: safeId("Ready session."),
          sections: {
            kind: "array",
            description: "Lowercase section names to include (e.g. systems, motion, scenario, diagnostics, capabilities, interaction, audio, objective, performance). Omit for the full snapshot.",
            items: {
              kind: "string",
              description: "State section name (lowercase ASCII and underscores, 1 to 32 chars).",
              minLength: 1,
              maxLength: 32,
              pattern: "^[a-z_]{1,32}$",
            },
            minItems: 1,
            maxItems: 32,
            unique: true,
            optional: true,
          },
          after_event: integer("Return events with sequence greater than this cursor.", 0, 1_000_000_000, true),
          event_limit: integer("Page size. Default 100.", 1, 1000, true),
        },
      },
    ],
  },
  {
    name: "godot_scenario",
    description: "Reset, resume, or advance a controlled scenario. Reset and resume are immediate. Advance runs an explicit 1/60 s simulation step, not an engine physics claim.",
    discriminator: "action",
    variants: [
      {
        description: "Reset to a registered scenario and seed.",
        properties: {
          action: literal("reset", "Reset the scenario."),
          ...sessionFields,
          scenario_id: id("Registered scenario id, such as cold_start_v1."),
          seed: integer("Scenario seed as a uint32. This does not claim cross-platform physics determinism.", 0, 4294967295),
        },
      },
      {
        description: "Resume a controlled scenario after a safety stop and keep its state and lease. An explicit player pause must be cleared through the scene's own controls.",
        properties: {
          action: literal("resume", "Resume the scenario."),
          ...sessionFields,
        },
      },
      {
        description: "Advance a controlled scenario by 1 to 600 ticks.",
        properties: {
          action: literal("advance", "Advance simulation ticks."),
          ...sessionFields,
          ticks: integer("Number of 1/60 s simulation ticks to commit.", 1, 600),
        },
      },
    ],
  },
  {
    name: "godot_intent",
    description: "Queue one allowlisted semantic intent. Movement requires hold_ticks. Latched switches reject a hold duration. Domain acceptance is reported on the next advance.",
    discriminator: "intent_id",
    variants: [
      switchIntent("aux_power", "enabled", "Auxiliary power latch. enabled true is on."),
      switchIntent("main_power", "enabled", "Main power latch. enabled true is on."),
      switchIntent("master_arm", "enabled", "Master arm latch. Arming requires auxiliary and main power."),
      switchIntent("mobility", "enabled", "Mobility latch. enabled true is enabled."),
      switchIntent("restraint", "engaged", "Restraint latch. engaged true is engaged."),
      {
        description: "Kinematic move command. forward and strafe are normalized and unitless, from -1 to 1.",
        properties: {
          ...intentBase,
          intent_id: literal("move", "Movement intent."),
          hold_ticks: integer("Number of fixture ticks the movement stays active, starting on its scheduled tick.", 1, 600),
          values: valuesObject(
            {
              forward: {
                kind: "number",
                description: "Normalized forward command, unitless, -1 to 1. Positive moves toward chassis/world -Z (2 m/s immediate in the fixture; 8 m/s cruise / 18 m/s boost in Cockpit Test) when authorized.",
                minimum: -1,
                maximum: 1,
              },
              strafe: {
                kind: "number",
                description: "Normalized strafe command, unitless, -1 to 1. Positive moves toward chassis/world +X (2 m/s immediate in the fixture; 8 m/s cruise / 18 m/s boost in Cockpit Test) when authorized.",
                minimum: -1,
                maximum: 1,
              },
            },
            "Movement values.",
          ),
        },
      },
      {
        description: "Chassis yaw command. yaw is normalized and unitless, from -1 to 1. Positive turns right. It uses the same power, mobility, and restraint interlocks as movement and the same 60 Hz step. Heading 0 preserves the old world axes.",
        properties: {
          ...intentBase,
          intent_id: literal("yaw", "Yaw intent."),
          hold_ticks: integer("Number of fixture ticks the yaw stays active, starting on its scheduled tick.", 1, 600),
          values: valuesObject(
            {
              yaw: {
                kind: "number",
                description: "Normalized yaw command, unitless, -1 to 1. Positive turns right.",
                minimum: -1,
                maximum: 1,
              },
            },
            "Yaw values.",
          ),
        },
      },
      {
        description: "Scripted sustained boost. active true boosts along nonzero movement for hold_ticks (1 to 600). active false releases and rearms sustained boost. Shares reserve and propulsion interlocks with the dodge.",
        allOf: [
          {
            if: { properties: { values: { properties: { active: { const: true } } } } },
            then: { required: ["hold_ticks"] },
            else: { not: { required: ["hold_ticks"] } },
          },
        ],
        properties: {
          ...intentBase,
          intent_id: literal("boost", "Boost intent."),
          hold_ticks: integer("Number of simulation ticks to hold boost when active is true (1 to 600). Omit when active is false.", 1, 600, true),
          values: valuesObject(
            {
              active: {
                kind: "boolean",
                description: "True to hold boost for hold_ticks; false to release and rearm.",
              },
            },
            "Boost values.",
          ),
        },
      },
      {
        description: "Commit one fixed-duration dodge along the supplied body-local direction. Requires nonzero movement through the burst and sufficient boost reserve.",
        properties: {
          ...intentBase,
          intent_id: literal("boost_dodge", "Dodge intent."),
          values: valuesObject({
            forward: { kind: "number", description: "Forward direction at activation.", minimum: -1, maximum: 1 },
            strafe: { kind: "number", description: "Rightward direction at activation.", minimum: -1, maximum: 1 },
          }, "Dodge direction outside the 0.12 movement deadzone."),
        },
      },
      handGripIntent(),
      thumbstickIntent(),
      trackingIntent(),
      focusIntent(),
      recenterIntent(),
      armModeIntent(),
      stickTiltIntent(),
      commandIntent(),
      tuningIntent(),
      turnModeIntent(),
      headSampleIntent(),
    ],
  },
  {
    name: "godot_capture",
    description: "Capture the registered view targets. Headless mode returns UNSUPPORTED_CAPABILITY. Observe-only sessions omit lease. Targets are scene-defined views, not a headset image.",
    variants: [
      {
        description: "Capture one or both registered targets at the current tick.",
        properties: {
          session_id: safeId("Session UUID issued by godot_session start."),
          lease: id("Opaque mutation lease token. Required unless the session is observe_only.", true),
          expected_epoch: integer("Epoch the caller believes is current. Commands from before reset are rejected.", 0, 1_000_000_000),
          targets: {
            kind: "array",
            description: "primary is the main window/spectator view. instrument is the secondary instrument view.",
            items: { kind: "enum", description: "Capture target. primary is the main view, instrument is the secondary instrument view.", values: ["primary", "instrument"] },
            minItems: 1,
            maxItems: 2,
            unique: true,
          },
          expected_tick: integer("Required current fixture tick for a controlled capture. Real-time mode rejects an exact tick.", 0, 1_000_000_000, true),
        },
      },
    ],
  },
  {
    name: "godot_artifact",
    description: "Read metadata, compare two PNG artifacts by pixel delta, attach a small PNG inline as an MCP image, or read one bounded byte chunk of an artifact created by this host run. Caller paths are not accepted.",
    variants: [
      {
        description: "Artifact read, PNG comparison, or inline image inspection.",
        properties: {
          artifact_id: id("Artifact id returned by a tool."),
          offset: integer("Byte offset into the artifact (only for chunked binary reads).", 0, 16_777_216, true),
          length: integer("Chunk length in bytes, from 1 to 262144 (only for chunked binary reads).", 1, 262144, true),
          compare_artifact_id: id("Second PNG artifact id in this run to compare against artifact_id (mutually exclusive with offset/length/as_image).", true),
          channel_threshold: integer("Per-pixel RGB channel-sum delta threshold when comparing PNGs (0 to 765). Default 24. Requires compare_artifact_id.", 0, 765, true),
          as_image: {
            kind: "boolean",
            description: "When true for an image/png artifact <= 3.75 MiB, attach an MCP image content block for vision inspection (mutually exclusive with offset/length/compare_artifact_id/channel_threshold).",
            optional: true,
          },
        },
      },
    ],
  },
  {
    name: "godot_sequence",
    description: "Execute a bounded sequence of intents, advances, resets, or recorded input replays inside one controlled lease while sampling snapshot sections and auto-renewing the lease.",
    discriminator: "action",
    variants: [
      {
        description: "Run an explicit bounded sequence of steps.",
        properties: {
          action: literal("run", "Run explicit sequence steps."),
          ...sessionFields,
          steps: {
            kind: "array",
            description: "Ordered steps (1 to 64, total advance ticks <= 2400, total samples <= 120).",
            minItems: 1,
            maxItems: 64,
            items: {
              kind: "object",
              description: "One sequence step.",
              properties: {
                kind: {
                  kind: "enum",
                  description: "Step operation kind.",
                  values: ["reset", "resume", "intent", "advance", "sample"],
                },
                scenario_id: id("Scenario id (required for reset).", true),
                seed: integer("Uint32 seed (required for reset).", 0, 4294967295, true),
                intent_id: id("Intent id (required for intent).", true),
                values: { kind: "record", description: "Intent values object (required for intent).", optional: true },
                hold_ticks: integer("Hold ticks for timed intents (1 to 600).", 1, 600, true),
                ticks: integer("Ticks to commit for advance (1 to 600).", 1, 600, true),
                sample_every: integer("Optional snapshot interval in ticks during advance (1 to 600).", 1, 600, true),
                label: id("Optional label attached to trace points from this step.", true),
              },
            },
          },
          sections: sectionNamesArray("Optional section filter applied to every trace point."),
          include_events: { kind: "boolean", description: "Include events produced during steps (capped at 500).", optional: true },
          auto_renew_lease: { kind: "boolean", description: "Keep renewing the mutation lease between steps (default true).", optional: true },
        },
      },
      {
        description: "Replay a saved gameplay recording deterministically in a controlled session.",
        properties: {
          action: literal("replay", "Replay a saved recording file."),
          ...sessionFields,
          recording_id: safeId("Recording file stem under artifacts/godot-mcp/recordings."),
          start_step: integer("Zero-based step index to continue from (default 0 starts with scenario reset).", 0, 100_000, true),
          sample_every: integer("Snapshot interval in ticks across advance steps (1 to 600). Default 30.", 1, 600, true),
          sections: sectionNamesArray("Optional section filter applied to every trace point."),
          include_events: { kind: "boolean", description: "Include events produced during replay (capped at 500).", optional: true },
          auto_renew_lease: { kind: "boolean", description: "Keep renewing the mutation lease during replay (default true).", optional: true },
          max_ticks: integer("Maximum total advance ticks to replay in this call (1 to 36000). Default 3600.", 1, 36_000, true),
        },
      },
    ],
  },
];

function handGripIntent(): Variant {
  return {
    description: "Immediate vehicle-local hand sample in meters. A fresh press in range can grab a stick or panel control. After an interruption, send a valid pressed:false sample before pressing again. The reply reports gripped and requires_release, and a press waiting for release reports applied:false. An invalid pose releases the hand. The sample consumes zero simulation ticks.",
    properties: {
      ...intentBase,
      intent_id: literal("hand_grip", "Grab or move one virtual stick."),
      values: valuesObject(
        {
          side: { kind: "enum", description: "left or right stick and arm.", values: ["left", "right"] },
          pressed: { kind: "boolean", description: "Grip is pressed when true." },
          pose_valid: { kind: "boolean", description: "Hand pose is valid when true." },
          x: { kind: "number", description: "Vehicle-local hand position X in meters.", minimum: -2, maximum: 2 },
          y: { kind: "number", description: "Vehicle-local hand position Y in meters.", minimum: -2, maximum: 2 },
          z: { kind: "number", description: "Vehicle-local hand position Z in meters.", minimum: -2, maximum: 2 },
          yaw: { kind: "number", description: "Optional grip yaw in radians, from -pi to pi.", minimum: -Math.PI, maximum: Math.PI, optional: true },
          pitch: { kind: "number", description: "Optional grip pitch in radians, from -pi/2 to pi/2. Required together with yaw and roll.", minimum: -Math.PI / 2, maximum: Math.PI / 2, optional: true },
          roll: { kind: "number", description: "Optional grip roll in radians, from -pi to pi. Required together with yaw and pitch.", minimum: -Math.PI, maximum: Math.PI, optional: true },
        },
        "Hand grip values. hold_ticks is not accepted.",
        { yaw: ["pitch", "roll"], pitch: ["yaw", "roll"], roll: ["yaw", "pitch"] },
      ),
    },
  };
}

function thumbstickIntent(): Variant {
  return {
    description: "Controller thumbstick sample. Left commands forward and strafe while the left virtual stick is gripped, tracking is valid, and the neutral gate is open. In real-time movement, two authorized left click edges within 18 ticks request a 27-tick burst. Right x yaws the chassis in STICK turn mode after its own fresh center sample. The sample consumes zero simulation ticks.",
    properties: {
      ...intentBase,
      intent_id: literal("thumbstick", "Thumbstick sample."),
      values: valuesObject(
        {
          side: { kind: "enum", description: "left or right controller.", values: ["left", "right"] },
          x: { kind: "number", description: "Strafe axis, unitless, -1 to 1. Positive is right.", minimum: -1, maximum: 1 },
          y: { kind: "number", description: "Forward axis, unitless, -1 to 1. Positive is forward.", minimum: -1, maximum: 1 },
          pose_valid: { kind: "boolean", description: "Controller pose is valid when true." },
          click: { kind: "boolean", description: "Optional thumbstick button sample. A pair of fresh authorized left clicks can request one boost burst.", optional: true },
        },
        "Thumbstick values. hold_ticks is not accepted.",
      ),
    },
  };
}

function trackingIntent(): Variant {
  return {
    description: "Mark a hand or the whole session as tracked or lost. Loss releases the affected grip and, for the left hand or the session, hard-stops locomotion.",
    properties: {
      ...intentBase,
      intent_id: literal("tracking", "Tracking validity."),
      values: valuesObject(
        {
          target: { kind: "enum", description: "left hand, right hand, or the whole session.", values: ["left", "right", "session"] },
          valid: { kind: "boolean", description: "Tracking is valid when true." },
        },
        "Tracking values. hold_ticks is not accepted.",
      ),
    },
  };
}

function focusIntent(): Variant {
  return {
    description: "VR focus. focused false releases both grips and hard-stops locomotion. Restoring focus keeps the neutral gate closed until the left thumbstick is centered.",
    properties: {
      ...intentBase,
      intent_id: literal("xr_focus", "VR focus."),
      values: valuesObject(
        {
          focused: { kind: "boolean", description: "Session is focused when true." },
        },
        "Focus values. hold_ticks is not accepted.",
      ),
    },
  };
}

function recenterIntent(): Variant {
  return {
    description: "Record a runtime pose_recentered reaction for the local reference space. It does not call center_on_hmd, write the head pose, or yaw the vehicle. It releases both sticks and hard-stops locomotion.",
    properties: {
      ...intentBase,
      intent_id: literal("recenter", "Local-space recenter reaction."),
      values: valuesObject(
        {
          requested: { kind: "boolean", constValue: true, description: "Must be true." },
        },
        "Recenter values. hold_ticks is not accepted.",
      ),
    },
  };
}

function armModeIntent(): Variant {
  return {
    description: "Internal synthetic switch. grip_pose is the selected ground HOSAS mapping. stick_tilt_test only poses an arm for a headless check and is not a player mapping. Neither mode lets tilt translate the vehicle.",
    properties: {
      ...intentBase,
      intent_id: literal("arm_input_mode", "Arm input mode."),
      values: valuesObject(
        {
          mode: { kind: "enum", description: "grip_pose is the selected mapping. stick_tilt_test is internal only.", values: ["grip_pose", "stick_tilt_test"] },
        },
        "Arm mode values. hold_ticks is not accepted.",
      ),
    },
  };
}

function stickTiltIntent(): Variant {
  return {
    description: "Internal arm-pose sample. Rejected while the selected grip_pose mapping is active. Does not command vehicle translation.",
    properties: {
      ...intentBase,
      intent_id: literal("stick_tilt", "Stick tilt test sample."),
      values: valuesObject(
        {
          side: { kind: "enum", description: "left or right stick.", values: ["left", "right"] },
          x: { kind: "number", description: "Lateral tilt, unitless, -1 to 1.", minimum: -1, maximum: 1 },
          y: { kind: "number", description: "Forward tilt, unitless, -1 to 1.", minimum: -1, maximum: 1 },
        },
        "Stick tilt values. hold_ticks is not accepted.",
      ),
    },
  };
}

function commandIntent(): Variant {
  return {
    description: "Scene-level command that is safe to send without precise input timing. quick_start latches auxiliary and main power, enables mobility, releases the restraint and zeros movement. reset restores the cold start state. pause zeros velocity and toggles the sim pause. exit requests process exit. Each command uses the sim's existing domain transitions.",
    properties: {
      ...intentBase,
      intent_id: literal("command", "Scene-level command."),
      values: valuesObject(
        {
          command: { kind: "enum", description: "quick_start, reset, pause, or exit.", values: ["quick_start", "reset", "pause", "exit"] },
        },
        "Command values. hold_ticks is not accepted.",
      ),
    },
  };
}

function tuningIntent(): Variant {
  return {
    description: "Adjust one open prototype tuning. This does not change the selected HOSAS mapping. grab_radius_m is 0.05 to 0.30, arm_scale is 0.5 to 1.5, arm_motion_gain is 0.25 to 4, max_yaw_rate_deg_s is 10 to 120, stick_height_m is 0.85 to 1.35, seat_eye_y is 1.1 to 1.7, normal_speed_mps is 1 to 20, boost_speed_mps is normal_speed_mps to 40, normal_accel_mps2 is 1 to 30, boost_accel_mps2 is 1 to 50, braking_mps2 is 1 to 40, boost_reserve_seconds is 0.5 to 10, boost_recharge_delay_seconds is 0 to 5, and boost_recharge_seconds is 0.5 to 20. The script enforces each field's own range.",
    properties: {
      ...intentBase,
      intent_id: literal("set_tuning", "Prototype tuning."),
      values: valuesObject(
        {
          name: {
            kind: "enum",
            description: "Tuning field.",
            values: [
              "grab_radius_m",
              "arm_scale",
              "arm_motion_gain",
              "max_yaw_rate_deg_s",
              "stick_height_m",
              "seat_eye_y",
              "normal_speed_mps",
              "boost_speed_mps",
              "normal_accel_mps2",
              "boost_accel_mps2",
              "braking_mps2",
              "boost_reserve_seconds",
              "boost_recharge_delay_seconds",
              "boost_recharge_seconds",
            ],
          },
          value: { kind: "number", description: "New value. The script enforces the field's own range.", minimum: 0, maximum: 180 },
        },
        "Tuning values. hold_ticks is not accepted.",
      ),
    },
  };
}

function turnModeIntent(): Variant {
  return {
    description: "Select stick or head yaw. stick is the default. head is explicit opt-in and uses tracked head yaw relative to the OpenXR Local forward axis (yaw 0), armed after a fresh forward sample within 10 degrees while gripped and centered. Switching hard-stops commands and requires fresh grip and neutral samples. This does not advance the sim tick.",
    properties: {
      ...intentBase,
      intent_id: literal("turn_mode", "Turn mode."),
      values: valuesObject(
        {
          mode: { kind: "enum", description: "stick uses the right thumbstick. head uses head yaw.", values: ["stick", "head"] },
        },
        "Turn mode values. hold_ticks is not accepted.",
      ),
    },
  };
}

function headSampleIntent(): Variant {
  return {
    description: "Synthetic head orientation for head-yaw tests when no headset is presenting. yaw, pitch, and roll are radians. Only yaw can turn the chassis, and only in head mode after a fresh OpenXR Local forward sample within 10 degrees; pitch fades yaw from 45 to 60 degrees and halts past 60 degrees. A presenting headset rejects this sample.",
    properties: {
      ...intentBase,
      intent_id: literal("head_sample", "Synthetic head orientation."),
      values: valuesObject(
        {
          yaw: { kind: "number", description: "Head yaw in radians, from -pi to pi. Positive looks left.", minimum: -Math.PI, maximum: Math.PI },
          pitch: { kind: "number", description: "Head pitch in radians, from -pi/2 to pi/2. Pitch fades head yaw from 45 to 60 degrees and halts past 60 degrees.", minimum: -Math.PI / 2, maximum: Math.PI / 2 },
          roll: { kind: "number", description: "Head roll in radians, from -pi to pi. Roll does not yaw the chassis.", minimum: -Math.PI, maximum: Math.PI },
          valid: { kind: "boolean", description: "Sample is tracked when true." },
        },
        "Head sample values. hold_ticks is not accepted.",
      ),
    },
  };
}

function switchIntent(intentId: string, valueKey: "enabled" | "engaged", description: string): Variant {
  return {
    description,
    properties: {
      ...intentBase,
      intent_id: literal(intentId, description),
      values: valuesObject(
        {
          [valueKey]: {
            kind: "boolean",
            description: valueKey === "enabled" ? "Latch enabled when true." : "Latch engaged when true.",
          },
        },
        "Switch values. hold_ticks is not accepted.",
      ),
    },
  };
}

const zodCache = new Map<string, ZodTypeAny>();
const advertisedZodCache = new Map<string, z.ZodObject<Record<string, ZodTypeAny>>>();

export function toolZod(name: string): ZodTypeAny {
  const cached = zodCache.get(name);
  if (cached) return cached;
  const tool = TOOLS.find((item) => item.name === name);
  if (!tool) throw new Error(`Unknown tool ${name}.`);
  const built = tool.variants.length === 1
    ? variantZod(tool.variants[0]!)
    : z.discriminatedUnion(
        tool.discriminator ?? "action",
        tool.variants.map((variant) => variantZod(variant)) as [
          ReturnType<typeof variantZod>,
          ReturnType<typeof variantZod>,
          ...ReturnType<typeof variantZod>[],
        ],
      );
  zodCache.set(name, built);
  return built;
}

/**
 * Returns a full tool description for MCP registration. Multi-variant tools include
 * a generated summary of every discriminator value, its fields, and cross-field rules.
 */
export function toolAdvertisedDescription(name: string): string {
  const tool = TOOLS.find((item) => item.name === name);
  if (!tool) throw new Error(`Unknown tool ${name}.`);
  if (tool.variants.length <= 1) return tool.description;
  return `${tool.description} ${variantSummary(tool)}`;
}

/**
 * Returns a flat ZodObject suitable for MCP SDK registration so tools/list emits
 * non-empty inputSchema properties instead of falling back to an empty object.
 * Strict per-variant, unique-array, and cross-field validation still runs via parseToolInput.
 */
export function toolAdvertisedZod(name: string): z.ZodObject<Record<string, ZodTypeAny>> {
  const cached = advertisedZodCache.get(name);
  if (cached) return cached;
  const tool = TOOLS.find((item) => item.name === name);
  if (!tool) throw new Error(`Unknown tool ${name}.`);
  const built = tool.variants.length === 1
    ? variantZod(tool.variants[0]!)
    : mergedVariantsZod(tool);
  advertisedZodCache.set(name, built);
  return built;
}

interface TaggedField {
  tag: string;
  field: Field;
}

function variantTag(tool: ToolContract, variant: Variant, index: number): string {
  const disc = tool.discriminator ?? "action";
  const field = variant.properties[disc];
  return field?.kind === "literal" ? field.value : `variant_${index}`;
}

function formatNumBound(value: number): string {
  return Number.isInteger(value) ? String(value) : Number(value.toFixed(3)).toString();
}

function formatFieldCompact(field: Field): string {
  switch (field.kind) {
    case "boolean":
      return field.constValue !== undefined ? String(field.constValue) : "bool";
    case "integer":
      return `int[${field.minimum}..${field.maximum}]`;
    case "number":
      return `num[${formatNumBound(field.minimum)}..${formatNumBound(field.maximum)}]`;
    case "enum":
      return field.values.length <= 4 ? field.values.join("|") : `enum(${field.values.length})`;
    case "string":
      return "str";
    case "array":
      return "arr";
    case "literal":
      return field.value;
    case "record":
      return "obj";
    case "object": {
      const inner = Object.entries(field.properties).map(([key, child]) => {
        const opt = child.kind !== "literal" && child.optional ? "?" : "";
        return `${key}${opt}: ${formatFieldCompact(child)}`;
      });
      return `{${inner.join(", ")}}`;
    }
  }
}

function variantSummary(tool: ToolContract): string {
  const disc = tool.discriminator ?? "action";
  const commonKeys = Object.keys(tool.variants[0]?.properties ?? {}).filter((key) =>
    key !== disc && tool.variants.every((variant) => variant.properties[key] !== undefined && variant.properties[key]?.kind !== "literal"),
  );
  const parts = tool.variants.map((variant, index) => {
    const tag = variantTag(tool, variant, index);
    const params = Object.entries(variant.properties)
      .filter(([key]) => key !== disc && !commonKeys.includes(key))
      .map(([key, field]) => {
        if (key === "values" && field.kind === "object") {
          return `values${formatFieldCompact(field)}`;
        }
        const opt = field.kind !== "literal" && field.optional ? "?" : "";
        return `${key}${opt}:${formatFieldCompact(field)}`;
      });
    return `${tag}(${params.join(", ")})`;
  });
  const prefix = commonKeys.length > 0 ? `All require ${commonKeys.join(", ")}. ` : "";
  const extra = tool.name === "godot_intent"
    ? " Cross-field rules: boost requires hold_ticks when active=true and forbids it when active=false; hand_grip yaw/pitch/roll must be all provided or all omitted; recenter values.requested must be true."
    : "";
  return `${prefix}Variants: ${parts.join(" | ")}.${extra}`;
}

function mergedVariantsZod(tool: ToolContract): z.ZodObject<Record<string, ZodTypeAny>> {
  const disc = tool.discriminator ?? "action";
  const entries = new Map<string, { tag: string; field: Field; required: boolean }[]>();
  for (let i = 0; i < tool.variants.length; i += 1) {
    const variant = tool.variants[i]!;
    const tag = variantTag(tool, variant, i);
    for (const [key, field] of Object.entries(variant.properties)) {
      const list = entries.get(key) ?? [];
      list.push({ tag, field, required: field.kind === "literal" || !field.optional });
      entries.set(key, list);
    }
  }
  const shape: Record<string, ZodTypeAny> = {};
  for (const [key, list] of entries.entries()) {
    const base = key === disc && list.every((entry) => entry.field.kind === "literal")
      ? z.enum([...new Set(list.map((entry) => (entry.field as LiteralField).value))] as [string, ...string[]])
          .describe(variantSummary(tool))
      : mergeFieldZod(list.map(({ tag, field }) => ({ tag, field })));
    const requiredEverywhere = list.length === tool.variants.length && list.every((entry) => entry.required);
    shape[key] = requiredEverywhere ? base : base.optional();
  }
  return z.object(shape).strict();
}

function mergeFieldZod(items: TaggedField[]): ZodTypeAny {
  if (items.length === 1) {
    const only = items[0]!;
    return fieldZod(only.field).describe(`[${only.tag}] ${only.field.description}`);
  }
  const fields = items.map((item) => item.field);
  const first = fields[0]!;
  if (fields.every((field) => field.kind === "literal")) {
    const values = [...new Set(fields.map((field) => (field as LiteralField).value))];
    return z.enum(values as [string, ...string[]]).describe(mergeDescriptions(items));
  }
  if (fields.every((field) => field.kind === "string")) {
    const strings = fields as StringField[];
    let schema = z.string()
      .min(Math.min(...strings.map((field) => field.minLength)))
      .max(Math.max(...strings.map((field) => field.maxLength)));
    const firstPattern = strings[0]?.pattern;
    if (firstPattern && strings.every((field) => field.pattern === firstPattern)) {
      schema = schema.regex(new RegExp(firstPattern));
    }
    return schema.describe(mergeDescriptions(items));
  }
  if (fields.every((field) => field.kind === "integer")) {
    const ints = fields as IntegerField[];
    return z.number().int()
      .min(Math.min(...ints.map((field) => field.minimum)))
      .max(Math.max(...ints.map((field) => field.maximum)))
      .describe(mergeDescriptions(items));
  }
  if (fields.every((field) => field.kind === "integer" || field.kind === "number")) {
    const nums = fields as (IntegerField | NumberField)[];
    return z.number().finite()
      .min(Math.min(...nums.map((field) => field.minimum)))
      .max(Math.max(...nums.map((field) => field.maximum)))
      .describe(mergeDescriptions(items));
  }
  if (fields.every((field) => field.kind === "boolean")) {
    return z.boolean().describe(mergeDescriptions(items));
  }
  if (fields.every((field) => field.kind === "enum" || field.kind === "literal")) {
    const values = [...new Set(fields.flatMap((field) => field.kind === "enum" ? field.values : [(field as LiteralField).value]))];
    return z.enum(values as [string, ...string[]]).describe(mergeDescriptions(items));
  }
  if (fields.every((field) => field.kind === "array")) {
    const arrays = fields as ArrayField[];
    return z.array(mergeFieldZod(items.map((item) => ({ tag: item.tag, field: (item.field as ArrayField).items }))))
      .min(Math.min(...arrays.map((field) => field.minItems)))
      .max(Math.max(...arrays.map((field) => field.maxItems)))
      .describe(mergeDescriptions(items));
  }
  if (fields.every((field) => field.kind === "record")) {
    return z.record(z.string(), z.unknown()).describe(mergeDescriptions(items));
  }
  if (fields.every((field) => field.kind === "object")) {
    const objects = fields as ObjectField[];
    const inner = new Map<string, { tag: string; field: Field; required: boolean }[]>();
    for (const item of items) {
      const obj = item.field as ObjectField;
      for (const [key, prop] of Object.entries(obj.properties)) {
        const list = inner.get(key) ?? [];
        list.push({ tag: item.tag, field: prop, required: prop.kind === "literal" || !prop.optional });
        inner.set(key, list);
      }
    }
    const shape: Record<string, ZodTypeAny> = {};
    for (const [key, list] of inner.entries()) {
      const base = mergeFieldZod(list.map(({ tag, field }) => ({ tag, field })));
      const requiredEverywhere = list.length === objects.length && list.every((entry) => entry.required);
      shape[key] = requiredEverywhere ? base : base.optional();
    }
    return z.object(shape).strict().describe(mergeDescriptions(items));
  }
  return fieldZod(first);
}

function mergeDescriptions(items: TaggedField[]): string {
  const byDesc = new Map<string, string[]>();
  for (const { tag, field } of items) {
    if (!field.description) continue;
    const tags = byDesc.get(field.description) ?? [];
    if (!tags.includes(tag)) tags.push(tag);
    byDesc.set(field.description, tags);
  }
  if (byDesc.size === 0) return "";
  if (byDesc.size === 1) return [...byDesc.keys()][0]!;
  return [...byDesc.entries()].map(([desc, tags]) => `[${tags.join(", ")}] ${desc}`).join(" | ");
}

function variantZod(variant: Variant): z.ZodObject<Record<string, ZodTypeAny>> {
  const shape: Record<string, ZodTypeAny> = {};
  for (const [key, field] of Object.entries(variant.properties)) {
    const base = fieldZod(field);
    shape[key] = field.kind !== "literal" && field.optional ? base.optional() : base;
  }
  return z.object(shape).strict();
}

function fieldZod(field: Field): ZodTypeAny {
  switch (field.kind) {
    case "string": {
      const base = z.string().min(field.minLength).max(field.maxLength);
      return (field.pattern ? base.regex(new RegExp(field.pattern)) : base).describe(field.description);
    }
    case "literal":
      return z.literal(field.value).describe(field.description);
    case "integer":
      return z.number().int().min(field.minimum).max(field.maximum).describe(field.description);
    case "number":
      return z.number().finite().min(field.minimum).max(field.maximum).describe(field.description);
    case "boolean":
      return (field.constValue !== undefined ? z.literal(field.constValue) : z.boolean()).describe(field.description);
    case "enum":
      return z.enum(field.values as [string, ...string[]]).describe(field.description);
    case "array":
      return z.array(fieldZod(field.items)).min(field.minItems).max(field.maxItems).describe(field.description);
    case "object":
      return variantZod({ description: field.description, properties: field.properties }).describe(field.description);
    case "record":
      return z.record(z.string(), z.unknown()).describe(field.description);
  }
}

/**
 * Vocabulary renamed in 0.1.1. Older callers and private adapters still send the
 * previous names, so they are rewritten here instead of being rejected. Keeping
 * this list is cheap; deleting it is a breaking change.
 */
const DEPRECATED_CAPTURE_TARGETS: Record<string, string> = { cockpit: "primary", instrument_primary: "instrument" };
const DEPRECATED_INTENT_IDS: Record<string, string> = { cockpit_command: "command" };

function normalizeStepIntent(step: unknown): unknown {
  if (!step || typeof step !== "object" || Array.isArray(step)) return step;
  const record = { ...(step as Record<string, unknown>) };
  if (typeof record.intent_id === "string" && DEPRECATED_INTENT_IDS[record.intent_id]) {
    record.intent_id = DEPRECATED_INTENT_IDS[record.intent_id];
  }
  return record;
}

/** Rewrite deprecated capture targets, intent ids and sequence step intents. */
export function normalizeDeprecatedVocabulary(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const data = { ...(value as Record<string, unknown>) };
  if (Array.isArray(data.targets)) {
    data.targets = data.targets.map((target) => (typeof target === "string" ? DEPRECATED_CAPTURE_TARGETS[target] ?? target : target));
  }
  if (typeof data.intent_id === "string" && DEPRECATED_INTENT_IDS[data.intent_id]) {
    data.intent_id = DEPRECATED_INTENT_IDS[data.intent_id];
  }
  if (Array.isArray(data.steps)) data.steps = data.steps.map(normalizeStepIntent);
  return data;
}

export function parseToolInput(name: string, value: unknown): { ok: true; value: unknown } | { ok: false; message: string } {
  const parsed = toolZod(name).safeParse(normalizeDeprecatedVocabulary(value));
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ") };
  }
  const uniqueError = uniqueArrays(TOOLS.find((tool) => tool.name === name)!, parsed.data);
  if (uniqueError) return { ok: false, message: uniqueError };
  const crossFieldError = validateCrossField(name, parsed.data);
  if (crossFieldError) return { ok: false, message: crossFieldError };
  return { ok: true, value: parsed.data };
}

function validateCrossField(name: string, value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const data = value as Record<string, unknown>;
  for (const key of ["project_id", "validation_id", "session_id"] as const) {
    const idValue = data[key];
    if (typeof idValue === "string" && !isSafeId(idValue)) {
      return `${key}: invalid or reserved identifier`;
    }
  }
  if (name === "godot_session" && data.action === "start") {
    if (data.mode === "observe_vr") {
      if (data.controlled !== false) {
        return "controlled: must be false when mode is observe_vr";
      }
      if (data.observe_only === false) {
        return "observe_only: cannot be false when mode is observe_vr";
      }
    }
    if (data.observe_only === true && data.controlled !== false) {
      return "controlled: must be false when observe_only is true";
    }
    if (data.allow_shutdown !== undefined && data.observe_only !== true && data.mode !== "observe_vr") {
      return "allow_shutdown: only valid for observe_only or observe_vr sessions";
    }
  }
  if (name === "godot_intent") {
    const intentId = data.intent_id;
    const values = (data.values ?? {}) as Record<string, unknown>;
    if (intentId === "boost") {
      if (values.active === true && data.hold_ticks === undefined) {
        return "hold_ticks: required when boost values.active is true";
      }
      if (values.active === false && data.hold_ticks !== undefined) {
        return "hold_ticks: must be omitted when boost values.active is false";
      }
    }
    if (intentId === "boost_dodge" && Math.hypot(Number(values.forward), Number(values.strafe)) <= 0.12) {
      return "values: dodge direction must be outside the 0.12 movement deadzone";
    }
    if (intentId === "hand_grip") {
      const rotCount = ["yaw", "pitch", "roll"].filter((key) => values[key] !== undefined).length;
      if (rotCount !== 0 && rotCount !== 3) {
        return "values: yaw, pitch, and roll must all be provided together or all omitted";
      }
    }
    if (intentId === "recenter" && values.requested !== true) {
      return "values.requested: must be true";
    }
  }
  if (name === "godot_artifact") {
    if (data.as_image === true && (data.offset !== undefined || data.length !== undefined || data.compare_artifact_id !== undefined || data.channel_threshold !== undefined)) {
      return "as_image: cannot be combined with offset, length, compare_artifact_id, or channel_threshold";
    }
    if (data.compare_artifact_id !== undefined && (data.offset !== undefined || data.length !== undefined)) {
      return "compare_artifact_id: cannot be combined with offset or length";
    }
    if (data.channel_threshold !== undefined && data.compare_artifact_id === undefined) {
      return "channel_threshold: requires compare_artifact_id";
    }
  }
  if (name === "godot_sequence" && data.action === "run") {
    const steps = Array.isArray(data.steps) ? data.steps as Record<string, unknown>[] : [];
    let totalAdvance = 0;
    let totalSamples = 0;
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]!;
      const kind = step.kind;
      if (kind === "reset") {
        if (typeof step.scenario_id !== "string" || typeof step.seed !== "number") {
          return `steps[${i}]: reset requires scenario_id and seed`;
        }
        if (step.intent_id !== undefined || step.values !== undefined || step.hold_ticks !== undefined || step.ticks !== undefined || step.sample_every !== undefined) {
          return `steps[${i}]: reset does not accept intent or advance fields`;
        }
        totalSamples += 1;
      } else if (kind === "resume") {
        if (step.scenario_id !== undefined || step.seed !== undefined || step.intent_id !== undefined || step.values !== undefined || step.hold_ticks !== undefined || step.ticks !== undefined || step.sample_every !== undefined) {
          return `steps[${i}]: resume only accepts optional label`;
        }
      } else if (kind === "sample") {
        if (step.scenario_id !== undefined || step.seed !== undefined || step.intent_id !== undefined || step.values !== undefined || step.hold_ticks !== undefined || step.ticks !== undefined || step.sample_every !== undefined) {
          return `steps[${i}]: sample only accepts optional label`;
        }
        totalSamples += 1;
      } else if (kind === "advance") {
        if (typeof step.ticks !== "number") {
          return `steps[${i}]: advance requires ticks`;
        }
        if (step.scenario_id !== undefined || step.seed !== undefined || step.intent_id !== undefined || step.values !== undefined || step.hold_ticks !== undefined) {
          return `steps[${i}]: advance does not accept reset or intent fields`;
        }
        totalAdvance += step.ticks;
        totalSamples += step.sample_every ? Math.ceil(step.ticks / Number(step.sample_every)) : 1;
      } else if (kind === "intent") {
        if (typeof step.intent_id !== "string" || !step.values || typeof step.values !== "object" || Array.isArray(step.values)) {
          return `steps[${i}]: intent requires intent_id and values object`;
        }
        if (step.scenario_id !== undefined || step.seed !== undefined || step.ticks !== undefined || step.sample_every !== undefined) {
          return `steps[${i}]: intent does not accept reset or advance fields`;
        }
        const checked = parseToolInput("godot_intent", {
          session_id: data.session_id,
          lease: data.lease,
          expected_epoch: data.expected_epoch,
          intent_id: step.intent_id,
          values: step.values,
          ...(step.hold_ticks !== undefined ? { hold_ticks: step.hold_ticks } : {}),
        });
        if (!checked.ok) {
          return `steps[${i}] (${step.intent_id}): ${checked.message}`;
        }
      }
    }
    if (totalAdvance > 2400) {
      return `steps: total advance ticks (${totalAdvance}) exceeds 2400`;
    }
    if (totalSamples > 120) {
      return `steps: estimated sample count (${totalSamples}) exceeds 120`;
    }
  }
  return null;
}

function uniqueArrays(tool: ToolContract, value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  for (const variant of tool.variants) {
    for (const [key, field] of Object.entries(variant.properties)) {
      if (field.kind === "array" && field.unique) {
        const array = (value as Record<string, unknown>)[key];
        if (Array.isArray(array) && new Set(array).size !== array.length) {
          return `${key}: duplicate items are not allowed`;
        }
      }
    }
  }
  return null;
}

export function toolInputJsonSchema(tool: ToolContract): Record<string, unknown> {
  if (tool.variants.length === 1) return variantJson(tool.variants[0]!);
  return {
    description: tool.description,
    oneOf: tool.variants.map((variant) => variantJson(variant)),
  };
}

function variantJson(variant: Variant): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, field] of Object.entries(variant.properties)) {
    properties[key] = fieldJson(field);
    if (field.kind === "literal" || !field.optional) required.push(key);
  }
  return {
    type: "object",
    additionalProperties: false,
    description: variant.description,
    required,
    properties,
    ...(variant.allOf ? { allOf: variant.allOf } : {}),
  };
}

function fieldJson(field: Field): Record<string, unknown> {
  switch (field.kind) {
    case "string":
      return {
        type: "string",
        description: field.description,
        minLength: field.minLength,
        maxLength: field.maxLength,
        ...(field.pattern ? { pattern: field.pattern } : {}),
      };
    case "literal":
      return { const: field.value, description: field.description };
    case "integer":
      return { type: "integer", description: field.description, minimum: field.minimum, maximum: field.maximum };
    case "number":
      return { type: "number", description: field.description, minimum: field.minimum, maximum: field.maximum };
    case "boolean":
      return {
        type: "boolean",
        description: field.description,
        ...(field.constValue !== undefined ? { const: field.constValue } : {}),
      };
    case "enum":
      return { type: "string", description: field.description, enum: field.values };
    case "array":
      return {
        type: "array",
        description: field.description,
        items: fieldJson(field.items),
        minItems: field.minItems,
        maxItems: field.maxItems,
        uniqueItems: Boolean(field.unique),
      };
    case "object":
      return {
        ...variantJson({ description: field.description, properties: field.properties }),
        ...(field.dependentRequired ? { dependentRequired: field.dependentRequired } : {}),
      };
    case "record":
      return { type: "object", description: field.description };
  }
}

export function resultJsonSchema(): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    description: "Common tool result. Domain failures use ok false and error. Artifacts never contain caller-supplied paths.",
    required: ["ok", "request_id", "artifacts"],
    properties: {
      ok: { type: "boolean", description: "False for domain, validation, and process failures." },
      request_id: { type: "string", description: "Id of this host call." },
      project_id: { type: "string", description: "Project id when the call was bound to one." },
      session_id: { type: "string", description: "Session id when the call was bound to one." },
      source_digest: { type: "string", description: "Hex digest of the source revision the call observed or launched." },
      epoch: { type: "integer", description: "Fixture epoch after the call, when known.", minimum: 0 },
      tick: { type: "integer", description: "Fixture tick after the call, when known.", minimum: 0 },
      data: { description: "Tool-specific payload. Units are stated by the tool description." },
      error: {
        type: "object",
        additionalProperties: false,
        required: ["code", "message", "retryable", "details"],
        properties: {
          code: { type: "string", description: "Stable error code." },
          message: { type: "string", description: "Human-readable failure." },
          retryable: { type: "boolean", description: "True when a later call may succeed without a source change." },
          details: { description: "Structured details such as expected, actual, and tolerance. Null when absent." },
        },
      },
      artifacts: {
        type: "array",
        description: "Artifact ids created by this call.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["artifact_id", "kind", "sha256", "byte_length", "media_type"],
          properties: {
            artifact_id: { type: "string" },
            kind: { type: "string" },
            sha256: { type: "string", description: "SHA-256 hex of the artifact bytes." },
            byte_length: { type: "integer", minimum: 0 },
            media_type: { type: "string" },
          },
        },
      },
    },
  };
}

export const RESULT_SCHEMA = resultJsonSchema();
