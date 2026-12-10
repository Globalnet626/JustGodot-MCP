import net from "node:net";

export interface BridgeEnvelope {
  v: number;
  id: string | null;
  session_id?: string;
  instance_id?: string;
  ok: boolean;
  result: Record<string, unknown> | null;
  error: { code: string; message: string; retryable?: boolean; details?: unknown } | null;
}

export interface BridgeIdentity {
  protocol: number;
  sessionId?: string;
  instanceId?: string;
}

interface Waiter {
  resolve: (message: BridgeEnvelope) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const MAX_PENDING = 32;

export class BridgeSocket {
  private socket: net.Socket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private pending = new Map<string, Waiter>();
  private diagnostic: Waiter | null = null;
  private opened = false;
  private identity: BridgeIdentity;

  constructor(private readonly maxFrameBytes: number, identity?: Partial<BridgeIdentity>) {
    this.identity = {
      protocol: identity?.protocol ?? 1,
      sessionId: identity?.sessionId,
      instanceId: identity?.instanceId,
    };
  }

  setIdentity(identity: Partial<BridgeIdentity>): void {
    this.identity = { ...this.identity, ...identity };
  }

  get connected(): boolean {
    return this.opened && this.socket !== null && !this.socket.destroyed;
  }

  open(port: number, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port });
      this.socket = socket;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.dispose(assignCode(new Error("Bridge connect timed out."), "TIMEOUT", "unknown"));
        reject(assignCode(new Error("Bridge connect timed out."), "TIMEOUT", "unknown"));
      }, timeoutMs);
      socket.on("data", (chunk: Buffer) => {
        if (this.socket !== socket) return;
        this.onData(chunk);
      });
      socket.on("error", (err) => {
        if (this.socket !== socket) return;
        this.dispose(err);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      socket.on("close", () => {
        if (this.socket !== socket) return;
        this.opened = false;
        this.dispose(assignCode(new Error("Bridge connection closed."), "DISCONNECTED", "unknown"));
      });
      socket.on("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.opened = true;
        resolve();
      });
    });
  }

  call(id: string, payload: object, timeoutMs: number): Promise<BridgeEnvelope> {
    if (!this.socket || !this.opened) {
      return Promise.reject(assignCode(new Error("Bridge is not connected."), "NOT_READY"));
    }
    if (this.pending.has(id) || this.pending.size >= MAX_PENDING) {
      return Promise.reject(assignCode(new Error("Bridge request queue is full."), "QUEUE_FULL"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.dispose(assignCode(new Error(`Bridge request ${id} timed out.`), "TIMEOUT", "unknown"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket?.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (!err) return;
        if (!this.pending.has(id)) return;
        this.dispose(err);
      });
    });
  }

  sendRaw(payload: string): Promise<void> {
    if (!this.socket || !this.opened) {
      return Promise.reject(assignCode(new Error("Bridge is not connected."), "NOT_READY"));
    }
    return new Promise((resolve, reject) => {
      this.socket?.write(payload, (err) => (err ? reject(err) : resolve()));
    });
  }

  readOne(timeoutMs: number): Promise<BridgeEnvelope> {
    if (this.diagnostic) {
      return Promise.reject(assignCode(new Error("A diagnostic read is already waiting."), "QUEUE_FULL"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.dispose(assignCode(new Error("Timed out waiting for a bridge frame."), "TIMEOUT", "unknown"));
      }, timeoutMs);
      this.diagnostic = { resolve, reject, timer };
    });
  }

  close(): void {
    this.dispose(assignCode(new Error("Bridge socket closed by host."), "DISCONNECTED", "unknown"));
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    while (this.socket) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline < 0) {
        if (this.buffer.length > this.maxFrameBytes) {
          this.dispose(assignCode(new Error("Bridge frame exceeded 1 MiB."), "PROTOCOL_ERROR", "unknown"));
        }
        return;
      }
      const raw = this.buffer.subarray(0, newline);
      this.buffer = Buffer.from(this.buffer.subarray(newline + 1));
      const frame = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.subarray(0, raw.length - 1) : raw;
      if (frame.length === 0) continue;
      if (frame.length > this.maxFrameBytes) {
        this.dispose(assignCode(new Error("Bridge frame exceeded 1 MiB."), "PROTOCOL_ERROR", "unknown"));
        return;
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(frame);
      } catch {
        this.dispose(assignCode(new Error("Bridge frame is not valid UTF-8."), "PROTOCOL_ERROR", "unknown"));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        this.dispose(assignCode(new Error("Bridge returned malformed JSON."), "PROTOCOL_ERROR", "unknown"));
        return;
      }
      const envelope = this.checkEnvelope(parsed);
      if (envelope instanceof Error) {
        this.dispose(envelope);
        return;
      }
      this.deliver(envelope);
    }
  }

  private checkEnvelope(value: unknown): BridgeEnvelope | Error {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return assignCode(new Error("Bridge envelope is not an object."), "PROTOCOL_ERROR", "unknown");
    }
    const message = value as Record<string, unknown>;
    if (message.v !== this.identity.protocol) {
      return assignCode(new Error("Bridge protocol does not match this session."), "PROTOCOL_ERROR", "unknown");
    }
    if (this.identity.sessionId && message.session_id !== this.identity.sessionId) {
      return assignCode(new Error("Bridge session identity does not match."), "PROTOCOL_ERROR", "unknown");
    }
    if (this.identity.instanceId && message.instance_id !== this.identity.instanceId) {
      return assignCode(new Error("Bridge instance identity does not match."), "PROTOCOL_ERROR", "unknown");
    }
    if (typeof message.ok !== "boolean") {
      return assignCode(new Error("Bridge envelope is missing ok."), "PROTOCOL_ERROR", "unknown");
    }
    if (message.id !== null && typeof message.id !== "string") {
      return assignCode(new Error("Bridge envelope id is invalid."), "PROTOCOL_ERROR", "unknown");
    }
    if (message.result != null && (typeof message.result !== "object" || Array.isArray(message.result))) {
      return assignCode(new Error("Bridge result is not an object."), "PROTOCOL_ERROR", "unknown");
    }
    if (message.error != null && (typeof message.error !== "object" || Array.isArray(message.error))) {
      return assignCode(new Error("Bridge error is not an object."), "PROTOCOL_ERROR", "unknown");
    }
    return {
      v: this.identity.protocol,
      id: message.id === null ? null : String(message.id),
      session_id: typeof message.session_id === "string" ? message.session_id : undefined,
      instance_id: typeof message.instance_id === "string" ? message.instance_id : undefined,
      ok: message.ok,
      result: (message.result as Record<string, unknown> | null) ?? null,
      error: (message.error as BridgeEnvelope["error"]) ?? null,
    };
  }

  private deliver(message: BridgeEnvelope): void {
    const id = message.id ?? "";
    const waiter = id ? this.pending.get(id) : undefined;
    if (waiter) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }
    if (this.diagnostic) {
      const diagnostic = this.diagnostic;
      this.diagnostic = null;
      clearTimeout(diagnostic.timer);
      diagnostic.resolve(message);
    }
  }

  private dispose(err: Error): void {
    const socket = this.socket;
    this.opened = false;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    if (socket) {
      socket.removeAllListeners("data");
      socket.destroy();
    }
    this.rejectAll(err);
  }

  private rejectAll(err: Error): void {
    const diagnostic = this.diagnostic;
    this.diagnostic = null;
    if (diagnostic) {
      clearTimeout(diagnostic.timer);
      diagnostic.reject(err);
    }
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.pending.clear();
  }
}

function assignCode(err: Error, code: string, outcome?: "unknown"): Error {
  return Object.assign(err, outcome ? { code, outcome } : { code });
}
