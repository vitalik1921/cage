import type { DesignIndex, LockedDeclaration, LockLevel } from "./design-model.ts";
import { compareText, type Diagnostic } from "./diagnostic.ts";
import { openGitRevision, workingTreeSource, type ProjectSource, type SourceRead } from "./project-source.ts";
import { isText, parseRecordText, recordOf } from "./record-file.ts";

/** Relative to the project root. */
export const LOCK_FILE = ".cage/lock.json";

/** What a locked declaration looked like when it was recorded. */
export interface LockEntry {
  module: string;
  name: string;
  kind: "contract" | "data";
  level: LockLevel;
  members: Record<string, string>;
  /** Invariant id to its text; a contract has them, a data type does not. */
  invariants?: Record<string, string>;
}

const keyOf = ({ module, kind, name }: Pick<LockEntry, "module" | "kind" | "name">) => `${module}\n${kind}\n${name}`;

/** The recorded locks; none when there is no lock file yet. */
export const readLockFile = (root: string) => recordOf(asText(workingTreeSource(root).read(LOCK_FILE)), LOCK_FILE, "lock file", parseLockEntries);

/** Bytes as text, decoded the way `fs` and `git` output have always been: UTF-8, invalid sequences replaced. */
const asText = (read: SourceRead) => (typeof read === "object" && "bytes" in read ? { text: Buffer.from(read.bytes).toString("utf8") } : read);

/** The entries of a parsed lock file, or what is wrong with it. */
function parseLockEntries(value: unknown): LockEntry[] | string {
  const isEntry = (item: unknown): item is LockEntry => {
    if (typeof item !== "object" || item === null) return false;
    const { module, name, kind, level, members, invariants } = item as Record<string, unknown>;
    const isTexts = (value: unknown) => typeof value === "object" && value !== null && Object.values(value).every(isText);
    const isKind = kind === "contract" ? isTexts(invariants) : kind === "data" && invariants === undefined;
    return isText(module) && isText(name) && isKind && (level === "final" || level === "extendable") && isTexts(members);
  };
  const { version, locks } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  if (version !== 1 || !Array.isArray(locks)) return 'expected { "version": 1, "locks": [...] } as written by `cage lock`.';
  const broken = locks.findIndex((entry) => !isEntry(entry));
  if (broken !== -1) {
    const name = (locks[broken] as { name?: unknown } | null)?.name;
    // A contract entry without "invariants" is what earlier versions wrote.
    return `entry ${broken + 1}${isText(name) ? ` ("${name}")` : ""} is not as \`cage lock\` writes it: a contract has "members" and "invariants", a data type only "members".`;
  }
  return locks;
}

/** The revision `check --base` compares the locks with: the ref as typed, and the commit it named when the run began. */
export interface LockBase {
  ref: string;
  revision: { source: ProjectSource; sha: string } | { problem: string };
}

/**
 * Resolves the base once, before anything else is read, so that a branch that moves during the run changes
 * nothing. The revision must exist locally: in CI the branch may need a fetch. What is wrong with it is
 * reported only where the locks are compared.
 */
export const openLockBase = (root: string, ref: string): LockBase => ({ ref, revision: openGitRevision(root, ref) });

/**
 * The lock file as it is at the base revision, read from the repository that holds the project; none when
 * that revision has no lock file. Nothing else stands in for it: not the working tree, not the index.
 */
export function readBaseLocks({ ref, revision }: LockBase): { entries: LockEntry[]; diagnostics: Diagnostic[] } {
  const failure = (code: "E_ENVIRONMENT" | "E_CONFIG", message: string) => ({
    entries: [],
    diagnostics: [{ code, severity: "error" as const, message, file: LOCK_FILE }],
  });
  const cannot = `Cannot compare the locks with "${ref}"`;
  if ("problem" in revision) return failure("E_ENVIRONMENT", `${cannot}: ${revision.problem}.`);
  const found = revision.source.entry(LOCK_FILE);
  if (found === "missing") return { entries: [], diagnostics: [] };
  if ("problem" in found) return failure("E_ENVIRONMENT", `${cannot}: ${found.problem}.`);
  const unusable = (reason: string) => failure("E_CONFIG", `The lock file of "${ref}" is not usable: ${reason}`);
  if (found.kind === "directory") return unusable(`it is a directory in ${revision.source.label}`);
  // A link is parsed as its stored target, as before.
  const read = revision.source.read(LOCK_FILE);
  if (read === "missing") return { entries: [], diagnostics: [] };
  if ("problem" in read) return failure("E_ENVIRONMENT", `${cannot}: ${read.problem}.`);
  const text = Buffer.from(read.bytes).toString("utf8");
  const parsed = parseRecordText(text, parseLockEntries);
  return typeof parsed === "string" ? unusable(parsed) : { entries: parsed, diagnostics: [] };
}

