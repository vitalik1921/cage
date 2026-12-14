import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeSnapshot } from "./gate-snapshot.ts";
import { runGit } from "./project-source.ts";

/**
 * The gate's memory of where a session started, in the system temporary directory: never in the project.
 *
 * - A **record** per (session, project), written once by the SessionStart hook: the snapshot of the project's
 *   state, the cage version, the configuration digest and the `--base` commit. Nothing replaces it: a resume, a
 *   compaction or `/clear` that starts the hook again finds it there and keeps it.
 * - A **baseline** per (session, project), written once beside it: the identities of the errors `check` reports for
 *   the recorded state, or why there are none (`tainted`: the project changed while they were computed; `failed`).
 * - A **state cache** keyed by the digest of (snapshot, version, configuration, base): identities known for that
 *   state, so that a session that starts where the last one stopped needs no check at its start.
 *
 * Every file is the current user's, mode 0600, its shape checked when read; anything in doubt is no record, and no
 * record makes the gate strict. Records and baselines are swept after `STALE_MS`, the cache too, and the cache keeps
 * at most `MAX_STATES` entries per project.
 */

export const RECORD_FORMAT = 1;
/** A record, baseline or cached state untouched for this long is swept. */
export const STALE_MS = 7 * 24 * 60 * 60 * 1000;
/** Cached states kept per project, the most recently used. */
export const MAX_STATES = 32;
/** How long a Stop waits for a baseline still being computed, unless `CAGE_GATE_WAIT_MS` says otherwise (internal, for tests). */
export const DEFAULT_WAIT_MS = 60_000;

/** What identifies the run a record must match. */
export interface SessionContext {
  root: string;
  version: string;
  /** Digest of the configuration the run uses. */
  config: string;
  /** The `--base` commit, `!<ref>` for one that did not resolve, or null without `--base`. */
  base: string | null;
  /** The project's `exclude`, for the snapshot. */
  exclude: readonly string[];
}

export interface SessionRecord {
  kind: "cage-gate-session";
  format: number;
  session: string;
  root: string;
  version: string;
  config: string;
  base: string | null;
  snapshot: string;
  head: string | null;
  key: string;
  createdAt: string;
}

export interface Baseline {
  kind: "cage-gate-baseline";
  format: number;
  session: string;
  root: string;
  key: string;
  status: "complete" | "tainted" | "failed";
  /** Whether the check reached the implementation phase: a design error stops it before, and hides everything after. */
  implementation: boolean;
  errors: string[];
  reason?: string;
}

interface CachedState {
  kind: "cage-gate-state";
  format: number;
  root: string;
  key: string;
  implementation: boolean;
  errors: string[];
}

const digest = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
const projectId = (root: string) => digest(path.resolve(root)).slice(0, 12);
const sessionId = (session: string) => digest(session).slice(0, 16);
const directory = () => os.tmpdir();

export const recordFile = (session: string, root: string) => path.join(directory(), `cage-session-${sessionId(session)}-${projectId(root)}.json`);
const baselineFile = (session: string, root: string) => recordFile(session, root).replace(/\.json$/, ".baseline.json");
const workerFile = (session: string, root: string) => recordFile(session, root).replace(/\.json$/, ".worker.json");
const stateFile = (root: string, key: string) => path.join(directory(), `cage-state-${projectId(root)}-${key}.json`);

/** The key of a state: the snapshot with everything else the result depends on. */
export const stateKey = (snapshot: string, context: Pick<SessionContext, "version" | "config" | "base">) =>
  digest(JSON.stringify(["cage-gate-state", snapshot, context.version, context.config, context.base])).slice(0, 32);

