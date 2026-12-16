import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CheckReport } from "./check.ts";
import { CHECK_GROUPS, configFrom, type CheckGroup, type ConfigRead, type LoadedConfig } from "./config.ts";
import { fullIdentity, inputIdentity, inputPath, isInput } from "./file-view.ts";
import { fileClock, inputContent, inputIdentities, inputsChangedSince, inputsMoved, inputsUnchanged } from "./gate-snapshot.ts";
import { runGit } from "./project-source.ts";

/**
 * The gate's memory of where a session started, in the system temporary directory: never in the project.
 *
 * - A **record** per (session, project), written by the SessionStart hook when a session starts or is cleared
 *   (`source` `startup` or `clear`), never on a resume, a compaction or a fork: the file system's clock when the session
 *   started, the cage version, the configuration digest with what reading the configuration gave then (its bytes), the
 *   groups `hooks.gate` excluded then and the `--base` commit. A record that is there is kept, whatever the source, and every SessionStart and Stop that
 *   uses it marks it used; one unused for `STALE_MS` is swept, and a session that then resumes has none.
 * - A **baseline** per (session, project), written once beside it: the identities of the errors `check` reports for
 *   the recorded state and every input that check read with its identity, or why there are none (`tainted`: the
 *   project changed while they were computed; `failed`).
 * - A **worker note** beside it: a random token, written before the background worker starts, and its process id.
 *   A process is the worker only when it shows that token while no baseline is there, and only the first such process
 *   (`claimWorker`): it writes a **claim** with its process id and whether it waits for a slot or computes.
 * - **Checked states** per (project, version, configuration, base), at most `MAX_STATES`: each the inputs a settled
 *   run read with their identities, the identities of its errors and its report — what a fresh run of the check
 *   would give while every one of those inputs still has its identity (`findState`, `storeState`).
 * - **Worker slots**: at most `workerLimit()` workers of the user compute at once; the others wait for a slot. A slot
 *   whose holder is gone, or that is older than `MAX_WORKER_MS`, is taken over.
 *
 * Every file is the current user's, mode 0600, its shape checked when read; anything in doubt is no record, and no
 * record makes the gate strict. Records, baselines and checked states are swept after `STALE_MS`.
 */

export const RECORD_FORMAT = 6;
/** A record, baseline or states file untouched for this long is swept. */
export const STALE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Checked states kept per (project, version, configuration, base), the most recently stored or used: a session moves
 * between a few states (before and after an edit, a revert, another branch), and each state of a large project is
 * about a megabyte that every Stop reads.
 */
export const MAX_STATES = 8;
/**
 * How long a Stop waits for a baseline still being computed, unless `CAGE_GATE_WAIT_MS` says otherwise (internal).
 * A hook that runs past its timeout decides nothing, so the wait and the check after it stay well inside it.
 */
export const DEFAULT_WAIT_MS = 15_000;
/** Workers of one user that compute at once, unless `CAGE_GATE_WORKERS` says otherwise (internal). */
export const DEFAULT_WORKERS = 2;
/** How long a queued worker waits for a slot before it gives up and the session's gate is strict. */
export const SLOT_WAIT_MS = 10 * 60 * 1000;
/**
 * The longest a worker may compute: a slot older than this is stale whatever process holds its id (a reused id, or
 * pid 1 after a reboot), a Stop no longer waits for its worker, and a worker that ran longer writes a failed baseline.
 */
export const MAX_WORKER_MS = 10 * 60 * 1000;
/** The most `CAGE_GATE_WAIT_MS` may set: a Stop's wait and its check stay inside the hook's timeout. */
export const MAX_WAIT_MS = 15_000;
/** The most the internal delays (`CAGE_GATE_WORKER_DELAY_MS`, `CAGE_GATE_STOP_DELAY_MS`) may set. */
export const MAX_DELAY_MS = 10_000;

/** What identifies the run a record must match. */
export interface SessionContext {
  root: string;
  version: string;
  /** Digest of the configuration the run uses. */
  config: string;
  /** The `--base` commit, `!<ref>` for one that did not resolve, or null without `--base`. */
  base: string | null;
  /** The groups `hooks.gate` of that configuration excludes: what a session-start record keeps of them. None when absent. */
  exclude?: readonly CheckGroup[];
  /** What reading that configuration gave, `config` its digest (`configDigest`): what a session-start record keeps of it. */
  configuration?: StartConfiguration;
}

/** The configuration as read: `--config` as given (null without it), and the file's bytes or why there are none. */
export interface StartConfiguration extends ConfigRead {
  path: string | null;
}

/** The digest of a configuration as the gate keys its records and states by: `--config`, the loaded configuration, its problems. */
export const configDigest = (configPath: string | null, loaded: LoadedConfig) =>
  digest(JSON.stringify([configPath, loaded.config, loaded.diagnostics.map(({ code, message }) => [code, message])]));

/** Inputs as `[absolute path, identity]`. */
export type Inputs = [string, string][];