/**
 * What the locks of another revision require of the lock file as it is
 * now: every lock recorded there is still recorded, unchanged, at a level
 * no looser. This is what makes a lock more than a file anyone can edit:
 * lifting one is a change to that revision, which this check never passes.
 */
export function compareWithBase(base: readonly LockEntry[], current: readonly LockEntry[], ref: string): Diagnostic[] {
  const now = new Map(current.map((entry) => [keyOf(entry), entry]));
  const diagnostics: Diagnostic[] = [];
  for (const entry of base) {
    const subject = subjectOf(entry);
    const problem = (text: string) => diagnostics.push({ code: "E_LOCK_BASE", severity: "error", message: text, file: LOCK_FILE, ...(entry.kind === "contract" ? { contract: entry.name } : {}) });
    const here = now.get(keyOf(entry));
    if (!here) {
      problem(`${subject} of ${entry.module} is \`@${entry.level}\` on ${ref}, gone from ${LOCK_FILE}`);
      continue;
    }
    const { changes } = differences(entry, here);
    // From extendable to final is stricter; the other way round lifts part of the lock.
    if (entry.level === "final" && here.level !== "final") changes.unshift(`it is \`@final\` there and \`@${here.level}\` here`);
    if (changes.length > 0) problem(`${subject} of ${entry.module} is \`@${entry.level}\` on ${ref}\n${changes.join("\n")}`);
  }
  return diagnostics;
}

export interface LockComparison {
  /** A locked declaration differs from its record, lost its tag, or is gone. */
  violations: Diagnostic[];
  /** A marked declaration, or an addition to an extendable one, that `cage lock` has not recorded yet. */
  unrecorded: Diagnostic[];
}

/** What a lock covers: signatures by member, and for a contract the texts of its invariants by id. */
type Locked = Pick<LockEntry, "level" | "members" | "invariants">;

/**
 * How `current` differs from what `recorded` locks. A `@final` declaration
 * must be exactly what was recorded. An `@extendable` one must still have
 * everything that was recorded, unchanged, and may have more named members
 * and more invariants: those are `additions`, not `changes`.
 */
function differences(recorded: Locked, current: Locked, enforcePackageScheme = false): { changes: string[]; additions: string[] } {
  const changes: string[] = [];
  const additions: string[] = [];
  const compare = (was: Record<string, string>, now: Record<string, string>, describe: (key: string) => string, mayAdd: (key: string) => boolean) => {
    for (const [key, text] of Object.entries(was)) {
      if (!Object.hasOwn(now, key)) changes.push(`${describe(key)} was removed; it was: ${text}`);
      else if (enforcePackageScheme && key.startsWith(":package ") && !text.startsWith("sha256:types-v2:")) {
        changes.push(`${describe(key)} was recorded with an earlier digest that omitted package routing and cannot be checked; it was: ${text}`);
      }
      else if (now[key] !== text) changes.push(`${describe(key)} changed; it was: ${text}`);
    }
    for (const key of Object.keys(now)) {
      if (Object.hasOwn(was, key)) continue;
      if (recorded.level === "extendable" && mayAdd(key)) additions.push(describe(key));
      else changes.push(`${describe(key)} was added`);
    }
  };
  // More named members is what "extendable" allows. Type parameters, a base type or a call signature change what is already there.
  // The types of a package newly named come with a new member; a change of their declarations stays a change.
  compare(recorded.members, current.members, describeMember, (member) => !member.startsWith(":") || member.startsWith(":package "));
  compare(recorded.invariants ?? {}, current.invariants ?? {}, (id) => `invariant \`${id}\``, () => true);
  return { changes, additions };
}


/**
 * Compares the designs with the recorded locks. A lock is also broken by
 * taking the tag off or deleting the declaration: what is recorded stays
 * locked until its entry is removed from the lock file by hand.
 */