/** Writes a file that must not exist yet, whole or not at all: a link from a private temporary file. False when it exists. */
function writeOnce(file: string, value: unknown): boolean {
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
  try {
    fs.linkSync(temporary, file);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw cause;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Writes or replaces a file whole: a rename of a private temporary file. */
function writeWhole(file: string, value: unknown): void {
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
  try {
    fs.renameSync(temporary, file);
  } catch (cause) {
    fs.rmSync(temporary, { force: true });
    throw cause;
  }
}

/** The parsed file, `missing`, or why it cannot be trusted: not a regular file, another user's, open to others, too big, not JSON. */
function readTrusted(file: string): { value: unknown } | "missing" | { problem: string } {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(file);
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : { problem: (cause as Error).message };
  }
  if (!stats.isFile()) return { problem: "it is not a regular file" };
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) return { problem: "it belongs to another user" };
  if (process.platform !== "win32" && (stats.mode & 0o077) !== 0) return { problem: "others may write or read it" };
  if (stats.size > 64 * 1024 * 1024) return { problem: "it is too big" };
  try {
    return { value: JSON.parse(fs.readFileSync(file, "utf8")) as unknown };
  } catch (cause) {
    return { problem: `it is not JSON (${(cause as Error).message})` };
  }
}

const isText = (value: unknown): value is string => typeof value === "string";
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isHex = (value: unknown, length: number) => isText(value) && new RegExp(`^[0-9a-f]{${length}}$`).test(value);
/** An identity as `diagnosticIdentity` writes it: a JSON array of six, the first a code. */
const isIdentity = (value: unknown) => {
  if (!isText(value)) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.length === 6 && isText(parsed[0]) && /^[EW]_[A-Z0-9_]+$/.test(parsed[0]) && isText(parsed[5]);
  } catch {
    return false;
  }
};
const isIdentities = (value: unknown): value is string[] => Array.isArray(value) && value.every(isIdentity);

function asRecord(value: unknown): SessionRecord | undefined {
  if (!isObject(value)) return undefined;
  const { kind, format, session, root, version, config, base, snapshot, head, key, createdAt } = value;
  const ok = kind === "cage-gate-session" && format === RECORD_FORMAT && isText(session) && isText(root) && isText(version) && isHex(config, 64)
    && (base === null || isText(base)) && isHex(snapshot, 64) && (head === null || isText(head)) && isHex(key, 32) && isText(createdAt);
  return ok ? (value as unknown as SessionRecord) : undefined;
}

function asBaseline(value: unknown): Baseline | undefined {
  if (!isObject(value)) return undefined;
  const { kind, format, session, root, key, status, implementation, errors, reason } = value;
  const ok = kind === "cage-gate-baseline" && format === RECORD_FORMAT && isText(session) && isText(root) && isHex(key, 32)
    && (status === "complete" || status === "tainted" || status === "failed") && typeof implementation === "boolean" && isIdentities(errors) && (reason === undefined || isText(reason));
  return ok ? (value as unknown as Baseline) : undefined;
}

function asState(value: unknown): CachedState | undefined {
  if (!isObject(value)) return undefined;
  const { kind, format, root, key, implementation, errors } = value;
  const ok = kind === "cage-gate-state" && format === RECORD_FORMAT && isText(root) && isHex(key, 32) && typeof implementation === "boolean" && isIdentities(errors);
  return ok ? (value as unknown as CachedState) : undefined;
}

/** Removes records, baselines and cached states untouched for `STALE_MS`, and the least recently used states of this project beyond `MAX_STATES`. */
export function sweep(root: string, now = Date.now()): void {
  try {
    const names = fs.readdirSync(directory());
    const own = `cage-state-${projectId(root)}-`;
    const states: { file: string; time: number }[] = [];
    for (const name of names) {
      if (!name.startsWith("cage-session-") && !name.startsWith("cage-state-")) continue;
      const file = path.join(directory(), name);
      try {
        const time = fs.lstatSync(file).mtimeMs;
        if (now - time > STALE_MS) fs.rmSync(file, { force: true });
        else if (name.startsWith(own) && name.endsWith(".json")) states.push({ file, time });
      } catch {
        // Gone already, or not ours to remove.
      }
    }
    for (const { file } of states.sort((a, b) => b.time - a.time).slice(MAX_STATES)) fs.rmSync(file, { force: true });
  } catch {
    // An unreadable temporary directory is no reason to fail the gate.
  }
}