export interface SessionRecord {
  kind: "cage-gate-session";
  format: number;
  session: string;
  root: string;
  version: string;
  config: string;
  base: string | null;
  /** The groups `hooks.gate` excluded when the session started: a Stop never leaves out more (`startExclusions`). */
  exclude: CheckGroup[];
  /** What reading the configuration gave when the session started; `config` is its digest (`startConfiguration`). */
  configuration: StartConfiguration;
  /** The file system's clock (ns, decimal) when the session started. */
  clock: string;
  /** `contextKey` of version, configuration and base. */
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
  inputs: Inputs;
  reason?: string;
}

/** A checked state: what a settled run of the check read, and what it gave. */
export interface CheckedState {
  implementation: boolean;
  /** The identities of the report's errors, in the report's order. */
  errors: string[];
  inputs: Inputs;
  /** The report of `check`, as JSON gives it back: what the gate formats its feedback from. */
  report: CheckReport;
  /** Per input, what it held (`inputContent`) when the state was stored, or null; filled in by `storeState`. */
  contents?: (string | null)[];
}

/** What a check of the project gives the gate: the identities of its errors and what it read. */
export interface Identified {
  errors: string[];
  implementation: boolean;
  /** Every input the check read (`recordReads`), with its identity when first read. */
  inputs: Inputs;
  /** Why the inputs cannot stand for the run, when they cannot. */
  distrust?: string;
}

/**
 * The inputs of a run with their identities now, when the run saw one state: none changed after it first read it,
 * none was written at or after `clock` (when the run began), and nothing made the record untrustworthy; otherwise
 * why not.
 */
export function settledInputs(identified: Pick<Identified, "inputs" | "distrust">, clock: bigint): Inputs | { unsettled: string } {
  if (identified.distrust !== undefined) return { unsettled: identified.distrust };
  const now = inputIdentities(identified.inputs.map(([key]) => key));
  if (inputsMoved(identified.inputs, now) || inputsChangedSince(now, clock)) return { unsettled: "the project changed while the baseline of the session start was computed" };
  return now;
}

const digest = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
const projectId = (root: string) => digest(path.resolve(root)).slice(0, 12);
const sessionId = (session: string) => digest(session).slice(0, 16);
const directory = () => os.tmpdir();

export const recordFile = (session: string, root: string) => path.join(directory(), `cage-session-${sessionId(session)}-${projectId(root)}.json`);
export const baselineFile = (session: string, root: string) => recordFile(session, root).replace(/\.json$/, ".baseline.json");
export const workerFile = (session: string, root: string) => recordFile(session, root).replace(/\.json$/, ".worker.json");
export const claimFile = (session: string, root: string) => recordFile(session, root).replace(/\.json$/, ".claim.json");
const statesFile = (root: string, key: string) => path.join(directory(), `cage-states-${projectId(root)}-${key}.json`);
const SLOT_PREFIX = `cage-worker-slot-${typeof process.getuid === "function" ? process.getuid() : "user"}-`;
const slotFile = (index: number) => path.join(directory(), `${SLOT_PREFIX}${index}.lock`);

/** What a check's result depends on besides its inputs: the cage version, the configuration and the base commit. */
export const contextKey = (context: Pick<SessionContext, "version" | "config" | "base">) =>
  digest(JSON.stringify(["cage-gate-context", context.version, context.config, context.base])).slice(0, 32);

/** Internal, for tests: with false, no checked state is looked up or stored, and every Stop that needs a check runs it. */
let statesEnabled = true;
export function useCheckedStates(enabled: boolean): void {
  statesEnabled = enabled;
}

/** Internal, for tests: runs after an input's content was read for a checked state and before its identity is looked at again. */
let afterContent: ((key: string) => void) | undefined;
export function onInputContent(hook: ((key: string) => void) | undefined): void {
  afterContent = hook;
}

/** What an input holds, kept only when its identity is `identity` after the read: a write in between is no content of it. */
const contentAs = (key: string, identity: string): string | null => {
  const content = inputContent(key);
  afterContent?.(key);
  return content !== null && inputIdentity(key) === identity ? content : null;
};

/** Writes a file that must not exist yet, whole or not at all: a link from a private temporary file. False when it exists. */
export function writeOnce(file: string, value: unknown): boolean {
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
export function writeWhole(file: string, value: unknown): void {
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
export function readTrusted(file: string): { value: unknown } | "missing" | { problem: string } {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(file);
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : { problem: (cause as Error).message };
  }
  if (!stats.isFile()) return { problem: "it is not a regular file" };
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) return { problem: "it belongs to another user" };
  if (process.platform !== "win32" && (stats.mode & 0o077) !== 0) return { problem: "others may write or read it" };
  if (stats.size > 256 * 1024 * 1024) return { problem: "it is too big" };
  try {
    return { value: JSON.parse(fs.readFileSync(file, "utf8")) as unknown };
  } catch (cause) {
    return { problem: `it is not JSON (${(cause as Error).message})` };
  }
}

/** Marks files as used, so that the sweep keeps them. */
function touch(...files: string[]): void {
  const now = new Date();
  for (const file of files) {
    try {
      fs.utimesSync(file, now, now);
    } catch {
      // Not there, or not ours: nothing to keep.
    }
  }
}

