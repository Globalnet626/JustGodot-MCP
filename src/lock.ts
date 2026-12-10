import { randomBytes } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { processStartIdentity } from "./engine.js";
import { CodedError } from "./result.js";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface LockOwner {
  hostId: string;
}

interface LockMetadata {
  pid: number;
  process_start: string;
  host_id: string;
  acquired_at: string;
  /** Per-acquisition identity, so stale reclamation can prove nothing changed. */
  generation: string;
}

/**
 * Whether a lock file describes a process that still owns it.
 *
 * `unknown` is deliberately distinct from `stale`: a failed process inspection is
 * not evidence that the holder is gone, and treating it as staleness lets a
 * second host tear down a live lock.
 */
type LockState = "live" | "stale" | "unknown";

export interface HeldLock {
  release: () => Promise<void>;
  metadata: LockMetadata;
}

export function processIdentityMatches(pid: number, expectedStart: string | null): boolean {
  if (!expectedStart || !pidAlive(pid)) return false;
  return processStartIdentity(pid) === expectedStart;
}

export function mayTerminateProcess(input: {
  pid: number;
  expectedStart: string | null;
  launchedByThisHost: boolean;
  authenticatedRecovery: boolean;
}): boolean {
  if (!processIdentityMatches(input.pid, input.expectedStart)) return false;
  return input.launchedByThisHost || input.authenticatedRecovery;
}

export async function withLock<T>(
  lockPath: string,
  policy: { other: "wait" | "busy"; waitMs: number },
  owner: LockOwner,
  fn: () => Promise<T>,
): Promise<T> {
  const held = await acquireLock(lockPath, policy, owner);
  try {
    return await fn();
  } finally {
    await held.release();
  }
}

export async function acquireLock(
  lockPath: string,
  policy: { other: "wait" | "busy"; waitMs: number },
  owner: LockOwner,
): Promise<HeldLock> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const started = Date.now();
  for (;;) {
    const metadata: LockMetadata = {
      pid: process.pid,
      process_start: processStartIdentity(process.pid) ?? "",
      host_id: owner.hostId,
      acquired_at: new Date().toISOString(),
      generation: randomBytes(8).toString("hex"),
    };
    if (!metadata.process_start) {
      throw new CodedError("HOST_BUSY", "Could not read this process start identity for the lock.", true);
    }
    const published = await publishLock(lockPath, metadata);
    if (published) {
      const handle = await fs.open(lockPath, "r");
      return {
        metadata,
        release: async () => {
          await handle.close().catch(() => undefined);
          await removeIfOwner(lockPath, metadata);
        },
      };
    }
    const current = await readLock(lockPath);
    if (!current) {
      if (policy.other === "busy" || Date.now() - started > policy.waitMs) {
        throw new CodedError(
          "HOST_BUSY",
          "The lock file is empty or incomplete. Refusing to treat a live lock as stale.",
          true,
          { lock_path: lockPath },
        );
      }
      await sleep(25);
      continue;
    }
    if (lockState(current) !== "stale") {
      if (policy.other === "busy" || Date.now() - started > policy.waitMs) {
        throw new CodedError("HOST_BUSY", "Another host owns this session.", true, {
          holder_pid: current.pid,
          holder_host: current.host_id,
          holder_state: lockState(current),
        });
      }
      await sleep(25);
      continue;
    }
    // Reclaim only the exact lock that was judged stale. A blind rm here would
    // delete a lock published between the staleness check and the removal.
    if (!(await reclaimIfUnchanged(lockPath, current))) {
      if (policy.other === "busy" || Date.now() - started > policy.waitMs) {
        throw new CodedError("HOST_BUSY", "The lock changed while it was being recovered.", true, {
          lock_path: lockPath,
        });
      }
      await sleep(25);
    }
  }
}

function lockState(metadata: LockMetadata): LockState {
  if (!pidAlive(metadata.pid)) return "stale";
  const identity = processStartIdentity(metadata.pid);
  if (!identity) return "unknown";
  return identity === metadata.process_start ? "live" : "stale";
}

function lockIsLive(metadata: LockMetadata): boolean {
  return lockState(metadata) !== "stale";
}

function sameLock(a: LockMetadata, b: LockMetadata): boolean {
  return a.pid === b.pid
    && a.process_start === b.process_start
    && a.host_id === b.host_id
    && a.acquired_at === b.acquired_at
    && a.generation === b.generation;
}

/**
 * Remove a stale lock only if it still holds the content that was inspected.
 *
 * The rename is the compare-and-swap: exactly one contender can move the path,
 * and the moved file carries the exact bytes that were judged stale. If a newer
 * lock was moved by mistake it is put back, and the caller retries.
 */