/** The identities cached for a state, marked as used; undefined when there are none to trust. */
function cachedState(root: string, key: string): CachedState | undefined {
  const file = stateFile(root, key);
  const read = readTrusted(file);
  const state = read !== "missing" && "value" in read ? asState(read.value) : undefined;
  if (!state || state.root !== path.resolve(root) || state.key !== key) return undefined;
  try {
    const now = new Date();
    fs.utimesSync(file, now, now);
  } catch {
    // Used, not touched: it may be swept a little early.
  }
  return state;
}

/** Remembers the identities of a state's errors; a failure to write is no reason to fail the gate. */
export function storeState(root: string, key: string, errors: readonly string[], implementation: boolean): void {
  try {
    writeWhole(stateFile(root, key), { kind: "cage-gate-state", format: RECORD_FORMAT, root: path.resolve(root), key, implementation, errors: [...errors] } satisfies CachedState);
  } catch {
    // Without the cache the next session computes its baseline again.
  }
}

export type StartResult = "kept" | "no-session" | { problem: string } | "cached" | "worker";

/**
 * The SessionStart hook: writes the record for (session, project) unless there is one, then the baseline from the
 * cache, or else asks `startWorker` to compute it. Never throws.
 */
export function startSession(context: SessionContext, session: string | undefined, startWorker: () => void): StartResult {
  try {
    if (session === undefined) return "no-session";
    const root = path.resolve(context.root);
    sweep(root);
    if (fs.existsSync(recordFile(session, root))) return "kept";
    const snapshot = takeSnapshot(root, context.exclude);
    if ("problem" in snapshot) return snapshot;
    const key = stateKey(snapshot.digest, context);
    const record: SessionRecord = { kind: "cage-gate-session", format: RECORD_FORMAT, session, root, version: context.version, config: context.config, base: context.base, snapshot: snapshot.digest, head: snapshot.head, key, createdAt: new Date().toISOString() };
    if (!writeOnce(recordFile(session, root), record)) return "kept";
    const cached = cachedState(root, key);
    if (cached) {
      writeOnce(baselineFile(session, root), { kind: "cage-gate-baseline", format: RECORD_FORMAT, session, root, key, status: "complete", implementation: cached.implementation, errors: cached.errors } satisfies Baseline);
      return "cached";
    }
    startWorker();
    return "worker";
  } catch (cause) {
    return { problem: (cause as Error).message };
  }
}

/** Notes the worker's process id beside the record, so that a Stop can tell a running worker from a dead one. */
export function noteWorker(session: string, root: string, pid: number): void {
  try {
    writeOnce(workerFile(session, root), { pid });
  } catch {
    // A Stop then waits the whole bound for a worker it cannot see.
  }
}

/**
 * The background worker: computes the identities for the recorded state with `check`, and stores them only when the
 * project is still in that state afterwards; otherwise the baseline is `tainted`. `delayMs` holds it before the second
 * snapshot (internal, for tests).
 */