const isText = (value: unknown): value is string => typeof value === "string";
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isHex = (value: unknown, length: number) => isText(value) && new RegExp(`^[0-9a-f]{${length}}$`).test(value);
/** An identity as `diagnosticIdentity` writes it: a JSON array of eight, the first a code. */
const isIdentity = (value: unknown) => {
  if (!isText(value)) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.length === 8 && isText(parsed[0]) && /^[EW]_[A-Z0-9_]+$/.test(parsed[0]) && isText(parsed[5]);
  } catch {
    return false;
  }
};
const isIdentities = (value: unknown): value is string[] => Array.isArray(value) && value.every(isIdentity);
const isAbsolute = (value: string) => path.isAbsolute(inputPath(value));
const isInputs = (value: unknown): value is Inputs =>
  Array.isArray(value) && value.every((entry) => Array.isArray(entry) && entry.length === 2 && isText(entry[0]) && isText(entry[1]) && isInput(entry[0], entry[1]));

/** What `configFrom` reads, with `--config`: the shape a record keeps of its configuration. */
function isConfiguration(value: unknown): value is StartConfiguration {
  if (!isObject(value) || Object.keys(value).length !== 3) return false;
  const { path: given, file, read } = value;
  const isRead = read === "missing" || (isObject(read) && Object.keys(read).length === 1 && (isText(read.text) || isText(read.problem)));
  return (given === null || isText(given)) && isText(file) && isRead;
}

function asRecord(value: unknown): SessionRecord | undefined {
  if (!isObject(value)) return undefined;
  const { kind, format, session, root, version, config, base, exclude, configuration, clock, key, createdAt } = value;
  const ok = kind === "cage-gate-session" && format === RECORD_FORMAT && isText(session) && isText(root) && isText(version) && isHex(config, 64)
    && (base === null || isText(base)) && Array.isArray(exclude) && exclude.every((group) => (CHECK_GROUPS as readonly unknown[]).includes(group)) && isConfiguration(configuration)
    && isText(clock) && /^\d+$/.test(clock) && isHex(key, 32) && isText(createdAt);
  return ok ? (value as unknown as SessionRecord) : undefined;
}

function asBaseline(value: unknown): Baseline | undefined {
  if (!isObject(value)) return undefined;
  const { kind, format, session, root, key, status, implementation, errors, inputs, reason } = value;
  const ok = kind === "cage-gate-baseline" && format === RECORD_FORMAT && isText(session) && isText(root) && isHex(key, 32)
    && (status === "complete" || status === "tainted" || status === "failed") && typeof implementation === "boolean" && isIdentities(errors) && isInputs(inputs)
    && (reason === undefined || isText(reason));
  return ok ? (value as unknown as Baseline) : undefined;
}

/** Removes records, baselines and checked states untouched for `STALE_MS`, stale slot locks, and what the previous formats left. */
export function sweep(root: string, now = Date.now()): void {
  try {
    const names = fs.readdirSync(directory());
    void root;
    for (const name of names) {
      if (name.startsWith(SLOT_PREFIX)) {
        try {
          sweepSlot(path.join(directory(), name), now);
        } catch {
          // Gone already, or not ours to remove.
        }
        continue;
      }
      if (!name.startsWith("cage-session-") && !name.startsWith("cage-state")) continue;
      const file = path.join(directory(), name);
      try {
        // A state file of the previous format (`cage-state-…`, one per snapshot) is never read again.
        if (now - fs.lstatSync(file).mtimeMs > STALE_MS || name.startsWith("cage-state-")) fs.rmSync(file, { force: true });
      } catch {
        // Gone already, or not ours to remove.
      }
    }
  } catch {
    // An unreadable temporary directory is no reason to fail the gate.
  }
}

/**
 * The checked states of one (project, context) in one file: the union of their input keys; per key the variants
 * seen, each an identity with what the input held then (`inputContent`, or null); and per state, the most recently
 * stored or used first, the variant of each key (-1 where the key is not its input), its errors and its report. States
 * share most inputs with most identities, so a state costs a number per input.
 */
interface StatesFile {
  kind: "cage-gate-states";
  format: number;
  root: string;
  key: string;
  keys: string[];
  variants: [string, string | null][][];
  states: { at: number[]; implementation: boolean; errors: string[]; report: CheckReport }[];
}

function asStates(value: unknown, root: string, key: string): StatesFile | undefined {
  if (!isObject(value)) return undefined;
  const { kind, format, keys, variants, states } = value;
  if (kind !== "cage-gate-states" || format !== RECORD_FORMAT || value.root !== root || value.key !== key) return undefined;
  if (!Array.isArray(keys) || !keys.every((entry) => isText(entry) && isAbsolute(entry)) || !Array.isArray(variants) || variants.length !== keys.length || !Array.isArray(states)) return undefined;
  const isVariant = (entry: unknown) => Array.isArray(entry) && entry.length === 2 && isText(entry[0]) && (entry[1] === null || isText(entry[1]));
  if (!variants.every((list) => Array.isArray(list) && list.every(isVariant))) return undefined;
  const ok = states.every((state) => isObject(state) && Array.isArray(state.at) && state.at.length === keys.length
    && state.at.every((at, index) => Number.isInteger(at) && (at as number) >= -1 && (at as number) < (variants[index] as unknown[]).length)
    && typeof state.implementation === "boolean" && isIdentities(state.errors)
    && isObject(state.report) && Array.isArray(state.report.diagnostics) && state.errors.length === (state.report.diagnostics as { severity?: unknown }[]).filter((diagnostic) => diagnostic.severity === "error").length);
  return ok ? (value as unknown as StatesFile) : undefined;
}