export function compareLocks(index: DesignIndex, entries: readonly LockEntry[], material?: Map<Diagnostic, string>): LockComparison {
  const violations: Diagnostic[] = [];
  const unrecorded: Diagnostic[] = [];
  const recorded = new Map(entries.map((entry) => [keyOf(entry), entry]));
  const current = new Map(index.locked.map((declaration) => [keyOf(declaration), declaration]));

  for (const declaration of index.locked) {
    const entry = recorded.get(keyOf(declaration));
    const subject = subjectOf(declaration);
    if (!entry) {
      unrecorded.push({
        code: "E_LOCK_MISSING",
        severity: "error",
        message: `${subject} is \`@${declaration.level}\`, not in ${LOCK_FILE}`,
        ...declaration.location,
      });
      continue;
    }
    const { changes, additions } = differences(entry, declaration, true);
    if (entry.level !== declaration.level) changes.unshift(`recorded \`@${entry.level}\`, now \`@${declaration.level}\``);

    if (changes.length > 0) {
      const violation: Diagnostic = {
        code: "E_LOCK_VIOLATION",
        severity: "error",
        message: `${subject} is \`@${entry.level}\`\n${changes.join("\n")}`,
        ...declaration.location,
        ...(declaration.kind === "contract" ? { contract: declaration.name } : {}),
      };
      // The declaration as it is now, for the gate's identity: a further change to a changed lock is another violation.
      material?.set(violation, JSON.stringify([declaration.level, declaration.members, declaration.invariants ?? {}]));
      violations.push(violation);
    } else if (additions.length > 0) {
      unrecorded.push({
        code: "W_LOCK_UNRECORDED",
        severity: "warning",
        message: `${subject}: ${additions.join(", ")} not locked yet`,
        ...declaration.location,
      });
    }
  }

  for (const entry of entries) {
    if (current.has(keyOf(entry))) continue;
    const declared = entry.kind === "contract" ? index.contracts : index.data;
    const declaration = declared.find((candidate) => candidate.module === entry.module && candidate.name === entry.name);
    violations.push({
      code: "E_LOCK_VIOLATION",
      severity: "error",
      message: declaration
        ? `${subjectOf(entry)} is \`@${entry.level}\` in ${LOCK_FILE}, tag taken off`
        : `${subjectOf(entry)} of ${entry.module} is \`@${entry.level}\` in ${LOCK_FILE}, gone from the designs`,
      ...(declaration ? declaration.location : { file: LOCK_FILE }),
    });
  }
  return { violations, unrecorded };
}

const subjectOf = ({ kind, name }: Pick<LockEntry, "kind" | "name">) => `${kind === "contract" ? "Contract" : "Data type"} "${name}"`;

const UNNAMED: Readonly<Record<string, string>> = {
  ":type": "its type",
  ":package-instance": "its package-instance comparison boundary",
  ":call": "its call signature",
  ":construct": "its construct signature",
  ":index": "its index signature",
  ":type-parameters": "its type parameters",
  ":extends": "what it extends",
};
const describeMember = (member: string) =>
  Object.hasOwn(UNNAMED, member) ? UNNAMED[member] : member.startsWith(":package ") ? `the declarations of package ${member.slice(":package ".length)} it uses` : `\`${member}\``;

/**
 * The lock file after recording what is not recorded yet: declarations newly
 * marked, and the additions to extendable ones. Nothing already recorded is
 * changed. Entries are sorted, so the file does not depend on the order of work.
 */
export function recordLocks(index: DesignIndex, entries: readonly LockEntry[]): { entries: LockEntry[]; recorded: { declaration: LockedDeclaration; status: "recorded" | "extended" | "unchanged" }[] } {
  const next = new Map(entries.map((entry) => [keyOf(entry), entry]));
  const recorded = index.locked.map((declaration) => {
    const { module, name, kind, level, members, invariants } = declaration;
    const entry = next.get(keyOf(declaration));
    if (!entry) {
      next.set(keyOf(declaration), { module, name, kind, level, members, ...(kind === "contract" ? { invariants } : {}) });
      return { declaration, status: "recorded" as const };
    }
    // Only what is new is written: the record of what was already locked stays as it is.
    const added = (was: Record<string, string>, now: Record<string, string>) => Object.fromEntries(Object.entries(now).filter(([key]) => !Object.hasOwn(was, key)));
    const newMembers = added(entry.members, members);
    const newInvariants = added(entry.invariants ?? {}, invariants);
    if (entry.level !== "extendable" || Object.keys({ ...newMembers, ...newInvariants }).length === 0) return { declaration, status: "unchanged" as const };
    next.set(keyOf(declaration), {
      ...entry,
      members: { ...entry.members, ...newMembers },
      ...(kind === "contract" ? { invariants: { ...entry.invariants, ...newInvariants } } : {}),
    });
    return { declaration, status: "extended" as const };
  });
  return { entries: [...next.values()].sort((a, b) => compareText(keyOf(a), keyOf(b))), recorded };
}

export const formatLockFile = (entries: readonly LockEntry[]) => `${JSON.stringify({ version: 1, locks: entries }, null, 2)}\n`;
