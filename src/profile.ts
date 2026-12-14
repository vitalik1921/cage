import crypto from "node:crypto";
import fs from "node:fs";

/**
 * Internal execution profile, for measuring where one process spends its time and what it does more than once
 * for the same input. Off unless `CAGE_PROFILE=<file>` is set: then `src/cli.ts` starts it and writes one JSON
 * document to that file when the command is done. It changes no output, exit code or file of a command; a file
 * that cannot be written is left unwritten, silently. Not a command-line option and not documented for users.
 *
 * Two primitives: `span` (calls and time, aggregated by the path of span names from the root; self time is the
 * inclusive time minus that of the child spans) and `count` (calls and distinct inputs of one operation). A span
 * given a key also counts under its own name, with the time of the calls whose key had been seen before.
 * Disabled, both are a plain call-through: a key given as a function is never computed.
 */

interface SpanNode {
  name: string;
  calls: number;
  inclusive: number;
  /** Inclusive time of the child spans, for the self time. */
  children: number;
  nested: Map<string, SpanNode>;
}

interface Counter {
  calls: number;
  keys: Map<string, number>;
  /** Sum of the values given with the calls (such as the root files of a program). */
  value: number;
  timed: boolean;
  seconds: number;
  /** Time of the calls whose key had been counted before: what a cache of identical inputs could have saved at most. */
  repeatSeconds: number;
  /** Time by key, for timed counters. */
  keySeconds: Map<string, number>;
}

type Key = string | number | (() => string | number);

interface Profile {
  file: string;
  root: SpanNode;
  stack: SpanNode[];
  counters: Map<string, Counter>;
  notes: Record<string, unknown>;
}

let active: Profile | undefined;

const node = (name: string): SpanNode => ({ name, calls: 0, inclusive: 0, children: 0, nested: new Map() });

/** Starts the profile when a file is named; an empty or absent name leaves it off. */
export function startProfile(file: string | undefined): void {
  if (!file) return;
  const root = node("process");
  active = { file, root, stack: [root], counters: new Map(), notes: {} };
}

/** Whether a profile is being taken; for call sites whose measurement itself has a cost. */
export function profiling(): boolean {
  return active !== undefined;
}

const counter = (profile: Profile, name: string, timed: boolean): Counter => {
  let found = profile.counters.get(name);
  if (!found) profile.counters.set(name, (found = { calls: 0, keys: new Map(), value: 0, timed, seconds: 0, repeatSeconds: 0, keySeconds: new Map() }));
  return found;
};

const keyText = (key: Key): string => String(typeof key === "function" ? key() : key);

/** Runs `fn` as a span named `name` under the current one; with a key, also counts the call under `name`. */
export function span<T>(name: string, fn: () => T, key?: Key): T {
  const profile = active;
  if (!profile) return fn();
  const parent = profile.stack[profile.stack.length - 1];
  let current = parent.nested.get(name);
  if (!current) parent.nested.set(name, (current = node(name)));
  const id = key === undefined ? undefined : keyText(key);
  profile.stack.push(current);
  const start = performance.now();
  try {
    return fn();
  } finally {
    const elapsed = performance.now() - start;
    profile.stack.pop();
    current.calls += 1;
    current.inclusive += elapsed;
    parent.children += elapsed;
    if (id !== undefined) {
      const counted = counter(profile, name, true);
      const seen = counted.keys.get(id) ?? 0;
      counted.keys.set(id, seen + 1);
      counted.calls += 1;
      counted.seconds += elapsed / 1000;
      counted.keySeconds.set(id, (counted.keySeconds.get(id) ?? 0) + elapsed / 1000);
      if (seen > 0) counted.repeatSeconds += elapsed / 1000;
    }
  }
}

/** Counts one call of an operation with the identity of its input, and an optional value to sum. */
export function count(name: string, key: Key, value = 0): void {
  const profile = active;
  if (!profile) return;
  const counted = counter(profile, name, false);
  const id = keyText(key);
  counted.keys.set(id, (counted.keys.get(id) ?? 0) + 1);
  counted.calls += 1;
  counted.value += value;
}

const identities = new WeakMap<object, number>();
let nextIdentity = 0;
/** A number for an object, the same for the same object within the process: the key of an input that is an object. */
export function identity(value: object): number {
  let found = identities.get(value);
  if (found === undefined) identities.set(value, (found = ++nextIdentity));
  return found;
}

/** A short digest of a text, for a key that has to tell equal contents from different ones. */
export function contentKey(text: string): string {
  return `${text.length}:${crypto.createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
}

/** A fact about the run for the document, such as the compiler used. */
export function note(name: string, value: unknown): void {
  if (active) active.notes[name] = value;
}

const shorten = (key: string) => (key.length > 300 ? `${key.slice(0, 300)}…` : key);
const seconds = (milliseconds: number) => Math.round(milliseconds) / 1000;

interface SpanReport {
  name: string;
  calls: number;
  inclusiveSeconds: number;
  selfSeconds: number;
  children: SpanReport[];
}

const report = (span: SpanNode): SpanReport => ({
  name: span.name,
  calls: span.calls,
  inclusiveSeconds: seconds(span.inclusive),
  selfSeconds: seconds(span.inclusive - span.children),
  children: [...span.nested.values()].sort((a, b) => b.inclusive - a.inclusive).map(report),
});

/** Writes the profile, when one is taken; nothing happens, and nothing is said, when the file cannot be written. */
export function writeProfile(argv: readonly string[]): void {
  const profile = active;
  if (!profile) return;
  active = undefined;
  try {
    const wall = performance.now();
    profile.root.calls = 1;
    profile.root.inclusive = wall;
    const cpu = process.cpuUsage();
    let version: string | null = null;
    try {
      version = (JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
    } catch { /* A copy without its manifest still gets its profile. */ }
    const counters = Object.fromEntries([...profile.counters].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, counted]) => {
      let repeatedKeys = 0;
      let maxPerKey = 0;
      for (const times of counted.keys.values()) {
        if (times > 1) repeatedKeys += 1;
        if (times > maxPerKey) maxPerKey = times;
      }
      return [name, {
        calls: counted.calls,
        distinct: counted.keys.size,
        repeats: counted.calls - counted.keys.size,
        repeatedKeys,
        maxPerKey,
        ...(counted.value ? { value: counted.value } : {}),
        ...(counted.timed ? { seconds: Math.round(counted.seconds * 1000) / 1000, repeatSeconds: Math.round(counted.repeatSeconds * 1000) / 1000 } : {}),
        // The most repeated inputs, as written by the call site: what was done again.
        top: [...counted.keys].filter(([, times]) => times > 1).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([key, times]) => ({ key: shorten(key), times })),
        ...(counted.timed ? { slowest: [...counted.keySeconds].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([key, spent]) => ({ key: shorten(key), times: counted.keys.get(key), seconds: Math.round(spent * 1000) / 1000 })) } : {}),
      }];
    }));
    const document = {
      schemaVersion: 1,
      cage: version,
      node: process.version,
      typescript: profile.notes.typescript ?? null,
      argv,
      wallSeconds: seconds(wall),
      cpuSeconds: { user: cpu.user / 1e6, system: cpu.system / 1e6 },
      maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
      notes: profile.notes,
      spans: report(profile.root),
      counters,
    };
    fs.writeFileSync(profile.file, `${JSON.stringify(document, null, 2)}\n`);
  } catch {
    // The profile is a measurement: it never changes how the command ends.
  }
}
