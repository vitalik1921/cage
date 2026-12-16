import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCheck, type CheckOptions } from "./check.ts";
import { diagnosticIdentity, isError, type Diagnostic } from "./diagnostic.ts";
import { recordReads } from "./file-view.ts";
import type { ImplementationPhaseOptions } from "./implementation-phase.ts";
import { formatGateReport } from "./gate-report.ts";
import type { CheckReport } from "./check.ts";
import { delay, findState, settledInputs, storeState, sweep, usableRecord, type Identified, type SessionContext, type UsableRecord } from "./gate-session.ts";
import { fileClock, inputsUnchanged } from "./gate-snapshot.ts";
import { span } from "./profile.ts";
import { plural } from "./report.ts";

/**
 * Internal, for tests: how the last `runGate` of this process answered — from the session-start baseline unchanged,
 * from a checked state, by running the check with a record, or strict — with the error identities it used.
 */
export let gateTrace: { answer: "unchanged"; errors: string[] } | { answer: "stored" | "check"; errors: string[]; report: CheckReport; moved?: boolean } | { answer: "strict" } | undefined;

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
  /** Why a session started: `startup`, `resume`, `clear`, `compact` or `fork`. */
  source?: string;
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
  /** Until when (ms since the epoch) to wait for a baseline still being computed. */
  deadline: number;
  /** Internal, for tests: how long a Stop that ran the check waits after it, before it looks at the inputs again. */
  delayMs?: number;
}

/** What the identity of a diagnostic takes from the run: fingerprints of contracts and the text of changed locks. */
export interface IdentitySources {
  fingerprints: Map<string, string>;
  lockMaterial: Map<Diagnostic, string>;
}

export const identitySources = (): IdentitySources => ({ fingerprints: new Map(), lockMaterial: new Map() });

/** The identities of a report's errors, as the baseline holds them; source lines are read from the project as it is. */
export function errorIdentities(root: string, diagnostics: readonly Diagnostic[], sources: IdentitySources): string[] {
  const files = new Map<string, string[]>();
  const lineOf = (file: string, line: number) => {
    let lines = files.get(file);
    if (lines === undefined) {
      try {
        lines = fs.readFileSync(path.resolve(root, file), "utf8").split(/\r?\n/);
      } catch {
        lines = [];
      }
      files.set(file, lines);
    }
    return lines[line - 1] ?? "";
  };
  return diagnostics.filter(isError).map((diagnostic) => diagnosticIdentity(diagnostic, {
    fingerprint: (contract) => sources.fingerprints.get(contract),
    material: sources.lockMaterial.get(diagnostic),
    line: diagnostic.file !== undefined && diagnostic.line !== undefined ? lineOf(diagnostic.file, diagnostic.line) : undefined,
  }));
}

/** The check of the gate with what identifies its errors and every input it read. */
export function identifiedCheck(root: string, check: (sources: IdentitySources) => ReturnType<typeof runCheck>): { report: ReturnType<typeof runCheck>; identified: Identified } {
  const sources = identitySources();
  // The identities' source lines are read after the check, outside the record: the check read those files already.
  const { result: report, inputs, distrust } = recordReads(() => check(sources));
  return { report, identified: { errors: errorIdentities(root, report.diagnostics, sources), implementation: report.counts.implementations !== null, inputs, ...(distrust === undefined ? {} : { distrust }) } };
}

/** `3 errors (2 E_REVIEW_STALE, 1 E_TEST_MISSING)`, for identities, or for codes (`E_…`, `W_…`) as they are. */
function countByCode(identities: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const identity of identities) {
    const code = identity.startsWith("[") ? (JSON.parse(identity) as string[])[0] : identity;
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  const codes = [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([code, count]) => `${count} ${code}`);
  return `${plural(identities.length, "error")} (${codes.join(", ")})`;
}

/** One run of the gate's check: its options, and the session's side when the gate may lean on a session-start record. */
export interface GateRun {
  options: () => ImplementationPhaseOptions;
  checkOptions: CheckOptions;
  session?: GateSession;
}

/** What one run of the gate found: the report, the errors that block, the lines that count those of the start, why it is strict. */
interface Evaluation {
  report: CheckReport;
  blocking: Diagnostic[];
  notes: string[];
  strict?: string;
}

const NO_DESIGNS = "cage gate: no *.cage.mdx design yet, nothing to check.";

