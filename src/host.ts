import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { spawnSync } from "node:child_process";
import net from "node:net";
import { ArtifactStore, isSafeId } from "./artifacts.js";
import { BridgeSocket, type BridgeEnvelope } from "./bridge.js";
import { childEnv } from "./env.js";
import { VALIDATION_OPTIONS, type AppConfig } from "./config.js";
import { projectCapabilities, registeredSceneIds, registeredTestSuites, registrationForPath, resolveRegisteredScene, type RegisteredScene } from "./registry.js";
import { runRegisteredTestSuite } from "./test-runner.js";
import { runXrProbe } from "./xr-probe.js";
import { parseToolInput } from "./contract.js";
import {
  canonicalizeAllowed,
  discoverProjects,
  hasCSharpSources,
  listGdScripts,
  projectIdFor,
  sourceDigest,
  trySourceDigest,
} from "./discover.js";
import { hasBlockingDiagnostic, parseGodotOutput, resourceCheckError, stripAnsi, type Diagnostic } from "./diagnostics.js";
import { killProcessTree, parentPid, processStartIdentity, readTextIfExists, runEngine, spawnEngine } from "./engine.js";
import { acquireLock, acquireLockSync, lockFileIsLiveSync, mayTerminateProcess, pidAlive, sleep, withLock, type HeldLock } from "./lock.js";
import { comparePngs, inspectPng, isBlack, isNonblank } from "./png.js";
import { asToolError, attachMcpImage, CodedError, fail, newId, succeed, type ToolResult } from "./result.js";
import { virtualDesktopRuntimePath } from "./xr-discovery.js";

const RETRY_WAIT = new Int32Array(new SharedArrayBuffer(4));

type Lifecycle = "starting" | "ready" | "stopping" | "stopped" | "failed" | "crashed";

interface Lease {
  token?: string;
  token_hash: string;
  owner: string;
  expires_at: number;
}

interface SessionRecord {
  session_id: string;
  project_id: string;
  project_path: string;
  validation_id: string;
  source_digest: string;
  scene_id: string;
  mode: "headless" | "rendered" | "observe_vr";
  controlled: boolean;
  lifecycle: Lifecycle;
  pid: number | null;
  instance_id: string | null;
  port: number | null;
  engine_version: string;
  renderer: string | null;
  bridge_protocol: number;
  epoch: number | null;
  tick: number | null;
  launched_by_run_id: string;
  created_at: string;
  last_heartbeat: string | null;
  pending_request_ids: string[];
  exit_code: number | null;
  log_tail: string;
  log_path: string;
  lease: Lease | null;
  paused: boolean;
  snapshot_stale: boolean;
  last_snapshot: unknown;
  debug_faults: boolean;
  ignore_stop: boolean;
  stop_deadline_ms: number;
  escalated: boolean;
  launched_by_tool: boolean;
  abandoned: boolean;
  process_start: string | null;
  inputs_need_clear: boolean;
  observe_only?: boolean;
  allow_shutdown?: boolean;
  expired_lease_token: string | null;
  expired_lease_token_hash?: string | null;
}

interface ReplayCheckpoint {
  recording_id: string;
  recording_hash: string;
  next_start_step: number;
  epoch: number;
  tick: number;
  segment: number;
}

interface LiveSession extends SessionRecord {
  authenticated_this_process: boolean;
  socket: BridgeSocket | null;
  child: ChildProcess | null;
  leaseTimer: NodeJS.Timeout | null;
  replay_tracking_partial?: boolean;
  replay_inputs_cleared?: boolean;
  replay_checkpoint?: ReplayCheckpoint | null;
}

interface ValidationRecord {
  validation_id: string;
  project_id: string;
  project_path: string;
  digest: string;
  engine_version: string;
  options: unknown;
  passed: boolean;
  created_at: string;
  coverage: Record<string, unknown>;
  diagnostics: Diagnostic[];
}

interface RecordingFileData {
  format?: string;
  scenario_id?: string;
  seed?: number;
  started_mid_run?: unknown;
  preamble_step_count?: unknown;
  truncated?: unknown;
  markers_truncated?: unknown;
  updated_at?: string;
  mode?: string;
  total_ticks?: number;
  marker_count?: number;
  steps?: unknown[];
  markers?: unknown[];
  tracking?: unknown;
}

export interface StartOptions {
  project_id: string;
  validation_id: string;
  scene_id: string;
  mode: "headless" | "rendered" | "observe_vr";
  controlled: boolean;
  observeOnly?: boolean;
  allowShutdown?: boolean;
  debugFaults?: boolean;
  ignoreStop?: boolean;
  listenDelayMs?: number;
  bindPort?: number;
  launchDeadlineMs?: number;
  stopDeadlineMs?: number;
  eventRing?: number;
  disableCrashHandler?: boolean;
}

/**
 * Owns one host process: project registry, validations, live sessions, mutation
 * leases, artifacts, and the exclusive run lock.
 *
 * Lifetime: construct exactly one per run id. Construction fails closed when the
 * run lock cannot be taken, because two hosts sharing an artifact store maintain
 * independent in-memory indexes over the same files and overwrite each other.
 *
 * Concurrency: every session-scoped mutation is serialized through the session
 * queue (`withSessionLock`); anything calling `rpc` directly for a mutating
 * method must go through `mutatingRpc` so the lease is revalidated after a
 * reconnect. `state`/`snapshot` reads bypass the queue by design.
 */
export class Host {
  leaseTtlMs: number;
  private readonly hostId = randomBytes(8).toString("hex");
  private readonly sessions = new Map<string, LiveSession>();
  private readonly tokens = new Map<string, string>();
  private readonly spawned = new Set<number>();
  private readonly sessionOwners = new Map<string, () => Promise<void>>();
  private readonly sessionQueues = new Map<string, Promise<void>>();
  private readonly sessionQueueDepth = new Map<string, number>();
  private readonly artifacts: ArtifactStore;
  private runLock: HeldLock | null = null;
  private engineVersionCache: string | null = null;

  constructor(readonly config: AppConfig) {
    this.leaseTtlMs = config.leaseTtlMs;
    this.runLock = acquireLockSync(this.runLockPath(config.runId), { hostId: this.hostId });
    if (!this.runLock) {
      throw new CodedError("HOST_BUSY", `Run ${config.runId} is already owned by another host process.`, true, {
        run_id: config.runId,
        run_dir: config.runDir,
      });
    }
    try {
      this.artifacts = new ArtifactStore(config.runDir, config.runId, config.maxArtifactBytes, {
        maxCount: config.maxArtifactCount,
        maxTotalBytes: config.maxArtifactTotalBytes,
      });
      this.loadSessions();
    } catch (err) {
      // Never keep run ownership after a partially failed construction.
      void this.runLock.release().catch(() => undefined);
      this.runLock = null;
      throw err;
    }
  }

  /**
   * Release host resources: lease timers, engines (when configured to kill on
   * close), session ownership and the run lock.
   *
   * In-flight calls are not awaited or cancelled here; callers that admit work
   * must drain it first.
   */
  async close(): Promise<void> {
    for (const session of this.sessions.values()) this.clearLeaseTimer(session);
    if (!this.config.killOnClose) {
      for (const session of this.sessions.values()) {
        session.socket?.close();
        session.socket = null;
        session.authenticated_this_process = false;
        session.replay_tracking_partial = false;
        session.replay_checkpoint = null;
        session.child?.unref();
      }
      for (const id of [...this.sessionOwners.keys()]) await this.releaseSessionOwner(id);
      await this.runLock?.release();
      this.runLock = null;
      return;
    }
    for (const session of [...this.sessions.values()]) {
      if (this.shouldStopOnClose(session) && (session.lifecycle === "ready" || session.lifecycle === "starting" || session.lifecycle === "stopping")) {
        await this.stopSession(session, !session.observe_only).catch(() => undefined);
      }
      session.socket?.close();
      session.socket = null;
      session.authenticated_this_process = false;
      session.replay_tracking_partial = false;
      session.replay_checkpoint = null;
      session.child?.unref();
    }
    for (const id of [...this.sessionOwners.keys()]) await this.releaseSessionOwner(id);
    await this.runLock?.release();
    this.runLock = null;
  }

  /**
   * Validate and dispatch one MCP tool call.
   *
   * Session-scoped tools are serialized per session inside the handler chain;
   * this method itself performs no locking.
   */
  async call(tool: string, raw: unknown): Promise<ToolResult> {
    const parsed = parseToolInput(tool, raw ?? {});
    if (!parsed.ok) return fail("INVALID_REQUEST", parsed.message, false);
    const args = parsed.value as Record<string, unknown>;
    try {
      if (tool === "godot_projects") return await this.projects(args);
      if (tool === "godot_validate") return await this.validate(String(args.project_id));
      if (tool === "godot_test") return await this.runTests(args);
      if (tool === "godot_artifact") return this.readArtifact(args);
      if (tool === "godot_session" && (args.action === "list" || args.action === "start" || args.action === "recordings" || args.action === "prune")) {
        return await this.session(args);
      }
      const sessionId = String(args.session_id ?? "");
      if (!isSafeId(sessionId)) return fail("INVALID_REQUEST", "Invalid session_id format.", false);
      if (!this.sessions.has(sessionId) && !fs.existsSync(this.sessionRecordPath(sessionId))) {
        return fail("NOT_FOUND", "Session was not found.", false);
      }
      return await this.serializeSession(sessionId, async () => {
        await this.holdSession(sessionId);
        if (tool === "godot_session") return await this.session(args);
        if (tool === "godot_state") return await this.state(args);
        if (tool === "godot_scenario") return await this.scenario(args);
        if (tool === "godot_intent") return await this.intent(args);
        if (tool === "godot_sequence") return await this.sequence(args);
        if (tool === "godot_capture") return await this.capture(args);
        return fail("INVALID_REQUEST", `Unknown tool ${tool}.`, false);
      });
    } catch (err) {
      return asToolError(err);
    }
  }

  /**
   * Launch a registered scene for a project that already holds a passing
   * validation of the current source digest, and return the bridge handshake.
   */
  async startSession(options: StartOptions): Promise<ToolResult> {
    const project = this.projectById(options.project_id);
    const validation = this.readValidation(options.validation_id);
    if (!validation || validation.project_id !== options.project_id) {
      return fail("NOT_FOUND", "Validation id was not found for this project.", false, { process_started: false });
    }
    if (!validation.passed) {
      return fail("VALIDATION_FAILED", "Launch requires a passing validation.", false, { process_started: false, validation_id: validation.validation_id });
    }
    const scene = resolveRegisteredScene(project.path, options.scene_id);
    if (!scene) {
      return fail("SCENE_NOT_REGISTERED", "Scene id is not registered for this project.", false, {
        process_started: false,
        project_name: registrationForPath(project.path)?.projectName ?? null,
        registered: registeredSceneIds(project.path),
      });
    }
    const observeOnly = options.mode === "observe_vr" || options.observeOnly === true;
    const caps = projectCapabilities(project.path);
    if (options.mode === "observe_vr" && !caps?.supports_observe_vr) {
      return fail("UNSUPPORTED_CAPABILITY", "This project does not support observe_vr.", false, { process_started: false });
    }
    if (observeOnly && options.controlled) {
      return fail("INVALID_REQUEST", "Observe-only sessions require controlled: false.", false, { process_started: false });
    }
    return withLock(this.projectLockPath(project.project_id), { other: "wait", waitMs: this.config.deadlines.importMs }, { hostId: this.hostId }, async () => {
      const version = this.engineVersion(true);
      if (version !== validation.engine_version) {
        return fail("ENGINE_CHANGED", "The current engine does not match this validation.", false, {
          process_started: false,
          validation_engine: validation.engine_version,
          current_engine: version,
        });
      }
      const current = trySourceDigest(project.path, version, VALIDATION_OPTIONS);
      if (current.unknown || current.digest !== validation.digest) {
        return fail("SOURCE_CHANGED", current.unknown
          ? "Project source is missing or unreadable, so the stored validation is stale."
          : "The project digest no longer matches this validation.", false, {
          process_started: false,
          validation_digest: validation.digest,
          current_digest: current.digest,
          source_digest_unknown: current.unknown,
        });
      }
      const sessionId = newId("ses");
      const token = randomBytes(32).toString("hex");
      const port = options.bindPort ?? await allocatePort();
      const session = this.blankSession(sessionId, project, validation, { ...options, observeOnly }, port);
      this.sessions.set(sessionId, session);
      await this.holdSession(sessionId, true);
      this.tokens.set(sessionId, token);
      this.writeToken(sessionId, token, port);
      const logPath = path.join(this.config.runDir, "logs", `${sessionId}.log`);
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      session.log_path = logPath;
      const engineNow = this.engineVersion(true);
      const fresh = trySourceDigest(project.path, version, VALIDATION_OPTIONS);
      if (fresh.unknown || fresh.digest !== validation.digest || engineNow !== version) {
        session.lifecycle = "failed";
        this.deleteToken(sessionId);
        this.persist(session);
        await this.releaseSessionOwner(sessionId);
        return fail(engineNow !== version ? "ENGINE_CHANGED" : "SOURCE_CHANGED", "The project or engine changed inside the preparation lock.", false, {
          process_started: false,
          validation_digest: validation.digest,
          current_digest: fresh.digest,
          source_digest_unknown: fresh.unknown,
          validation_engine: validation.engine_version,
          current_engine: engineNow,
        });
      }
      const args = this.launchArgs(session, scene, { ...options, observeOnly });
      // Allowlisted environment plus the session token. The engine never sees the
      // ambient credentials of the shell, MCP client, or CI job that started us.
      const launchEnv: NodeJS.ProcessEnv = childEnv({ GODOT_MCP_TOKEN: token });
      if (session.mode === "observe_vr" && !launchEnv.XR_RUNTIME_JSON) {
        const runtimeJson = virtualDesktopRuntimePath();
        if (runtimeJson) launchEnv.XR_RUNTIME_JSON = runtimeJson;
      }
      let spawned: ReturnType<typeof spawnEngine>;
      try {
        spawned = spawnEngine(this.config.enginePath, args, {
          cwd: project.path,
          logPath,
          env: launchEnv,
          detached: this.config.detachProcesses,
        });
      } catch (err) {
        session.lifecycle = "failed";
        this.deleteToken(sessionId);
        this.persist(session);
        await this.releaseSessionOwner(sessionId);
        return asToolError(err);
      }
      session.child = spawned.child;
      session.pid = spawned.pid;
      session.process_start = processStartIdentity(spawned.pid);
      if (!session.process_start && pidAlive(spawned.pid)) session.process_start = processStartIdentity(spawned.pid);
      if (!session.process_start && pidAlive(spawned.pid)) {
        spawned.child.kill();
        session.lifecycle = "failed";
        this.deleteToken(sessionId);
        this.persist(session);
        await this.releaseSessionOwner(sessionId);
        return fail("PROCESS_FAILED", "Could not record the engine process start identity.", false, { process_started: true });
      }
      this.spawned.add(spawned.pid);
      spawned.child.on("exit", (code) => this.onExit(session, code));
      try {
        await this.waitUntilReady(session, options.launchDeadlineMs ?? this.config.deadlines.launchMs);
      } catch (err) {
        await this.stopSession(session, true).catch(() => undefined);
        await this.releaseSessionOwner(sessionId);
        session.lifecycle = session.lifecycle === "crashed" ? "crashed" : "failed";
        this.deleteToken(sessionId);
        this.persist(session);
        const result = asToolError(err);
        result.data = { ...(typeof result.data === "object" && result.data ? result.data as object : {}), process_started: true, process_left_running: pidAlive(session.pid ?? 0) };
        return result;
      }
      if (this.config.detachProcesses) session.child.unref();
      let leaseToken: string | null = null;
      if (!session.observe_only) {
        leaseToken = this.grantLease(session, "session-starter").token;
      } else {
        session.paused = false;
      }
      this.persist(session);
      return succeed({ ...this.publicStatus(session), lease: leaseToken }, { ...this.partial(session), artifacts: [] });
    });
  }