function readStates(root: string, key: string): StatesFile | undefined {
  const read = readTrusted(statesFile(root, key));
  return read !== "missing" && "value" in read ? asStates(read.value, root, key) : undefined;
}

function writeStates(root: string, key: string, states: CheckedState[]): void {
  const index = new Map<string, number>();
  const keys: string[] = [];
  const variants: [string, string | null][][] = [];
  const variantOf = new Map<string, number>();
  const stored = states.map(({ inputs, contents, implementation, errors, report }) => {
    const at: number[] = [];
    inputs.forEach(([input, identity], position) => {
      let keyAt = index.get(input);
      if (keyAt === undefined) {
        keyAt = keys.push(input) - 1;
        index.set(input, keyAt);
        variants.push([]);
        at.length = keys.length;
      }
      const seen = `${keyAt}\0${identity}`;
      let variant = variantOf.get(seen);
      if (variant === undefined) {
        variant = variants[keyAt].push([identity, contents?.[position] ?? null]) - 1;
        variantOf.set(seen, variant);
      }
      at[keyAt] = variant;
    });
    return { at, implementation, errors, report };
  });
  for (const state of stored) state.at = Array.from({ length: keys.length }, (_, index) => state.at[index] ?? -1);
  writeWhole(statesFile(root, key), { kind: "cage-gate-states", format: RECORD_FORMAT, root, key, keys, variants, states: stored } satisfies StatesFile);
}

const toChecked = (file: StatesFile, at: number): CheckedState => {
  const state = file.states[at];
  const inputs: Inputs = [];
  const contents: (string | null)[] = [];
  state.at.forEach((variant, index) => {
    if (variant === -1) return;
    const [identity, content] = file.variants[index][variant];
    inputs.push([file.keys[index], identity]);
    contents.push(content);
  });
  return { implementation: state.implementation, errors: state.errors, inputs, report: state.report, contents };
};

/**
 * The checked state of (project, context) whose every input is as it was: with the identity it had, or, when its
 * identity moved, with the bytes or listing it held (`inputContent`, the identity looked at again after the content
 * so that a write in between is no match). Each input is looked at once however many states share it, and each of
 * its variants compared once; a state is given up at its first input that differs. The state found becomes the most
 * recent, with the identities its inputs have now.
 */
export function findState(context: SessionContext): (CheckedState & { moved: boolean }) | undefined {
  if (!statesEnabled) return undefined;
  const root = path.resolve(context.root);
  const key = contextKey(context);
  const file = readStates(root, key);
  if (!file) return undefined;
  const now = new Array<string | undefined>(file.keys.length);
  const held = new Array<string | null | undefined>(file.keys.length);
  const identityNow = (index: number) => (now[index] ??= inputIdentity(file.keys[index]));
  const heldNow = (index: number) => {
    if (held[index] === undefined) held[index] = contentAs(file.keys[index], identityNow(index));
    return held[index];
  };
  /** Per key and variant: 0 unknown, 1 the same identity, 2 the same content under another identity, 3 neither. */
  const verdicts = file.variants.map((list) => new Uint8Array(list.length));
  const verdict = (index: number, variant: number) => {
    if (verdicts[index][variant] === 0) {
      const [identity, content] = file.variants[index][variant];
      verdicts[index][variant] = identityNow(index) === identity ? 1 : content !== null && heldNow(index) === content ? 2 : 3;
    }
    return verdicts[index][variant];
  };
  let moved = false;
  const found = file.states.findIndex((state) => {
    moved = false;
    return state.at.every((variant, index) => {
      if (variant === -1) return true;
      const answer = verdict(index, variant);
      if (answer === 2) moved = true;
      return answer !== 3;
    });
  });
  if (found === -1) return undefined;
  const checked = toChecked(file, found);
  const index = new Map(file.keys.map((input, at) => [input, at]));
  const state = moved ? { ...checked, inputs: checked.inputs.map(([input]): [string, string] => [input, identityNow(index.get(input)!)]) } : checked;
  try {
    if (found > 0 || moved) writeStates(root, key, [state, ...file.states.map((_, at) => at).filter((at) => at !== found).map((at) => toChecked(file, at))]);
    else touch(statesFile(root, key));
  } catch {
    // The order is only for eviction, the identities only for speed.
  }
  return { ...state, moved };
}