const onlyNoDesigns = (diagnostics: readonly Diagnostic[]) => diagnostics.length > 0 && diagnostics.every((diagnostic) => diagnostic.code === "E_NO_DESIGNS");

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
 *
 * `atStart` is the same run under the configuration the session started with, given when the configuration changed
 * during the session (`startConfiguration`): the errors it blocks on block too, and those only it reports are added to
 * the report with one line saying why. The run under the current configuration is then strict, as before.
 */
export function runGate(current: GateRun, input: HookInput, maxDiagnostics: number | "all" = "all", atStart?: GateRun, changeBlockers: readonly Diagnostic[] = []): GateResult {
  const id = (input.session_id ?? "session").replace(/[^A-Za-z0-9_-]/g, "");
  // Per project too: one session may stop at several projects of a monorepo, and each counts its own blocks.
  const root = path.resolve(current.session?.context.root ?? current.options().root);
  const project = crypto.createHash("sha256").update(root).digest("hex").slice(0, 12);
  const counter = path.join(os.tmpdir(), `cage-gate-${id}-${project}`);
  sweepCounters(os.tmpdir(), Date.now());
  gateTrace = undefined;

  const evaluated = evaluate(current, input, root);
  const trace = gateTrace;
  // The start's configuration blocks on what is new since the start under it; a project with no design under it
  // blocks nothing there, as everywhere.
  const started = atStart ? evaluate(atStart, input, root) : undefined;
  const startBlocking = started === undefined || "pass" in started || onlyNoDesigns(started.blocking) ? [] : started.blocking;
  /** Whether the start's configuration finds designs: then a current one that finds none still had something to check. */
  const startHasDesigns = started !== undefined && ("pass" in started ? !started.pass.startsWith(NO_DESIGNS) : !onlyNoDesigns(started.blocking));
  gateTrace = trace;
  if ("pass" in evaluated && startBlocking.length === 0 && changeBlockers.length === 0) {
    fs.rmSync(counter, { force: true });
    return { exitCode: 0, feedback: evaluated.pass };
  }
  const { report, blocking: currentBlocking, notes, strict } = "pass" in evaluated ? { report: undefined, blocking: [], notes: [], strict: undefined } : evaluated;
  // What only the start's configuration reports: a diagnostic the current check reports alike is not repeated.
  const reported = new Set(currentBlocking.map((diagnostic) => JSON.stringify(diagnostic)));
  const onlyAtStart = startBlocking.filter((diagnostic) => !reported.has(JSON.stringify(diagnostic)));
  let blocking = onlyNoDesigns(currentBlocking) && onlyAtStart.length > 0 ? [] : currentBlocking;
  // The change workflow's blockers (`cage change`): the active promise changed without a fresh design analysis, and
  // the like; they count with the others, three blocks and then the release.
  blocking = [...blocking, ...onlyAtStart, ...changeBlockers];

  // What `hooks.gate` left out is said where the gate blocks or lets the agent go with errors; a passing gate stays silent.
  const excluded = report?.scope.excluded;
  const codes = onlyAtStart.map((diagnostic) => diagnostic.code);
  // What the start's run says of itself where its errors block: why it was strict, and what it left out that the current
  // run did not.
  const startRun = started === undefined || "pass" in started ? undefined : started;
  const startExcluded = startRun?.report.scope.excluded;
  const startSituation = [
    ...(startRun?.strict !== undefined ? [`; every error blocks under it: ${startRun.strict}`] : []),
    ...(startExcluded !== undefined && startExcluded.groups.join() !== (excluded?.groups.join() ?? "") ? [`; not run under it (excluded by ${startExcluded.by}): ${startExcluded.groups.join(", ")}`] : []),
  ].join("");
  const tail = (released: boolean) => [
    ...notes,
    ...(excluded !== undefined && (released || blocking.length > 0) ? [`cage gate: not run (excluded by ${excluded.by}): ${excluded.groups.join(", ")}; \`cage check\` runs ${excluded.groups.length === 1 ? "it" : "them"}.`] : []),
    ...(onlyAtStart.length > 0 ? [`cage gate: the configuration changed during the session, and under the one it started with ${countByCode(codes)} block${codes.length === 1 ? "s" : ""} as well, listed above${startSituation}; a configuration changed on purpose takes effect in a new session or after /clear.`] : []),
    ...(strict !== undefined && (released || blocking.length > 0) ? [`cage gate: every error blocks: ${strict}.`] : []),
  ].map((line) => `${line}\n`).join("");

  if (blocking.length === 0) {
    fs.rmSync(counter, { force: true });
    return { exitCode: 0, feedback: tail(false) };
  }
  // A project right after `cage init` has no design yet: there is nothing to hold the agent to.
  if (onlyNoDesigns(blocking)) {
    fs.rmSync(counter, { force: true });
    // The current configuration finds no design, the start's finds some and was checked: there was something to check.
    if (startHasDesigns) return { exitCode: 0, feedback: "cage gate: the configuration changed during the session and finds no *.cage.mdx design; under the one it started with, which finds designs, nothing the session brought in blocks; a configuration changed on purpose takes effect in a new session or after /clear.\n" };
    return { exitCode: 0, feedback: `${NO_DESIGNS}\n` };
  }

  const blockers = { ...(report ?? ({} as CheckReport)), diagnostics: blocking };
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

/**
 * One run of the gate: answered from the session-start record when nothing changed since (`pass`: the feedback of a
 * passing Stop), or the report with the errors that block and the lines that go with them. Touches no block counter.
 */
function evaluate({ options, checkOptions, session }: GateRun, input: HookInput, root: string): Evaluation | { pass: string } {
  // Where the session started, when the gate can lean on it.
  let usable: UsableRecord | undefined;
  let strict: string | undefined;
  let now: { clock: bigint } | undefined;
  /** A baseline a worker is still computing: the Stop checks first and waits for it only when errors would block. */
  let pending = false;
  /** Nothing changed since the start: what was wrong then is all that is wrong now, and it does not block. */
  const unchanged = (there: readonly string[]): { pass: string } => {
    sweep(root);
    if (there.length > 0 && there.every((identity) => (JSON.parse(identity) as string[])[0] === "E_NO_DESIGNS")) return { pass: "cage gate: no *.cage.mdx design yet, nothing to check.\n" };
    return { pass: there.length === 0 ? "" : `cage gate: nothing changed since the session started; ${countByCode(there)} that ${there.length === 1 ? "was" : "were"} there at its start ${there.length === 1 ? "does" : "do"} not block; \`cage check\` lists ${there.length === 1 ? "it" : "them"}.\n` };
  };
  /** The file system's clock when the Stop began, for the settled rule of what it stores; a reason to be strict without it. */
  const state = (): { clock: bigint } | { reason: string } => {
    try {
      return { clock: fileClock(os.tmpdir()) };
    } catch {
      return { reason: "the system temporary directory cannot be written" };
    }
  };
  if (session && input.session_id !== undefined) {
    const found = span("gate-record", () => usableRecord(session.context, input.session_id!, session.deadline, false));
    // A null reason: no record of the project shows the hook is installed; strict, and silent about records as 1.0.x.
    if ("reason" in found) strict = found.reason ?? undefined;
    else {
      const taken = state();
      if ("reason" in taken) strict = taken.reason;
      else if ("pending" in found) {
        pending = true;
        now = taken;
      } else if (span("gate-inputs", () => inputsUnchanged(found.inputs))) {
        gateTrace = { answer: "unchanged", errors: found.errors };
        return unchanged(found.errors);
      }
      else if (!found.implementation) strict = "a design error at the session start hid the rest of its check, and the project changed since";
      else {
        usable = found;
        now = taken;
      }
    }
  }

  let report: ReturnType<typeof runCheck>;
  let blocking: Diagnostic[];
  const notes: string[] = [];
  if ((usable || pending) && now) {
    // A state checked before whose every input is as it was: its result is what the check would give now.
    const stored = span("gate-states", () => findState(session!.context));
    let identities: string[];
    if (stored) {
      report = stored.report;
      identities = stored.errors;
      gateTrace = { answer: "stored", errors: stored.errors, report: stored.report, moved: stored.moved };
    } else {
      const checked = identifiedCheck(root, (sources) => runCheck(options(), "implementation", { ...checkOptions, ...sources }));
      report = checked.report;
      identities = checked.identified.errors;
      if ((session!.delayMs ?? 0) > 0) delay(session!.delayMs!);
      // The check saw one state from start to end: its result is that state's, for a later Stop or session start.
      const inputs = settledInputs(checked.identified, now.clock);
      if (!("unsettled" in inputs)) storeState(session!.context, { implementation: checked.identified.implementation, errors: identities, inputs, report: JSON.parse(JSON.stringify(report)) as CheckReport });
      gateTrace = { answer: "check", errors: identities, report };
    }
    blocking = report.diagnostics.filter(isError);
    // The baseline was still being computed: a check with nothing that blocks needs none; with errors, the Stop waits
    // for it within what is left of its budget.
    if (pending && blocking.some((diagnostic) => diagnostic.code !== "E_NO_DESIGNS")) {
      const found = span("gate-record", () => usableRecord(session!.context, input.session_id!, session!.deadline));
      if ("reason" in found) strict = found.reason ?? undefined;
      else if ("pending" in found) strict = "the baseline of the session start was not ready in time";
      else if (inputsUnchanged(found.inputs)) {
        gateTrace = { answer: "unchanged", errors: found.errors };
        return unchanged(found.errors);
      }
      else if (!found.implementation) strict = "a design error at the session start hid the rest of its check, and the project changed since";
      else usable = found;
    }
    sweep(root);
    if (usable) {
      const remaining = new Map<string, number>();
      for (const identity of usable.errors) remaining.set(identity, (remaining.get(identity) ?? 0) + 1);
      const fresh: Diagnostic[] = [];
      const freshIdentities: string[] = [];
      const before: string[] = [];
      blocking.forEach((diagnostic, index) => {
        const left = remaining.get(identities[index]) ?? 0;
        if (left > 0) {
          remaining.set(identities[index], left - 1);
          before.push(identities[index]);
        } else {
          fresh.push(diagnostic);
          freshIdentities.push(identities[index]);
        }
      });
      blocking = fresh;
      // An error of the start with no current error about the same thing is gone; one with such an error under another
      // identity changed with the session's edits, and that error blocks. The same thing: code, file, contract and
      // invariant; for an error with neither contract nor invariant (a type error, a file-level error), code, file and
      // TypeScript code. Each error of the start is paired with at most one current error.
      const about = (identity: string) => {
        const fields = JSON.parse(identity) as unknown[];
        return JSON.stringify(fields[2] === null && fields[3] === null ? fields.slice(0, 5) : fields.slice(0, 4));
      };
      const unpaired = new Map<string, number>();
      for (const identity of freshIdentities) unpaired.set(about(identity), (unpaired.get(about(identity)) ?? 0) + 1);
      let gone = 0;
      let changed = 0;
      for (const [identity, count] of remaining) {
        for (let index = 0; index < count; index++) {
          const left = unpaired.get(about(identity)) ?? 0;
          if (left > 0) {
            unpaired.set(about(identity), left - 1);
            changed++;
          } else gone++;
        }
      }
      if (before.length > 0) notes.push(`cage gate: ${countByCode(before)} that ${before.length === 1 ? "was" : "were"} there when the session started ${before.length === 1 ? "does" : "do"} not block; \`cage check\` lists ${before.length === 1 ? "it" : "them"}.`);
      if (changed > 0) notes.push(`cage gate: ${plural(changed, "error")} that ${changed === 1 ? "was" : "were"} there when the session started changed with the session's edits and now ${changed === 1 ? "blocks" : "block"}.`);
      if (gone > 0) notes.push(`cage gate: ${plural(gone, "error")} that ${gone === 1 ? "was" : "were"} there when the session started ${gone === 1 ? "is" : "are"} gone.`);
    }
  } else {
    report = runCheck(options(), "implementation", checkOptions);
    blocking = report.diagnostics.filter(isError);
    gateTrace = { answer: "strict" };
  }
  return { report, blocking, notes, ...(strict === undefined ? {} : { strict }) };
}

/** The hook's input from stdin, when there is any; a missing or malformed input changes nothing. */
export function parseHookInput(stdin: string | undefined): HookInput {
  if (!stdin) return {};
  try {
    const value: unknown = JSON.parse(stdin);
    if (typeof value !== "object" || value === null) return {};
    const { session_id, stop_hook_active, hook_event_name, source } = value as Record<string, unknown>;
    return {
      ...(typeof session_id === "string" ? { session_id } : {}),
      ...(typeof stop_hook_active === "boolean" ? { stop_hook_active } : {}),
      ...(typeof hook_event_name === "string" ? { hook_event_name } : {}),
      ...(typeof source === "string" ? { source } : {}),
    };
  } catch {
    return {};
  }
}
