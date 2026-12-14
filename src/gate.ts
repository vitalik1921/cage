import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCheck, type CheckOptions } from "./check.ts";
import { diagnosticIdentity, isError, type Diagnostic } from "./diagnostic.ts";
import type { ImplementationPhaseOptions } from "./implementation-phase.ts";
import { formatGateReport } from "./gate-report.ts";
import { stateKey, storeState, sweep, usableRecord, type SessionContext, type UsableRecord } from "./gate-session.ts";
import { takeSnapshot, type Snapshot } from "./gate-snapshot.ts";
import { span } from "./profile.ts";
import { plural } from "./report.ts";

/** How many times in one session the gate blocks before it lets the agent stop with the report. */
export const MAX_BLOCKS = 3;

/** A block counter older than this is of a session that ended while blocked; it is swept on the next run. */
const STALE_COUNTER_MS = 24 * 60 * 60 * 1000;

/** Removes the counters of sessions long gone, so that a blocked session does not leave a file behind for good. */
function sweepCounters(directory: string, now: number): void {
  try {
    for (const name of fs.readdirSync(directory)) {
      if (!name.startsWith("cage-gate-")) continue;
      const file = path.join(directory, name);
      try {
        if (now - fs.statSync(file).mtimeMs > STALE_COUNTER_MS) fs.rmSync(file, { force: true });
      } catch {
        // Gone already, or not ours to remove.
      }
    }
  } catch {
    // An unreadable temporary directory is no reason to fail the gate.
  }
}

/** What an agent's environment tells a hook; every field is optional. */
export interface HookInput {
  session_id?: string;
  stop_hook_active?: boolean;
  /** `SessionStart` makes the run the session-start record; absent or `Stop`, the gate. */
  hook_event_name?: string;
}

export interface GateResult {
  /** 0: the agent may stop; 2: it may not, and `feedback` says why. */
  exitCode: 0 | 2;
  /** For stderr: blocking diagnostics and what to do, or why a failing check lets the agent go. */
  feedback: string;
}

/** The session's side of the gate: where the session started, and what was wrong there. */
export interface GateSession {
  context: SessionContext;
  /** How long to wait for a baseline still being computed. */
  waitMs: number;
}

/** The identities of a report's errors, as the baseline holds them. */
export function errorIdentities(diagnostics: readonly Diagnostic[], fingerprints: ReadonlyMap<string, string>): string[] {
  return diagnostics.filter(isError).map((diagnostic) => diagnosticIdentity(diagnostic, (contract) => fingerprints.get(contract)));
}

/** `3 errors (2 E_REVIEW_STALE, 1 E_TEST_MISSING)`, for identities. */
function countByCode(identities: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const identity of identities) {
    const code = (JSON.parse(identity) as string[])[0];
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  const codes = [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([code, count]) => `${count} ${code}`);
  return `${plural(identities.length, "error")} (${codes.join(", ")})`;
}

/**
 * `cage gate`: the full check as a stop-gate for an agent's environment.
 * Only errors block. Missing, stale or weak reviews block
 * only under `"review": "require"`, where they are errors (code the design
 * does not cover likewise blocks only under `"coverage": "require"`). A
 * project without any design yet passes, since there is nothing to hold the
 * agent to;
 * only blocking diagnostics and the way out go to the agent as feedback. A check that
 * still fails after `MAX_BLOCKS` blocks in one session lets the agent stop,
 * with the report: a check the agent cannot fix must not hold the session
 * forever. Blocks are counted in a file of the temporary directory. The
 * feedback shows at most `maxDiagnostics` groups of blocking diagnostics, the ones that matter most, so
 * that a long report does not drown the agent; what blocks is counted
 * over all of them.
 *
 * With a session id and a usable session-start record (`gate-session.ts`) only the errors the session brought in
 * block: those whose identity is not among the errors at the session start (a multiset difference); a project
 * whose state did not change since the start is answered from the record, without a check. Without a session id
 * the gate is exactly the strict one; with a session id and no usable record it is strict and says why.
 */