/**
 * Remembers a checked state, settled (`settledInputs`): only a run that saw one state is stored. What each input
 * holds is taken from a stored variant of the same identity or read now, and kept only when the identity did not move
 * while it was read. The state becomes the most recent; the states beyond `MAX_STATES` are dropped, and a state with
 * the same inputs and identities is replaced. A result with an `E_ENVIRONMENT` error is not stored: such an error
 * can pass without any input changing (a fetch of the base that failed). A failure to write is no reason to fail the
 * gate. True when stored.
 */
export function storeState(context: SessionContext, given: CheckedState): boolean {
  // An environment error may be passing (a fetch of the base that failed): the next run may not have it.
  if (!statesEnabled || given.report.diagnostics.some((diagnostic) => diagnostic.code === "E_ENVIRONMENT")) return false;
  try {
    const root = path.resolve(context.root);
    const key = contextKey(context);
    const file = readStates(root, key);
    const known = new Map<string, string | null>();
    if (file) file.keys.forEach((input, index) => {
      for (const [identity, content] of file.variants[index]) known.set(`${input}\0${identity}`, content);
    });
    const contents = given.inputs.map(([input, identity]) => {
      if (!fullIdentity(identity)) return null;
      const seen = known.get(`${input}\0${identity}`);
      return seen !== undefined ? seen : contentAs(input, identity);
    });
    const state = { ...given, contents };
    const same = JSON.stringify(state.inputs);
    const others = file ? file.states.map((_, at) => toChecked(file, at)).filter((other) => JSON.stringify(other.inputs) !== same) : [];
    writeStates(root, key, [state, ...others].slice(0, MAX_STATES));
    return true;
  } catch {
    // Without the state the next Stop or session start runs the check again.
    return false;
  }
}

export type StartResult = "kept" | "no-session" | "not-a-start" | { problem: string } | "cached" | "worker" | "no-worker";

/** How a SessionStart starts the background worker: with the token it must show; its process id, or undefined when it did not start. */
export type StartWorker = (token: string) => number | undefined;

/**
 * The SessionStart hook: keeps the record for (session, project) when there is one, marking it used; otherwise,
 * only when a session starts or is cleared, writes it, then the baseline from a checked state, or else starts the worker.
 * Never throws.
 */
export function startSession(context: SessionContext, session: string | undefined, source: string | undefined, startWorker: StartWorker): StartResult {
  try {
    if (session === undefined || session === "") return "no-session";
    const root = path.resolve(context.root);
    sweep(root);
    if (fs.existsSync(recordFile(session, root))) {
      touch(recordFile(session, root), baselineFile(session, root), workerFile(session, root));
      return "kept";
    }
    // A resumed, compacted or forked session started somewhere else: what is there now is not where it started.
    if (source !== "startup" && source !== "clear") return "not-a-start";
    // Outside Git there is no record (as before; see the reference for why the requirement stays).
    if (!inGit(root)) return { problem: "the project is not in a Git repository" };
    if (context.configuration === undefined || configDigest(context.configuration.path, configFrom(context.configuration.read, context.configuration.file)) !== context.config) return { problem: "the configuration as read is not the one the run uses" };
    const clock = fileClock(directory());
    const key = contextKey(context);
    const record: SessionRecord = {
      kind: "cage-gate-session", format: RECORD_FORMAT, session, root, version: context.version, config: context.config, base: context.base,
      exclude: [...(context.exclude ?? [])], configuration: context.configuration, clock: String(clock), key, createdAt: new Date().toISOString(),
    };
    if (!writeOnce(recordFile(session, root), record)) return "kept";
    const base = { kind: "cage-gate-baseline" as const, format: RECORD_FORMAT, session, root, key };
    const cached = findState({ ...context, root });
    if (cached) {
      writeOnce(baselineFile(session, root), { ...base, status: "complete", implementation: cached.implementation, errors: cached.errors, inputs: cached.inputs } satisfies Baseline);
      return "cached";
    }
    const token = crypto.randomBytes(16).toString("hex");
    writeOnce(workerFile(session, root), { token, pid: null });
    const pid = startWorker(token);
    if (pid === undefined) {
      writeOnce(baselineFile(session, root), { ...base, status: "failed", implementation: false, errors: [], inputs: [], reason: "its worker could not be started" } satisfies Baseline);
      return "no-worker";
    }
    writeWhole(workerFile(session, root), { token, pid });
    return "worker";
  } catch (cause) {
    return { problem: (cause as Error).message };
  }
}

/** Whether `token` is the one the SessionStart of (session, project) gave its worker. */
function showsToken(session: string, root: string, token: string): boolean {
  const read = readTrusted(workerFile(session, root));
  if (read === "missing" || !("value" in read) || !isObject(read.value) || !isHex(read.value.token, 32) || !/^[0-9a-f]{32}$/.test(token)) return false;
  return crypto.timingSafeEqual(Buffer.from(read.value.token as string), Buffer.from(token));
}

/** Where a worker is: waiting for a slot, or computing since a time (ms since the epoch). */
interface Claim {
  pid: number;
  state: "starting" | "queued" | "running";
  since: number;
}

/**
 * Makes this process the worker of (session, project), once: it shows the token the SessionStart wrote, no baseline
 * is there yet, and no process claimed the token before (the claim is written once). False for anyone else, who is
 * then the ordinary gate.
 */
