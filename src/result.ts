import { randomBytes } from "node:crypto";

export interface ToolError {
  code: string;
  message: string;
  retryable: boolean;
  details: unknown;
}

export interface ArtifactRef {
  artifact_id: string;
  kind: string;
  sha256: string;
  byte_length: number;
  media_type: string;
}

export interface ToolResult {
  ok: boolean;
  request_id: string;
  project_id?: string;
  session_id?: string;
  source_digest?: string;
  epoch?: number;
  tick?: number;
  data?: unknown;
  error?: ToolError;
  artifacts: ArtifactRef[];
}

const mcpImageAttachments = new WeakMap<ToolResult, { data_b64: string; mime_type: string }>();

export function attachMcpImage(result: ToolResult, data_b64: string, mime_type: string): void {
  mcpImageAttachments.set(result, { data_b64, mime_type });
}

export function getMcpImage(result: ToolResult): { data_b64: string; mime_type: string } | undefined {
  return mcpImageAttachments.get(result);
}

const EXIT_INVALID = new Set(["INVALID_REQUEST", "SCHEMA", "SCENE_NOT_REGISTERED"]);
const EXIT_PROCESS = new Set([
  "TIMEOUT",
  "PROCESS_CRASHED",
  "PROCESS_FAILED",
  "PORT_IN_USE",
  "HANDSHAKE_REJECTED",
  "ENGINE_FAILED",
  "NOT_READY",
  "HEADSET_UNAVAILABLE",
  "XR_RUNTIME_UNAVAILABLE",
  "XR_INIT_FAILED",
  "RENDERER_UNVERIFIED",
  "INTERNAL",
  "PROTOCOL_ERROR",
]);

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

export function succeed(
  data: unknown,
  partial: Partial<ToolResult> = {},
): ToolResult {
  return {
    ok: true,
    request_id: partial.request_id ?? newId("req"),
    artifacts: partial.artifacts ?? [],
    data,
    ...(partial.project_id ? { project_id: partial.project_id } : {}),
    ...(partial.session_id ? { session_id: partial.session_id } : {}),
    ...(partial.source_digest ? { source_digest: partial.source_digest } : {}),
    ...(partial.epoch !== undefined ? { epoch: partial.epoch } : {}),
    ...(partial.tick !== undefined ? { tick: partial.tick } : {}),
  };
}

export function fail(
  code: string,
  message: string,
  retryable: boolean,
  details: unknown = null,
  partial: Partial<ToolResult> = {},
): ToolResult {
  return {
    ok: false,
    request_id: partial.request_id ?? newId("req"),
    artifacts: partial.artifacts ?? [],
    error: { code, message, retryable, details },
    ...(partial.project_id ? { project_id: partial.project_id } : {}),
    ...(partial.session_id ? { session_id: partial.session_id } : {}),
    ...(partial.source_digest ? { source_digest: partial.source_digest } : {}),
    ...(partial.epoch !== undefined ? { epoch: partial.epoch } : {}),
    ...(partial.tick !== undefined ? { tick: partial.tick } : {}),
    ...(partial.data !== undefined ? { data: partial.data } : {}),
  };
}

export function exitCodeFor(result: ToolResult): number {
  if (result.ok) return 0;
  const code = result.error?.code ?? "INTERNAL";
  if (EXIT_INVALID.has(code)) return 2;
  if (EXIT_PROCESS.has(code)) return 3;
  return 1;
}

export class CodedError extends Error {
  readonly details: unknown;
  readonly retryable: boolean;

  constructor(readonly code: string, message: string, retryable = false, details: unknown = null) {
    super(message);
    this.details = details;
    this.retryable = retryable;
  }
}

export function asToolError(err: unknown): ToolResult {
  if (err instanceof CodedError) {
    return fail(err.code, err.message, err.retryable, err.details);
  }
  const message = err instanceof Error ? err.message : String(err);
  return fail("INTERNAL", message, false, null);
}