  /**
   * Run `fn` while holding this session's serialization queue and host ownership.
   *
   * Nested calls on the same session must not use this method; queue depth is
   * tracked per session and re-entry deadlocks.
   */
  async withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    this.assertSafeId(sessionId, "session_id");
    if (!this.sessions.has(sessionId) && !fs.existsSync(this.sessionRecordPath(sessionId))) {
      throw new CodedError("NOT_FOUND", "Session was not found.", false);
    }
    return this.serializeSession(sessionId, async () => {
      await this.holdSession(sessionId);
      return fn();
    });
  }

  private async serializeSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const depth = this.sessionQueueDepth.get(sessionId) ?? 0;
    if (depth >= 32) throw new CodedError("QUEUE_FULL", "The session request queue is full.", true);
    this.sessionQueueDepth.set(sessionId, depth + 1);
    const previous = this.sessionQueues.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.sessionQueues.set(sessionId, current);
    try {
      await previous;
      return await fn();
    } finally {
      const remaining = (this.sessionQueueDepth.get(sessionId) ?? 1) - 1;
      if (remaining === 0) this.sessionQueueDepth.delete(sessionId);
      else this.sessionQueueDepth.set(sessionId, remaining);
      release();
      if (this.sessionQueues.get(sessionId) === current) this.sessionQueues.delete(sessionId);
    }
  }

  ownedPids(): number[] {
    return [...this.spawned].filter((pid) => pidAlive(pid));
  }

  async debugSendRaw(sessionId: string, payload: string): Promise<BridgeEnvelope> {
    const session = this.requireLive(sessionId);
    await this.ensureSocket(session, this.config.deadlines.requestMs);
    if (!session.socket) throw new CodedError("NOT_READY", "Bridge socket is unavailable.", false);
    await session.socket.sendRaw(payload);
    if (!payload.includes("\n") && Buffer.byteLength(payload) > this.config.maxFrameBytes) {
      await sleep(200);
      return { v: 1, id: null, ok: false, result: null, error: { code: "FRAME_TOO_LARGE", message: "oversized frame sent" } };
    }
    return session.socket.readOne(this.config.deadlines.requestMs);
  }

  async debugRpc(sessionId: string, method: string, params: Record<string, unknown>): Promise<BridgeEnvelope> {
    const session = this.requireLive(sessionId);
    return this.rpc(session, method, params, this.config.deadlines.requestMs);
  }

  async debugDisconnect(sessionId: string): Promise<void> {
    const session = this.requireLive(sessionId);
    session.socket?.close();
    session.socket = null;
    session.authenticated_this_process = false;
    session.snapshot_stale = true;
  }

  async abandonSession(sessionId: string): Promise<void> {
    const session = this.requireLive(sessionId);
    session.abandoned = true;
    session.socket?.close();
    session.socket = null;
    session.authenticated_this_process = false;
    session.snapshot_stale = true;
    session.child?.unref();
    if (session.pid !== null) this.spawned.delete(session.pid);
    this.persist(session);
    await this.releaseSessionOwner(sessionId);
  }

  private async projects(args: Record<string, unknown>): Promise<ToolResult> {
    const roots = Array.isArray(args.roots) ? args.roots.map(String) : this.config.allowedRoots;
    const projects = discoverProjects(roots, this.config.allowedRoots);
    for (const project of projects) {
      this.writeJson(this.projectRecordPath(project.project_id), project);
    }
    let version = "";
    let available = false;
    try {
      version = this.engineVersion();
      available = true;
    } catch (err) {
      version = err instanceof Error ? err.message : String(err);
    }
    return succeed({
      engine: { available, version, path: this.config.enginePath },
      projects,
    });
  }

  private async validate(projectId: string): Promise<ToolResult> {
    const project = this.projectById(projectId);
    return withLock(this.projectLockPath(projectId), { other: "wait", waitMs: this.config.deadlines.importMs }, { hostId: this.hostId }, async () => {
      const started = Date.now();
      const version = this.engineVersion();
      const digestBefore = sourceDigest(project.path, version, VALIDATION_OPTIONS);
      const diagnostics: Diagnostic[] = [];
      const importLog = path.join(this.config.runDir, "logs", `import-${projectId}.log`);
      fs.mkdirSync(path.dirname(importLog), { recursive: true });
      const imported = await runEngine(this.config.enginePath, ["--headless", "--path", project.path, "--import", "--log-file", importLog], {
        cwd: project.path,
        timeoutMs: this.config.deadlines.importMs,
        logPath: importLog,
      });
      const importText = scrub(`${imported.stdout}\n${imported.stderr}`);
      diagnostics.push(...parseGodotOutput(importText, "import"));
      const importBounded = boundText(importText, 256_000);
      const importArtifact = this.artifacts.put("validation-log", Buffer.from(importBounded.text, "utf8"), "text/plain", {
        project_id: projectId,
        phase: "import",
        required: true,
        truncated: imported.truncated || importBounded.truncated,
      });
      for (const item of diagnostics) {
        if (!item.raw_log_artifact_id) item.raw_log_artifact_id = importArtifact.artifact_id;
      }
      const csharp = hasCSharpSources(project.path);
      if (csharp) {
        for (const item of diagnostics) {
          if (item.code === "DOTNET_SDK_ABSENT") item.severity = "error";
        }
      }
      const importDone = imported.code === 0 && !imported.timedOut && !imported.truncated && /first_scan_filesystem/.test(stripAnsi(importText)) && /\[\s*DONE\s*\]/.test(stripAnsi(importText));
      const digestAfterImport = sourceDigest(project.path, version, VALIDATION_OPTIONS);
      // The script inventory is collected after import so scripts created by the
      // import land in the checked list, not only in the accepted baseline digest.
      const scriptPaths = listGdScripts(project.path);
      const checked: { script: string; exit_code: number | null; artifact_id: string }[] = [];
      const scriptArtifacts: ReturnType<ArtifactStore["ref"]>[] = [];
      for (let idx = 0; idx < scriptPaths.length; idx += 1) {
        const rel = scriptPaths[idx]!;
        const resPath = `res://${rel}`;
        const logPath = path.join(this.config.runDir, "logs", `check-${projectId}-${String(idx).padStart(3, "0")}-${rel.replace(/[^\w.]+/g, "_")}.log`);
        const result = await runEngine(this.config.enginePath, ["--headless", "--no-header", "--path", project.path, "--check-only", "--script", resPath, "--log-file", logPath], {
          cwd: project.path,
          timeoutMs: 30_000,
          logPath,
        });
        const text = scrub(`${result.stdout}\n${result.stderr}`);
        const bounded = boundText(`===== check-only ${resPath} =====\n${text}`, 256_000);
        const scriptLog = this.artifacts.put("validation-log", Buffer.from(bounded.text, "utf8"), "text/plain", {
          project_id: projectId,
          phase: "check",
          script: resPath,
          required: true,
          truncated: result.truncated || bounded.truncated,
        });
        const produced = parseGodotOutput(text, "check");
        for (const item of produced) item.raw_log_artifact_id = scriptLog.artifact_id;
        diagnostics.push(...produced);
        checked.push({ script: resPath, exit_code: result.code, artifact_id: scriptLog.artifact_id });
        scriptArtifacts.push(this.artifacts.ref(scriptLog));
        if (result.timedOut) {
          diagnostics.push({
            severity: "error",
            phase: "check",
            code: "TIMEOUT",
            message: `check-only timed out for ${resPath}`,
            file: resPath,
            line: null,
            column: null,
            raw_log_artifact_id: scriptLog.artifact_id,
          });
        }
        if (result.truncated || bounded.truncated) {
          diagnostics.push({
            severity: "error",
            phase: "check",
            code: "TRUNCATED",
            message: `check-only output was truncated for ${resPath}`,
            file: resPath,
            line: null,
            column: null,
            raw_log_artifact_id: scriptLog.artifact_id,
          });
        }
        if (!result.timedOut && result.code !== 0) {
          diagnostics.push({
            severity: "error",
            phase: "check",
            code: "CHECK_FAILED",
            message: `check-only exited ${result.code} for ${resPath}`,
            file: resPath,
            line: null,
            column: null,
            raw_log_artifact_id: scriptLog.artifact_id,
          });
        }
      }
      const resourceLog = path.join(this.config.runDir, "logs", `resources-${projectId}.log`);
      const resources = await runEngine(this.config.enginePath, ["--headless", "--no-header", "--path", project.path, "--script", "res://addons/agent_bridge/check_resources.gd", "--log-file", resourceLog], {
        cwd: project.path,
        timeoutMs: 30_000,
        logPath: resourceLog,
      });
      const resourceText = scrub(`${resources.stdout}\n${resources.stderr}`);
      const resourceFailure = resourceCheckError({
        timedOut: resources.timedOut,
        truncated: resources.truncated,
        code: resources.code,
        text: resourceText,
      });
      const resourceBounded = boundText(resourceText, 256_000);
      const resourceArtifact = this.artifacts.put("validation-log", Buffer.from(resourceBounded.text, "utf8"), "text/plain", {
        project_id: projectId,
        phase: "resources",
        required: true,
        truncated: resources.truncated || resourceBounded.truncated,
      });
      const resourceDiagnostics = parseGodotOutput(resourceText, "resources");
      for (const item of resourceDiagnostics) item.raw_log_artifact_id = resourceArtifact.artifact_id;
      diagnostics.push(...resourceDiagnostics);
      const resourceOk = resourceFailure === null;
      if (resourceFailure) {
        diagnostics.push({
          severity: "error",
          phase: "resources",
          code: resourceFailure.code,
          message: resourceFailure.message,
          file: "res://addons/agent_bridge/check_resources.gd",
          line: null,
          column: null,
          raw_log_artifact_id: resourceArtifact.artifact_id,
        });
      }
      const registration = registrationForPath(project.path);
      const digestAfter = sourceDigest(project.path, version, VALIDATION_OPTIONS);
      if (digestAfter !== digestAfterImport) {
        diagnostics.push({
          severity: "error",
          phase: "digest",
          code: "SOURCE_CHANGED",
          message: "Project sources changed while validation checks were running.",
          file: null,
          line: null,
          column: null,
        });
      }
      if (!importDone) {
        diagnostics.push({
          severity: "error",
          phase: "import",
          code: imported.timedOut ? "TIMEOUT" : "IMPORT_INCOMPLETE",
          message: imported.timedOut ? "Import timed out." : "Import did not finish with a completed filesystem scan.",
          file: null,
          line: null,
          column: null,
        });
      }
      const passed = importDone && resourceOk && digestAfter === digestAfterImport && !hasBlockingDiagnostic(diagnostics) && !imported.truncated && !resources.truncated && !resources.timedOut;
      const rawArtifacts = [this.artifacts.ref(importArtifact), ...scriptArtifacts, this.artifacts.ref(resourceArtifact)];
      const validation: ValidationRecord = {
        validation_id: newId("val"),
        project_id: projectId,
        project_path: project.path,
        digest: digestAfter,
        engine_version: version,
        options: VALIDATION_OPTIONS,
        passed,
        created_at: new Date().toISOString(),
        coverage: {
          scripts_checked: checked,
          scripts_skipped: [],
          resources_expected: registration?.resources ?? [],
          registered_scenes: registration?.scenes.map((item) => item.sceneId) ?? [],
          project_name: registration?.projectName ?? null,
          exclusions: VALIDATION_OPTIONS.exclude,
          importer_completed: importDone,
          importer_exit_code: imported.code,
          resource_checker_exit_code: resources.code,
          duration_ms: Date.now() - started,
          truncated: imported.truncated || resources.truncated,
          csharp_sources: csharp,
          dotnet_sdk: csharp ? "required" : "absent_nonblocking",
          import_rewrote_sources: digestBefore !== digestAfterImport,
          note: "check-only parses each GDScript. It does not execute every runtime branch. Autoload behavior is covered by the running fixture, not by check-only.",
        },
        diagnostics,
      };
      this.writeJson(path.join(this.config.artifactRoot, "state", "validations", `${validation.validation_id}.json`), validation);
      const result = passed
        ? succeed({
            validation_id: validation.validation_id,
            passed: true,
            digest: validation.digest,
            coverage: validation.coverage,
            diagnostics,
          }, { project_id: projectId, source_digest: validation.digest, artifacts: rawArtifacts })
        : fail("VALIDATION_FAILED", "Validation found parse, import, resource, or coverage failures.", false, {
            validation_id: validation.validation_id,
            passed: false,
            digest: validation.digest,
            coverage: validation.coverage,
            diagnostics,
          }, { project_id: projectId, source_digest: validation.digest, artifacts: rawArtifacts });
      return result;
    });
  }

  private async runTests(args: Record<string, unknown>): Promise<ToolResult> {
    const projectId = String(args.project_id);
    const project = this.projectById(projectId);
    const registered = registeredTestSuites(project.path);
    const byId = new Map(registered.map((suite) => [suite.suiteId, suite]));
    const allowXr = args.allow_xr_launch === true;
    const requested = Array.isArray(args.suites) ? args.suites.map(String) : registered.map((suite) => suite.suiteId);
    if (requested.length === 0) {
      return fail("UNSUPPORTED_CAPABILITY", "This project does not register any test suites.", false, {
        project_id: project.project_id,
        registered_suites: [],
      }, { project_id: project.project_id });
    }
    const caps = projectCapabilities(project.path);
    for (const suiteId of requested) {
      if (suiteId === "xr_probe") {
        if (!allowXr) {
          return fail("UNSUPPORTED_CAPABILITY", "xr_probe requires allow_xr_launch: true because it launches the headset runtime.", false, {
            suite_id: suiteId,
            project_id: project.project_id,
          }, { project_id: project.project_id });
        }
        if (!caps?.supports_observe_vr) {
          return fail("UNSUPPORTED_CAPABILITY", "Project does not support xr_probe.", false, {
            suite_id: suiteId,
            project_id: project.project_id,
          }, { project_id: project.project_id });
        }
        continue;
      }
      if (!byId.has(suiteId)) {
        return fail("INVALID_REQUEST", `Test suite ${suiteId} is not registered for this project.`, false, {
          suite_id: suiteId,
          project_id: project.project_id,
          registered_suites: registered.map((suite) => suite.suiteId),
        }, { project_id: project.project_id });
      }
    }
    return withLock(this.projectLockPath(project.project_id), { other: "wait", waitMs: this.config.deadlines.importMs }, { hostId: this.hostId }, async () => {
      const version = this.engineVersion(true);
      const digest = trySourceDigest(project.path, version, VALIDATION_OPTIONS);
      const timeoutMs = Number(args.timeout_ms ?? 120_000);
      const suiteResults: Record<string, unknown>[] = [];
      const artifacts = [];
      let failedCount = 0;
      const redactRoots = [this.config.workspaceRoot, project.path, this.config.enginePath, this.config.artifactRoot];
      for (const suiteId of requested) {
        if (suiteId === "xr_probe") {
          const xrRes = await runXrProbe({ config: this.config, projectPath: project.path, vrTimeoutMs: Math.min(timeoutMs, 60_000) });
          const rawObj = xrRes.data ?? xrRes.error?.details ?? {};
          const rawReport = JSON.stringify(rawObj, null, 2);
          const art = this.artifacts.put("test-log", Buffer.from(rawReport, "utf8"), "application/json", {
            suite_id: "xr_probe",
            script: "xr-probe",
            required: false,
          });
          artifacts.push(this.artifacts.ref(art));
          if (!xrRes.ok) failedCount += 1;
          suiteResults.push({
            suite_id: "xr_probe",
            script: "xr-probe",
            passed: xrRes.ok,
            exit_code: xrRes.ok ? 0 : 1,
            timed_out: false,
            truncated: false,
            report: sanitizeXrProbeReport(rawObj, redactRoots),
            artifact_id: art.artifact_id,
          });
          continue;
        }
        const suite = byId.get(suiteId)!;
        const logPath = path.join(this.config.runDir, "logs", `test-${suite.suiteId}-${Date.now().toString(36)}.log`);
        const res = await runRegisteredTestSuite(this.config.enginePath, project.path, suite, logPath, timeoutMs);
        const art = this.artifacts.put("test-log", Buffer.from(res.log_text, "utf8"), "text/plain", {
          suite_id: suite.suiteId,
          script: suite.scriptResPath,
          required: false,
        });
        artifacts.push(this.artifacts.ref(art));
        if (!res.passed) failedCount += 1;
        suiteResults.push({
          suite_id: res.suite_id,
          script: res.script,
          passed: res.passed,
          exit_code: res.exit_code,
          timed_out: res.timed_out,
          truncated: res.truncated,
          duration_ms: res.duration_ms,
          report: redactUnknown(res.report, redactRoots),
          artifact_id: art.artifact_id,
          tail: redactHostPaths(res.tail, redactRoots),
        });
      }
      const passedCount = suiteResults.length - failedCount;
      const payload = {
        project_id: project.project_id,
        engine_version: version,
        source_digest: digest.digest,
        source_digest_unknown: digest.unknown,
        passed_count: passedCount,
        failed_count: failedCount,
        suites: suiteResults,
      };
      const partial: Partial<ToolResult> = {
        project_id: project.project_id,
        ...(digest.digest ? { source_digest: digest.digest } : {}),
        artifacts,
      };
      return failedCount === 0
        ? succeed(payload, partial)
        : fail("TEST_FAILED", `${failedCount} test suite(s) failed.`, false, payload, partial);
    });
  }

  private async session(args: Record<string, unknown>): Promise<ToolResult> {
    const action = String(args.action);
    if (action === "list") {
      this.syncSessionsFromDisk(false);
      const includeEnded = args.include_ended === true;
      const all = [...this.sessions.values()];
      const filtered = includeEnded
        ? all
        : all.filter((session) => session.lifecycle === "starting" || session.lifecycle === "ready" || session.lifecycle === "stopping");
      const digestCache = new Map<string, { digest: string | null; unknown: boolean }>();
      return succeed({
        sessions: filtered.map((session) => this.listSummary(session, digestCache)),
        total_known: all.length,
        ended_omitted: all.length - filtered.length,
        include_ended: includeEnded,
      });
    }
    if (action === "recordings") {
      return this.listRecordings();
    }
    if (action === "prune") {
      return this.prune(args);
    }
    if (action === "start") {
      return this.startSession({
        project_id: String(args.project_id),
        validation_id: String(args.validation_id),
        scene_id: String(args.scene_id),
        mode: args.mode as "headless" | "rendered" | "observe_vr",
        controlled: Boolean(args.controlled),
        observeOnly: args.observe_only === true,
        allowShutdown: args.allow_shutdown !== false,
      });
    }
    const session = this.requireLive(String(args.session_id));
    if (action === "status") {
      try {
        await this.expireIfNeeded(session);
        await this.flushClearedInputs(session);
      } catch {
        // Status inspection must still report labeled stale or crashed state when clear_inputs cannot run.
      }
      if (session.pid !== null && !pidAlive(session.pid) && (session.lifecycle === "ready" || session.lifecycle === "starting")) {
        session.lifecycle = "crashed";
        session.snapshot_stale = true;
        session.authenticated_this_process = false;
        session.inputs_need_clear = false;
        this.deleteToken(session.session_id);
        this.persist(session);
      }
      return succeed(this.publicStatus(session), this.partial(session));
    }
    if (action === "marker") {
      await this.expireIfNeeded(session);
      await this.flushClearedInputs(session);
      this.assertProcessAlive(session);
      const response = await this.rpc(session, "record_marker", {
        label: String(args.label),
        ...(args.note !== undefined ? { note: String(args.note) } : {}),
      }, this.config.deadlines.requestMs);
      if (!response.ok) return this.bridgeFail(session, response);
      this.rememberRuntime(session, response.result, false);
      return succeed(response.result, this.partial(session, response.result));
    }
    if (action === "report") {
      return this.sessionReport(session, args);
    }
    if (action === "stop") {
      if (session.observe_only) {
        if (args.lease !== undefined) {
          return fail("OBSERVE_ONLY", "Observe-only sessions do not use mutation leases.", false, null, this.partial(session));
        }
        return this.stopSession(session, false);
      }
      if (typeof args.lease !== "string" || args.lease.length === 0) {
        return fail("LEASE_REQUIRED", "Stop requires the mutation lease.", false, null, this.partial(session));
      }
      await this.requireLease(session, args.lease);
      return this.stopSession(session, false);
    }
    if (session.observe_only) {
      return fail("OBSERVE_ONLY", "Observe-only sessions do not support mutation leases.", false, null, this.partial(session));
    }
    if (action === "claim") {
      await this.expireIfNeeded(session);
      await this.flushClearedInputs(session);
      this.assertLeaseFree(session);
      const cleared = await this.rpc(session, "clear_inputs", { new_lease: true }, this.config.deadlines.requestMs);
      if (!cleared.ok) return this.bridgeFail(session, cleared);
      session.replay_tracking_partial = false;
      session.replay_inputs_cleared = true;
      session.replay_checkpoint = null;
      session.paused = true;
      session.inputs_need_clear = false;
      session.lease = null;
      const resumed = await this.rpc(session, "resume", {}, this.config.deadlines.requestMs);
      if (!resumed.ok) {
        session.paused = true;
        this.persist(session);
        return this.bridgeFail(session, resumed);
      }
      const granted = this.grantLease(session, String(args.owner_label));
      this.persist(session);
      return succeed({ lease: granted.token, owner: granted.owner, expires_at: granted.expires_at }, this.partial(session));
    }
    await this.requireLease(session, String(args.lease));
    if (action === "renew") {
      session.lease!.expires_at = Date.now() + this.leaseTtlMs;
      this.armLeaseTimer(session);
      this.persist(session);
      return succeed({ lease: String(args.lease), expires_at: session.lease?.expires_at }, this.partial(session));
    }
    if (action === "release") {
      let clearedOk = false;
      try {
        const res = await this.rpc(session, "clear_inputs", {}, this.config.deadlines.requestMs);
        clearedOk = res.ok;
      } catch {
        clearedOk = false;
      }
      if (clearedOk) session.replay_tracking_partial = false;
      session.replay_inputs_cleared = true;
      session.replay_checkpoint = null;
      const dead = session.pid !== null && !pidAlive(session.pid);
      if (dead && (session.lifecycle === "ready" || session.lifecycle === "starting")) {
        session.lifecycle = "crashed";
        session.snapshot_stale = true;
        session.authenticated_this_process = false;
        this.deleteToken(session.session_id);
      }
      this.clearLeaseTimer(session);
      session.lease = null;
      session.expired_lease_token = null;
      session.expired_lease_token_hash = null;
      session.paused = true;
      session.inputs_need_clear = !clearedOk && session.lifecycle === "ready" && !dead;
      this.persist(session);
      return succeed({ released: true, inputs_cleared: clearedOk }, this.partial(session));
    }
    return fail("INVALID_REQUEST", "Unknown session action.", false);
  }

  private async state(args: Record<string, unknown>): Promise<ToolResult> {
    const session = this.requireLive(String(args.session_id));
    await this.expireIfNeeded(session);
    await this.flushClearedInputs(session);
    this.assertProcessAlive(session);
    const limit = Number(args.event_limit ?? this.config.eventPageDefault);
    const response = await this.rpc(session, "snapshot", {
      after_event: Number(args.after_event ?? 0),
      event_limit: limit,
    }, this.config.deadlines.requestMs);
    if (!response.ok) return this.bridgeFail(session, response);
    const requestedSections = Array.isArray(args.sections) ? args.sections.map(String) : undefined;
    return succeed(this.decorateState(session, response.result ?? {}, requestedSections), this.partial(session, response.result));
  }

  private async clearPartialReplayTracking(session: LiveSession): Promise<void> {
    if (!session.replay_tracking_partial) return;
    session.replay_tracking_partial = false;
    if (session.socket?.connected) {
      await this.rpc(session, "replay_tracking", { action: "clear" }, this.config.deadlines.requestMs).catch(() => undefined);
    }
  }

  private async scenario(args: Record<string, unknown>): Promise<ToolResult> {
    const session = this.requireLive(String(args.session_id));
    if (session.observe_only) {
      return fail("OBSERVE_ONLY", "Observe-only sessions reject scenario mutations.", false, null, this.partial(session));
    }
    await this.requireLease(session, String(args.lease));
    await this.flushClearedInputs(session);
    this.assertEpoch(session, Number(args.expected_epoch));
    if (!session.controlled && args.action === "advance") {
      return fail("CONTROLLED_REQUIRED", "Real-time sessions reject advance.", false, null, this.partial(session));
    }
    if (session.paused && args.action === "advance") {
      return fail("PAUSED", "Controlled scenario is paused.", true, null, this.partial(session));
    }
    await this.clearPartialReplayTracking(session);
    session.replay_checkpoint = null;
    const method = args.action === "reset" ? "reset" : args.action === "resume" ? "resume" : "advance";
    const params = args.action === "reset"
      ? { expected_epoch: args.expected_epoch, scenario_id: args.scenario_id, seed: args.seed }
      : args.action === "resume"
        ? { expected_epoch: args.expected_epoch }
        : { expected_epoch: args.expected_epoch, ticks: args.ticks };
    const timeout = method === "advance" ? this.config.deadlines.advanceMs : this.config.deadlines.requestMs;
    const response = await this.mutatingRpc(session, String(args.lease), method, params, timeout);
    if (!response.ok) {
      if (response.error?.code === "PAUSED") {
        session.paused = true;
        this.persist(session);
      }
      return this.bridgeFail(session, response);
    }
    if (method === "reset") {
      session.replay_inputs_cleared = false;
    }
    this.rememberRuntime(session, response.result, true);
    return succeed(response.result, { ...this.partial(session, response.result), artifacts: [] });
  }

  private async intent(args: Record<string, unknown>): Promise<ToolResult> {
    const session = this.requireLive(String(args.session_id));
    if (session.observe_only) {
      return fail("OBSERVE_ONLY", "Observe-only sessions reject intents.", false, null, this.partial(session));
    }
    await this.requireLease(session, String(args.lease));
    this.assertEpoch(session, Number(args.expected_epoch));
    const response = await this.mutatingRpc(session, String(args.lease), "enqueue_intent", {
      expected_epoch: args.expected_epoch,
      intent_id: args.intent_id,
      values: args.values,
      hold_ticks: args.hold_ticks ?? 0,
    }, this.config.deadlines.requestMs);
    if (!response.ok) return this.bridgeFail(session, response);
    await this.clearPartialReplayTracking(session);
    session.replay_checkpoint = null;
    const hasState = Boolean(response.result && typeof response.result.state === "object" && response.result.state !== null);
    this.rememberRuntime(session, response.result, hasState);
    return succeed(response.result, this.partial(session, response.result));
  }

  private async sequence(args: Record<string, unknown>): Promise<ToolResult> {
    const session = this.requireLive(String(args.session_id));
    if (session.observe_only) {
      return fail("OBSERVE_ONLY", "Observe-only sessions reject sequences.", false, null, this.partial(session));
    }
    await this.requireLease(session, String(args.lease));
    await this.flushClearedInputs(session);
    this.assertEpoch(session, Number(args.expected_epoch));
    this.assertProcessAlive(session);
    if (!session.controlled) {
      return fail("CONTROLLED_REQUIRED", "Real-time sessions reject godot_sequence.", false, null, this.partial(session));
    }

    interface SequenceStepSpec {
      kind: "reset" | "resume" | "intent" | "advance" | "sample";
      scenario_id?: string;
      seed?: number;
      intent_id?: string;
      values?: Record<string, unknown>;
      hold_ticks?: number;
      ticks?: number;
      sample_every?: number;
      label?: string;
      isReplayEnd?: boolean;
      isReplayStart?: boolean;
      flushPreambleBefore?: boolean;
      applyReplayTrackingAfter?: boolean;
    }

    const isReplay = args.action === "replay";
    let steps: SequenceStepSpec[] = [];
    let replayMeta: {
      recordingId: string;
      recordingHash: string;
      startStep: number;
      consumedSteps: number;
      totalRecordingSteps: number;
      consumedTicks: number;
      totalRecordingTicks: number;
      partial: boolean;
      nextStartStep: number | null;
      startedMidRun: boolean;
      recordingTruncated: boolean;
      hasTracking: boolean;
      trackingFramesReplayed: number;
      totalTrackingFrames: number;
      trackingTruncated: boolean;
      slicedTrackingFrames: Record<string, unknown>[];
      trackingStartSeg: number;
      trackingStartTick: number;
      trackingEndSeg: number;
      trackingEndTick: number;
      trackingDisabledByManualXr: boolean;
      deferInitialTrackingApply: boolean;
    } | null = null;

    if (!isReplay) {
      steps = (args.steps as SequenceStepSpec[]).map((step) => ({ ...step }));
    } else {
      const recordingId = String(args.recording_id);
      this.assertSafeId(recordingId, "recording_id");
      const recDir = path.join(this.config.artifactRoot, "recordings");
      const canonicalRecDir = assertContainedDir(recDir, this.config.artifactRoot, "Recordings directory");
      if (!canonicalRecDir) {
        return fail("NOT_FOUND", `Recording "${recordingId}" was not found.`, false, { recording_id: recordingId }, this.partial(session));
      }
      let recPath = path.join(canonicalRecDir, `${recordingId}.json`);
      if (!fs.existsSync(recPath)) {
        const lowerTarget = `${recordingId.toLowerCase()}.json`;
        const match = fs.readdirSync(canonicalRecDir, { withFileTypes: true })
          .find((entry) => !entry.isSymbolicLink() && entry.isFile() && entry.name.toLowerCase() === lowerTarget);
        if (match) recPath = path.join(canonicalRecDir, match.name);
      }
      const buf = readContainedFileBounded(
        recDir,
        this.config.artifactRoot,
        recPath,
        MAX_RECORDING_BYTES,
        "Recording file exceeds 8 MiB limit.",
        { recording_id: recordingId },
        "Recordings directory",
        "Recording file",
      );
      const rawText = buf.toString("utf8");
      const recordingHash = hashSecret(rawText);
      let parsed: RecordingFileData | null = null;
      try {
        parsed = JSON.parse(rawText) as RecordingFileData | null;
      } catch {
        return fail("INVALID_REQUEST", "Recording file is not valid JSON.", false, { recording_id: recordingId }, this.partial(session));
      }
      if (!parsed || parsed.format !== "godot-mcp-recording-v1" || !Array.isArray(parsed.steps)) {
        return fail("INVALID_REQUEST", "Recording file is missing godot-mcp-recording-v1 format.", false, { recording_id: recordingId }, this.partial(session));
      }
      if (parsed.started_mid_run !== undefined && typeof parsed.started_mid_run !== "boolean") {
        return fail("INVALID_REQUEST", "Recording started_mid_run must be a boolean.", false, { recording_id: recordingId }, this.partial(session));
      }
      const recScenario = typeof parsed.scenario_id === "string" && VALID_SCENARIOS.has(parsed.scenario_id)
        ? parsed.scenario_id
        : null;
      if (!recScenario) {
        return fail("INVALID_REQUEST", "Recording file has an invalid or unregistered scenario_id.", false, { recording_id: recordingId }, this.partial(session));
      }
      const recSeed = typeof parsed.seed === "number" && Number.isInteger(parsed.seed) && parsed.seed >= 0 && parsed.seed <= 4_294_967_295
        ? parsed.seed
        : null;
      if (recSeed === null) {
        return fail("INVALID_REQUEST", "Recording file has an invalid seed.", false, { recording_id: recordingId }, this.partial(session));
      }

      const validatedSteps: SequenceStepSpec[] = [];
      let totalRecordingTicks = 0;
      for (let idx = 0; idx < parsed.steps.length; idx += 1) {
        const raw = parsed.steps[idx];
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return fail("INVALID_REQUEST", `Recording step ${idx} must be an object.`, false, { recording_id: recordingId, step_index: idx }, this.partial(session));
        }
        const rawStep = raw as Record<string, unknown>;
        const kind = String(rawStep.kind ?? "");
        if (kind === "advance") {
          const ticks = rawStep.ticks;
          if (typeof ticks !== "number" || !Number.isInteger(ticks) || ticks < 1 || ticks > 36_000) {
            return fail("INVALID_REQUEST", `Recording advance step ${idx} must have integer ticks in 1..36000.`, false, { recording_id: recordingId, step_index: idx }, this.partial(session));
          }
          totalRecordingTicks += ticks;
          validatedSteps.push({
            kind: "advance",
            ticks,
            ...(typeof rawStep.label === "string" && isSafeId(rawStep.label) ? { label: rawStep.label } : {}),
          });
        } else if (kind === "reset") {
          const sId = rawStep.scenario_id;
          const seedVal = rawStep.seed;
          if (typeof sId !== "string" || !VALID_SCENARIOS.has(sId) || typeof seedVal !== "number" || !Number.isInteger(seedVal) || seedVal < 0 || seedVal > 4_294_967_295) {
            return fail("INVALID_REQUEST", `Recording reset step ${idx} has invalid scenario_id or seed.`, false, { recording_id: recordingId, step_index: idx }, this.partial(session));
          }
          validatedSteps.push({
            kind: "reset",
            scenario_id: sId,
            seed: seedVal,
            label: typeof rawStep.label === "string" && isSafeId(rawStep.label) ? rawStep.label : "recorded_reset",
          });
        } else if (kind === "intent") {
          const checked = parseToolInput("godot_intent", {
            session_id: session.session_id,
            lease: String(args.lease),
            expected_epoch: Number(args.expected_epoch),
            intent_id: rawStep.intent_id,
            values: rawStep.values ?? {},
            ...(rawStep.hold_ticks !== undefined ? { hold_ticks: rawStep.hold_ticks } : {}),
          });
          if (!checked.ok) {
            return fail("INVALID_REQUEST", `Recorded intent step ${idx} failed contract validation: ${checked.message}`, false, { recording_id: recordingId, step_index: idx }, this.partial(session));
          }
          validatedSteps.push({
            kind: "intent",
            intent_id: String(rawStep.intent_id),
            values: (rawStep.values ?? {}) as Record<string, unknown>,
            ...(rawStep.hold_ticks !== undefined ? { hold_ticks: Number(rawStep.hold_ticks) } : {}),
          });
        } else if (kind === "resume") {
          validatedSteps.push({ kind: "resume" });
        } else if (kind === "marker") {
          const safeLabel = typeof rawStep.label === "string" && isSafeId(rawStep.label) ? rawStep.label : undefined;
          validatedSteps.push({ kind: "sample", ...(safeLabel ? { label: safeLabel } : {}) });
        } else {
          return fail("INVALID_REQUEST", `Recording step ${idx} has unsupported kind "${kind}".`, false, { recording_id: recordingId, step_index: idx }, this.partial(session));
        }
      }

      const validatedTracking = parsed.tracking !== undefined
        ? validateRecordingTracking(parsed.tracking)
        : { ok: true as const, frames: [] as Record<string, unknown>[], truncated: false };
      if (!validatedTracking.ok) {
        return fail("INVALID_REQUEST", validatedTracking.message, false, { recording_id: recordingId }, this.partial(session));
      }

      let preambleStepCount = 0;
      if (parsed.preamble_step_count !== undefined) {
        const rawPreamble = parsed.preamble_step_count;
        const maxPreamble = Math.min(MAX_PREAMBLE_STEPS, validatedSteps.length);
        if (typeof rawPreamble !== "number" || !Number.isInteger(rawPreamble) || rawPreamble < 0 || rawPreamble > maxPreamble) {
          return fail("INVALID_REQUEST", `Recording preamble_step_count must be an integer in 0..${maxPreamble}.`, false, { recording_id: recordingId }, this.partial(session));
        }
        if (rawPreamble > 0 && parsed.started_mid_run !== true) {
          return fail("INVALID_REQUEST", "Recording preamble_step_count > 0 requires started_mid_run to be true.", false, { recording_id: recordingId }, this.partial(session));
        }
        for (let pIdx = 0; pIdx < rawPreamble; pIdx += 1) {
          if (!isValidPreambleStep(validatedSteps[pIdx]!)) {
            return fail("INVALID_REQUEST", `Recording preamble step ${pIdx} is not a valid preamble intent.`, false, { recording_id: recordingId, step_index: pIdx }, this.partial(session));
          }
        }
        preambleStepCount = rawPreamble;
      } else if (parsed.started_mid_run === true) {
        preambleStepCount = inferLegacyPreambleCount(validatedSteps);
      }

      const startStep = Number(args.start_step ?? 0);
      if (startStep > 0 && startStep >= validatedSteps.length) {
        return fail("INVALID_REQUEST", `start_step ${startStep} is out of range for recording with ${validatedSteps.length} step(s).`, false, {
          recording_id: recordingId,
          start_step: startStep,
          total_recording_steps: validatedSteps.length,
        }, this.partial(session));
      }

      const firstManualXrIdx = validatedSteps.findIndex(
        (step) => step.kind === "intent" && MANUAL_XR_INTENTS.has(String(step.intent_id ?? "")),
      );
      const trackingDisabledByManualXr = firstManualXrIdx >= 0 && startStep > firstManualXrIdx;

      let trackingStartSeg = 0;
      let trackingStartTick = 0;
      for (let idx = 0; idx < startStep; idx += 1) {
        const prevStep = validatedSteps[idx]!;
        if (isResetStep(prevStep)) {
          trackingStartSeg += 1;
          trackingStartTick = 0;
        } else if (prevStep.kind === "advance") {
          trackingStartTick += prevStep.ticks!;
        }
      }

      const maxTicks = Number(args.max_ticks ?? 3600);
      const defaultSampleEvery = Number(args.sample_every ?? 30);
      if (startStep === 0) {
        steps.push({ kind: "reset", scenario_id: recScenario, seed: recSeed, label: "replay_start", isReplayStart: true });
      }
      let consumedSteps = 0;
      let consumedTicks = 0;
      let partial = false;
      let nextStartStep: number | null = null;
      let trackingCurSeg = trackingStartSeg;
      let trackingCurTick = trackingStartTick;
      let trackingEndSeg = trackingStartSeg;
      let trackingEndTick = trackingStartTick;
      let trackingSliceEndSeg = trackingStartSeg;
      let trackingSliceEndTick = trackingStartTick;
      const stepBudget = MAX_REPLAY_STEPS - 1;
      let preambleSwitchesQueued = false;
      for (let recIdx = startStep; recIdx < validatedSteps.length; recIdx += 1) {
        const spec = validatedSteps[recIdx]!;
        if (spec.kind === "advance") {
          const stepTicks = spec.ticks!;
          const chunksNeeded = Math.ceil(stepTicks / 600);
          if (consumedTicks + stepTicks > maxTicks) {
            if (consumedSteps === 0) {
              return fail("INVALID_REQUEST", `max_ticks (${maxTicks}) is smaller than advance step ${recIdx} ticks (${stepTicks}).`, false, { recording_id: recordingId, step_index: recIdx }, this.partial(session));
            }
            partial = true;
            nextStartStep = recIdx;
            break;
          }
          if (steps.length + chunksNeeded > stepBudget) {
            if (consumedSteps === 0) {
              return fail("INVALID_REQUEST", `Advance step ${recIdx} exceeds sequence step budget.`, false, { recording_id: recordingId, step_index: recIdx }, this.partial(session));
            }
            partial = true;
            nextStartStep = recIdx;
            break;
          }
          let remaining = stepTicks;
          while (remaining > 0) {
            const chunk = Math.min(600, remaining);
            steps.push({
              kind: "advance",
              ticks: chunk,
              sample_every: defaultSampleEvery,
              ...(spec.label ? { label: spec.label } : {}),
            });
            remaining -= chunk;
          }
          consumedTicks += stepTicks;
          consumedSteps += 1;
          trackingCurTick += stepTicks;
          trackingEndSeg = trackingCurSeg;
          trackingEndTick = trackingCurTick;
          if (firstManualXrIdx < 0 || recIdx < firstManualXrIdx) {
            trackingSliceEndSeg = trackingCurSeg;
            trackingSliceEndTick = trackingCurTick;
          }
        } else {
          if (steps.length >= stepBudget) {
            partial = true;
            nextStartStep = recIdx;
            break;
          }
          let flushPreambleBefore = false;
          let applyReplayTrackingAfter = false;
          if (startStep === 0 && preambleStepCount > 0 && recIdx < preambleStepCount) {
            const intentId = spec.kind === "intent" ? String(spec.intent_id ?? "") : "";
            const isPreambleResetter = spec.kind === "intent" && (
              intentId === "turn_mode"
              || (COMMAND_INTENT_IDS.has(intentId) && String(spec.values?.command ?? "") === "pause")
            );
            if (isPreambleResetter && preambleSwitchesQueued) {
              flushPreambleBefore = true;
              preambleSwitchesQueued = false;
            }
            if (spec.kind === "intent" && PREAMBLE_SWITCH_INTENTS.has(intentId)) {
              preambleSwitchesQueued = true;
            }
            applyReplayTrackingAfter = recIdx === preambleStepCount - 1;
          }
          const taggedSpec = flushPreambleBefore || applyReplayTrackingAfter
            ? {
                ...spec,
                ...(flushPreambleBefore ? { flushPreambleBefore: true } : {}),
                ...(applyReplayTrackingAfter ? { applyReplayTrackingAfter: true } : {}),
              }
            : spec;
          steps.push(taggedSpec);
          consumedSteps += 1;
          if (isResetStep(spec)) {
            trackingCurSeg += 1;
            trackingCurTick = 0;
            trackingEndSeg = trackingCurSeg;
            trackingEndTick = 0;
            if (firstManualXrIdx < 0 || recIdx < firstManualXrIdx) {
              trackingSliceEndSeg = trackingCurSeg;
              trackingSliceEndTick = 0;
            }
          }
        }
      }
      steps.push({ kind: "sample", label: "replay_end", isReplayEnd: true });
      let manualXrCutoffSeg = 0;
      let manualXrCutoffTick = 0;
      if (firstManualXrIdx >= 0) {
        for (let idx = 0; idx < firstManualXrIdx; idx += 1) {
          const prevStep = validatedSteps[idx]!;
          if (isResetStep(prevStep)) {
            manualXrCutoffSeg += 1;
            manualXrCutoffTick = 0;
          } else if (prevStep.kind === "advance") {
            manualXrCutoffTick += prevStep.ticks!;
          }
        }
      }
      const effectiveTrackingFrames = firstManualXrIdx >= 0
        ? validatedTracking.frames.filter((f) => {
            const fs = Number(f.s);
            const ft = Number(f.t);
            return fs < manualXrCutoffSeg || (fs === manualXrCutoffSeg && ft <= manualXrCutoffTick);
          })
        : validatedTracking.frames;
      const slicedTracking = trackingDisabledByManualXr
        ? { frames: [] as Record<string, unknown>[], replayedCount: 0 }
        : sliceTrackingFrames(
            effectiveTrackingFrames,
            trackingStartSeg,
            trackingStartTick,
            trackingSliceEndSeg,
            trackingSliceEndTick,
          );
      replayMeta = {
        recordingId,
        recordingHash,
        startStep,
        consumedSteps,
        totalRecordingSteps: validatedSteps.length,
        consumedTicks,
        totalRecordingTicks,
        partial,
        nextStartStep,
        startedMidRun: parsed.started_mid_run === true,
        recordingTruncated: parsed.truncated === true,
        hasTracking: parsed.tracking !== undefined && validatedTracking.frames.length > 0,
        trackingFramesReplayed: slicedTracking.replayedCount,
        totalTrackingFrames: validatedTracking.frames.length,
        trackingTruncated: validatedTracking.truncated,
        slicedTrackingFrames: slicedTracking.frames,
        trackingStartSeg,
        trackingStartTick,
        trackingEndSeg,
        trackingEndTick,
        trackingDisabledByManualXr,
        deferInitialTrackingApply: startStep === 0 && preambleStepCount > 0,
      };
    }

    const requestedSections = Array.isArray(args.sections) ? args.sections.map(String) : undefined;
    const includeEvents = args.include_events === true;
    const autoRenew = args.auto_renew_lease !== false;
    let currentEpoch = Number(args.expected_epoch);
    let completedSteps = 0;
    let eventCursor = 0;
    let eventsDropped = false;
    let eventsIncomplete = false;
    let traceTruncated = false;
    const trace: Record<string, unknown>[] = [];
    const collectedEvents: unknown[] = [];
    const maxNormalTrace = isReplay ? 239 : 240;

    const pushTrace = (stepIndex: number, label: string | undefined, stateObj: unknown, isReplayEnd = false) => {
      const isEnd = isReplay && isReplayEnd;
      if (!isEnd && trace.length >= maxNormalTrace) {
        traceTruncated = true;
        return;
      }
      if (trace.length >= 240) {
        traceTruncated = true;
        return;
      }
      const stateRecord = stateObj && typeof stateObj === "object" ? stateObj as Record<string, unknown> : {};
      const filtered = this.projectSections(stateRecord.sections, requestedSections);
      trace.push({
        step_index: stepIndex,
        ...(label ? { label } : {}),
        epoch: typeof stateRecord.epoch === "number" ? stateRecord.epoch : currentEpoch,
        tick: typeof stateRecord.tick === "number" ? stateRecord.tick : session.tick,
        sections: filtered.sections,
        sections_available: filtered.sections_available,
        ...(filtered.sections_absent !== undefined ? { sections_absent: filtered.sections_absent } : {}),
      });
    };

    const recordEvents = (result: Record<string, unknown> | null) => {
      if (!result) return;
      const produced = Array.isArray(result.produced_events)
        ? result.produced_events
        : Array.isArray(result.events)
          ? result.events
          : [];
      for (const evt of produced) {
        if (evt && typeof evt === "object" && typeof (evt as Record<string, unknown>).seq === "number") {
          eventCursor = Math.max(eventCursor, Number((evt as Record<string, unknown>).seq));
        }
        if (includeEvents) {
          if (collectedEvents.length < 500) collectedEvents.push(evt);
          else eventsDropped = true;
        }
      }
      const stateNode = result.state && typeof result.state === "object"
        ? result.state as Record<string, unknown>
        : result;
      // `next_event_seq` is the producer's newest sequence, not a read cursor:
      // advancing to it-1 skips everything a truncated page did not return. The
      // cursor above only advances to the last sequence actually consumed.
      if (stateNode.event_page_truncated === true || stateNode.event_gap === true) {
        eventsIncomplete = true;
      }
    };

    const stepFail = (stepIndex: number, code: string, message: string, retryable: boolean, details: unknown = null): ToolResult => {
      this.persist(session);
      return fail(code, message, retryable, {
        failed_step_index: stepIndex,
        completed_steps: completedSteps,
        last_confirmed_epoch: currentEpoch,
        last_confirmed_tick: session.tick,
        trace_truncated: traceTruncated,
        trace,
        ...(includeEvents ? { events: collectedEvents } : {}),
        ...(includeEvents && (eventsDropped || eventsIncomplete)
          ? { events_incomplete: true, events_dropped: eventsDropped, events_page_truncated: eventsIncomplete }
          : {}),
        ...(details && typeof details === "object" ? { cause: details } : {}),
      }, this.partial(session));
    };

    const ensureStepLease = async (stepIndex: number): Promise<ToolResult | null> => {
      if (!session.lease) {
        return stepFail(stepIndex, "LEASE_REQUIRED", "Lease is missing or expired during sequence.", false);
      }
      if (Date.now() >= session.lease.expires_at) {
        await this.expireIfNeeded(session);
        return stepFail(stepIndex, "LEASE_EXPIRED", "Mutation lease expired during sequence execution.", true);
      }
      if (isReplay && session.replay_inputs_cleared && (replayMeta!.startStep > 0 || replayResetDone)) {
        session.replay_tracking_partial = false;
        session.replay_checkpoint = null;
        return stepFail(
          stepIndex,
          "REPLAY_INTERRUPTED",
          "Replay inputs were cleared after a bridge disconnect; restart replay from start_step 0.",
          false,
          { step_index: stepIndex, start_step: replayMeta!.startStep },
        );
      }
      if (!session.socket?.connected) {
        if (isReplay && (replayMeta!.startStep > 0 || stepIndex > 0)) {
          session.replay_inputs_cleared = true;
          session.replay_tracking_partial = false;
          session.replay_checkpoint = null;
          return stepFail(
            stepIndex,
            "REPLAY_INTERRUPTED",
            "Bridge disconnected during replay and cleared active inputs; restart replay from start_step 0.",
            false,
            { step_index: stepIndex, start_step: replayMeta!.startStep },
          );
        }
        await this.ensureSocket(session, this.config.deadlines.requestMs);
        if (!session.lease) {
          return stepFail(stepIndex, "LEASE_REQUIRED", "Lease is missing or expired during sequence.", false);
        }
        if (Date.now() >= session.lease.expires_at) {
          await this.expireIfNeeded(session);
          return stepFail(stepIndex, "LEASE_EXPIRED", "Mutation lease expired during sequence execution.", true);
        }
      }
      if (autoRenew) {
        session.lease.expires_at = Date.now() + this.leaseTtlMs;
        this.armLeaseTimer(session);
      }
      return null;
    };

    let activeStepIndex = 0;
    let trackingUploaded = false;
    let trackingActiveInSim = false;
    let trackingSupported = true;
    let replayCompletedPartial = false;
    let replaySavedCheckpoint = false;
    let replayResetDone = false;
    let continuationMutated = false;
    let lastTrackingState: unknown = null;
    if (!isReplay || replayMeta!.startStep === 0) {
      await this.clearPartialReplayTracking(session);
      session.replay_checkpoint = null;
    }
    const uploadReplayTracking = async (stepIndex: number, expectedTick: number | null, applyStartTick: boolean): Promise<ToolResult | null> => {
      lastTrackingState = null;
      if (!replayMeta || replayMeta.slicedTrackingFrames.length === 0) return null;
      const frames = replayMeta.slicedTrackingFrames;
      let offset = 0;
      while (offset < frames.length) {
        const leaseErr = await ensureStepLease(stepIndex);
        if (leaseErr) return leaseErr;
        const startOffset = offset;
        const chunk: Record<string, unknown>[] = [];
        let chunkBytes = 0;
        while (offset < frames.length && chunk.length < TRACKING_UPLOAD_CHUNK) {
          const candidate = frames[offset]!;
          const candBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8") + 2;
          if (chunk.length > 0 && chunkBytes + candBytes > TRACKING_UPLOAD_MAX_BYTES) {
            break;
          }
          chunk.push(candidate);
          chunkBytes += candBytes;
          offset += 1;
        }
        const isFirst = startOffset === 0;
        const isLast = offset >= frames.length;
        const res = await this.rpc(session, "replay_tracking", {
          expected_epoch: currentEpoch,
          ...(isFirst && expectedTick !== null ? { expected_tick: expectedTick } : {}),
          action: isFirst ? "load" : "append",
          ...(isFirst ? { segment: replayMeta.trackingStartSeg } : {}),
          frames: chunk,
          ...(isLast && applyStartTick ? { apply_tick: replayMeta.trackingStartTick } : {}),
        }, this.config.deadlines.requestMs);
        if (!res.ok) {
          if (res.error?.code === "UNKNOWN_METHOD") {
            trackingSupported = false;
            return null;
          }
          return stepFail(
            stepIndex,
            res.error?.code ?? "PROTOCOL_ERROR",
            res.error?.message ?? "Uploading replay tracking failed.",
            Boolean(res.error?.retryable),
            res.error?.details,
          );
        }
        if (res.result?.supported === false) {
          trackingSupported = false;
          return null;
        }
        trackingUploaded = true;
        trackingActiveInSim = true;
        if (isLast && res.result?.state && typeof res.result.state === "object" && res.result.state !== null) {
          lastTrackingState = res.result.state;
          this.rememberRuntime(session, res.result, true);
        } else if (res.result) {
          this.rememberRuntime(session, res.result, false);
        }
      }
      return null;
    };

    try {
      if (replayMeta && replayMeta.startStep > 0) {
        if (!session.socket?.connected || session.replay_inputs_cleared) {
          session.replay_tracking_partial = false;
          session.replay_checkpoint = null;
          return stepFail(
            0,
            "REPLAY_INTERRUPTED",
            "Cannot continue replay at start_step > 0 after a bridge disconnect or input clear; restart replay from start_step 0.",
            false,
            {
              start_step: replayMeta.startStep,
              disconnected: !session.socket?.connected,
              inputs_cleared: Boolean(session.replay_inputs_cleared),
            },
          );
        }
        const startLeaseErr = await ensureStepLease(0);
        if (startLeaseErr) return startLeaseErr;
        let liveTickVerified = false;
        if (session.tick !== null && session.tick !== replayMeta.trackingStartTick) {
          return stepFail(
            0,
            "TICK_MISMATCH",
            `Session tick (${session.tick}) does not match expected start_step tick (${replayMeta.trackingStartTick}).`,
            false,
            {
              expected_tick: replayMeta.trackingStartTick,
              actual_tick: session.tick,
              start_step: replayMeta.startStep,
            },
          );
        }
        const cp = session.replay_checkpoint;
        if (
          !cp
          || cp.recording_id !== replayMeta.recordingId
          || cp.recording_hash !== replayMeta.recordingHash
          || cp.next_start_step !== replayMeta.startStep
          || cp.epoch !== currentEpoch
          || cp.tick !== replayMeta.trackingStartTick
          || cp.segment !== replayMeta.trackingStartSeg
        ) {
          return stepFail(
            0,
            "REPLAY_MISMATCH",
            cp
              ? `Continuation (${replayMeta.recordingId} start_step=${replayMeta.startStep}) does not match active replay checkpoint (${cp.recording_id} next_start_step=${cp.next_start_step}).`
              : "No active partial replay checkpoint exists for start_step > 0; restart replay from start_step 0.",
            false,
            {
              requested_recording_id: replayMeta.recordingId,
              requested_start_step: replayMeta.startStep,
              expected_checkpoint: cp ?? null,
            },
          );
        }
        if (replayMeta.slicedTrackingFrames.length > 0) {
          const uploadErr = await uploadReplayTracking(0, replayMeta.trackingStartTick, false);
          if (uploadErr) return uploadErr;
          liveTickVerified = trackingSupported;
        } else if (replayMeta.hasTracking && !replayMeta.trackingDisabledByManualXr) {
          const res = await this.rpc(session, "replay_tracking", {
            expected_epoch: currentEpoch,
            expected_tick: replayMeta.trackingStartTick,
            action: "load",
            segment: replayMeta.trackingStartSeg,
            frames: [],
          }, this.config.deadlines.requestMs);
          if (!res.ok) {
            if (res.error?.code === "UNKNOWN_METHOD") {
              trackingSupported = false;
            } else {
              return stepFail(
                0,
                res.error?.code ?? "PROTOCOL_ERROR",
                res.error?.message ?? "Verifying continuation tracking tick failed.",
                Boolean(res.error?.retryable),
                res.error?.details,
              );
            }
          } else if (res.result?.supported === false) {
            trackingSupported = false;
          } else {
            session.replay_tracking_partial = false;
            continuationMutated = true;
            this.rememberRuntime(session, res.result, false);
            liveTickVerified = true;
          }
        }
        if (!liveTickVerified) {
          if (!session.socket?.connected || session.replay_inputs_cleared) {
            session.replay_tracking_partial = false;
            session.replay_checkpoint = null;
            return stepFail(
              0,
              "REPLAY_INTERRUPTED",
              "Bridge disconnected during replay continuation; restart replay from start_step 0.",
              false,
              { start_step: replayMeta.startStep },
            );
          }
          const snapRes = await this.rpc(session, "snapshot", {
            after_event: eventCursor,
            event_limit: 1,
          }, this.config.deadlines.requestMs);
          if (!session.socket?.connected || session.replay_inputs_cleared) {
            session.replay_tracking_partial = false;
            session.replay_checkpoint = null;
            return stepFail(
              0,
              "REPLAY_INTERRUPTED",
              "Bridge disconnected during replay continuation; restart replay from start_step 0.",
              false,
              { start_step: replayMeta.startStep },
            );
          }
          if (!snapRes.ok) {
            return stepFail(
              0,
              snapRes.error?.code ?? "PROTOCOL_ERROR",
              snapRes.error?.message ?? "Verifying continuation session tick failed.",
              Boolean(snapRes.error?.retryable),
              snapRes.error?.details,
            );
          }
          this.rememberRuntime(session, snapRes.result, true);
          if (session.tick !== replayMeta.trackingStartTick) {
            return stepFail(
              0,
              "TICK_MISMATCH",
              `Session tick (${session.tick}) does not match expected start_step tick (${replayMeta.trackingStartTick}).`,
              false,
              {
                expected_tick: replayMeta.trackingStartTick,
                actual_tick: session.tick,
                start_step: replayMeta.startStep,
              },
            );
          }
        }
        if (!replayMeta.hasTracking || replayMeta.trackingDisabledByManualXr) {
          await this.clearPartialReplayTracking(session);
        }
      }
      for (let i = 0; i < steps.length; i += 1) {
        activeStepIndex = i;
        const step = steps[i]!;
        const leaseErr = await ensureStepLease(i);
        if (leaseErr) return leaseErr;
        if (step.kind === "reset") {
          eventCursor = 0;
          continuationMutated = true;
          const res = await this.rpc(session, "reset", {
            expected_epoch: currentEpoch,
            scenario_id: step.scenario_id,
            seed: step.seed,
          }, this.config.deadlines.requestMs);
          if (!res.ok) return stepFail(i, res.error?.code ?? "PROTOCOL_ERROR", res.error?.message ?? "Reset failed.", Boolean(res.error?.retryable), res.error?.details);
          session.replay_inputs_cleared = false;
          replayResetDone = true;
          this.rememberRuntime(session, res.result, true);
          if (typeof res.result?.epoch === "number") currentEpoch = res.result.epoch;
          recordEvents(res.result);
          let traceState: unknown = res.result?.state ?? res.result;
          if (step.isReplayStart && replayMeta && replayMeta.slicedTrackingFrames.length > 0) {
            const uploadErr = await uploadReplayTracking(i, replayMeta.trackingStartTick, !replayMeta.deferInitialTrackingApply);
            if (uploadErr) return uploadErr;
            if (lastTrackingState) traceState = lastTrackingState;
          }
          pushTrace(i, step.label, traceState);
        } else if (step.kind === "resume") {
          continuationMutated = true;
          const res = await this.rpc(session, "resume", { expected_epoch: currentEpoch }, this.config.deadlines.requestMs);
          if (!res.ok) return stepFail(i, res.error?.code ?? "PROTOCOL_ERROR", res.error?.message ?? "Resume failed.", Boolean(res.error?.retryable), res.error?.details);
          this.rememberRuntime(session, res.result, true);
          recordEvents(res.result);
        } else if (step.kind === "intent") {
          const checked = parseToolInput("godot_intent", {
            session_id: session.session_id,
            lease: String(args.lease),
            expected_epoch: currentEpoch,
            intent_id: step.intent_id,
            values: step.values ?? {},
            ...(step.hold_ticks !== undefined ? { hold_ticks: step.hold_ticks } : {}),
          });
          if (!checked.ok) {
            return stepFail(i, "INVALID_REQUEST", `Step ${i} intent rejected: ${checked.message}`, false);
          }
          continuationMutated = true;
          if (step.flushPreambleBefore && trackingSupported) {
            const flushLeaseErr = await ensureStepLease(i);
            if (flushLeaseErr) return flushLeaseErr;
            const flushRes = await this.rpc(session, "replay_tracking", {
              expected_epoch: currentEpoch,
              expected_tick: replayMeta!.trackingStartTick,
              action: "apply",
              commit_preamble: true,
              apply_tracking: false,
            }, this.config.deadlines.requestMs);
            if (!flushRes.ok) {
              if (flushRes.error?.code === "UNKNOWN_METHOD") {
                trackingSupported = false;
              } else {
                return stepFail(
                  i,
                  flushRes.error?.code ?? "PROTOCOL_ERROR",
                  flushRes.error?.message ?? "Committing preamble switches before turn_mode/pause failed.",
                  Boolean(flushRes.error?.retryable),
                  flushRes.error?.details,
                );
              }
            } else if (flushRes.result?.supported === false) {
              trackingSupported = false;
            } else {
              this.rememberRuntime(session, flushRes.result, Boolean(flushRes.result?.state));
              recordEvents(flushRes.result);
            }
          }
          const res = await this.rpc(session, "enqueue_intent", {
            expected_epoch: currentEpoch,
            intent_id: step.intent_id,
            values: step.values ?? {},
            hold_ticks: step.hold_ticks ?? 0,
          }, this.config.deadlines.requestMs);
          if (!res.ok) return stepFail(i, res.error?.code ?? "PROTOCOL_ERROR", res.error?.message ?? "Intent failed.", Boolean(res.error?.retryable), res.error?.details);
          if (MANUAL_XR_INTENTS.has(String(step.intent_id ?? ""))) {
            trackingActiveInSim = false;
            session.replay_tracking_partial = false;
          }
          if (typeof res.result?.epoch === "number") {
            if (res.result.epoch !== currentEpoch) eventCursor = 0;
            currentEpoch = res.result.epoch;
          }
          const hasState = Boolean(res.result && typeof res.result.state === "object" && res.result.state !== null);
          this.rememberRuntime(session, res.result, hasState);
          recordEvents(res.result);
          if (step.applyReplayTrackingAfter && trackingSupported) {
            const applyLeaseErr = await ensureStepLease(i);
            if (applyLeaseErr) return applyLeaseErr;
            const applyRes = await this.rpc(session, "replay_tracking", {
              expected_epoch: currentEpoch,
              expected_tick: replayMeta!.trackingStartTick,
              action: "apply",
              commit_preamble: true,
            }, this.config.deadlines.requestMs);
            if (!applyRes.ok) {
              if (applyRes.error?.code === "UNKNOWN_METHOD") {
                trackingSupported = false;
              } else {
                return stepFail(
                  i,
                  applyRes.error?.code ?? "PROTOCOL_ERROR",
                  applyRes.error?.message ?? "Applying post-preamble replay tracking failed.",
                  Boolean(applyRes.error?.retryable),
                  applyRes.error?.details,
                );
              }
            } else if (applyRes.result?.supported === false) {
              trackingSupported = false;
            } else {
              this.rememberRuntime(session, applyRes.result, Boolean(applyRes.result?.state));
              recordEvents(applyRes.result);
            }
          }
        } else if (step.kind === "advance") {
          let remaining = Number(step.ticks ?? 0);
          const every = step.sample_every ? Number(step.sample_every) : remaining;
          while (remaining > 0) {
            const innerLeaseErr = await ensureStepLease(i);
            if (innerLeaseErr) return innerLeaseErr;
            continuationMutated = true;
            const chunk = Math.min(remaining, Math.max(1, every));
            const res = await this.rpc(session, "advance", {
              expected_epoch: currentEpoch,
              ticks: chunk,
            }, Math.max(this.config.deadlines.advanceMs, 15_000));
            if (!res.ok) {
              if (res.error?.code === "PAUSED") session.paused = true;
              return stepFail(i, res.error?.code ?? "PROTOCOL_ERROR", res.error?.message ?? "Advance failed.", Boolean(res.error?.retryable), res.error?.details);
            }
            this.rememberRuntime(session, res.result, true);
            recordEvents(res.result);
            pushTrace(i, step.label, res.result?.state ?? res.result);
            remaining -= chunk;
          }
        } else if (step.kind === "sample") {
          const res = await this.rpc(session, "snapshot", {
            after_event: eventCursor,
            event_limit: includeEvents ? this.config.eventPageDefault : 1,
          }, this.config.deadlines.requestMs);
          if (!res.ok) return stepFail(i, res.error?.code ?? "PROTOCOL_ERROR", res.error?.message ?? "Snapshot failed.", Boolean(res.error?.retryable), res.error?.details);
          this.rememberRuntime(session, res.result, true);
          recordEvents(res.result);
          pushTrace(i, step.label, res.result, step.isReplayEnd === true);
        }
        completedSteps += 1;
      }
      if (replayMeta?.partial && trackingActiveInSim && trackingSupported) {
        replayCompletedPartial = true;
      }
      if (replayMeta?.partial && replayMeta.nextStartStep !== null) {
        session.replay_checkpoint = {
          recording_id: replayMeta.recordingId,
          recording_hash: replayMeta.recordingHash,
          next_start_step: replayMeta.nextStartStep,
          epoch: currentEpoch,
          tick: session.tick ?? replayMeta.trackingEndTick,
          segment: replayMeta.trackingEndSeg,
        };
        replaySavedCheckpoint = true;
      } else {
        session.replay_checkpoint = null;
      }
    } catch (err) {
      const converted = asToolError(err);
      const errCode = converted.error?.code ?? "PROCESS_FAILED";
      if (isReplay && TRANSPORT_DISCONNECT_CODES.has(errCode) && session.lifecycle !== "crashed" && (session.pid === null || pidAlive(session.pid))) {
        session.replay_inputs_cleared = true;
        session.replay_tracking_partial = false;
        session.replay_checkpoint = null;
        return stepFail(
          activeStepIndex,
          "REPLAY_INTERRUPTED",
          "Bridge disconnected during replay while the engine remained alive and cleared active inputs; restart replay from start_step 0.",
          false,
          converted.error?.details ?? null,
        );
      }
      return stepFail(
        activeStepIndex,
        errCode,
        converted.error?.message ?? "Sequence step failed.",
        Boolean(converted.error?.retryable),
        converted.error?.details ?? null,
      );
    } finally {
      if (replayCompletedPartial) {
        session.replay_tracking_partial = true;
      } else if (replayMeta && replayMeta.startStep > 0 && !trackingUploaded && !continuationMutated && (session.replay_tracking_partial || session.replay_checkpoint)) {
        // Rejected before mutating the simulation or replacing tracking; keep prior partial replay and checkpoint parked.
      } else {
        if (!replaySavedCheckpoint) {
          session.replay_checkpoint = null;
        }
        const needClear = trackingActiveInSim || Boolean(session.replay_tracking_partial);
        session.replay_tracking_partial = false;
        if (needClear && session.socket?.connected) {
          await this.rpc(session, "replay_tracking", { action: "clear" }, this.config.deadlines.requestMs).catch(() => undefined);
        }
      }
    }
    this.persist(session);
    return succeed({
      completed_steps: completedSteps,
      epoch: currentEpoch,
      tick: session.tick,
      trace_count: trace.length,
      trace_truncated: traceTruncated,
      trace,
      ...(includeEvents ? { events: collectedEvents } : {}),
      ...(includeEvents && (eventsDropped || eventsIncomplete)
        ? { events_incomplete: true, events_dropped: eventsDropped, events_page_truncated: eventsIncomplete }
        : {}),
      ...(replayMeta ? {
        recording_id: replayMeta.recordingId,
        complete: !replayMeta.partial,
        partial: replayMeta.partial,
        start_step: replayMeta.startStep,
        next_start_step: replayMeta.nextStartStep,
        consumed_steps: replayMeta.consumedSteps,
        total_recording_steps: replayMeta.totalRecordingSteps,
        consumed_ticks: replayMeta.consumedTicks,
        total_recording_ticks: replayMeta.totalRecordingTicks,
        started_mid_run: replayMeta.startedMidRun,
        recording_truncated: replayMeta.recordingTruncated,
        has_tracking: replayMeta.hasTracking,
        tracking_frames_replayed: trackingSupported ? replayMeta.trackingFramesReplayed : 0,
        ...(trackingSupported ? {} : { tracking_supported: false }),
        total_tracking_frames: replayMeta.totalTrackingFrames,
        tracking_truncated: replayMeta.trackingTruncated,
      } : {}),
    }, this.partial(session));
  }

  private async capture(args: Record<string, unknown>): Promise<ToolResult> {
    const session = this.requireLive(String(args.session_id));
    if (session.observe_only) {
      if (args.lease !== undefined) {
        return fail("OBSERVE_ONLY", "Observe-only sessions do not accept a mutation lease.", false, null, this.partial(session));
      }
      await this.expireIfNeeded(session);
    } else {
      await this.requireLease(session, String(args.lease ?? ""));
    }
    this.assertEpoch(session, Number(args.expected_epoch));
    this.assertProcessAlive(session);
    if (session.mode === "headless") {
      return fail("UNSUPPORTED_CAPABILITY", "Headless mode cannot capture images.", false, {
        headset_eye: false,
      }, this.partial(session));
    }
    if (!session.controlled && args.expected_tick !== undefined) {
      return fail("UNSUPPORTED_CAPABILITY", "Real-time mode cannot promise capture at an exact tick.", false, null, this.partial(session));
    }
    const response = await this.rpc(session, "capture", {
      expected_epoch: args.expected_epoch,
      targets: args.targets,
      ...(args.expected_tick !== undefined ? { expected_tick: args.expected_tick } : {}),
    }, this.config.deadlines.captureMs);
    if (!response.ok) return this.bridgeFail(session, response);
    const images = Array.isArray(response.result?.images) ? response.result.images as Record<string, unknown>[] : [];
    const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const validated: {
      image: Record<string, unknown>;
      body: Buffer;
      sha256: string;
      pngStats: Record<string, unknown>;
    }[] = [];
    for (const image of images) {
      const total = Number(image.byte_length ?? 0);
      if (total <= 0 || total > this.config.maxArtifactBytes) {
        return fail("CAPTURE_FAILED", "Capture byte length is missing or above 16 MiB.", false, image, this.partial(session));
      }
      const pieces: Buffer[] = [];
      let offset = 0;
      while (offset < total) {
        const length = Math.min(262144, total - offset);
        const chunk = await this.rpc(session, "pull_artifact", { id: image.id, offset, length }, this.config.deadlines.requestMs);
        if (!chunk.ok) return this.bridgeFail(session, chunk);
        pieces.push(Buffer.from(String(chunk.result?.data_b64 ?? ""), "base64"));
        offset += length;
      }
      const body = Buffer.concat(pieces);
      if (body.length !== total) {
        return fail("CAPTURE_FAILED", "Captured byte length does not match the bridge length.", false, { expected: total, actual: body.length }, this.partial(session));
      }
      const sha256 = createHash("sha256").update(body).digest("hex");
      if (sha256 !== image.sha256) {
        return fail("CAPTURE_FAILED", "Captured bytes do not match the bridge digest.", false, { expected: image.sha256, actual: sha256 }, this.partial(session));
      }
      if (body.length < 8 || !body.subarray(0, 8).equals(pngSignature)) {
        return fail("CAPTURE_FAILED", "Captured artifact does not have a valid PNG signature.", false, image, this.partial(session));
      }
      let pngStats: Record<string, unknown> = { png_stats_available: false };
      try {
        const inspection = inspectPng(body);
        if (inspection.width !== Number(image.width) || inspection.height !== Number(image.height)) {
          return fail("CAPTURE_FAILED", "Decoded PNG dimensions do not match bridge capture metadata.", false, {
            expected: { width: image.width, height: image.height },
            actual: { width: inspection.width, height: inspection.height },
          }, this.partial(session));
        }
        pngStats = {
          png_stats_available: true,
          mean_rgb: inspection.meanRgb,
          max_channel: inspection.maxChannel,
          nonblank: isNonblank(inspection),
          is_black: isBlack(inspection),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!/Unsupported PNG format|Interlaced PNG/.test(message)) {
          return fail("CAPTURE_FAILED", `Captured PNG failed integrity decode: ${message}`, false, image, this.partial(session));
        }
      }
      validated.push({ image, body, sha256, pngStats });
    }
    const records = this.artifacts.putMany(validated.map(({ image, body, sha256, pngStats }) => ({
      kind: "capture",
      body,
      mediaType: "image/png",
      extra: {
        target: image.target,
        role: image.role,
        camera_or_target_id: image.camera_or_target_id,
        headset_eye: false,
        width: image.width,
        height: image.height,
        epoch: response.result?.epoch,
        tick: response.result?.tick,
        renderer: response.result?.renderer,
        sha256,
        ...pngStats,
      },
    })));
    const artifacts = records.map((record) => this.artifacts.ref(record));
    const manifests = records.map((record) => ({ artifact_id: record.artifact_id, ...record.extra }));
    this.rememberRuntime(session, response.result, false);
    return succeed({ manifests, renderer: response.result?.renderer, headset_eye: false }, { ...this.partial(session, response.result), artifacts });
  }

  private readArtifact(args: Record<string, unknown>): ToolResult {
    const MAX_INLINE_IMAGE_BYTES = 3_932_160;
    const artifactId = String(args.artifact_id);
    if (!isSafeId(artifactId)) {
      return fail("ARTIFACT_FORBIDDEN", "Artifact id is not owned by this run.", false);
    }
    const record = this.artifacts.get(artifactId);
    if (!record) return fail("ARTIFACT_FORBIDDEN", "Artifact id is not owned by this run.", false);
    if (args.compare_artifact_id !== undefined) {
      const compareId = String(args.compare_artifact_id);
      if (!isSafeId(compareId)) {
        return fail("ARTIFACT_FORBIDDEN", "Comparison artifact id is not owned by this run.", false);
      }
      const compareRecord = this.artifacts.get(compareId);
      if (!compareRecord) return fail("ARTIFACT_FORBIDDEN", "Comparison artifact id is not owned by this run.", false);
      if (record.media_type !== "image/png" || compareRecord.media_type !== "image/png") {
        return fail("INVALID_REQUEST", "PNG comparison requires two image/png artifacts.", false, {
          artifact_media_type: record.media_type,
          compare_media_type: compareRecord.media_type,
        });
      }
      if (record.byte_length > this.config.maxArtifactBytes || compareRecord.byte_length > this.config.maxArtifactBytes) {
        return fail("ARTIFACT_TOO_LARGE", "Artifact exceeds 16 MiB comparison bound.", false);
      }
      try {
        const leftBytes = readContainedFileBounded(
          this.config.runDir,
          this.config.artifactRoot,
          record.file,
          this.config.maxArtifactBytes,
          "Artifact exceeds 16 MiB comparison bound.",
          { artifact_id: record.artifact_id },
          "Run directory",
          "Artifact file",
        );
        const rightBytes = readContainedFileBounded(
          this.config.runDir,
          this.config.artifactRoot,
          compareRecord.file,
          this.config.maxArtifactBytes,
          "Artifact exceeds 16 MiB comparison bound.",
          { artifact_id: compareRecord.artifact_id },
          "Run directory",
          "Comparison artifact file",
        );
        const diff = comparePngs(leftBytes, rightBytes, Number(args.channel_threshold ?? 24));
        return succeed({
          artifact_id: record.artifact_id,
          compare_artifact_id: compareRecord.artifact_id,
          ...diff,
        }, { artifacts: [this.artifacts.ref(record), this.artifacts.ref(compareRecord)] });
      } catch (err) {
        if (err instanceof CodedError) throw err;
        return fail("INVALID_REQUEST", `Failed to decode PNG artifacts for comparison: ${err instanceof Error ? err.message : String(err)}`, false);
      }
    }
    if (args.as_image === true) {
      if (record.media_type !== "image/png") {
        return fail("UNSUPPORTED_CAPABILITY", "Inline image inspection requires an image/png artifact.", false, {
          media_type: record.media_type,
        });
      }
      if (record.byte_length > MAX_INLINE_IMAGE_BYTES) {
        return fail("ARTIFACT_TOO_LARGE", "PNG artifact exceeds the 3.75 MiB inline image cap.", false, {
          byte_length: record.byte_length,
          max_inline_bytes: MAX_INLINE_IMAGE_BYTES,
        });
      }
      const bytes = readContainedFileBounded(
        this.config.runDir,
        this.config.artifactRoot,
        record.file,
        MAX_INLINE_IMAGE_BYTES,
        "PNG artifact exceeds the 3.75 MiB inline image cap.",
        { max_inline_bytes: MAX_INLINE_IMAGE_BYTES },
        "Run directory",
        "Artifact file",
      );
      const result = succeed({
        artifact_id: record.artifact_id,
        sha256: record.sha256,
        byte_length: record.byte_length,
        media_type: record.media_type,
        kind: record.kind,
        inline_image: true,
        ...record.extra,
      }, { artifacts: [this.artifacts.ref(record)] });
      attachMcpImage(result, bytes.toString("base64"), "image/png");
      return result;
    }
    if (args.length === undefined) {
      return succeed({
        artifact_id: record.artifact_id,
        sha256: record.sha256,
        byte_length: record.byte_length,
        media_type: record.media_type,
        kind: record.kind,
        ...record.extra,
      }, { artifacts: [this.artifacts.ref(record)] });
    }
    try {
      const bytes = this.artifacts.read(artifactId, Number(args.offset ?? 0), Number(args.length));
      return succeed({
        artifact_id: record.artifact_id,
        sha256: record.sha256,
        byte_length: record.byte_length,
        media_type: record.media_type,
        offset: Number(args.offset ?? 0),
        length: bytes.length,
        data_b64: bytes.toString("base64"),
      }, { artifacts: [this.artifacts.ref(record)] });
    } catch (err) {
      return asToolError(err);
    }
  }

  private async waitUntilReady(session: LiveSession, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let last = "bridge has not accepted the handshake";
    while (Date.now() < deadline) {
      const log = this.refreshLogTail(session);
      if (log.includes("PORT_IN_USE")) {
        throw new CodedError("PORT_IN_USE", "The bridge port is already in use.", false, { port: session.port, log_tail: log, process_started: true });
      }
      if (session.lifecycle === "crashed" || (session.pid !== null && !pidAlive(session.pid))) {
        const exitLog = this.refreshLogTail(session);
        if (exitLog.includes("PORT_IN_USE") || session.exit_code === 4) {
          throw new CodedError("PORT_IN_USE", "The bridge port is already in use.", false, { port: session.port, log_tail: exitLog, process_started: true });
        }
        throw new CodedError("PROCESS_FAILED", "The engine exited before the bridge became ready.", false, {
          exit_code: session.exit_code,
          log_tail: exitLog,
          process_started: true,
        });
      }
      if (!log.includes("AGENT_BRIDGE LISTENING")) {
        last = "waiting for the bridge to bind its loopback port";
        await sleep(50);
        continue;
      }
      try {
        await this.ensureSocket(session, 1000);
        const ping = await this.rpc(session, "ping", {}, 1000);
        if (ping.ok && ping.result?.sim_ready === true && Number(ping.result.pid) === session.pid) {
          session.lifecycle = "ready";
          session.renderer = String(ping.result.renderer ?? "");
          session.epoch = numberOrNull(ping.result.epoch);
          session.tick = numberOrNull(ping.result.tick);
          session.paused = ping.result.paused === true;
          session.snapshot_stale = false;
          session.last_heartbeat = new Date().toISOString();
          this.persist(session);
          return;
        }
        last = "handshake succeeded and the simulation is not ready yet";
      } catch (err) {
        last = err instanceof Error ? err.message : String(err);
      }
      await sleep(100);
    }
    throw new CodedError("TIMEOUT", `Timed out waiting for an authenticated bridge handshake. ${last}`, false, {
      log_tail: this.refreshLogTail(session),
      process_started: true,
    });
  }

  private async ensureSocket(session: LiveSession, timeoutMs: number): Promise<void> {
    if (session.socket?.connected) return;
    if (session.port === null) throw new CodedError("NOT_READY", "Session has no bridge port.", false);
    const token = this.tokens.get(session.session_id) ?? this.readToken(session.session_id);
    if (!token) throw new CodedError("NOT_READY", "Session token is not available to this host.", false);
    this.tokens.set(session.session_id, token);
    const socket = new BridgeSocket(this.config.maxFrameBytes, {
      protocol: this.config.bridgeProtocol,
      sessionId: session.session_id,
      instanceId: session.instance_id ?? undefined,
    });
    await socket.open(session.port, timeoutMs);
    session.socket = socket;
    const helloId = newId("h");
    const hello = await socket.call(helloId, {
      v: 1,
      id: helloId,
      session_id: session.session_id,
      instance_id: session.instance_id ?? "",
      method: "handshake",
      params: {
        token,
        project_id: session.project_id,
        protocol: this.config.bridgeProtocol,
        instance_id: session.instance_id ?? "",
        source_digest: session.source_digest,
      },
    }, timeoutMs);
    if (!hello.ok) {
      socket.close();
      session.socket = null;
      throw new CodedError(hello.error?.code ?? "HANDSHAKE_REJECTED", hello.error?.message ?? "Handshake rejected.", false, hello.error?.details ?? null);
    }
    const instanceId = String(hello.result?.instance_id ?? "");
    if (session.instance_id && instanceId !== session.instance_id) {
      socket.close();
      session.socket = null;
      throw new CodedError("HANDSHAKE_REJECTED", "Instance identity does not match the session.", false);
    }
    const bridgePid = Number(hello.result?.pid ?? 0);
    if (session.pid && bridgePid !== session.pid && parentPid(bridgePid) !== session.pid) {
      socket.close();
      session.socket = null;
      throw new CodedError("HANDSHAKE_REJECTED", "The connected process is not the engine this host launched.", false, { bridge_pid: bridgePid, launched_pid: session.pid });
    }
    if (session.process_start && bridgePid > 0) {
      const start = processStartIdentity(bridgePid);
      if (!start || start !== session.process_start) {
        socket.close();
        session.socket = null;
        throw new CodedError("HANDSHAKE_REJECTED", "Process start identity does not match the launched engine.", false, {
          bridge_pid: bridgePid,
          expected_process_start: session.process_start,
        });
      }
    }
    if (bridgePid > 0) {
      this.spawned.add(bridgePid);
      session.pid = bridgePid;
      if (!session.process_start) session.process_start = processStartIdentity(bridgePid);
    }
    session.instance_id = instanceId;
    socket.setIdentity({ instanceId });
    if (typeof hello.result?.epoch === "number") session.epoch = hello.result.epoch;
    if (typeof hello.result?.tick === "number") session.tick = hello.result.tick;
    const wasPaused = session.paused;
    const runtimePaused = hello.result?.paused === true;
    session.paused = runtimePaused;
    if (runtimePaused && !session.observe_only) {
      const leaseLive = Boolean(session.lease && Date.now() < session.lease.expires_at);
      if (leaseLive && !wasPaused) {
        const resumeId = newId("h");
        const resumed = await socket.call(resumeId, {
          v: 1,
          id: resumeId,
          session_id: session.session_id,
          instance_id: instanceId,
          method: "resume",
          params: {},
        }, timeoutMs);
        session.paused = !resumed.ok || resumed.result?.paused === true;
      } else if (!leaseLive) {
        session.lease = null;
        session.paused = true;
      }
    }
    session.authenticated_this_process = true;
    session.replay_inputs_cleared = true;
    session.replay_tracking_partial = false;
    session.replay_checkpoint = null;
    session.snapshot_stale = false;
    session.renderer = String(hello.result?.renderer ?? session.renderer ?? "");
    session.last_heartbeat = new Date().toISOString();
  }

  /**
   * Send a mutating RPC with the lease validated immediately before dispatch.
   *
   * `rpc` may reconnect first, and a reconnect can expire the lease. Checking the
   * lease only before `rpc` therefore let a mutation reach the bridge after its
   * lease had gone away. The second check closes that window.
   */
  private async mutatingRpc(
    session: LiveSession,
    lease: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<BridgeEnvelope> {
    await this.ensureSocket(session, timeoutMs);
    await this.requireLease(session, lease);
    return this.rpc(session, method, params, timeoutMs);
  }

  private async rpc(session: LiveSession, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<BridgeEnvelope> {
    try {
      await this.ensureSocket(session, timeoutMs);
      const id = newId("r");
      session.pending_request_ids.push(id);
      try {
        const response = await session.socket!.call(id, {
          v: 1,
          id,
          session_id: session.session_id,
          instance_id: session.instance_id ?? "",
          method,
          params,
        }, timeoutMs);
        session.last_heartbeat = new Date().toISOString();
        return response;
      } finally {
        session.pending_request_ids = session.pending_request_ids.filter((item) => item !== id);
      }
    } catch (err) {
      session.snapshot_stale = true;
      session.authenticated_this_process = false;
      session.socket = null;
      session.replay_inputs_cleared = true;
      session.replay_tracking_partial = false;
      session.replay_checkpoint = null;
      if (session.pid !== null && !pidAlive(session.pid) && session.lifecycle === "ready") {
        session.lifecycle = "crashed";
        this.deleteToken(session.session_id);
      }
      this.refreshLogTail(session);
      this.persist(session);
      if (err instanceof CodedError) throw err;
      const code = (err as { code?: string }).code ?? "PROCESS_FAILED";
      throw new CodedError(code === "DISCONNECTED" ? "PROCESS_CRASHED" : code, err instanceof Error ? err.message : String(err), false, {
        pending_request_ids: session.pending_request_ids,
        exit_code: session.exit_code,
        log_tail: session.log_tail,
        outcome: "unknown_until_reconciled",
      });
    }
  }

  private async stopSession(session: LiveSession, force: boolean): Promise<ToolResult> {
    if (!force && !session.observe_only && !session.lease) return fail("LEASE_REQUIRED", "Stop requires the mutation lease.", false, null, this.partial(session));
    const aliveNow = session.pid !== null && pidAlive(session.pid);
    if (!force && session.observe_only && session.allow_shutdown === false) {
      return fail("SHUTDOWN_DISABLED", "This observe-only session was started with allow_shutdown: false. Close the game window manually.", false, {
        pid: session.pid,
        pid_alive: aliveNow,
      }, this.partial(session));
    }
    const needsAuthRecovery = !this.mayTerminate(session) && !session.authenticated_this_process;
    const needsObserveReconnect = session.observe_only && !session.socket?.connected;
    if (
      aliveNow &&
      (needsAuthRecovery || needsObserveReconnect) &&
      this.sessionOwners.has(session.session_id) &&
      session.port !== null &&
      session.instance_id !== null
    ) {
      await this.ensureSocket(session, Math.min(1000, this.config.deadlines.requestMs)).catch(() => undefined);
    }
    if (aliveNow && !this.mayTerminate(session)) {
      return fail("PROCESS_FAILED", "Refusing to kill a process this host does not own.", false, {
        pid: session.pid,
        pid_alive: true,
      }, this.partial(session));
    }
    this.clearLeaseTimer(session);
    session.lifecycle = "stopping";
    let shutdownRefused: string | null = null;
    if (this.mayTerminate(session) && session.authenticated_this_process && session.socket?.connected) {
      try {
        const shutdownRes = await this.rpc(session, "shutdown", {}, Math.min(1000, session.stop_deadline_ms));
        if (!force && !shutdownRes.ok && (shutdownRes.error?.code === "SHUTDOWN_DISABLED" || (session.observe_only && shutdownRes.error?.code === "OBSERVE_ONLY"))) {
          shutdownRefused = shutdownRes.error.message ?? "Shutdown is disabled for this session.";
        }
      } catch {
        // The process may already be gone, or it is ignoring shutdown.
      }
    }
    if (shutdownRefused !== null) {
      session.allow_shutdown = false;
      session.lifecycle = "ready";
      try {
        this.persist(session);
      } catch {
        // Never escalate to killProcessTree after a confirmed shutdown refusal even if persisting state fails.
      }
      return fail("SHUTDOWN_DISABLED", shutdownRefused, false, {
        pid: session.pid,
        pid_alive: session.pid !== null && pidAlive(session.pid),
      }, this.partial(session));
    }
    const deadline = Date.now() + session.stop_deadline_ms;
    while (session.pid !== null && pidAlive(session.pid) && Date.now() < deadline) await sleep(50);
    if (session.pid !== null && pidAlive(session.pid)) {
      if (!this.mayTerminate(session)) {
        this.persist(session);
        return fail("PROCESS_FAILED", "Refusing to kill a process this host does not own.", false, {
          pid: session.pid,
          pid_alive: true,
        }, this.partial(session));
      }
      killProcessTree(session.pid);
      session.escalated = true;
      const killDeadline = Date.now() + 2000;
      while (pidAlive(session.pid) && Date.now() < killDeadline) await sleep(50);
    }
    session.socket?.close();
    session.socket = null;
    session.replay_tracking_partial = false;
    session.replay_checkpoint = null;
    const stillAlive = session.pid !== null && pidAlive(session.pid);
    this.refreshLogTail(session);
    if (stillAlive) {
      this.persist(session);
      return fail("PROCESS_FAILED", "Stop left the owned process alive.", false, {
        pid: session.pid,
        pid_alive: true,
        escalated: session.escalated,
      }, this.partial(session));
    }
    session.lifecycle = "stopped";
    this.deleteToken(session.session_id);
    this.persist(session);
    await this.releaseSessionOwner(session.session_id);
    return succeed({
      lifecycle: session.lifecycle,
      exit_code: session.exit_code,
      escalated: session.escalated,
      pid: session.pid,
      pid_alive: false,
    }, this.partial(session));
  }

  private mayTerminate(session: LiveSession): boolean {
    if (session.pid === null) return false;
    return mayTerminateProcess({
      pid: session.pid,
      expectedStart: session.process_start,
      launchedByThisHost: this.spawned.has(session.pid),
      authenticatedRecovery: this.sessionOwners.has(session.session_id) && session.authenticated_this_process,
    });
  }

  private shouldStopOnClose(session: LiveSession): boolean {
    if (session.pid === null) return false;
    if (session.observe_only && session.allow_shutdown === false) return false;
    if (session.abandoned && !session.authenticated_this_process) return false;
    if (this.spawned.has(session.pid) && !session.abandoned) return true;
    return this.sessionOwners.has(session.session_id) && session.authenticated_this_process;
  }

  private async holdSession(sessionId: string, trustMemory = false): Promise<void> {
    this.assertSafeId(sessionId, "session_id");
    if (this.sessionOwners.has(sessionId)) return;
    const held = await acquireLock(this.sessionLockPath(sessionId), { other: "busy", waitMs: 15_000 }, { hostId: this.hostId });
    this.sessionOwners.set(sessionId, held.release);
    if (!trustMemory) {
      try {
        this.reloadForeignSession(sessionId);
      } catch (err) {
        await this.releaseSessionOwner(sessionId);
        throw err;
      }
      if (!this.sessions.has(sessionId)) {
        await this.releaseSessionOwner(sessionId);
        throw new CodedError("NOT_FOUND", "Session was not found.", false);
      }
    }
  }

  private async releaseSessionOwner(sessionId: string): Promise<void> {
    const release = this.sessionOwners.get(sessionId);
    if (!release) return;
    this.sessionOwners.delete(sessionId);
    await release();
  }

  private reloadForeignSession(sessionId: string): void {
    const existing = this.sessions.get(sessionId);
    if (existing && (existing.child || (existing.pid !== null && this.spawned.has(existing.pid)))) return;
    const sessionsDir = path.join(this.config.artifactRoot, "state", "sessions");
    let fresh: SessionRecord | null = null;
    try {
      const buf = readContainedFileBounded(
        sessionsDir,
        this.config.artifactRoot,
        this.sessionRecordPath(sessionId),
        MAX_RECORDING_BYTES,
        "Session record exceeds 8 MiB limit.",
        { session_id: sessionId },
        "Sessions state directory",
        "Session record",
      );
      fresh = JSON.parse(buf.toString("utf8")) as SessionRecord | null;
    } catch (err) {
      if (err instanceof CodedError && (err.code === "ARTIFACT_FORBIDDEN" || err.code === "ARTIFACT_TOO_LARGE")) {
        throw err;
      }
      fresh = null;
    }
    if (!fresh || fresh.session_id !== sessionId) return;
    const canonicalProject = this.allowedProjectPath(fresh.project_path) ?? fresh.project_path;
    if (!existing) {
      const adopted: LiveSession = {
        ...fresh,
        project_path: canonicalProject,
        lease: normalizeLease(fresh.lease),
        authenticated_this_process: false,
        snapshot_stale: true,
        socket: null,
        child: null,
        leaseTimer: null,
        abandoned: false,
        process_start: fresh.process_start ?? null,
        inputs_need_clear: Boolean(fresh.inputs_need_clear),
        observe_only: Boolean(fresh.observe_only),
        allow_shutdown: fresh.allow_shutdown !== false,
        expired_lease_token: null,
        expired_lease_token_hash: fresh.expired_lease_token_hash ?? (fresh.expired_lease_token ? hashSecret(fresh.expired_lease_token) : null),
        replay_tracking_partial: false,
        replay_inputs_cleared: true,
        replay_checkpoint: null,
      };
      const token = this.readToken(sessionId);
      if (token) this.tokens.set(sessionId, token);
      this.sessions.set(sessionId, adopted);
      return;
    }
    existing.lease = normalizeLease(fresh.lease);
    existing.paused = Boolean(fresh.paused);
    existing.lifecycle = fresh.lifecycle;
    existing.epoch = fresh.epoch;
    existing.tick = fresh.tick;
    existing.pid = fresh.pid;
    existing.process_start = fresh.process_start ?? null;
    existing.inputs_need_clear = Boolean(fresh.inputs_need_clear);
    existing.observe_only = Boolean(fresh.observe_only);
    existing.allow_shutdown = fresh.allow_shutdown !== false;
    existing.expired_lease_token = null;
    existing.expired_lease_token_hash = fresh.expired_lease_token_hash ?? (fresh.expired_lease_token ? hashSecret(fresh.expired_lease_token) : null);
    existing.instance_id = fresh.instance_id;
    existing.port = fresh.port;
    existing.exit_code = fresh.exit_code;
    existing.log_tail = fresh.log_tail;
    existing.log_path = fresh.log_path;
    existing.snapshot_stale = true;
    existing.authenticated_this_process = false;
    existing.source_digest = fresh.source_digest;
    existing.engine_version = fresh.engine_version;
    existing.launched_by_run_id = fresh.launched_by_run_id;
    existing.ignore_stop = fresh.ignore_stop;
    existing.stop_deadline_ms = fresh.stop_deadline_ms;
    existing.controlled = fresh.controlled;
    existing.mode = fresh.mode;
    existing.project_path = canonicalProject;
    existing.project_id = fresh.project_id;
    existing.socket?.close();
    existing.socket = null;
    existing.replay_tracking_partial = false;
    existing.replay_inputs_cleared = true;
    existing.replay_checkpoint = null;
    const token = this.readToken(sessionId);
    if (token) this.tokens.set(sessionId, token);
  }

  private async requireLease(session: LiveSession, lease: string): Promise<void> {
    await this.expireIfNeeded(session);
    const matchesCurrent = Boolean(session.lease && secretMatches(lease, session.lease.token_hash));
    if (secretMatches(lease, session.expired_lease_token_hash) && !matchesCurrent) {
      throw new CodedError("LEASE_EXPIRED", "The mutation lease expired. Held input was cleared and the scenario is paused.", true);
    }
    if (!matchesCurrent) {
      throw new CodedError("LEASE_REQUIRED", "The mutation lease is missing or does not match.", false);
    }
  }

  private async expireIfNeeded(session: LiveSession): Promise<void> {
    if (session.observe_only) return;
    if (session.lease && Date.now() >= session.lease.expires_at) await this.expireLease(session);
  }

  private async expireLease(session: LiveSession): Promise<void> {
    this.clearLeaseTimer(session);
    if (session.lease) {
      session.expired_lease_token = null;
      session.expired_lease_token_hash = session.lease.token_hash;
    }
    session.lease = null;
    session.paused = true;
    session.replay_tracking_partial = false;
    session.replay_inputs_cleared = true;
    session.replay_checkpoint = null;
    session.inputs_need_clear = true;
    this.persist(session);
    await this.flushClearedInputs(session);
  }

  private async flushClearedInputs(session: LiveSession): Promise<void> {
    if (session.observe_only || !session.inputs_need_clear) return;
    const dead = session.pid !== null && !pidAlive(session.pid);
    if (dead && (session.lifecycle === "ready" || session.lifecycle === "starting")) {
      session.lifecycle = "crashed";
      session.snapshot_stale = true;
      session.authenticated_this_process = false;
      this.deleteToken(session.session_id);
    }
    if (dead || session.lifecycle === "stopped" || session.lifecycle === "failed" || session.lifecycle === "crashed") {
      session.inputs_need_clear = false;
      this.persist(session);
      return;
    }
    const cleared = await this.rpc(session, "clear_inputs", {}, this.config.deadlines.requestMs);
    if (!cleared.ok) {
      throw new CodedError(cleared.error?.code ?? "PROTOCOL_ERROR", cleared.error?.message ?? "Could not clear held input.", true, cleared.error?.details ?? null);
    }
    session.replay_tracking_partial = false;
    session.replay_inputs_cleared = true;
    session.replay_checkpoint = null;
    session.inputs_need_clear = false;
    session.paused = true;
    this.persist(session);
  }

  private armLeaseTimer(session: LiveSession): void {
    this.clearLeaseTimer(session);
    if (!session.lease) return;
    const delay = Math.max(1, session.lease.expires_at - Date.now() + 5);
    const timer = setTimeout(() => {
      void this.onLeaseTimer(session.session_id);
    }, delay);
    timer.unref();
    session.leaseTimer = timer;
  }

  private clearLeaseTimer(session: LiveSession): void {
    if (!session.leaseTimer) return;
    clearTimeout(session.leaseTimer);
    session.leaseTimer = null;
  }

  private async onLeaseTimer(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session?.lease) return;
    if (Date.now() < session.lease.expires_at) {
      this.armLeaseTimer(session);
      return;
    }
    try {
      await this.serializeSession(sessionId, async () => {
        await this.holdSession(sessionId);
        if (!session.lease) return;
        if (Date.now() < session.lease.expires_at) {
          this.armLeaseTimer(session);
          return;
        }
        await this.expireLease(session);
      });
    } catch {
      // Another host owns the session now. Do not clear its runtime.
    }
  }

  private assertLeaseFree(session: LiveSession): void {
    if (session.lease && Date.now() < session.lease.expires_at) {
      throw new CodedError("LEASE_BUSY", "This session already has a mutation lease.", true, { owner: session.lease.owner });
    }
  }

  private assertEpoch(session: LiveSession, expected: number): void {
    if (session.epoch !== null && session.epoch !== expected) {
      throw new CodedError("EPOCH_MISMATCH", "expected_epoch does not match the session epoch.", false, { epoch: session.epoch, expected_epoch: expected });
    }
  }

  private assertProcessAlive(session: LiveSession): void {
    if (session.pid !== null && !pidAlive(session.pid)) {
      session.lifecycle = "crashed";
      session.snapshot_stale = true;
      this.deleteToken(session.session_id);
      session.replay_tracking_partial = false;
      session.replay_checkpoint = null;
      this.persist(session);
      throw new CodedError("STALE_SESSION", "The engine process is gone. The last snapshot cannot satisfy a fresh state request.", false, {
        exit_code: session.exit_code,
        log_tail: session.log_tail,
        stale_snapshot: session.last_snapshot,
      });
    }
  }

  private grantLease(session: LiveSession, owner: string): { token: string; owner: string; expires_at: number } {
    this.clearLeaseTimer(session);
    const token = randomBytes(24).toString("hex");
    const expires_at = Date.now() + this.leaseTtlMs;
    session.lease = { token_hash: hashSecret(token), owner, expires_at };
    session.expired_lease_token = null;
    session.expired_lease_token_hash = null;
    session.paused = false;
    session.inputs_need_clear = false;
    this.armLeaseTimer(session);
    return { token, owner, expires_at };
  }

  private projectSections(rawSectionsValue: unknown, requestedSections?: string[]): {
    sections: Record<string, unknown>;
    sections_available: string[];
    sections_absent?: string[];
  } {
    const rawSections = rawSectionsValue && typeof rawSectionsValue === "object" && !Array.isArray(rawSectionsValue)
      ? rawSectionsValue as Record<string, unknown>
      : {};
    const sections_available = Object.keys(rawSections).sort();
    if (!requestedSections) {
      return { sections: { ...rawSections }, sections_available };
    }
    const sections: Record<string, unknown> = {};
    const sections_absent: string[] = [];
    for (const key of requestedSections) {
      if (Object.prototype.hasOwnProperty.call(rawSections, key)) {
        sections[key] = rawSections[key];
      } else {
        sections_absent.push(key);
      }
    }
    return { sections, sections_available, sections_absent };
  }

  private decorateState(session: LiveSession, result: Record<string, unknown>, requestedSections?: string[]): Record<string, unknown> {
    const current = this.digestNow(session);
    const stale = current.unknown || current.digest !== session.source_digest;
    this.rememberRuntime(session, result, true);
    const projected = this.projectSections(result.sections, requestedSections);
    return {
      ...result,
      ...projected,
      source_digest: session.source_digest,
      current_source_digest: current.digest,
      source_digest_unknown: current.unknown,
      source_stale: stale,
      hot_reload_claimed: false,
      snapshot_stale: false,
    };
  }

  private rememberRuntime(session: LiveSession, result: Record<string, unknown> | null, updateSnapshot = true): void {
    if (!result) return;
    const state = (result.state ?? result) as Record<string, unknown>;
    if (typeof state.epoch === "number") session.epoch = state.epoch;
    if (typeof result.epoch === "number") session.epoch = result.epoch;
    if (typeof state.tick === "number") session.tick = state.tick;
    if (typeof result.tick === "number") session.tick = result.tick;
    if (typeof result.committed_tick === "number") session.tick = result.committed_tick;
    if (typeof state.paused === "boolean") session.paused = state.paused;
    if (typeof result.paused === "boolean") session.paused = result.paused;
    if (updateSnapshot && state.sections && typeof state.sections === "object" && !Array.isArray(state.sections)) {
      session.last_snapshot = state;
      session.snapshot_stale = false;
    }
    this.persist(session);
  }

  private onExit(session: LiveSession, code: number | null): void {
    session.exit_code = code;
    if (session.lifecycle === "stopping") session.lifecycle = "stopped";
    else if (session.lifecycle === "starting" || session.lifecycle === "ready") {
      session.lifecycle = "crashed";
      session.snapshot_stale = true;
      session.authenticated_this_process = false;
      if (session.pid === null || !pidAlive(session.pid)) {
        this.deleteToken(session.session_id);
      }
    }
    this.refreshLogTail(session);
    this.persist(session);
  }

  private launchArgs(session: LiveSession, scene: RegisteredScene, options: StartOptions): string[] {
    const args = ["--path", session.project_path, "--log-file", session.log_path];
    if (session.mode === "observe_vr") {
      args.push("--xr-mode", "on", "--rendering-method", "mobile", "--rendering-driver", "vulkan");
    } else if (session.mode === "headless") {
      args.push("--headless");
    } else {
      args.push("--resolution", `${scene.width}x${scene.height}`, "--audio-driver", "Dummy", "--xr-mode", "off", "--disable-vsync", "--rendering-method", "gl_compatibility", "--rendering-driver", "opengl3");
    }
    if (options.disableCrashHandler) args.push("--disable-crash-handler");
    args.push("--scene", scene.resPath, "--");
    if (session.mode === "observe_vr") args.push("--vr");
    args.push(
      `--mcp-port=${session.port}`,
      `--mcp-session=${session.session_id}`,
      `--mcp-project=${session.project_id}`,
      `--mcp-digest=${session.source_digest}`,
      `--mcp-scene-id=${session.scene_id}`,
      `--mcp-controlled=${session.controlled ? "1" : "0"}`,
      `--mcp-headless=${session.mode === "headless" ? "1" : "0"}`,
      `--mcp-debug-faults=${options.debugFaults ? "1" : "0"}`,
      `--mcp-ignore-stop=${options.ignoreStop ? "1" : "0"}`,
      `--mcp-observe-only=${session.observe_only ? "1" : "0"}`,
      `--mcp-allow-shutdown=${options.allowShutdown === false ? "0" : "1"}`,
      `--mcp-listen-delay-ms=${options.listenDelayMs ?? 0}`,
      `--mcp-event-ring=${options.eventRing ?? this.config.eventRing}`,
    );
    if (session.observe_only) {
      const recDir = path.join(this.config.artifactRoot, "recordings");
      if (fs.existsSync(recDir) && fs.lstatSync(recDir).isSymbolicLink()) {
        throw new CodedError("ARTIFACT_FORBIDDEN", "Recordings directory is a symlink.", false);
      }
      fs.mkdirSync(recDir, { recursive: true });
      const canonicalRecDir = assertContainedDir(recDir, this.config.artifactRoot, "Recordings directory")!;
      const recPath = path.join(canonicalRecDir, `${session.session_id}.json`);
      args.push("--record-input", `--record-id=${session.session_id}`, `--record-out=${recPath}`);
    }
    return args;
  }

  private blankSession(sessionId: string, project: { project_id: string; path: string }, validation: ValidationRecord, options: StartOptions, port: number): LiveSession {
    return {
      session_id: sessionId,
      project_id: project.project_id,
      project_path: project.path,
      validation_id: validation.validation_id,
      source_digest: validation.digest,
      scene_id: options.scene_id,
      mode: options.mode,
      controlled: options.controlled,
      lifecycle: "starting",
      pid: null,
      instance_id: null,
      port,
      engine_version: validation.engine_version,
      renderer: null,
      bridge_protocol: this.config.bridgeProtocol,
      epoch: null,
      tick: null,
      launched_by_run_id: this.config.runId,
      created_at: new Date().toISOString(),
      last_heartbeat: null,
      pending_request_ids: [],
      exit_code: null,
      log_tail: "",
      log_path: "",
      lease: null,
      paused: false,
      snapshot_stale: true,
      last_snapshot: null,
      debug_faults: Boolean(options.debugFaults),
      ignore_stop: Boolean(options.ignoreStop),
      stop_deadline_ms: options.stopDeadlineMs ?? this.config.deadlines.stopMs,
      escalated: false,
      launched_by_tool: true,
      abandoned: false,
      process_start: null,
      inputs_need_clear: false,
      observe_only: options.mode === "observe_vr" || options.observeOnly === true,
      allow_shutdown: options.allowShutdown !== false,
      expired_lease_token: null,
      authenticated_this_process: false,
      socket: null,
      child: null,
      leaseTimer: null,
    };
  }

  private baseStatusFields(
    session: LiveSession,
    digestCache?: Map<string, { digest: string | null; unknown: boolean }>,
  ): Record<string, unknown> {
    const current = this.digestNow(session, digestCache);
    const allowedPath = this.allowedProjectPath(session.project_path);
    const caps = allowedPath ? projectCapabilities(allowedPath) : null;
    const rawSnap = session.last_snapshot as { sections?: Record<string, unknown> } | null;
    const snapSections = rawSnap?.sections;
    const sectionsAvailable = snapSections && typeof snapSections === "object" && !Array.isArray(snapSections)
      ? Object.keys(snapSections).sort()
      : [];
    return {
      session_id: session.session_id,
      project_id: session.project_id,
      scene_id: session.scene_id,
      lifecycle: session.lifecycle,
      pid: session.pid,
      pid_alive: session.pid !== null && pidAlive(session.pid),
      instance_id: session.instance_id,
      mode: session.mode,
      controlled: session.controlled,
      renderer: session.renderer,
      bridge_protocol: session.bridge_protocol,
      engine_version: session.engine_version,
      epoch: session.epoch,
      tick: session.tick,
      created_at: session.created_at,
      source_digest: session.source_digest,
      current_source_digest: current.digest,
      source_digest_unknown: current.unknown,
      source_stale: current.unknown || current.digest !== session.source_digest,
      hot_reload_claimed: false,
      authenticated_this_process: session.authenticated_this_process,
      fresh_state_available: session.authenticated_this_process && session.lifecycle === "ready" && !session.snapshot_stale,
      snapshot_stale: session.snapshot_stale || !session.authenticated_this_process,
      lease_held: Boolean(session.lease && Date.now() < session.lease.expires_at),
      lease_owner: session.lease?.owner ?? null,
      lease_expires_at: session.lease?.expires_at ?? null,
      paused: session.paused,
      exit_code: session.exit_code,
      pending_request_ids: session.pending_request_ids,
      escalated: session.escalated,
      port: session.port,
      capabilities: {
        registered_scenarios: caps?.registered_scenarios ?? [],
        registered_capture_targets: caps?.registered_capture_targets ?? [],
        registered_intents: caps?.registered_intents ?? [],
        registered_test_suites: caps?.registered_test_suites ?? [],
        supports_observe_vr: caps?.supports_observe_vr ?? false,
        observe_only: Boolean(session.observe_only),
        allow_shutdown: session.allow_shutdown !== false,
        sections_available: sectionsAvailable,
      },
    };
  }

  private listSummary(
    session: LiveSession,
    digestCache: Map<string, { digest: string | null; unknown: boolean }>,
  ): Record<string, unknown> {
    return this.baseStatusFields(session, digestCache);
  }

  private publicStatus(session: LiveSession): Record<string, unknown> {
    return {
      ...this.baseStatusFields(session),
      stale_snapshot: session.last_snapshot ? { stale: true, snapshot: session.last_snapshot } : null,
      log_tail: session.log_tail,
    };
  }

  private listRecordings(): ToolResult {
    const recDir = path.join(this.config.artifactRoot, "recordings");
    if (!fs.existsSync(recDir)) {
      return succeed({ recordings: [], count: 0 });
    }
    const canonicalDir = assertContainedDir(recDir, this.config.artifactRoot, "Recordings directory")!;
    const byStem = new Map<string, { stem: string; name: string; realFile: string; mtimeMs: number; size: number; exactLower: boolean }>();
    for (const entry of fs.readdirSync(canonicalDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.toLowerCase().endsWith(".json")) continue;
      const stem = entry.name.slice(0, -5);
      if (!isSafeId(stem)) continue;
      const full = path.join(canonicalDir, entry.name);
      let realFile: string;
      let stat: fs.Stats;
      try {
        realFile = assertContainedPath(canonicalDir, full, "Recording file");
        stat = fs.lstatSync(realFile);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      const exactLower = entry.name.endsWith(".json");
      const key = stem.toLowerCase();
      const prev = byStem.get(key);
      const replace = !prev
        || (exactLower && !prev.exactLower)
        || (exactLower === prev.exactLower && (stat.mtimeMs > prev.mtimeMs || (stat.mtimeMs === prev.mtimeMs && entry.name < prev.name)));
      if (replace) {
        byStem.set(key, { stem, name: entry.name, realFile, mtimeMs: stat.mtimeMs, size: stat.size, exactLower });
      }
    }
    const candidates = [...byStem.values()];
    candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.stem.localeCompare(a.stem));

    const recordings: {
      recording_id: string;
      updated_at: string;
      byte_length: number;
      mode: string | null;
      scenario_id: string | null;
      total_ticks: number;
      step_count: number;
      marker_count: number;
      markers_truncated: boolean;
      truncated: boolean;
      has_tracking: boolean;
      tracking_frame_count: number;
    }[] = [];
    for (const candidate of candidates) {
      if (recordings.length >= 100) break;
      if (candidate.size > MAX_RECORDING_BYTES) continue;
      let parsed: RecordingFileData | null = null;
      try {
        const buf = readContainedFileBounded(
          canonicalDir,
          this.config.artifactRoot,
          candidate.realFile,
          MAX_RECORDING_BYTES,
          "Recording file exceeds 8 MiB limit.",
          { recording_id: candidate.stem },
          "Recordings directory",
          "Recording file",
        );
        parsed = JSON.parse(buf.toString("utf8")) as RecordingFileData | null;
      } catch {
        continue;
      }
      if (!parsed || parsed.format !== "godot-mcp-recording-v1" || !Array.isArray(parsed.steps)) continue;
      const rawTracking = parsed.tracking && typeof parsed.tracking === "object" && !Array.isArray(parsed.tracking)
        ? parsed.tracking as { version?: unknown; frames?: unknown }
        : null;
      const validV1Tracking = Boolean(rawTracking && rawTracking.version === 1 && Array.isArray(rawTracking.frames));
      const trackingFrameCount = validV1Tracking ? (rawTracking!.frames as unknown[]).length : 0;
      const hasTracking = validV1Tracking && trackingFrameCount > 0;
      recordings.push({
        recording_id: candidate.stem,
        updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : new Date(candidate.mtimeMs).toISOString(),
        byte_length: candidate.size,
        mode: typeof parsed.mode === "string" ? parsed.mode : null,
        scenario_id: typeof parsed.scenario_id === "string" ? parsed.scenario_id : null,
        total_ticks: typeof parsed.total_ticks === "number" ? parsed.total_ticks : 0,
        step_count: parsed.steps.length,
        marker_count: typeof parsed.marker_count === "number" ? parsed.marker_count : Array.isArray(parsed.markers) ? parsed.markers.length : 0,
        markers_truncated: Boolean(parsed.markers_truncated),
        truncated: Boolean(parsed.truncated),
        has_tracking: hasTracking,
        tracking_frame_count: trackingFrameCount,
      });
    }
    return succeed({ recordings, count: recordings.length });
  }

  private prune(args: Record<string, unknown>): ToolResult {
    const maxAgeHours = Number(args.max_age_hours ?? 168);
    const keepLastRuns = Number(args.keep_last_runs ?? 20);
    const dryRun = args.dry_run === true;
    const cutoffMs = Date.now() - maxAgeHours * 3_600_000;

    const runsDir = path.join(this.config.artifactRoot, "runs");
    const sessionsDir = path.join(this.config.artifactRoot, "state", "sessions");
    const privateDir = path.join(this.config.artifactRoot, "private");
    const locksDir = path.join(this.config.artifactRoot, "locks");

    // Validate every target directory up front before reading or mutating any files.
    const canonicalRunsDir = assertContainedDir(runsDir, this.config.artifactRoot, "Runs directory");
    const canonicalSessionsDir = assertContainedDir(sessionsDir, this.config.artifactRoot, "Sessions state directory");
    const canonicalPrivateDir = assertContainedDir(privateDir, this.config.artifactRoot, "Private token directory");
    const canonicalLocksDir = assertContainedDir(locksDir, this.config.artifactRoot, "Locks directory");

    this.syncSessionsFromDisk(false);

    const protectedRunIds = new Set<string>([this.config.runId]);
    const activeSessionIds = new Set<string>();
    for (const session of this.sessions.values()) {
      const alive = session.pid !== null && pidAlive(session.pid);
      const active = alive || session.lifecycle === "starting" || session.lifecycle === "ready" || session.lifecycle === "stopping";
      if (active) {
        activeSessionIds.add(session.session_id);
        if (session.launched_by_run_id) protectedRunIds.add(session.launched_by_run_id);
      }
    }

    const prunedRuns: { run_id: string; updated_at: string }[] = [];
    let keptRunsCount = 0;
    if (canonicalRunsDir) {
      const entries: { run_id: string; real_path: string; mtime_ms: number }[] = [];
      for (const entry of fs.readdirSync(canonicalRunsDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isDirectory() || !isSafeId(entry.name)) continue;
        const full = path.join(canonicalRunsDir, entry.name);
        let realPath: string;
        try {
          realPath = assertContainedPath(canonicalRunsDir, full, "Run directory");
        } catch {
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(realPath);
        } catch {
          continue;
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
        entries.push({ run_id: entry.name, real_path: realPath, mtime_ms: maxMtimeInTree(realPath) });
      }
      entries.sort((a, b) => (b.mtime_ms - a.mtime_ms) || b.run_id.localeCompare(a.run_id));
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        const keepByRecency = i < keepLastRuns;
        let runLocked = false;
        const runLock = this.runLockPath(entry.run_id);
        if (canonicalLocksDir && fs.existsSync(runLock)) {
          const realRunLock = assertContainedPath(canonicalLocksDir, runLock, "Run lock");
          runLocked = lockFileIsLiveSync(realRunLock);
        }
        if (keepByRecency || protectedRunIds.has(entry.run_id) || runLocked || entry.mtime_ms > cutoffMs) {
          keptRunsCount += 1;
          continue;
        }
        prunedRuns.push({ run_id: entry.run_id, updated_at: new Date(entry.mtime_ms).toISOString() });
        if (!dryRun) {
          fs.rmSync(entry.real_path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
          if (canonicalLocksDir && fs.existsSync(runLock)) {
            const realRunLock = assertContainedPath(canonicalLocksDir, runLock, "Run lock");
            fs.rmSync(realRunLock, { force: true });
          }
        }
      }
    }

    const prunedSessions: { session_id: string; lifecycle: string; updated_at: string }[] = [];
    let keptSessionsCount = 0;
    if (canonicalSessionsDir) {
      for (const entry of fs.readdirSync(canonicalSessionsDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".json")) continue;
        const sessionId = entry.name.slice(0, -5);
        if (!isSafeId(sessionId)) continue;
        if (activeSessionIds.has(sessionId)) {
          keptSessionsCount += 1;
          continue;
        }
        const full = path.join(canonicalSessionsDir, entry.name);
        let realFile: string;
        try {
          realFile = assertContainedPath(canonicalSessionsDir, full, "Session record");
        } catch {
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(realFile);
        } catch {
          continue;
        }
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_RECORDING_BYTES) continue;
        let record: SessionRecord | null = null;
        try {
          const buf = readContainedFileBounded(
            canonicalSessionsDir,
            this.config.artifactRoot,
            realFile,
            MAX_RECORDING_BYTES,
            "Session record exceeds 8 MiB limit.",
            { session_id: sessionId },
            "Sessions state directory",
            "Session record",
          );
          record = JSON.parse(buf.toString("utf8")) as SessionRecord | null;
        } catch {
          record = null;
        }
        const lockFile = this.sessionLockPath(sessionId);
        let realLock: string | null = null;
        let sessionLocked = false;
        if (canonicalLocksDir && fs.existsSync(lockFile)) {
          realLock = assertContainedPath(canonicalLocksDir, lockFile, "Session lock");
          sessionLocked = lockFileIsLiveSync(realLock);
        }
        const tokenFile = this.privateTokenPath(sessionId);
        let realToken: string | null = null;
        if (canonicalPrivateDir && fs.existsSync(tokenFile)) {
          realToken = assertContainedPath(canonicalPrivateDir, tokenFile, "Private token");
        }
        const terminal = record && (record.lifecycle === "stopped" || record.lifecycle === "failed" || record.lifecycle === "crashed");
        const dead = !record || record.pid === null || !pidAlive(record.pid);
        if (!record || !terminal || !dead || sessionLocked || stat.mtimeMs > cutoffMs) {
          keptSessionsCount += 1;
          continue;
        }
        prunedSessions.push({ session_id: sessionId, lifecycle: record.lifecycle, updated_at: new Date(stat.mtimeMs).toISOString() });
        if (!dryRun) {
          fs.rmSync(realFile, { force: true });
          this.sessions.delete(sessionId);
          this.tokens.delete(sessionId);
          if (realToken) fs.rmSync(realToken, { force: true });
          if (realLock) fs.rmSync(realLock, { force: true });
        }
      }
    }

    return succeed({
      dry_run: dryRun,
      max_age_hours: maxAgeHours,
      keep_last_runs: keepLastRuns,
      pruned_runs: prunedRuns,
      pruned_sessions: prunedSessions,
      kept_runs_count: keptRunsCount,
      kept_sessions_count: keptSessionsCount,
      recordings_untouched: true,
    });
  }

  private async sessionReport(session: LiveSession, args: Record<string, unknown>): Promise<ToolResult> {
    await this.expireIfNeeded(session);
    await this.flushClearedInputs(session);
    this.assertProcessAlive(session);
    const limit = Number(args.event_limit ?? this.config.eventPageDefault);
    const response = await this.rpc(session, "snapshot", {
      after_event: Number(args.after_event ?? 0),
      event_limit: limit,
    }, this.config.deadlines.requestMs);
    if (!response.ok) return this.bridgeFail(session, response);
    const snap = response.result ?? {};
    this.rememberRuntime(session, snap, true);
    const sections = snap.sections && typeof snap.sections === "object" && !Array.isArray(snap.sections)
      ? snap.sections as Record<string, unknown>
      : {};
    const events = Array.isArray(snap.events) ? snap.events as Record<string, unknown>[] : [];
    const eventCounts: Record<string, number> = {};
    const markers: Record<string, unknown>[] = [];
    for (const evt of events) {
      const kind = String(evt.type ?? "unknown");
      eventCounts[kind] = (eventCounts[kind] ?? 0) + 1;
      if (kind === "marker") markers.push(evt);
    }
    const interaction = sections.interaction && typeof sections.interaction === "object"
      ? sections.interaction as Record<string, unknown>
      : null;
    const interactionSummary = interaction ? {
      xr_presenting: Boolean(interaction.xr_presenting),
      session_focused: Boolean(interaction.session_focused),
      session_tracking_valid: Boolean(interaction.session_tracking_valid),
      head_tracking_confidence: interaction.head_tracking_confidence ?? null,
      neutral_gate: interaction.neutral_gate ?? null,
      turn_mode: interaction.turn_mode ?? null,
      user_paused: Boolean(interaction.user_paused),
      recenter_count: Number(interaction.recenter_count ?? 0),
      last_neutral_reason: interaction.last_neutral_reason ?? "",
    } : null;
    const summary = {
      session_id: session.session_id,
      project_id: session.project_id,
      scene_id: session.scene_id,
      mode: session.mode,
      controlled: session.controlled,
      observe_only: Boolean(session.observe_only),
      epoch: typeof snap.epoch === "number" ? snap.epoch : session.epoch,
      tick: typeof snap.tick === "number" ? snap.tick : session.tick,
      generated_at: new Date().toISOString(),
      performance: sections.performance ?? null,
      interaction_summary: interactionSummary,
      recording: sections.recording ?? null,
      event_counts: eventCounts,
      markers,
    };
    const reportBody = { ...summary, sections, events };
    const art = this.artifacts.put("session-report", Buffer.from(JSON.stringify(reportBody, null, 2), "utf8"), "application/json", {
      session_id: session.session_id,
      required: false,
    });
    return succeed({
      ...summary,
      report_artifact_id: art.artifact_id,
    }, {
      ...this.partial(session, snap),
      artifacts: [this.artifacts.ref(art)],
    });
  }

  private bridgeFail(session: LiveSession, response: BridgeEnvelope): ToolResult {
    return fail(response.error?.code ?? "PROTOCOL_ERROR", response.error?.message ?? "Bridge request failed.", Boolean(response.error?.retryable), response.error?.details ?? null, this.partial(session));
  }

  private partial(session: LiveSession, result?: Record<string, unknown> | null): Partial<ToolResult> {
    const epoch = typeof result?.epoch === "number" ? result.epoch : session.epoch ?? undefined;
    const tick = typeof result?.committed_tick === "number"
      ? result.committed_tick
      : typeof result?.tick === "number"
        ? result.tick
        : session.tick ?? undefined;
    return {
      project_id: session.project_id,
      session_id: session.session_id,
      source_digest: session.source_digest,
      ...(epoch !== undefined && epoch !== null ? { epoch } : {}),
      ...(tick !== undefined && tick !== null ? { tick } : {}),
    };
  }

  private requireLive(sessionId: string): LiveSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new CodedError("NOT_FOUND", "Session was not found.", false);
    return session;
  }

  private projectById(projectId: string): { project_id: string; path: string; name: string } {
    this.assertSafeId(projectId, "project_id");
    const direct = this.readJson<{ project_id: string; path: string; name: string } | null>(this.projectRecordPath(projectId), null);
    const project = direct ?? this.readJson<Record<string, { project_id: string; path: string; name: string }>>(this.projectIndexPath(), {})[projectId];
    if (!project || project.project_id !== projectId || !fs.existsSync(path.join(project.path, "project.godot"))) {
      throw new CodedError("NOT_FOUND", "Project id was not found. Discover it with godot_projects before validating or launching.", false);
    }
    let canonical: string;
    try {
      canonical = canonicalizeAllowed(project.path, this.config.allowedRoots);
    } catch {
      throw new CodedError("NOT_FOUND", "Stored project path is outside the allowed roots.", false);
    }
    if (projectIdFor(canonical) !== projectId) {
      throw new CodedError("NOT_FOUND", "Stored project path no longer matches the project id.", false);
    }
    return { ...project, path: canonical };
  }

  private engineVersion(fresh = false): string {
    if (!fresh && this.engineVersionCache) return this.engineVersionCache;
    if (!fs.existsSync(this.config.enginePath)) {
      throw new CodedError("ENGINE_FAILED", "Godot executable was not found.", false, { path: this.config.enginePath });
    }
    const result = spawnSync(this.config.enginePath, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
    if (result.status !== 0) {
      throw new CodedError("ENGINE_FAILED", "Godot --version failed.", false, { stderr: result.stderr });
    }
    this.engineVersionCache = (result.stdout || "").trim();
    return this.engineVersionCache;
  }

  private allowedProjectPath(projectPath: string): string | null {
    if (!projectPath) return null;
    try {
      return canonicalizeAllowed(projectPath, this.config.allowedRoots);
    } catch {
      return null;
    }
  }

  private digestNow(
    session: LiveSession,
    cache?: Map<string, { digest: string | null; unknown: boolean }>,
  ): { digest: string | null; unknown: boolean } {
    const key = `${session.project_path}\0${session.engine_version}`;
    const hit = cache?.get(key);
    if (hit) return hit;
    const allowedPath = this.allowedProjectPath(session.project_path);
    if (!allowedPath) {
      const miss = { digest: null, unknown: true };
      cache?.set(key, miss);
      return miss;
    }
    const computed = trySourceDigest(allowedPath, session.engine_version, VALIDATION_OPTIONS);
    cache?.set(key, computed);
    return computed;
  }

  private refreshLogTail(session: LiveSession): string {
    const file = readTextIfExists(session.log_path, this.config.maxLogBytes, true);
    session.log_tail = scrub(file.text).slice(-4000);
    return session.log_tail;
  }

  private loadSessions(): void {
    this.syncSessionsFromDisk(true);
  }

  private syncSessionsFromDisk(cleanDeadTokens: boolean): void {
    const dir = path.join(this.config.artifactRoot, "state", "sessions");
    const canonicalDir = assertContainedDir(dir, this.config.artifactRoot, "Sessions state directory");
    if (!canonicalDir) return;
    for (const name of fs.readdirSync(canonicalDir)) {
      if (!name.endsWith(".json")) continue;
      let record: SessionRecord | null = null;
      try {
        const buf = readContainedFileBounded(
          canonicalDir,
          this.config.artifactRoot,
          path.join(canonicalDir, name),
          MAX_RECORDING_BYTES,
          "Session record exceeds 8 MiB limit.",
          undefined,
          "Sessions state directory",
          "Session record",
        );
        record = JSON.parse(buf.toString("utf8")) as SessionRecord | null;
      } catch {
        record = null;
      }
      if (!record?.session_id || !isSafeId(record.session_id) || `${record.session_id}.json` !== name) continue;
      const deadPid = record.pid === null || !pidAlive(record.pid);
      const resolvedLifecycle: Lifecycle = (record.lifecycle === "ready" || record.lifecycle === "starting") && record.pid !== null && deadPid
        ? "crashed"
        : record.lifecycle;
      const canonicalProject = this.allowedProjectPath(record.project_path) ?? record.project_path;
      const existing = this.sessions.get(record.session_id);
      if (!existing) {
        const session: LiveSession = {
          ...record,
          lifecycle: resolvedLifecycle,
          project_path: canonicalProject,
          lease: normalizeLease(record.lease),
          authenticated_this_process: false,
          snapshot_stale: true,
          socket: null,
          child: null,
          leaseTimer: null,
          abandoned: false,
          process_start: record.process_start ?? null,
          inputs_need_clear: Boolean(record.inputs_need_clear),
          observe_only: Boolean(record.observe_only),
          allow_shutdown: record.allow_shutdown !== false,
          expired_lease_token: null,
          expired_lease_token_hash: record.expired_lease_token_hash ?? (record.expired_lease_token ? hashSecret(record.expired_lease_token) : null),
        };
        const terminal = resolvedLifecycle === "stopped" || resolvedLifecycle === "failed" || resolvedLifecycle === "crashed";
        if (terminal && deadPid) {
          if (cleanDeadTokens) this.deleteToken(session.session_id);
        } else {
          const token = this.readToken(session.session_id);
          if (token) this.tokens.set(session.session_id, token);
        }
        this.sessions.set(session.session_id, session);
        continue;
      }
      if (!this.sessionOwners.has(record.session_id) && !existing.child && !(existing.pid !== null && this.spawned.has(existing.pid))) {
        const portOrPidChanged = existing.port !== record.port || existing.pid !== record.pid;
        existing.lifecycle = resolvedLifecycle;
        existing.pid = record.pid;
        existing.process_start = record.process_start ?? null;
        existing.lease = normalizeLease(record.lease);
        existing.paused = Boolean(record.paused);
        existing.epoch = record.epoch;
        existing.tick = record.tick;
        existing.exit_code = record.exit_code;
        existing.renderer = record.renderer;
        existing.instance_id = record.instance_id;
        existing.source_digest = record.source_digest;
        existing.engine_version = record.engine_version;
        existing.project_path = canonicalProject;
        existing.project_id = record.project_id;
        existing.log_tail = record.log_tail;
        existing.log_path = record.log_path;
        existing.last_snapshot = record.last_snapshot;
        existing.inputs_need_clear = Boolean(record.inputs_need_clear);
        existing.observe_only = Boolean(record.observe_only);
        existing.allow_shutdown = record.allow_shutdown !== false;
        existing.expired_lease_token = null;
        existing.expired_lease_token_hash = record.expired_lease_token_hash ?? (record.expired_lease_token ? hashSecret(record.expired_lease_token) : null);
        if (portOrPidChanged || resolvedLifecycle === "stopped" || resolvedLifecycle === "failed" || resolvedLifecycle === "crashed") {
          existing.port = record.port;
          existing.socket?.close();
          existing.socket = null;
          existing.authenticated_this_process = false;
          existing.snapshot_stale = true;
        }
      }
    }
  }

  private persist(session: LiveSession): void {
    const { socket: _socket, child: _child, authenticated_this_process: _auth, leaseTimer: _timer, ...record } = session;
    const sanitized: SessionRecord = {
      ...record,
      lease: record.lease
        ? { token_hash: record.lease.token_hash, owner: record.lease.owner, expires_at: record.lease.expires_at }
        : null,
      expired_lease_token: null,
      expired_lease_token_hash: record.expired_lease_token_hash ?? null,
    };
    this.writeJson(this.sessionRecordPath(session.session_id), sanitized);
  }

  private writeToken(sessionId: string, token: string, port: number): void {
    // Recovery credential: owner-read only, not the default umask.
    this.writeJson(this.privateTokenPath(sessionId), { token, port }, 0o600);
  }

  private deleteToken(sessionId: string): void {
    this.assertSafeId(sessionId, "session_id");
    this.tokens.delete(sessionId);
    const privateDir = path.join(this.config.artifactRoot, "private");
    const canonicalPrivate = assertContainedDir(privateDir, this.config.artifactRoot, "Private token directory");
    if (!canonicalPrivate) return;
    const tokenPath = this.privateTokenPath(sessionId);
    if (!fs.existsSync(tokenPath)) return;
    const realToken = assertContainedPath(canonicalPrivate, tokenPath, "Private token");
    fs.rmSync(realToken, { force: true });
  }

  private readToken(sessionId: string): string | null {
    const privateDir = path.join(this.config.artifactRoot, "private");
    const canonicalPrivate = assertContainedDir(privateDir, this.config.artifactRoot, "Private token directory");
    if (!canonicalPrivate) return null;
    const file = this.privateTokenPath(sessionId);
    if (!fs.existsSync(file)) return null;
    try {
      const buf = readContainedFileBounded(
        canonicalPrivate,
        this.config.artifactRoot,
        file,
        64 * 1024,
        "Private token file exceeds size limit.",
        { session_id: sessionId },
        "Private token directory",
        "Private token",
      );
      const parsed = JSON.parse(buf.toString("utf8")) as { token?: string } | null;
      return parsed?.token ?? null;
    } catch (err) {
      if (err instanceof CodedError) throw err;
      return null;
    }
  }

  private readValidation(validationId: string): ValidationRecord | null {
    this.assertSafeId(validationId, "validation_id");
    return this.readJson<ValidationRecord | null>(path.join(this.config.artifactRoot, "state", "validations", `${validationId}.json`), null);
  }

  private projectIndexPath(): string {
    return path.join(this.config.artifactRoot, "state", "projects.json");
  }

  private projectRecordPath(projectId: string): string {
    this.assertSafeId(projectId, "project_id");
    return path.join(this.config.artifactRoot, "state", "projects", `${projectId}.json`);
  }

  private sessionRecordPath(sessionId: string): string {
    this.assertSafeId(sessionId, "session_id");
    return path.join(this.config.artifactRoot, "state", "sessions", `${sessionId}.json`);
  }

  private privateTokenPath(sessionId: string): string {
    this.assertSafeId(sessionId, "session_id");
    return path.join(this.config.artifactRoot, "private", `${sessionId}.json`);
  }

  private projectLockPath(projectId: string): string {
    this.assertSafeId(projectId, "project_id");
    return path.join(this.config.artifactRoot, "locks", `project-${projectId}.lock`);
  }

  private sessionLockPath(sessionId: string): string {
    this.assertSafeId(sessionId, "session_id");
    return path.join(this.config.artifactRoot, "locks", `session-${sessionId}.lock`);
  }

  private runLockPath(runId: string): string {
    this.assertSafeId(runId, "run_id");
    return path.join(this.config.artifactRoot, "locks", `run-${runId}.lock`);
  }

  private writeJson(file: string, value: unknown, mode?: number): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(value, null, 2), mode === undefined ? undefined : { mode });
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          fs.renameSync(tmp, file);
          return;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") throw err;
          lastErr = err;
          Atomics.wait(RETRY_WAIT, 0, 0, 10 * (attempt + 1));
        }
      }
      throw lastErr;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  private assertSafeId(value: string, label: string): string {
    if (!isSafeId(value)) {
      throw new CodedError("INVALID_REQUEST", `Invalid ${label} format.`, false);
    }
    return value;
  }

  private readJson<T>(file: string, fallback: T): T {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as T;
    } catch {
      return fallback;
    }
  }
}