export function computeBaseline(context: SessionContext, session: string, check: () => { errors: string[]; implementation: boolean }, delayMs = 0): void {
  const root = path.resolve(context.root);
  const record = loadRecord(session, root);
  if (!record || "problem" in record) return;
  const base = { kind: "cage-gate-baseline" as const, format: RECORD_FORMAT, session, root, key: record.key };
  try {
    if (!matches(record, context)) {
      writeOnce(baselineFile(session, root), { ...base, status: "failed", implementation: false, errors: [], reason: "the worker ran with another version, configuration or base" } satisfies Baseline);
      return;
    }
    const { errors, implementation } = check();
    if (delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
    const after = takeSnapshot(root, context.exclude);
    if ("problem" in after || after.digest !== record.snapshot) {
      writeOnce(baselineFile(session, root), { ...base, status: "tainted", implementation, errors: [] } satisfies Baseline);
      return;
    }
    storeState(root, record.key, errors, implementation);
    writeOnce(baselineFile(session, root), { ...base, status: "complete", implementation, errors } satisfies Baseline);
  } catch (cause) {
    try {
      writeOnce(baselineFile(session, root), { ...base, status: "failed", implementation: false, errors: [], reason: (cause as Error).message.split("\n")[0] } satisfies Baseline);
    } catch {
      // The Stop finds no baseline and a worker that is gone: strict.
    }
  }
}

function loadRecord(session: string, root: string): SessionRecord | { problem: string } | undefined {
  const read = readTrusted(recordFile(session, root));
  if (read === "missing") return undefined;
  if ("problem" in read) return read;
  const record = asRecord(read.value);
  if (!record) return { problem: "it is not a record cage wrote" };
  if (record.session !== session || record.root !== root) return { problem: "it is of another session or project" };
  if (record.key !== stateKey(record.snapshot, record)) return { problem: "its key does not match its state" };
  return record;
}

const matches = (record: SessionRecord, context: SessionContext) => record.version === context.version && record.config === context.config && record.base === context.base;

/** A record the gate may lean on: the state the session started in and the errors that were there. */
export interface UsableRecord {
  record: SessionRecord;
  errors: string[];
  implementation: boolean;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
};

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * The session's record with its baseline, or why the gate is strict. Waits up to `waitMs` for a baseline that a
 * worker is still computing, and no longer once the worker is gone.
 */
export function usableRecord(context: SessionContext, session: string, waitMs: number): UsableRecord | { reason: string } {
  const root = path.resolve(context.root);
  const record = loadRecord(session, root);
  if (record === undefined) {
    return { reason: inGit(root) ? "there is no session-start record for this session; the SessionStart hook that `cage init --agent claude` adds keeps one, and then only errors the session brings in block" : "the project is not in a Git repository, which the gate needs to tell what a session changed" };
  }
  if ("problem" in record) return { reason: `the session-start record cannot be used: ${record.problem}` };
  if (record.version !== context.version) return { reason: `the session started with cage ${record.version}, and this is ${context.version}` };
  if (record.config !== context.config) return { reason: "the configuration is not the one the session started with" };
  if (record.base !== context.base) return { reason: "--base is not the commit the session started with" };
  const deadline = Date.now() + waitMs;
  for (;;) {
    const read = readTrusted(baselineFile(session, root));
    if (read !== "missing") {
      if ("problem" in read) return { reason: `the baseline cannot be used: ${read.problem}` };
      const baseline = asBaseline(read.value);
      if (!baseline || baseline.session !== session || baseline.root !== root || baseline.key !== record.key) return { reason: "the baseline cannot be used: it is not one cage wrote for this record" };
      if (baseline.status === "tainted") return { reason: "the project changed while the baseline of the session start was computed" };
      if (baseline.status === "failed") return { reason: `the baseline of the session start could not be computed${baseline.reason ? `: ${baseline.reason}` : ""}` };
      return { record, errors: baseline.errors, implementation: baseline.implementation };
    }
    const worker = readTrusted(workerFile(session, root));
    const pid = worker !== "missing" && "value" in worker && isObject(worker.value) && Number.isSafeInteger(worker.value.pid) ? (worker.value.pid as number) : undefined;
    if (pid !== undefined && !alive(pid)) {
      // It may have written the baseline just before it ended.
      if (fs.existsSync(baselineFile(session, root))) continue;
      return { reason: "the worker computing the baseline of the session start ended without one" };
    }
    if (Date.now() >= deadline) return { reason: `the baseline of the session start was not ready within ${waitMs / 1000} s` };
    sleep(Math.min(100, Math.max(1, deadline - Date.now())));
  }
}

/** Whether Git knows the directory: what tells a missing hook from a missing repository. */
const inGit = (root: string) => runGit(root, ["rev-parse", "--git-dir"], "git rev-parse").ok;