export function claimWorker(session: string, root: string, token: string): boolean {
  const resolved = path.resolve(root);
  if (!showsToken(session, resolved, token) || fs.existsSync(baselineFile(session, resolved))) return false;
  try {
    return writeOnce(claimFile(session, resolved), { pid: process.pid, state: "starting", since: Date.now() } satisfies Claim);
  } catch {
    return false;
  }
}

function readClaim(session: string, root: string): Claim | undefined {
  const read = readTrusted(claimFile(session, root));
  if (read === "missing" || !("value" in read) || !isObject(read.value)) return undefined;
  const { pid, state, since } = read.value;
  return Number.isSafeInteger(pid) && (state === "starting" || state === "queued" || state === "running") && Number.isSafeInteger(since) ? (read.value as unknown as Claim) : undefined;
}

/** Workers that may compute at once: `CAGE_GATE_WORKERS` (internal) or `DEFAULT_WORKERS`. */
export const workerLimit = (value: string | undefined) => (value !== undefined && /^[1-9]\d{0,2}$/.test(value) ? Number(value) : DEFAULT_WORKERS);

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
 * Internal, for tests: waits `ms` with a marker file of this process in the temporary directory for as long, so that
 * a test can act while a run is between its check and its second look at the inputs. A test that removes the marker
 * ends the wait: it then acts at a point it chose, however slowly a loaded machine runs either process.
 */
export function delay(ms: number): void {
  const marker = path.join(directory(), `cage-gate-delay-${process.pid}`);
  fs.writeFileSync(marker, "", { mode: 0o600 });
  const until = Date.now() + ms;
  try {
    while (fs.existsSync(marker) && Date.now() < until) sleep(Math.min(20, Math.max(1, until - Date.now())));
  } finally {
    fs.rmSync(marker, { force: true });
  }
}

/** What a slot lock holds: its holder, a nonce that tells one lock from another, and when it was taken. */
interface Slot {
  pid: number;
  nonce: string;
  takenAt: number;
}

function readSlot(file: string): Slot | undefined {
  const read = readTrusted(file);
  if (read === "missing" || !("value" in read) || !isObject(read.value)) return undefined;
  const { pid, nonce, takenAt } = read.value;
  return Number.isSafeInteger(pid) && isHex(nonce, 16) && Number.isSafeInteger(takenAt) ? (read.value as unknown as Slot) : undefined;
}

/** A slot whose holder is gone or that is older than a worker may run (`MAX_WORKER_MS`): a reused process id keeps nothing. */
const staleSlot = (slot: Slot | undefined, now: number) => slot === undefined || !alive(slot.pid) || now - slot.takenAt > MAX_WORKER_MS;

/**
 * Removes a stale slot lock without removing a fresh one another process wrote in its place: the lock is renamed
 * aside, and put back when what was moved is not the lock found stale. True when it was removed.
 */