async function reclaimIfUnchanged(lockPath: string, expected: LockMetadata): Promise<boolean> {
  const tombstone = `${lockPath}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    await fs.rename(lockPath, tombstone);
  } catch {
    return false;
  }
  const moved = await readLock(tombstone);
  if (moved && sameLock(moved, expected)) {
    await fs.rm(tombstone, { force: true }).catch(() => undefined);
    return true;
  }
  try {
    await fs.link(tombstone, lockPath);
  } catch {
    // Another contender already published; the moved lock is superseded.
  }
  await fs.rm(tombstone, { force: true }).catch(() => undefined);
  return false;
}

function reclaimIfUnchangedSync(lockPath: string, expected: LockMetadata): boolean {
  const tombstone = `${lockPath}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    fsSync.renameSync(lockPath, tombstone);
  } catch {
    return false;
  }
  const moved = readLockSync(tombstone);
  if (moved && sameLock(moved, expected)) {
    try { fsSync.rmSync(tombstone, { force: true }); } catch { /* ignore */ }
    return true;
  }
  try {
    fsSync.linkSync(tombstone, lockPath);
  } catch {
    // Another contender already published; the moved lock is superseded.
  }
  try { fsSync.rmSync(tombstone, { force: true }); } catch { /* ignore */ }
  return false;
}

async function publishLock(lockPath: string, metadata: LockMetadata): Promise<boolean> {
  const tmp = `${lockPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(metadata)}\n`);
  try {
    await fs.link(tmp, lockPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
}

async function readLock(lockPath: string): Promise<LockMetadata | null> {
  let text = "";
  try {
    text = await fs.readFile(lockPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    return null;
  }
  try {
    const parsed = JSON.parse(text) as Partial<LockMetadata>;
    if (!Number.isInteger(parsed.pid) || Number(parsed.pid) <= 0) return null;
    if (typeof parsed.process_start !== "string" || parsed.process_start.length === 0) return null;
    if (typeof parsed.host_id !== "string" || parsed.host_id.length === 0) return null;
    return {
      pid: Number(parsed.pid),
      process_start: parsed.process_start,
      host_id: parsed.host_id,
      acquired_at: typeof parsed.acquired_at === "string" ? parsed.acquired_at : "",
      generation: typeof parsed.generation === "string" ? parsed.generation : "",
    };
  } catch {
    return null;
  }
}

function readLockSync(lockPath: string): LockMetadata | null {
  let text = "";
  try {
    text = fsSync.readFileSync(lockPath, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as Partial<LockMetadata>;
    if (!Number.isInteger(parsed.pid) || Number(parsed.pid) <= 0) return null;
    if (typeof parsed.process_start !== "string" || parsed.process_start.length === 0) return null;
    if (typeof parsed.host_id !== "string" || parsed.host_id.length === 0) return null;
    return {
      pid: Number(parsed.pid),
      process_start: parsed.process_start,
      host_id: parsed.host_id,
      acquired_at: typeof parsed.acquired_at === "string" ? parsed.acquired_at : "",
      generation: typeof parsed.generation === "string" ? parsed.generation : "",
    };
  } catch {
    return null;
  }
}

export function lockFileIsLiveSync(lockPath: string): boolean {
  try {
    if (!fsSync.existsSync(lockPath)) return false;
    if (fsSync.lstatSync(lockPath).isSymbolicLink()) return true;
    const current = readLockSync(lockPath);
    if (!current) return true;
    return lockIsLive(current);
  } catch {
    return true;
  }
}

export function acquireLockSync(lockPath: string, owner: LockOwner): HeldLock | null {
  try {
    fsSync.mkdirSync(path.dirname(lockPath), { recursive: true });
    const metadata: LockMetadata = {
      pid: process.pid,
      process_start: processStartIdentity(process.pid) ?? "",
      host_id: owner.hostId,
      acquired_at: new Date().toISOString(),
      generation: randomBytes(8).toString("hex"),
    };
    if (!metadata.process_start) return null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const tmp = `${lockPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      fsSync.writeFileSync(tmp, `${JSON.stringify(metadata)}\n`);
      let linked = false;
      try {
        fsSync.linkSync(tmp, lockPath);
        linked = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") return null;
      } finally {
        try { fsSync.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      }
      if (linked) {
        const fd = fsSync.openSync(lockPath, "r");
        return {
          metadata,
          release: async () => {
            try { fsSync.closeSync(fd); } catch { /* ignore */ }
            await removeIfOwner(lockPath, metadata);
          },
        };
      }
      const existing = readLockSync(lockPath);
      if (existing && lockState(existing) === "stale") {
        if (reclaimIfUnchangedSync(lockPath, existing)) continue;
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

async function removeIfOwner(lockPath: string, metadata: LockMetadata): Promise<void> {
  const current = await readLock(lockPath);
  if (!current) return;
  // Ownership is the full published record, not just pid: a recycled pid with a
  // different generation must not let this host delete someone else's lock.
  if (!sameLock(current, metadata)) return;
  await reclaimIfUnchanged(lockPath, current);
}