export function runGate(options: () => ImplementationPhaseOptions, checkOptions: CheckOptions, input: HookInput, maxDiagnostics: number | "all" = "all", session?: GateSession): GateResult {
  const id = (input.session_id ?? "session").replace(/[^A-Za-z0-9_-]/g, "");
  // Per project too: one session may stop at several projects of a monorepo, and each counts its own blocks.
  const root = path.resolve(session?.context.root ?? options().root);
  const project = crypto.createHash("sha256").update(root).digest("hex").slice(0, 12);
  const counter = path.join(os.tmpdir(), `cage-gate-${id}-${project}`);
  sweepCounters(os.tmpdir(), Date.now());

  // Where the session started, when the gate can lean on it.
  let usable: UsableRecord | undefined;
  let strict: string | undefined;
  let now: Snapshot | undefined;
  if (session && input.session_id !== undefined) {
    const found = span("gate-record", () => usableRecord(session.context, input.session_id!, session.waitMs));
    if ("reason" in found) strict = found.reason;
    else {
      const snapshot = span("gate-snapshot", () => takeSnapshot(root, session.context.exclude));
      if ("problem" in snapshot) strict = `the project's state cannot be read (${snapshot.problem})`;
      else if (snapshot.digest === found.record.snapshot) {
        // Nothing changed since the start: what was wrong then is all that is wrong now, and it does not block.
        sweep(root);
        fs.rmSync(counter, { force: true });
        const there = found.errors;
        if (there.length > 0 && there.every((identity) => (JSON.parse(identity) as string[])[0] === "E_NO_DESIGNS")) return { exitCode: 0, feedback: "cage gate: no *.cage.mdx design yet, nothing to check.\n" };
        return { exitCode: 0, feedback: there.length === 0 ? "" : `cage gate: nothing changed since the session started; ${countByCode(there)} that ${there.length === 1 ? "was" : "were"} there at its start ${there.length === 1 ? "does" : "do"} not block; \`cage check\` lists them.\n` };
      } else if (!found.implementation) strict = "a design error at the session start hid the rest of its check, and the project changed since";
      else {
        usable = found;
        now = snapshot;
      }
    }
  }

  const fingerprints = new Map<string, string>();
  const report = runCheck(options(), "implementation", usable ? { ...checkOptions, fingerprints } : checkOptions);
  let blocking = report.diagnostics.filter(isError);
  const notes: string[] = [];
  if (usable && now) {
    const identities = errorIdentities(blocking, fingerprints);
    // The check saw one state from start to end: its result is that state's, for the next session that starts there.
    const after = span("gate-snapshot", () => takeSnapshot(root, session!.context.exclude));
    if (!("problem" in after) && after.digest === now.digest) storeState(root, stateKey(now.digest, session!.context), identities, report.counts.implementations !== null);
    sweep(root);
    const remaining = new Map<string, number>();
    for (const identity of usable.errors) remaining.set(identity, (remaining.get(identity) ?? 0) + 1);
    const fresh: Diagnostic[] = [];
    const before: string[] = [];
    blocking.forEach((diagnostic, index) => {
      const left = remaining.get(identities[index]) ?? 0;
      if (left > 0) {
        remaining.set(identities[index], left - 1);
        before.push(identities[index]);
      } else fresh.push(diagnostic);
    });
    blocking = fresh;
    if (before.length > 0) notes.push(`cage gate: ${countByCode(before)} that ${before.length === 1 ? "was" : "were"} there when the session started ${before.length === 1 ? "does" : "do"} not block; \`cage check\` lists them.`);
    const gone = [...remaining.values()].reduce((sum, count) => sum + count, 0);
    if (gone > 0) notes.push(`cage gate: ${plural(gone, "error")} that ${gone === 1 ? "was" : "were"} there when the session started ${gone === 1 ? "is" : "are"} gone.`);
  }
  const tail = (released: boolean) => [...notes, ...(strict !== undefined && (released || blocking.length > 0) ? [`cage gate: every error blocks: ${strict}.`] : [])].map((line) => `${line}\n`).join("");

  if (blocking.length === 0) {
    fs.rmSync(counter, { force: true });
    return { exitCode: 0, feedback: tail(false) };
  }
  // A project right after `cage init` has no design yet: there is nothing to hold the agent to.
  if (blocking.every((diagnostic) => diagnostic.code === "E_NO_DESIGNS")) {
    fs.rmSync(counter, { force: true });
    return { exitCode: 0, feedback: "cage gate: no *.cage.mdx design yet, nothing to check.\n" };
  }

  const blockers = { ...report, diagnostics: blocking };
  let blocks = 0;
  try {
    blocks = Number(fs.readFileSync(counter, "utf8")) || 0;
  } catch {
    // No block in this session yet.
  }
  if (input.stop_hook_active && blocks >= MAX_BLOCKS) {
    return { exitCode: 0, feedback: `cage gate: \`cage check\` still fails after ${MAX_BLOCKS} attempts; letting the agent stop.\n${formatGateReport(blockers, maxDiagnostics, true)}${tail(true)}` };
  }
  try {
    fs.writeFileSync(counter, String(blocks + 1));
  } catch {
    // Without the counter the gate blocks every time; that is the safer failure.
  }
  return { exitCode: 2, feedback: `${formatGateReport(blockers, maxDiagnostics)}${tail(false)}` };
}

/** The hook's input from stdin, when there is any; a missing or malformed input changes nothing. */
export function parseHookInput(stdin: string | undefined): HookInput {
  if (!stdin) return {};
  try {
    const value: unknown = JSON.parse(stdin);
    if (typeof value !== "object" || value === null) return {};
    const { session_id, stop_hook_active, hook_event_name } = value as Record<string, unknown>;
    return {
      ...(typeof session_id === "string" ? { session_id } : {}),
      ...(typeof stop_hook_active === "boolean" ? { stop_hook_active } : {}),
      ...(typeof hook_event_name === "string" ? { hook_event_name } : {}),
    };
  } catch {
    return {};
  }
}
