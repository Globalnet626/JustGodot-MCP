import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CodedError, newId, type ArtifactRef } from "./result.js";

const RETRY_WAIT = new Int32Array(new SharedArrayBuffer(4));

export interface StoredArtifact extends ArtifactRef {
  file: string;
  extra: Record<string, unknown>;
  required: boolean;
}

export interface ArtifactEviction {
  artifact_id: string;
  reason: "quota";
  at: string;
}

export interface ArtifactLimits {
  maxCount?: number;
  maxTotalBytes?: number;
}

const DEFAULT_MAX_COUNT = 512;
const DEFAULT_MAX_TOTAL = 64 * 1024 * 1024;

export class ArtifactStore {
  private readonly indexPath: string;
  private readonly records = new Map<string, StoredArtifact>();
  private readonly maxCount: number;
  private readonly maxTotalBytes: number;
  readonly evictions: ArtifactEviction[] = [];

  constructor(
    private readonly runDir: string,
    private readonly runId: string,
    private readonly maxBytes: number,
    limits: ArtifactLimits = {},
  ) {
    this.maxCount = limits.maxCount ?? DEFAULT_MAX_COUNT;
    this.maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL;
    this.indexPath = path.join(runDir, "artifact-index.json");
    fs.mkdirSync(runDir, { recursive: true });
    const rootStat = fs.lstatSync(runDir);
    if (rootStat.isSymbolicLink() || !samePath(path.resolve(runDir), fs.realpathSync(runDir))) {
      throw forbidden("Artifact run directory is a symlink, junction, or reparse point.");
    }
    this.assertContained(runDir);
    const filesDir = path.join(runDir, "files");
    if (fs.existsSync(filesDir)) this.assertContained(filesDir);
    else fs.mkdirSync(filesDir);
    this.assertContained(filesDir);
    if (fs.existsSync(this.indexPath)) {
      this.assertContained(this.indexPath);
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, "utf8")) as StoredArtifact[];
      for (const record of parsed) this.remember(record);
    }
  }

  put(kind: string, body: Buffer, mediaType: string, extra: Record<string, unknown> = {}): StoredArtifact {
    return this.putMany([{ kind, body, mediaType, extra }])[0]!;
  }

  putMany(items: { kind: string; body: Buffer; mediaType: string; extra?: Record<string, unknown> }[]): StoredArtifact[] {
    if (items.length === 0) return [];
    for (const item of items) {
      if (item.body.length > this.maxBytes) {
        throw new CodedError("ARTIFACT_TOO_LARGE", "Artifact exceeds 16 MiB.", false);
      }
    }
    const incomingCount = items.length;
    const incomingBytes = items.reduce((sum, item) => sum + item.body.length, 0);
    const evictable = [...this.records.values()].filter((record) => !record.required);
    const victims: StoredArtifact[] = [];
    let simCount = this.records.size;
    let simBytes = this.totalBytes();
    let victimIdx = 0;
    while (simCount + incomingCount > this.maxCount || simBytes + incomingBytes > this.maxTotalBytes) {
      const victim = evictable[victimIdx];
      if (!victim) {
        throw new CodedError("ARTIFACT_QUOTA", "Artifact quota would drop required evidence.", false);
      }
      victimIdx += 1;
      simCount -= 1;
      simBytes -= victim.byte_length;
      victims.push(victim);
    }
    const created: StoredArtifact[] = [];
    const writtenFiles: string[] = [];
    try {
      for (const item of items) {
        const extra = item.extra ?? {};
        const required = extra.required === true || item.kind === "validation-log" || item.kind === "capture";
        const artifact_id = newId("art");
        const file = path.join(this.runDir, "files", artifact_id);
        this.assertContained(path.dirname(file));
        this.assertContained(file);
        writtenFiles.push(file);
        fs.writeFileSync(file, item.body);
        this.assertContained(file);
        created.push({
          artifact_id,
          kind: item.kind,
          sha256: createHash("sha256").update(item.body).digest("hex"),
          byte_length: item.body.length,
          media_type: item.mediaType,
          file,
          extra,
          required,
        });
      }
      const prevRecords = new Map(this.records);
      const prevEvictionsLen = this.evictions.length;
      for (const victim of victims) {
        this.records.delete(victim.artifact_id);
        this.evictions.push({ artifact_id: victim.artifact_id, reason: "quota", at: new Date().toISOString() });
      }
      for (const record of created) {
        this.records.set(record.artifact_id, record);
      }
      try {
        this.flush();
      } catch (err) {
        // flush commits the index before the derived manifest, so reaching here
        // means the index itself failed and nothing durable was published.
        this.records.clear();
        for (const [id, rec] of prevRecords.entries()) {
          this.records.set(id, rec);
        }
        this.evictions.length = prevEvictionsLen;
        throw err;
      }
    } catch (err) {
      for (const written of writtenFiles) {
        fs.rmSync(written, { force: true });
      }
      throw err;
    }
    for (const victim of victims) {
      if (this.contained(victim.file)) fs.rmSync(victim.file, { force: true });
    }
    return created;
  }

  get(id: string): StoredArtifact | undefined {
    if (!isSafeId(id)) return undefined;
    const record = this.records.get(id);
    if (!record || !this.contained(record.file)) return undefined;
    return record;
  }

  read(id: string, offset: number, length: number): Buffer {
    const record = this.get(id);
    if (!record) throw new CodedError("ARTIFACT_FORBIDDEN", "Artifact is not owned by this run.", false);
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 1) {
      throw new CodedError("INVALID_REQUEST", "Artifact offset and length must be valid integers.", false);
    }
    this.assertContained(record.file);
    const file = fs.openSync(record.file, "r");
    try {
      const stat = fs.fstatSync(file);
      if (offset > stat.size) {
        throw new CodedError("INVALID_REQUEST", "Artifact offset is past the end.", false);
      }
      const available = Math.min(length, stat.size - offset);
      const buffer = Buffer.alloc(available);
      const bytesRead = fs.readSync(file, buffer, 0, available, offset);
      return bytesRead === available ? buffer : buffer.subarray(0, bytesRead);
    } finally {
      fs.closeSync(file);
    }
  }

  ref(record: StoredArtifact): ArtifactRef {
    return {
      artifact_id: record.artifact_id,
      kind: record.kind,
      sha256: record.sha256,
      byte_length: record.byte_length,
      media_type: record.media_type,
    };
  }

  private remember(record: StoredArtifact): void {
    if (!record?.artifact_id || !isSafeId(record.artifact_id) || typeof record.file !== "string") return;
    if (!this.contained(record.file)) return;
    this.records.set(record.artifact_id, record);
  }

  private totalBytes(): number {
    let total = 0;
    for (const record of this.records.values()) total += record.byte_length;
    return total;
  }

  private contained(target: string): boolean {
    try {
      this.assertContained(target);
      return true;
    } catch {
      return false;
    }
  }

  private assertContained(target: string): void {
    const rootReal = fs.realpathSync(this.runDir);
    const absolute = path.resolve(target);
    const relative = path.relative(rootReal, absolute);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw forbidden("Artifact path escaped the run directory.");
    }
    let cursor = rootReal;
    for (const part of relative.split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part);
      if (!fs.existsSync(cursor)) return;
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) throw forbidden("Artifact path uses a symlink or junction.");
      let real = cursor;
      try {
        real = fs.realpathSync(cursor);
      } catch {
        throw forbidden("Artifact path could not be resolved.");
      }
      if (!samePath(cursor, real)) throw forbidden("Artifact path uses a reparse point.");
      const escaped = path.relative(rootReal, real);
      if (escaped.startsWith("..") || path.isAbsolute(escaped)) {
        throw forbidden("Artifact path escaped the run directory.");
      }
    }
  }

  /**
   * Commit artifact metadata.
   *
   * `artifact-index.json` is the single authoritative commit. `manifest.json` is a
   * derived, human-readable view: writing it after the index means a failed
   * manifest write leaves a stale view, never a durable index pointing at deleted
   * files. The rollback path in `putMany` depends on that ordering.
   */
  private flush(): void {
    const manifest = {
      run_id: this.runId,
      artifacts: [...this.records.values()].map((record) => ({
        ...this.ref(record),
        ...record.extra,
      })),
      evictions: this.evictions,
    };
    const indexTarget = this.indexPath;
    const manifestTarget = path.join(this.runDir, "manifest.json");
    this.assertContained(path.dirname(indexTarget));
    this.assertContained(indexTarget);
    this.assertContained(manifestTarget);
    writeJsonAtomic(indexTarget, [...this.records.values()]);
    try {
      writeJsonAtomic(manifestTarget, manifest);
    } catch {
      // Derived view only. The index committed above remains authoritative, so the
      // stored artifacts and their metadata stay consistent with each other.
    }
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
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

function forbidden(message: string): Error {
  return new CodedError("ARTIFACT_FORBIDDEN", message, false);
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  if (process.platform === "win32") return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

const WINDOWS_RESERVED_ID = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

export function isSafeId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,80}$/.test(id) && !WINDOWS_RESERVED_ID.test(id);
}