function removeStale(file: string, seen: Slot | undefined): boolean {
  const aside = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.aside`;
  try {
    fs.renameSync(file, aside);
  } catch {
    return false;
  }
  const moved = readSlot(aside);
  const same = seen === undefined ? moved === undefined : moved !== undefined && moved.nonce === seen.nonce;
  if (!same) {
    try {
      fs.linkSync(aside, file);
    } catch {
      // A third process wrote the slot meanwhile: it holds it.
    }
  }
  fs.rmSync(aside, { force: true });
  return same;
}

/** The sweep's part for slots: stale locks, and what an interrupted takeover left. */
function sweepSlot(file: string, now: number): void {
  if (file.endsWith(".lock")) {
    const slot = readSlot(file);
    if (staleSlot(slot, now)) removeStale(file, slot);
  } else if (now - fs.lstatSync(file).mtimeMs > 60 * 60 * 1000) fs.rmSync(file, { force: true });
}

/**
 * A worker slot, taken: a lock file written once with this process's id; a stale one is taken over (`removeStale`,
 * then written once, so two processes never remove each other's fresh lock). `queued` is called once when no slot
 * is free at the first try. Undefined when none came free in `waitMs`.
 */
function takeSlot(limit: number, waitMs: number, queued: () => void): { file: string; nonce: string } | undefined {
  const deadline = Date.now() + waitMs;
  const nonce = crypto.randomBytes(8).toString("hex");
  for (let first = true; ; first = false) {
    for (let index = 0; index < limit; index++) {
      const file = slotFile(index);
      const mine: Slot = { pid: process.pid, nonce, takenAt: Date.now() };
      if (writeOnce(file, mine)) return { file, nonce };
      const seen = readSlot(file);
      if (staleSlot(seen, Date.now()) && removeStale(file, seen) && writeOnce(file, { ...mine, takenAt: Date.now() })) return { file, nonce };
    }
    if (first) queued();
    if (Date.now() >= deadline) return undefined;
    sleep(100);
  }
}

/** Gives a slot back, only while it is still this process's lock. */
function releaseSlot(slot: { file: string; nonce: string }): void {
  if (readSlot(slot.file)?.nonce === slot.nonce) removeStale(slot.file, readSlot(slot.file));
}

/**
 * The background worker: computes the identities for the recorded state with `check`, and stores them, as the
 * baseline and as a checked state, only when the run saw the state the session started in — its inputs settled
 * against the record's clock (`settledInputs`); otherwise the baseline is `tainted` (or `failed`, when the record of
 * its reads cannot be trusted). Waits for a worker slot first, its claim saying so. `delayMs` holds it after its
 * check, before the inputs are looked at again (internal, for tests).
 */
export function computeBaseline(context: SessionContext, session: string, check: () => { identified: Identified; report: CheckReport }, options: { delayMs?: number; workers?: number; slotWaitMs?: number } = {}): void {
  const root = path.resolve(context.root);
  const record = loadRecord(session, root);
  if (!record || "problem" in record) return;
  const base = { kind: "cage-gate-baseline" as const, format: RECORD_FORMAT, session, root, key: record.key };
  const fail = (reason: string) => {
    try {
      writeOnce(baselineFile(session, root), { ...base, status: "failed", implementation: false, errors: [], inputs: [], reason } satisfies Baseline);
    } catch {
      // The Stop finds no baseline and a worker that is gone: strict.
    }
  };
  const claim = (state: Claim["state"]) => {
    try {
      writeWhole(claimFile(session, root), { pid: process.pid, state, since: Date.now() } satisfies Claim);
    } catch {
      // Without its claim a Stop takes the worker as gone: strict.
    }
  };
  if (!matches(record, context)) return fail("the worker ran with another version, configuration or base");
  const slot = takeSlot(options.workers ?? DEFAULT_WORKERS, Math.min(options.slotWaitMs ?? SLOT_WAIT_MS, SLOT_WAIT_MS), () => claim("queued"));
  if (slot === undefined) return fail("no worker slot came free");
  claim("running");
  const began = Date.now();
  try {
    const { identified, report } = check();
    if ((options.delayMs ?? 0) > 0) delay(options.delayMs!);
    if (Date.now() - began > MAX_WORKER_MS) return fail(`the worker ran longer than ${MAX_WORKER_MS / 60_000} minutes`);
    // The inputs' identities are taken last: whatever changed up to here is in them.
    const inputs = settledInputs(identified, BigInt(record.clock));
    if ("unsettled" in inputs && identified.distrust !== undefined) return fail(inputs.unsettled);
    if ("unsettled" in inputs) {
      writeOnce(baselineFile(session, root), { ...base, status: "tainted", implementation: identified.implementation, errors: [], inputs: [] } satisfies Baseline);
      return;
    }
    storeState(context, { implementation: identified.implementation, errors: identified.errors, inputs, report: JSON.parse(JSON.stringify(report)) as CheckReport });
    writeOnce(baselineFile(session, root), { ...base, status: "complete", implementation: identified.implementation, errors: identified.errors, inputs } satisfies Baseline);
  } catch (cause) {
    fail((cause as Error).message.split("\n")[0]);
  } finally {
    releaseSlot(slot);
  }
}

function loadRecord(session: string, root: string): SessionRecord | { problem: string } | undefined {
  const read = readTrusted(recordFile(session, root));
  if (read === "missing") return undefined;
  if ("problem" in read) return read;
  const record = asRecord(read.value);
  if (!record) return { problem: "it is not a record this version of cage wrote" };
  if (record.session !== session || record.root !== root) return { problem: "it is of another session or project" };
  if (record.key !== contextKey(record)) return { problem: "its key does not match its version, configuration and base" };
  if (configDigest(record.configuration.path, configFrom(record.configuration.read, record.configuration.file)) !== record.config) return { problem: "its configuration does not match its digest" };
  return record;
}

/**
 * The configuration the session started with, loaded from what the record kept of it as `loadConfig` would load it,
 * when the session has a record that can be read and the run's configuration (`context.config`) is another: the gate
 * then checks under it as well (`runGate`), so that a change of the configuration during the session never lets a Stop
 * pass what the start's configuration would block. Undefined without a session id, without a record, with a record
 * that cannot be read (the gate is strict then, leaving nothing out), and when the configuration did not change.
 */
export function startConfiguration(context: SessionContext, session: string | undefined): (LoadedConfig & { path: string | null; digest: string }) | undefined {
  if (session === undefined) return undefined;
  const record = loadRecord(session, path.resolve(context.root));
  if (record === undefined || "problem" in record || record.config === context.config) return undefined;
  return { ...configFrom(record.configuration.read, record.configuration.file), path: record.configuration.path, digest: record.config };
}

/**
 * The groups a Stop of `session` leaves out: those `hooks.gate` excludes now (`context.exclude`) that it also excluded
 * when the session started. A change of the list during the session never narrows its gate: a group added to it is
 * run, also by the strict gate a changed configuration makes. Without a session id or a record, the configuration as
 * it is decides; a record that is there and cannot be read leaves nothing out. The rest of the start's configuration —
 * the groups' own settings, the patterns, every other key — is held by the second check under it (`startConfiguration`).
 */
export function startExclusions(context: SessionContext, session: string | undefined): CheckGroup[] {
  const now = [...(context.exclude ?? [])];
  if (session === undefined || now.length === 0) return now;
  const record = loadRecord(session, path.resolve(context.root));
  if (record === undefined) return now;
  if ("problem" in record) return [];
  return now.filter((group) => record.exclude.includes(group));
}

const matches = (record: SessionRecord, context: SessionContext) => record.version === context.version && record.config === context.config && record.base === context.base;

/** A record the gate may lean on: the state the session started in, the errors that were there and what their check read. */
export interface UsableRecord {
  record: SessionRecord;
  errors: string[];
  implementation: boolean;
  inputs: Inputs;
}

/** The reason of a Stop without a record, when the project is in Git and has records of other sessions. */
export const NO_RECORD =
  "there is no session-start record for this session: a Claude Code SessionStart hook writes one when a session starts or is cleared; a resumed, compacted or forked session, or another agent's, has none";

/**
 * Whether a session-start record of this project is there, of any session of the user: evidence that the hook that
 * writes them is installed. Without one the strict gate says nothing about records, as 1.0.x.
 */
function anyRecord(root: string): boolean {
  const name = new RegExp(`^cage-session-[0-9a-f]{16}-${projectId(root)}\\.json$`);
  try {
    return fs.readdirSync(directory()).some((entry) => name.test(entry) && readTrusted(path.join(directory(), entry)) !== "missing");
  } catch {
    return false;
  }
}

/**
 * The session's record with its baseline, or why the gate is strict (null: strict without a word, where no record
 * of the project shows the hook is installed). Waits for a baseline that a worker is computing until `deadline` (ms
 * since the epoch), and no longer once the worker is gone, waits for a slot, ran past `MAX_WORKER_MS`, or was never
 * started; without `wait`, a baseline a worker is still computing is `pending` at once.
 */
export function usableRecord(context: SessionContext, session: string, deadline: number, wait = true): UsableRecord | { reason: string | null } | { pending: SessionRecord } {
  const root = path.resolve(context.root);
  const record = loadRecord(session, root);
  if (record === undefined) {
    if (!anyRecord(root)) return { reason: null };
    return { reason: inGit(root) ? NO_RECORD : "the project is not in a Git repository, which the gate needs to tell what a session changed" };
  }
  if ("problem" in record) return { reason: `the session-start record cannot be used: ${record.problem}` };
  touch(recordFile(session, root), workerFile(session, root), claimFile(session, root));
  if (record.version !== context.version) return { reason: `the session started with cage ${record.version}, and this is ${context.version}` };
  if (record.config !== context.config) return { reason: "the configuration is not the one the session started with" };
  if (record.base !== context.base) return { reason: "--base is not the commit the session started with" };
  for (;;) {
    const read = readTrusted(baselineFile(session, root));
    if (read !== "missing") {
      if ("problem" in read) return { reason: `the baseline cannot be used: ${read.problem}` };
      touch(baselineFile(session, root));
      const baseline = asBaseline(read.value);
      if (!baseline || baseline.session !== session || baseline.root !== root || baseline.key !== record.key) return { reason: "the baseline cannot be used: it is not one cage wrote for this record" };
      if (baseline.status === "tainted") return { reason: "the project changed while the baseline of the session start was computed" };
      if (baseline.status === "failed") return { reason: `the baseline of the session start could not be computed${baseline.reason ? `: ${baseline.reason}` : ""}` };
      return { record, errors: baseline.errors, implementation: baseline.implementation, inputs: baseline.inputs };
    }
    // The worker's claim, once it made one; before, the process the start launched.
    const claim = readClaim(session, root);
    const worker = readTrusted(workerFile(session, root));
    const pid = claim?.pid ?? (worker !== "missing" && "value" in worker && isObject(worker.value) && Number.isSafeInteger(worker.value.pid) ? (worker.value.pid as number) : undefined);
    const gone = pid === undefined || !alive(pid);
    if (gone || claim?.state === "queued" || (claim?.state === "running" && Date.now() - claim.since > MAX_WORKER_MS)) {
      // It may have written the baseline just before.
      if (fs.existsSync(baselineFile(session, root))) continue;
      if (pid === undefined) return { reason: "no worker is computing the baseline of the session start" };
      if (gone) return { reason: "the worker computing the baseline of the session start ended without one" };
      if (claim?.state === "queued") return { reason: "the worker of the session start is waiting for a free worker slot" };
      return { reason: `the worker of the session start has run longer than ${MAX_WORKER_MS / 60_000} minutes` };
    }
    // A worker starting or computing: without `wait`, the caller decides whether it needs the baseline at all.
    if (!wait) return { pending: record };
    if (Date.now() >= deadline) return { reason: "the baseline of the session start was not ready in time" };
    sleep(Math.min(100, Math.max(1, deadline - Date.now())));
  }
}

/** Whether Git knows the directory: what tells a missing hook from a missing repository. */
const inGit = (root: string) => runGit(root, ["rev-parse", "--git-dir"], "git rev-parse").ok;