function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

function boundText(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return { text: `${text.slice(0, limit)}\n[truncated]\n`, truncated: true };
}

/**
 * Redact credentials from engine output that is persisted or returned.
 *
 * Engine logs echo the launch argv and, in bridge mode, lease/authorization
 * payloads. Anything that reaches a log tail or an artifact goes through here.
 */

/**
 * Intent ids recognised as the scene-level command, including the pre-0.1.1 name
 * that older recordings still contain. Sequence steps arrive normalised, but
 * recordings are stored data and are matched as written.
 */
const COMMAND_INTENT_IDS = new Set(["command", "cockpit_command"]);

function scrub(text: string): string {
  return text
    .replace(/(--(?:mcp-token|lease|auth|token)=)\S+/gi, "$1[redacted]")
    .replace(/\bGODOT_MCP_TOKEN=\S+/g, "GODOT_MCP_TOKEN=[redacted]")
    .replace(/"(lease|token|expired_lease_token|authorization)"\s*:\s*"[^"]*"/gi, '"$1":"[redacted]"');
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function hashSecret(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function secretMatches(provided: string, expectedHash: string | null | undefined): boolean {
  if (!provided || !expectedHash) return false;
  const actual = Buffer.from(hashSecret(provided), "utf8");
  const expected = Buffer.from(expectedHash, "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function normalizeLease(raw: Partial<Lease> | null | undefined): Lease | null {
  if (!raw || typeof raw.owner !== "string" || typeof raw.expires_at !== "number") return null;
  const tokenHash = typeof raw.token_hash === "string" && raw.token_hash.length > 0
    ? raw.token_hash
    : typeof raw.token === "string" && raw.token.length > 0
      ? hashSecret(raw.token)
      : "";
  if (!tokenHash) return null;
  return { token_hash: tokenHash, owner: raw.owner, expires_at: raw.expires_at };
}

const MAX_RECORDING_BYTES = 8 * 1024 * 1024;
const MAX_REPLAY_STEPS = 2000;
const MAX_TRACKING_FRAMES = 36_000;
const TRACKING_UPLOAD_CHUNK = 250;
const TRACKING_UPLOAD_MAX_BYTES = 512 * 1024;
const VALID_SCENARIOS = new Set(["cold_start_v1", "event_flood_v1", "physics_course_v1", "pad_drill_v1"]);
const VALID_SWITCH_IDS = new Set(["aux_power", "main_power", "mobility", "restraint", "turn_mode", "arm_gain", "master_arm"]);
const VALID_HEAD_CONF = new Set(["high", "low", "none", "unavailable", "not_presenting"]);
const VALID_HAND_CONF = new Set(["high", "low", "none", "unavailable", "unsampled"]);
const MANUAL_XR_INTENTS = new Set([
  "hand_grip",
  "thumbstick",
  "tracking",
  "xr_focus",
  "recenter",
  "stick_tilt",
  "head_sample",
]);
const MAX_PREAMBLE_STEPS = 64;
const PREAMBLE_SWITCH_INTENTS = new Set(["aux_power", "main_power", "mobility", "restraint", "master_arm"]);

function isValidPreambleStep(step: { kind: string; intent_id?: string; values?: Record<string, unknown> }): boolean {
  if (step.kind !== "intent") return false;
  const id = String(step.intent_id ?? "");
  if (id === "turn_mode" || id === "set_tuning" || PREAMBLE_SWITCH_INTENTS.has(id)) return true;
  if (COMMAND_INTENT_IDS.has(id) && String(step.values?.command ?? "") === "pause") return true;
  return false;
}

function inferLegacyPreambleCount(steps: { kind: string; intent_id?: string; values?: Record<string, unknown> }[]): number {
  const maxSteps = Math.min(steps.length, MAX_PREAMBLE_STEPS);
  if (maxSteps === 0) return 0;
  const first = steps[0]!;
  if (first.kind !== "intent") return 0;

  const consumePause = (curIdx: number): number => {
    if (curIdx >= maxSteps) return curIdx;
    const st = steps[curIdx]!;
    if (st.kind === "intent" && COMMAND_INTENT_IDS.has(String(st.intent_id ?? "")) && String(st.values?.command ?? "") === "pause") {
      return curIdx + 1;
    }
    return curIdx;
  };

  const consumeSwitches = (curIdx: number, seenSwitches: Set<string>): number => {
    while (curIdx < maxSteps) {
      const st = steps[curIdx]!;
      if (st.kind !== "intent" || !PREAMBLE_SWITCH_INTENTS.has(String(st.intent_id ?? ""))) break;
      const sw = String(st.intent_id);
      if (seenSwitches.has(sw)) break;
      seenSwitches.add(sw);
      curIdx += 1;
    }
    return curIdx;
  };

  const consumeTunings = (curIdx: number, seenTunings: Set<string>): number => {
    while (curIdx < maxSteps) {
      const st = steps[curIdx]!;
      if (st.kind !== "intent" || st.intent_id !== "set_tuning") break;
      const tuningName = String(st.values?.name ?? "");
      if (!tuningName || seenTunings.has(tuningName)) break;
      seenTunings.add(tuningName);
      curIdx += 1;
    }
    return curIdx;
  };

  const seenSwitches = new Set<string>();
  const seenTunings = new Set<string>();

  if (first.intent_id === "turn_mode") {
    let idx = 1;
    idx = consumePause(idx);
    idx = consumeSwitches(idx, seenSwitches);
    idx = consumeTunings(idx, seenTunings);
    return idx;
  }

  let idx = consumePause(0);
  idx = consumeSwitches(idx, seenSwitches);
  if (seenSwitches.size === 0) return 0;
  idx = consumeTunings(idx, seenTunings);
  if (idx < maxSteps && steps[idx]!.kind === "intent" && steps[idx]!.intent_id === "turn_mode") {
    idx += 1;
    idx = consumeTunings(idx, seenTunings);
  }
  return idx;
}
const TRANSPORT_DISCONNECT_CODES = new Set([
  "PROCESS_CRASHED",
  "DISCONNECTED",
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ERR_SOCKET_CLOSED",
  "EOF",
]);

function isResetStep(step: { kind: string; intent_id?: string; values?: Record<string, unknown> }): boolean {
  if (step.kind === "reset") return true;
  return step.kind === "intent" && COMMAND_INTENT_IDS.has(String(step.intent_id ?? "")) && step.values?.command === "reset";
}

function finiteInRange(val: unknown, low: number, high: number): val is number {
  return typeof val === "number" && Number.isFinite(val) && val >= low && val <= high;
}

function validateNumberArray(arr: unknown, len: number, low: number, high: number): arr is number[] {
  if (!Array.isArray(arr) || arr.length !== len) return false;
  for (let i = 0; i < len; i += 1) {
    if (!finiteInRange(arr[i], low, high)) return false;
  }
  return true;
}

function validateRecordingTracking(
  raw: unknown,
): { ok: true; frames: Record<string, unknown>[]; truncated: boolean } | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "Recording tracking must be an object." };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    return { ok: false, message: "Recording tracking.version must be 1." };
  }
  if (obj.sample_hz !== undefined && !finiteInRange(obj.sample_hz, 1, 240)) {
    return { ok: false, message: "Recording tracking.sample_hz must be between 1 and 240." };
  }
  if (obj.truncated !== undefined && typeof obj.truncated !== "boolean") {
    return { ok: false, message: "Recording tracking.truncated must be a boolean." };
  }
  if (obj.frame_count !== undefined && (typeof obj.frame_count !== "number" || !Number.isInteger(obj.frame_count) || obj.frame_count < 0)) {
    return { ok: false, message: "Recording tracking.frame_count must be a nonnegative integer." };
  }
  if (!Array.isArray(obj.frames)) {
    return { ok: false, message: "Recording tracking.frames must be an array." };
  }
  if (obj.frames.length > MAX_TRACKING_FRAMES) {
    return { ok: false, message: `Recording tracking.frames exceeds maximum (${MAX_TRACKING_FRAMES}).` };
  }
  const frames: Record<string, unknown>[] = [];
  let prevS = -1;
  let prevT = -1;
  for (let i = 0; i < obj.frames.length; i += 1) {
    const rawFrame = obj.frames[i];
    if (!rawFrame || typeof rawFrame !== "object" || Array.isArray(rawFrame)) {
      return { ok: false, message: `Recording tracking frame ${i} must be an object.` };
    }
    const f = rawFrame as Record<string, unknown>;
    const s = f.s;
    const t = f.t;
    if (typeof s !== "number" || !Number.isInteger(s) || s < 0 || s > 100_000) {
      return { ok: false, message: `Recording tracking frame ${i} has invalid segment s.` };
    }
    if (typeof t !== "number" || !Number.isInteger(t) || t < 0 || t > 10_000_000) {
      return { ok: false, message: `Recording tracking frame ${i} has invalid tick t.` };
    }
    if (i > 0 && (s < prevS || (s === prevS && t <= prevT))) {
      return { ok: false, message: `Recording tracking frame ${i} is not strictly monotonic in (s, t).` };
    }
    prevS = s;
    prevT = t;
    if (f.focus !== undefined && typeof f.focus !== "boolean") {
      return { ok: false, message: `Recording tracking frame ${i} focus must be a boolean.` };
    }
    const cleanFrame: Record<string, unknown> = { s, t };
    if (f.focus !== undefined) {
      cleanFrame.focus = f.focus;
    }
    if (f.head !== undefined) {
      if (!f.head || typeof f.head !== "object" || Array.isArray(f.head)) {
        return { ok: false, message: `Recording tracking frame ${i} head must be an object.` };
      }
      const h = f.head as Record<string, unknown>;
      if (typeof h.valid !== "boolean") {
        return { ok: false, message: `Recording tracking frame ${i} head.valid must be a boolean.` };
      }
      if (h.conf !== undefined && (typeof h.conf !== "string" || !VALID_HEAD_CONF.has(h.conf))) {
        return { ok: false, message: `Recording tracking frame ${i} head.conf is invalid.` };
      }
      if (h.p !== undefined && !validateNumberArray(h.p, 3, -4, 4)) {
        return { ok: false, message: `Recording tracking frame ${i} head.p is out of range.` };
      }
      if (h.yaw !== undefined && !finiteInRange(h.yaw, -Math.PI, Math.PI)) {
        return { ok: false, message: `Recording tracking frame ${i} head.yaw is out of range.` };
      }
      if (h.pitch !== undefined && !finiteInRange(h.pitch, -Math.PI / 2, Math.PI / 2)) {
        return { ok: false, message: `Recording tracking frame ${i} head.pitch is out of range.` };
      }
      if (h.roll !== undefined && !finiteInRange(h.roll, -Math.PI, Math.PI)) {
        return { ok: false, message: `Recording tracking frame ${i} head.roll is out of range.` };
      }
      const cleanHead: Record<string, unknown> = { valid: h.valid };
      if (h.conf !== undefined) cleanHead.conf = h.conf;
      if (Array.isArray(h.p)) cleanHead.p = [h.p[0], h.p[1], h.p[2]];
      if (h.yaw !== undefined) cleanHead.yaw = h.yaw;
      if (h.pitch !== undefined) cleanHead.pitch = h.pitch;
      if (h.roll !== undefined) cleanHead.roll = h.roll;
      cleanFrame.head = cleanHead;
    }
    for (const side of ["left", "right"] as const) {
      const rawSide = f[side];
      if (!rawSide || typeof rawSide !== "object" || Array.isArray(rawSide)) {
        return { ok: false, message: `Recording tracking frame ${i} ${side} must be an object.` };
      }
      const sd = rawSide as Record<string, unknown>;
      if (typeof sd.valid !== "boolean" || typeof sd.pressed !== "boolean" || typeof sd.gripped !== "boolean") {
        return { ok: false, message: `Recording tracking frame ${i} ${side} booleans are invalid.` };
      }
      if (sd.conf !== undefined && (typeof sd.conf !== "string" || !VALID_HAND_CONF.has(sd.conf))) {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.conf is invalid.` };
      }
      if (!validateNumberArray(sd.p, 3, -4, 4)) {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.p is invalid.` };
      }
      if (!validateNumberArray(sd.q, 4, -1.01, 1.01)) {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.q is invalid.` };
      }
      const qArr = sd.q;
      const normSq = qArr[0]! * qArr[0]! + qArr[1]! * qArr[1]! + qArr[2]! * qArr[2]! + qArr[3]! * qArr[3]!;
      if (normSq < 0.5 || normSq > 1.5) {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.q must be near unit length.` };
      }
      if (!finiteInRange(sd.squeeze, 0, 1)) {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.squeeze is out of range.` };
      }
      if (!validateNumberArray(sd.thumb, 2, -1, 1)) {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.thumb is invalid.` };
      }
      if (sd.req_rel !== undefined && typeof sd.req_rel !== "boolean") {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.req_rel must be boolean.` };
      }
      if (sd.click !== undefined && typeof sd.click !== "boolean") {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.click must be boolean.` };
      }
      if (sd.arm_t !== undefined && !validateNumberArray(sd.arm_t, 3, -5, 5)) {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.arm_t is out of range.` };
      }
      if (sd.rot_a !== undefined) {
        if (!validateNumberArray(sd.rot_a, 4, -1.01, 1.01)) {
          return { ok: false, message: `Recording tracking frame ${i} ${side}.rot_a is invalid.` };
        }
        const ra = sd.rot_a;
        const raNormSq = ra[0]! * ra[0]! + ra[1]! * ra[1]! + ra[2]! * ra[2]! + ra[3]! * ra[3]!;
        if (raNormSq < 0.5 || raNormSq > 1.5) {
          return { ok: false, message: `Recording tracking frame ${i} ${side}.rot_a must be near unit length.` };
        }
      }
      if (sd.panel_hover !== undefined && (typeof sd.panel_hover !== "string" || (sd.panel_hover !== "" && !VALID_SWITCH_IDS.has(sd.panel_hover)))) {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.panel_hover is invalid.` };
      }
      if (sd.panel_target !== undefined && (typeof sd.panel_target !== "string" || (sd.panel_target !== "" && !VALID_SWITCH_IDS.has(sd.panel_target)))) {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.panel_target is invalid.` };
      }
      if (sd.panel_committed !== undefined && typeof sd.panel_committed !== "boolean") {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.panel_committed must be boolean.` };
      }
      if (sd.panel_drag !== undefined && !finiteInRange(sd.panel_drag, -1, 1)) {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.panel_drag is out of range.` };
      }
      if (sd.rel_reason !== undefined && (typeof sd.rel_reason !== "string" || sd.rel_reason.length > 48)) {
        return { ok: false, message: `Recording tracking frame ${i} ${side}.rel_reason is invalid.` };
      }
      const cleanSide: Record<string, unknown> = {
        valid: sd.valid,
        ...(sd.conf !== undefined ? { conf: sd.conf } : {}),
        p: [sd.p[0], sd.p[1], sd.p[2]],
        q: [qArr[0], qArr[1], qArr[2], qArr[3]],
        squeeze: sd.squeeze,
        pressed: sd.pressed,
        gripped: sd.gripped,
        thumb: [sd.thumb[0], sd.thumb[1]],
      };
      if (sd.req_rel !== undefined) cleanSide.req_rel = sd.req_rel;
      if (sd.click !== undefined) cleanSide.click = sd.click;
      if (Array.isArray(sd.arm_t)) cleanSide.arm_t = [sd.arm_t[0], sd.arm_t[1], sd.arm_t[2]];
      if (Array.isArray(sd.rot_a)) cleanSide.rot_a = [sd.rot_a[0], sd.rot_a[1], sd.rot_a[2], sd.rot_a[3]];
      if (sd.panel_hover !== undefined) cleanSide.panel_hover = sd.panel_hover;
      if (sd.panel_target !== undefined) cleanSide.panel_target = sd.panel_target;
      if (sd.panel_committed !== undefined) cleanSide.panel_committed = sd.panel_committed;
      if (sd.panel_drag !== undefined) cleanSide.panel_drag = sd.panel_drag;
      if (sd.rel_reason !== undefined) cleanSide.rel_reason = sd.rel_reason;
      cleanFrame[side] = cleanSide;
    }
    frames.push(cleanFrame);
  }
  return { ok: true, frames, truncated: obj.truncated === true };
}

function sliceTrackingFrames(
  frames: Record<string, unknown>[],
  startSeg: number,
  startTick: number,
  endSeg: number,
  endTick: number,
): { frames: Record<string, unknown>[]; replayedCount: number } {
  if (frames.length === 0) return { frames: [], replayedCount: 0 };
  let anchorIdx = -1;
  let lookaheadIdx = -1;
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i]!;
    const s = Number(f.s);
    const t = Number(f.t);
    if (s === startSeg && t <= startTick) {
      anchorIdx = i;
    }
    const afterStart = s > startSeg || (s === startSeg && t >= startTick);
    const beforeEnd = s < endSeg || (s === endSeg && t <= endTick);
    if (afterStart && beforeEnd) {
      out.push(f);
    } else if (s === endSeg && t > endTick && lookaheadIdx === -1) {
      lookaheadIdx = i;
    }
  }
  if (anchorIdx >= 0) {
    const anchor = frames[anchorIdx]!;
    if (out.length === 0 || out[0] !== anchor) {
      out.unshift(anchor);
    }
  }
  const replayedCount = out.length;
  if (lookaheadIdx >= 0 && out.length > 0) {
    const last = out[out.length - 1]!;
    if (Number(last.s) === endSeg && Number(last.t) < endTick) {
      const look = frames[lookaheadIdx]!;
      if (out[out.length - 1] !== look) {
        out.push(look);
      }
    }
  }
  return { frames: out, replayedCount };
}

function realpathSafe(target: string): string {
  return typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(target) : fs.realpathSync(target);
}

/** Validates an expected subdirectory under artifactRoot has no symlinks or junctions on any segment. */
function assertContainedDir(dirPath: string, artifactRoot: string, label: string): string | null {
  const resolvedRoot = path.resolve(artifactRoot);
  const resolvedDir = path.resolve(dirPath);
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSafe(resolvedRoot);
  } catch {
    throw new CodedError("ARTIFACT_FORBIDDEN", `${label} artifact root does not exist.`, false);
  }
  const relResolved = path.relative(resolvedRoot, resolvedDir);
  const relCanonical = path.relative(canonicalRoot, resolvedDir);
  const resolvedOk = !relResolved.startsWith("..") && !path.isAbsolute(relResolved);
  const canonicalOk = !relCanonical.startsWith("..") && !path.isAbsolute(relCanonical);
  if (!resolvedOk && !canonicalOk) {
    throw new CodedError("ARTIFACT_FORBIDDEN", `${label} escaped artifact root.`, false);
  }
  const walkBase = resolvedOk ? resolvedRoot : canonicalRoot;
  const walkRel = resolvedOk ? relResolved : relCanonical;
  let cur = walkBase;
  if (walkRel) {
    for (const part of walkRel.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, part);
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(cur);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new CodedError("ARTIFACT_FORBIDDEN", `${label} is a symlink or not a directory.`, false);
      }
    }
  }
  try {
    return canonicalizeAllowed(resolvedDir, [canonicalRoot]);
  } catch {
    throw new CodedError("ARTIFACT_FORBIDDEN", `${label} escaped artifact root.`, false);
  }
}

/** Validates a file/entry inside an already-canonicalized subdir is non-symlink and contained. */
function assertContainedPath(canonicalDir: string, entryPath: string, label: string): string {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(entryPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CodedError("NOT_FOUND", `${label} was not found.`, false);
    }
    throw err;
  }
  if (lst.isSymbolicLink()) {
    throw new CodedError("ARTIFACT_FORBIDDEN", `${label} is a symlink.`, false);
  }
  let realPath: string;
  try {
    realPath = realpathSafe(entryPath);
  } catch {
    throw new CodedError("NOT_FOUND", `${label} was not found.`, false);
  }
  const rel = path.relative(canonicalDir, realPath);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new CodedError("ARTIFACT_FORBIDDEN", `${label} escaped its directory.`, false);
  }
  return realPath;
}

/** Reads a contained regular file after checking fstatSync().size against maxBytes BEFORE allocation. */
function readContainedFileBounded(
  expectedDir: string,
  artifactRoot: string,
  filePath: string,
  maxBytes: number,
  tooLargeMessage: string,
  tooLargeDetails: Record<string, unknown> | undefined,
  dirLabel: string,
  fileLabel: string,
): Buffer {
  const canonicalDir = assertContainedDir(expectedDir, artifactRoot, dirLabel);
  if (!canonicalDir) {
    throw new CodedError("NOT_FOUND", `${dirLabel} does not exist.`, false, tooLargeDetails);
  }
  const realFile = assertContainedPath(canonicalDir, filePath, fileLabel);
  const fd = fs.openSync(realFile, "r");
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new CodedError("ARTIFACT_FORBIDDEN", `${fileLabel} is not a regular file.`, false);
    }
    if (st.size > maxBytes) {
      throw new CodedError("ARTIFACT_TOO_LARGE", tooLargeMessage, false, {
        byte_length: st.size,
        max_bytes: maxBytes,
        ...(tooLargeDetails ?? {}),
      });
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const read = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset > maxBytes) {
      throw new CodedError("ARTIFACT_TOO_LARGE", tooLargeMessage, false, {
        byte_length: offset,
        max_bytes: maxBytes,
        ...(tooLargeDetails ?? {}),
      });
    }
    return offset === st.size ? buf : buf.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

function maxMtimeInTree(realDir: string, depth = 0): number {
  let maxMtime = 0;
  try {
    maxMtime = fs.lstatSync(realDir).mtimeMs;
  } catch {
    return 0;
  }
  if (depth >= 4) return maxMtime;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(realDir, { withFileTypes: true });
  } catch {
    return maxMtime;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const child = path.join(realDir, entry.name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(child);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    maxMtime = Math.max(maxMtime, st.mtimeMs);
    if (st.isDirectory()) {
      maxMtime = Math.max(maxMtime, maxMtimeInTree(child, depth + 1));
    }
  }
  return maxMtime;
}

function redactHostPaths(text: string, roots: string[]): string {
  const normalized = new Set<string>();
  for (const root of roots) {
    if (!root) continue;
    const trimmed = root.replace(/[\\/]+$/, "");
    if (!trimmed) continue;
    normalized.add(trimmed);
    normalized.add(trimmed.replace(/\\/g, "/"));
    normalized.add(trimmed.replace(/\//g, "\\"));
  }
  let out = text;
  const sorted = [...normalized].sort((a, b) => b.length - a.length);
  for (const needle of sorted) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escaped, process.platform === "win32" ? "gi" : "g"), "[host-path]");
  }
  return out;
}

function redactUnknown(value: unknown, roots: string[]): unknown {
  if (typeof value === "string") return redactHostPaths(value, roots);
  if (Array.isArray(value)) return value.map((item) => redactUnknown(item, roots));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknown(v, roots);
    }
    return out;
  }
  return value;
}

function sanitizeXrProbeReport(raw: unknown, redactRoots: string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const copy: Record<string, unknown> = { ...src };
  if (typeof copy.interpretation === "string") {
    copy.interpretation = redactHostPaths(copy.interpretation, redactRoots);
  }
  if (copy.renderers && typeof copy.renderers === "object" && !Array.isArray(copy.renderers)) {
    const cleanRenderers: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(copy.renderers as Record<string, unknown>)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const { log: _log, ...rest } = v as Record<string, unknown>;
        cleanRenderers[k] = rest;
      } else {
        cleanRenderers[k] = v;
      }
    }
    copy.renderers = cleanRenderers;
  }
  if (copy.vr && typeof copy.vr === "object" && !Array.isArray(copy.vr)) {
    const { log: _vrLog, tail, ...rest } = copy.vr as Record<string, unknown>;
    copy.vr = {
      ...rest,
      ...(Array.isArray(tail)
        ? { tail: tail.map((line) => (typeof line === "string" ? redactHostPaths(line, redactRoots) : line)) }
        : {}),
    };
  }
  if (copy.discovery && typeof copy.discovery === "object" && !Array.isArray(copy.discovery)) {
    const disc = { ...(copy.discovery as Record<string, unknown>) };
    if (Array.isArray(disc.runtimes)) {
      disc.runtimes = disc.runtimes.map((rt) => {
        if (!rt || typeof rt !== "object" || Array.isArray(rt)) return rt;
        const r = { ...(rt as Record<string, unknown>) };
        const hadPath = typeof r.path === "string" && r.path.length > 0;
        r.path = null;
        r.path_redacted = Boolean(r.path_redacted || hadPath);
        return r;
      });
    }
    copy.discovery = disc;
  }
  return copy;
}
