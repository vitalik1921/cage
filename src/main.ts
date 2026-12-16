import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { runCheck } from "./check.ts";
import { formatCodes } from "./codes.ts";
import { configFrom, defaultConfig, excludedBy, isMaxDiagnostics, MAX_DIAGNOSTICS_LIMIT, readConfig, withoutGroups, type Config } from "./config.ts";
import { isError, type Diagnostic } from "./diagnostic.ts";
import { DESIGN_SUFFIX, discoverDesigns, discoverSources } from "./discovery.ts";
import { activateDraft, checkDraft, createDraft, formatDraftReport, type DraftAction } from "./draft.ts";
import { DRAFT_SUFFIX, projectPathArgument } from "./draft-file.ts";
import { formatGraph, runGraph } from "./graph-command.ts";
import { formatContext, runContext } from "./context-command.ts";
import { formatMigration, migrateGherkin } from "./migrate.ts";
import { identifiedCheck, parseHookInput, runGate, type GateRun } from "./gate.ts";
import { claimWorker, computeBaseline, configDigest, DEFAULT_WAIT_MS, MAX_DELAY_MS, MAX_WAIT_MS, SLOT_WAIT_MS, startConfiguration, startExclusions, startSession, workerLimit, type SessionContext } from "./gate-session.ts";
import type { ImplementationPhaseOptions } from "./implementation-phase.ts";
import { formatInitReport, runInit, type Agent } from "./init.ts";
import { runLock } from "./lock-command.ts";
import { formatMutants, mutantsExitCode, runMutants } from "./mutants.ts";
import { openLockBase } from "./locks.ts";
import { acceptContracts, formatAcceptReport, formatRecordReport, recordVerdicts } from "./review-record.ts";
import { formatReviewIndexMarkdown, formatReviewMarkdown, runReview, runReviewIndex, type Included } from "./review.ts";
import { formatCheckReport, formatLockReport, limitCheckReport } from "./report.ts";
import { withFileView } from "./file-view.ts";
import { openStagedView } from "./staged-view.ts";
import { note, span } from "./profile.ts";
import { CHANGE_KINDS, ChangeInputError, changeGateDiagnostics, changeHook, changeSchema, changeStatus, closeChange, formatChangeStatus, readChange, recordInput, resolveChangeId, sessionBaseline, shownInSession, startChange, startChangeSession, verifyChange, type ChangeKind, type ChangeProject } from "./change.ts";
import { loadTypeScript, type TypeScript } from "./typescript.ts";
import { formatDiagnostic } from "./report.ts";

export interface CliIo {
  cwd: string;
  /** What was piped in, for `gate`; undefined when stdin is a terminal. */
  stdin?: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /**
   * Asks the person at the terminal: writes the question to stderr and
   * returns the line typed, or null at the end of input. Undefined when
   * nobody can answer, such as in a pipe or in CI.
   */
  ask?: (question: string) => string | null;
  /**
   * Starts this CLI again in the background, detached, with these arguments and these variables added to the
   * environment, its stdio ignored; returns its process id. For the gate's session-start worker; undefined where
   * no process can be started, such as in a test that runs the CLI in-process.
   */
  startWorker?: (args: readonly string[], env: Readonly<Record<string, string>>) => number | undefined;
}

const USAGE = `Usage: cage <command> [options]

Commands:
  init                  Write .cage/config.json and set the Stop gate up: --agent claude, codex, or none;
                        without --agent it asks in a terminal and fails elsewhere
  check                 Check the designs, the implementations, the test links, the locks and the reviews
  check --phase lint    Check core design lint and document syntax, without type checking
  check --phase design  Check only the designs: documents, contracts, tags, references and types
  check --base <rev>    Also require every lock recorded at that Git revision (for CI: --base origin/main)
  check --staged        Check what the Git index holds (the next commit) instead of the working tree; writes nothing
  migrate gherkin <module-dir...>
                        Propose JSDoc rules as Gherkin through drafts; --dry-run prints content diffs
  graph [Name]          Declared contract/family and module type dependencies; --used-by reverses traversal;
                        --depth <n> bounds a named query; --format text|json|mermaid
  context <name...>     What to read before changing a contract: the overview and the sections of .cage/context.md that link
                        it, its design text, rules and examples, its dependencies, consumers and linked tests; writes nothing
  context --files <path...>
                        The same for the contracts the files implement (@implements) or test (@tests); paths relative to the root
  lock                  Record the declarations marked @final or @extendable in .cage/lock.json
  review                Suggested review groups and commands, plus the contracts without a fresh recorded review, what changed since the
                        recorded one and which invariants it touches; --all lists every contract. markdown (default) or json
  review <name...>      The material of the named contracts, one packet each, with the verdict template at the end;
                        --files changed (default): the lines that changed since the recorded review, everything when there
                        is none; --files all: every file whole; --files none: references only
  review --record <f>   Record the verdicts in <f> (json, the shape the review asks for; relative to the current directory) in .cage/review.json
  review --accept [name...]
                        Accept the material of the contracts as it is now without a review, in .cage/review.json: check asks for none
                        until it changes, and counts them apart from reviewed ones. Without names, every contract in need of a review;
                        --all for every contract, replacing recorded verdicts too
  draft create <design> Write <name>.cage.draft.mdx next to the design <name>.cage.mdx: a copy of it, or a new design when there
                        is none; the header records the target and the SHA-256 it was created from. Nothing is overwritten
  draft check <draft>   Check the draft in memory in place of its design: designs, consumers and locks; not implementations,
                        tests or reviews. Writes nothing
  draft activate <draft>
                        Check it, then replace the design with it (header removed) and remove the draft, only while the design
                        is still the one the draft was created from. Records no lock and no review
                        Paths are relative to the project root; drafts are never designs for check, gate, lock or review
  gate                  Stop hook for an agent's environment: the full check; only errors block (exit 2,
                        only blocking diagnostics and guidance on stderr); after 3 blocks in one session the agent may stop. Reads the hook's JSON on stdin
                        With --session-start (the SessionStart hook) it records where the session started, when it starts or
                        is cleared (prints nothing, exits 0); at the stop of that session only the errors it brought in block
  mutants <before.json> <after.json>
                        Compare two recorded Stryker reports (mutation-testing-report-schema JSON) of the same implementation:
                        mutants killed before and surviving after (lost detection), and the rule each lost one is linked to
                        through the test that killed it, where that is proven; runs nothing, writes nothing; exit 1 on a loss
  change start <Name...> [--kind feature|repair|refactor|migration|read-only] [--id <id>]
                        Start (or continue) the workflow of one change in .cage/changes/<id>.json and print its phases
  change status|verify [--id <id>]
                        The phases — discovery, clarify, design, plan, implement, verify, review — with what is next, the skill
                        it needs and why anything is blocked; verify runs the check for the change's contracts
  change record <file|-> [--id <id>]
                        Record a design analysis, an answer of the person, a plan, a finished step or per-rule verdicts
                        (cage change schema <kind> prints the shape); the command checks structure and freshness
  change close --id <id>
                        Remove the change's record
  change hook           PreToolUse/PostToolUse hook of an agent's file tools; reads the hook's JSON on stdin
  codes                 What every diagnostic code means and what to do about it; a diagnostic line itself names only the thing and the place

Options:
  --root <path>     Project root (default: the current directory)
  --config <path>   Configuration file, relative to the project root (default: .cage/config.json if present)
  --format <format> Report format: text (default) or json; for review markdown (default) or json
  --max-diagnostics <n|all>
                    check, gate: show at most n groups in text (individual diagnostics in JSON), count omitted violations by code
                    (default: "maxDiagnostics" in the configuration, 50)
  --all             review: list every contract, not only those in need of a review
  --files <mode>    review <name...>: changed (default), context (experimental), all or none
  --agent <name>    init: claude, codex or none; may be repeated (claude and codex)
  --test-adapter <name>  init: node:test or vitest (default: vitest when package.json depends on it)
  --session-start   gate: the SessionStart hook's run (records where the session started; prints nothing, exits 0)
  --kind <kind>     change start: feature (default), repair, refactor, migration or read-only
  --id <id>         change: which change; the only open one by default
  -h, --help        Show this help
  --version         Show the version

Exit codes: 0 success; 1 rule violations; 2 invalid arguments, configuration or environment;
130 init cancelled at its question.
For gate: 0 the agent may stop, 2 it may not (the hook protocol).
`;

class UsageError extends Error {}

/**
 * Runs the CLI and returns the exit code. Reports go to stdout, usage and internal errors to stderr.
 * @implements Cli
 */
export function runCli(argv: readonly string[], io: CliIo): number {
  // A session-start hook's stdout goes into the agent's context, and a failing one is shown to the person as a failure:
  // it prints nothing and ends with 0, whatever happens.
  if (argv.includes("gate") && (argv.includes("--session-start") || parseHookInput(io.stdin).hook_event_name === "SessionStart")) {
    runReporting(argv, { ...io, stdout: () => {}, stderr: () => {} });
    return 0;
  }
  return runReporting(argv, io);
}

function runReporting(argv: readonly string[], io: CliIo): number {
  try {
    return run(argv, io);
  } catch (cause) {
    if (cause instanceof UsageError) {
      io.stderr(`cage: ${cause.message}\nRun \`cage --help\` for usage.\n`);
    } else if (cause instanceof Error && "syscall" in cause) {
      // A file system failure, such as a directory that cannot be read: the message names the path.
      io.stderr(`cage: ${cause.message}\n`);
    } else {
      io.stderr(`cage: internal error: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}\n`);
    }
    return 2;
  }
}

function run(argv: readonly string[], io: CliIo): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      tokens: true,
      options: {
        root: { type: "string" },
        config: { type: "string" },
        format: { type: "string" },
        phase: { type: "string" },
        base: { type: "string" },
        staged: { type: "boolean" },
        all: { type: "boolean" },
        record: { type: "string" },
        accept: { type: "boolean" },
        files: { type: "string" },
        "dry-run": { type: "boolean" },
        "used-by": { type: "boolean" },
        depth: { type: "string" },
        "max-diagnostics": { type: "string" },
        "session-start": { type: "boolean" },
        agent: { type: "string", multiple: true },
        "test-adapter": { type: "string" },
        kind: { type: "string" },
        id: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean" },
      },
    });
  } catch (cause) {
    throw new UsageError((cause as Error).message);
  }
  const { values, positionals, tokens } = parsed;

  if (values.help) {
    io.stdout(USAGE);
    return 0;
  }
  if (values.version) {
    io.stdout(`${readVersion()}\n`);
    return 0;
  }

  const [command, ...extra] = positionals;
  if (command === undefined) throw new UsageError("Missing command.");
  const COMMANDS = ["init", "check", "lock", "review", "gate", "codes", "draft", "migrate", "graph", "context", "mutants", "change"];
  if (!COMMANDS.includes(command)) throw new UsageError(`Unknown command "${command}".`);
  if (command !== "init" && (values.agent !== undefined || values["test-adapter"] !== undefined)) throw new UsageError("--agent and --test-adapter are options of the init command.");
  const agents = new Set<Agent>();
  for (const agent of values.agent ?? []) {
    if (agent === "claude" || agent === "codex") agents.add(agent);
    else if (agent !== "none") throw new UsageError(`Unknown agent "${agent}"; expected claude, codex or none.`);
  }
  if (values.agent?.includes("none") && agents.size > 0) throw new UsageError("--agent none means no Stop gate; do not combine it with an agent.");
  const testAdapter = values["test-adapter"];
  if (testAdapter !== undefined && testAdapter !== "node:test" && testAdapter !== "vitest") throw new UsageError(`Unknown test adapter "${testAdapter}"; expected node:test or vitest.`);
  if (!["review", "draft", "migrate", "graph", "context", "mutants", "change"].includes(command) && extra.length > 0) throw new UsageError(`Unexpected argument "${extra[0]}".`);
  if (command !== "change" && (values.kind !== undefined || values.id !== undefined)) throw new UsageError("--kind and --id are options of the change command.");
  if (command === "change") parseChangeArguments(extra, values);
  if (command !== "migrate" && values["dry-run"] !== undefined) throw new UsageError("--dry-run is an option of migrate gherkin.");
  if (command !== "graph" && (values["used-by"] !== undefined || values.depth !== undefined)) throw new UsageError("--used-by and --depth are options of graph.");
  if (command === "graph" && (extra.length > 1 || extra.some(name => !name.trim()))) throw new UsageError("graph takes at most one contract or family name.");
  if (command === "graph" && extra.length === 0 && (values["used-by"] || values.depth !== undefined)) throw new UsageError("--used-by and --depth need a contract or family name.");
  const depth = values.depth === undefined ? undefined : Number(values.depth);
  if (values.depth !== undefined && (!/^\d+$/.test(values.depth) || !Number.isSafeInteger(depth))) throw new UsageError("--depth needs a non-negative safe integer.");
  const modules = command === "migrate" ? parseMigrationArguments(extra) : undefined;
  const draft = command === "draft" ? parseDraftArguments(extra) : undefined;
  if (command !== "review" && values.all) throw new UsageError("--all is an option of the review command.");
  if (command === "review" && values.all && extra.length > 0) throw new UsageError("--all reviews every contract; do not name contracts with it.");
  if (command !== "review" && values.record !== undefined) throw new UsageError("--record is an option of the review command.");
  if (values.record !== undefined && (values.all || extra.length > 0)) throw new UsageError("--record takes the verdicts file only; the contracts are those in it.");
  if (values.record !== undefined && values.record.trim() === "") throw new UsageError("--record needs the path of a verdicts file.");
  if (command !== "review" && values.accept) throw new UsageError("--accept is an option of the review command.");
  // With --files every argument is a file; a name written before it would be read as one, so a mix is refused.
  const filesAt = tokens.find((token) => token.kind === "option" && token.name === "files")?.index;
  if (command === "context" && filesAt !== undefined && tokens.filter((token) => token.kind === "positional").slice(1).some((token) => token.index < filesAt)) throw new UsageError("context takes names or --files <path...>, not both; with --files every argument is a file.");
  const contextFiles = command === "context" && values.files !== undefined ? parseContextFiles([values.files, ...extra]) : undefined;
  if (command === "context" && contextFiles === undefined && (extra.length === 0 || extra.some((name) => !name.trim()))) throw new UsageError("context needs the names of contracts or families, or --files with project files.");
  if (values.files !== undefined && command !== "context" && (command !== "review" || values.record !== undefined || values.accept || extra.length === 0)) throw new UsageError("--files is an option of review with the names of contracts.");
  if (values.files !== undefined && command === "review" && values.files !== "all" && values.files !== "changed" && values.files !== "context" && values.files !== "none") throw new UsageError(`Unknown --files mode "${values.files}"; expected changed, context, all or none.`);
  if (values.accept && values.record !== undefined) throw new UsageError("--accept records acceptances, --record a reviewer's verdicts; pass one of them.");
  if (command !== "check" && command !== "gate" && values["max-diagnostics"] !== undefined) throw new UsageError("--max-diagnostics is an option of the check and gate commands.");
  const maxDiagnostics = parseMaxDiagnostics(values["max-diagnostics"]);
  if (command !== "check" && values.phase !== undefined) throw new UsageError("--phase is an option of the check command.");
  if (command !== "gate" && values["session-start"]) throw new UsageError("--session-start is an option of the gate command.");
  if (command !== "check" && command !== "gate" && values.base !== undefined) throw new UsageError("--base is an option of the check and gate commands.");
  if (command === "gate" && values.format !== undefined) throw new UsageError("gate has no --format: its report goes to the agent as text.");
  if (command === "gate" && values.staged !== undefined) throw new UsageError("gate has no --staged: the Stop hook checks the working tree; use check --staged for what the next commit holds.");
  if (command !== "check" && values.staged !== undefined) throw new UsageError("--staged is an option of the check command.");
  if (values.base !== undefined && values.base.trim() === "") throw new UsageError("--base needs a Git revision, such as origin/main.");
  if (values.root !== undefined && values.root.trim() === "") throw new UsageError("--root needs the path of the project directory.");
  if (values.config !== undefined && values.config.trim() === "") throw new UsageError("--config needs the path of a configuration file.");
  if (command === "check") {
    if (values.phase !== undefined && values.phase !== "design" && values.phase !== "implementation" && values.phase !== "lint") {
      throw new UsageError(`Unknown phase "${values.phase}"; expected design, implementation or lint.`);
    }
  }

  if (values.phase === "lint" && values.base !== undefined) throw new UsageError("--base does not apply to the lint phase; locks are not checked.");

  if (command === "mutants" && (extra.length !== 2 || extra.some((file) => !file.trim()))) throw new UsageError("mutants needs two Stryker reports: the one before the change of the tests and the one after.");
  if (command === "codes") {
    // The legend is the same for every project: the global options are accepted, the commands' own are not.
    if ([values.format, values.phase, values.base, values.staged, values.all, values.record, values.accept, values.files, values["max-diagnostics"]].some((value) => value !== undefined)) throw new UsageError("codes takes no options but --root and --config.");
    io.stdout(formatCodes());
    return 0;
  }
  const formats = command === "graph" ? ["text", "json", "mermaid"] : command === "context" ? ["text", "markdown", "json"] : command === "review" && values.record === undefined && !values.accept ? ["markdown", "json"] : ["text", "json"];
  const format = values.format ?? formats[0];
  if (!formats.includes(format)) {
    const what = command === "review" ? (values.accept ? "review --accept" : values.record === undefined ? "the review packet" : "review --record") : command;
    throw new UsageError(`Unknown format "${format}" for ${what}; expected ${formats.join(" or ")}.`);
  }

  const root = path.resolve(io.cwd, values.root ?? ".");
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new UsageError(`The project root "${root}" is not a directory.`);

  if (command === "init") {
    if (values.config !== undefined) throw new UsageError("init writes the default configuration file; --config does not apply.");
    let chosen: Agent[] = [...agents];
    if (values.agent === undefined) {
      if (!io.ask) throw new UsageError("init sets the Stop gate up for an agent and asks which one only in a terminal; pass --agent claude, --agent codex (both may be given) or --agent none.");
      const answer = askAgents(io, io.ask);
      if (answer === null) {
        io.stderr("cage: init cancelled; nothing was written.\n");
        return CANCELLED;
      }
      chosen = answer;
    }
    const report = runInit({ root, agents: chosen, testAdapter });
    io.stdout(format === "json" ? `${JSON.stringify(report, null, 2)}\n` : formatInitReport(report));
    return exitCode(report.diagnostics);
  }

  if (command === "check" && values.staged) {
    // The index's view is opened before anything is read; every read of the check then goes through it.
    const opened = span("open-index", () => openStagedView(root));
    if ("problem" in opened) {
      const refusal: Diagnostic = { code: "E_ENVIRONMENT", severity: "error", message: `cannot check the Git index: ${opened.problem}` };
      return runCheckCommand(io, root, values, format, maxDiagnostics, [refusal]);
    }
    return withFileView(opened.view, () => runCheckCommand(io, root, values, format, maxDiagnostics));
  }
  if (command === "check") return runCheckCommand(io, root, values, format, maxDiagnostics);

  // The base is resolved to a commit before anything else is read; what is wrong with it is reported where locks are compared.
  const base = command === "gate" ? values.base : undefined;
  const lockBase = base === undefined ? undefined : span("open-base", () => openLockBase(root, base));
  const configRead = span("config", () => readConfig(root, values.config));
  const { config, diagnostics } = configFrom(configRead.read, configRead.file);
  const print = (report: { diagnostics: Diagnostic[] }, text: string) => {
    io.stdout(format === "json" ? `${JSON.stringify(report, null, 2)}\n` : text);
    return exitCode(report.diagnostics);
  };
  if (command === "change") return runChangeCommand(io, root, config, diagnostics, extra, values, format);
  if (modules) {
    const report = migrateGherkin({ root, config, problems: diagnostics }, modules, values["dry-run"] ?? false);
    const project = [...(values.root === undefined ? [] : ["--root", values.root]), ...(values.config === undefined ? [] : ["--config", values.config])];
    return print(report, formatMigration(report, project));
  }
  if (draft) {
    // Before the scope below: create needs no discovery, and check and activate discover with the candidate in place.
    const options = { root, config, problems: diagnostics };
    const run = draft.action === "create" ? createDraft : draft.action === "check" ? checkDraft : activateDraft;
    const report = run(options, draft.file);
    const project = [...(values.root === undefined ? [] : ["--root", values.root]), ...(values.config === undefined ? [] : ["--config", values.config])];
    return print(report, formatDraftReport(report, project));
  }
  if (command === "gate") {
    const input = parseHookInput(io.stdin);
    const base = lockBase === undefined ? null : "sha" in lockBase.revision ? lockBase.revision.sha : `!${lockBase.ref}`;
    /**
     * The gate's run under one configuration: its context (the digest keys records and states), the groups it leaves
     * out — each its own setting turned off; what `hooks.gate` excludes, and for a Stop only what it excluded at the
     * session start as well (set below, before the check runs) — and the check's options, built once when first needed.
     */
    const runUnder = (config: Config, problems: Diagnostic[], digest: string, configuration?: SessionContext["configuration"]) => {
      const context: SessionContext = { root, version: readVersion(), config: digest, base, exclude: excludedBy(config, "gate"), ...(configuration ? { configuration } : {}) };
      let excluded = [...context.exclude!];
      const narrowed = () => ({ config: withoutGroups(config, excluded), excluded: { by: "hooks.gate", groups: excluded } });
      let options: ImplementationPhaseOptions | undefined;
      const gateOptions = () => (options ??= (() => {
        const scope = scopeOf(root, config, problems);
        const sources = problems.length > 0 ? { implementations: [], tests: [] } : span("discover-sources", () => discoverSources(root, config));
        const run = narrowed().config;
        return { ...scope, sources, testAdapter: config.testAdapter, coverage: run.coverage, examples: run.examples, lint: run.lint, reviewScope: reviewScopeOf(config) };
      })());
      return {
        context,
        gateOptions,
        checkOptions: () => ({ lockBase, review: narrowed().config.review, excluded: narrowed().excluded }),
        /** For a Stop: what is left out is held to the session's start (`startExclusions`). */
        holdExclusions: (session: string | undefined) => {
          excluded = startExclusions(context, session);
          return excluded;
        },
      };
    };
    const current = runUnder(config, diagnostics, configDigest(values.config ?? null, { config, diagnostics }), { path: values.config ?? null, ...configRead });
    const { context, gateOptions } = current;
    // The identities of the errors of the state as it is, with what the check read: what a session-start baseline holds.
    const identify = () => identifiedCheck(root, (sources) => runCheck(gateOptions(), "implementation", { ...current.checkOptions(), ...sources }));
    // Internal: the background worker a SessionStart started — a run without hook input that shows the token the
    // start wrote, the first to show it (`claimWorker`); anyone else is the gate — and the knobs of the tests
    // (documented as internal), each capped so that a Stop stays inside the hook's timeout.
    const env = process.env;
    const token = env.CAGE_GATE_WORKER;
    const workerSession = env.CAGE_GATE_SESSION;
    const capped = (value: string | undefined, most: number) => {
      const number = wholeNumber(value);
      return number === undefined ? undefined : Math.min(number, most);
    };
    const hookInput = (io.stdin ?? "").trim() !== "";
    if (!hookInput && !values["session-start"] && token !== undefined && workerSession !== undefined && claimWorker(workerSession, root, token)) {
      span("gate-worker", () => computeBaseline(context, workerSession, identify, { delayMs: capped(env.CAGE_GATE_WORKER_DELAY_MS, MAX_DELAY_MS) ?? 0, workers: workerLimit(env.CAGE_GATE_WORKERS), slotWaitMs: capped(env.CAGE_GATE_SLOT_WAIT_MS, SLOT_WAIT_MS) }));
      return 0;
    }
    if (values["session-start"] || input.hook_event_name === "SessionStart") {
      const session = input.session_id;
      if (diagnostics.length === 0) {
        try {
          span("change-session-start", () => startChangeSession(root, config, session, input.source));
        } catch {
          // The gate then compares with HEAD, as for a session without a start.
        }
      }
      span("gate-session-start", () => startSession(context, session, input.source, (token) => {
        if (env.CAGE_GATE_SYNC_WORKER === "1") {
          if (claimWorker(session!, root, token)) computeBaseline(context, session!, identify, { workers: workerLimit(env.CAGE_GATE_WORKERS), slotWaitMs: capped(env.CAGE_GATE_SLOT_WAIT_MS, SLOT_WAIT_MS) });
          return process.pid;
        }
        return io.startWorker?.(argv.filter((argument) => argument !== "--session-start"), { CAGE_GATE_WORKER: token, CAGE_GATE_SESSION: session! });
      }));
      return 0;
    }
    // The wait for a baseline is bounded by the gate's own budget and by a deadline a caller shares across projects.
    const waitUntil = wholeNumber(env.CAGE_GATE_WAIT_UNTIL);
    const deadline = Math.min(Date.now() + (capped(env.CAGE_GATE_WAIT_MS, MAX_WAIT_MS) ?? DEFAULT_WAIT_MS), waitUntil === undefined ? Infinity : waitUntil * 1000);
    const delayMs = capped(env.CAGE_GATE_STOP_DELAY_MS, MAX_DELAY_MS);
    // A change of hooks.gate during the session never narrows its gate: only what it excluded at the start as well stays out.
    const excluded = span("gate-exclusions", () => current.holdExclusions(input.session_id));
    if (excluded.length > 0) note("excluded", { by: "hooks.gate", groups: excluded });
    const run = (under: ReturnType<typeof runUnder>): GateRun => ({ options: under.gateOptions, checkOptions: under.checkOptions(), session: { context: under.context, deadline, delayMs } });
    // A configuration changed during the session never lets a Stop pass what the start's would block: the Stop checks
    // under the start's configuration too, with the start's exclusions, and blocks when either check does.
    const started = span("gate-start-config", () => startConfiguration(context, input.session_id));
    let atStart: GateRun | undefined;
    if (started) {
      const under = runUnder(started.config, started.diagnostics, started.digest);
      under.holdExclusions(input.session_id);
      atStart = run(under);
    }
    // The change workflow: the active promise against the session's start (or HEAD), whatever edited it. A failure of
    // its own never blocks a stop; the check above still does.
    // Like the check, it runs under the configuration the session started with too: turning "change" off during the
    // session never lets a Stop pass what the start's configuration would block.
    const changeBlockers = diagnostics.length > 0 ? [] : span("gate-change", () => {
      try {
        // The designs are read with the start's patterns, so that narrowing them removes no promise, under the stricter
        // of the two change policies.
        const atStart = started && started.diagnostics.length === 0 ? started.config : undefined;
        const strictest = <T extends string>(order: readonly T[], a: T | undefined, b: T | undefined): T => order[Math.min(order.indexOf(a ?? order[0]!), order.indexOf(b ?? order[0]!))]!;
        const settings: Config = atStart === undefined ? config : {
          ...config, designs: atStart.designs, exclude: atStart.exclude,
          change: { ...atStart.change, ...config.change, design: strictest<"require" | "warn" | "off">(["require", "warn", "off"], atStart.change?.design, config.change?.design), review: strictest<"changed" | "off">(["changed", "off"], atStart.change?.review ?? "off", config.change?.review ?? "off") },
        };
        return changeGateDiagnostics(changeProjectOf(root, settings, []), sessionBaseline(root, settings, input.session_id)).filter(isError);
      } catch {
        return [];
      }
    });
    const { exitCode, feedback } = span("gate", () => runGate(run(current), input, maxDiagnostics ?? config.maxDiagnostics, atStart, changeBlockers));
    if (feedback !== "") io.stderr(feedback);
    return exitCode;
  }
  if (command === "mutants") {
    // Read-only: two recorded reports; the project's test links are read only to attribute a lost detection.
    const project = () => {
      const sources = discoverSources(root, config);
      return { ...scopeOf(root, config, diagnostics), sources, testAdapter: config.testAdapter, coverage: config.coverage, examples: config.examples, reviewScope: reviewScopeOf(config) };
    };
    const [before, after] = extra.map((given) => ({ given, file: path.resolve(io.cwd, given) }));
    const report = runMutants({ root, before, after, project, problems: diagnostics });
    io.stdout(format === "json" ? `${JSON.stringify(report, null, 2)}\n` : formatMutants(report));
    return mutantsExitCode(report);
  }
  const scope = scopeOf(root, config, diagnostics);
  const reviewScope = reviewScopeOf(config);

  if (command === "graph") {
    const report = runGraph(scope, { name: extra[0], usedBy: values["used-by"], depth });
    return print(report, formatGraph(report, format === "mermaid" ? "mermaid" : "text"));
  }
  if (command === "context") {
    // Read-only: the designs, implementations and test links; nothing of reviews, locks or lint, nothing written.
    const sources = diagnostics.length > 0 ? { implementations: [], tests: [] } : discoverSources(root, config);
    const report = runContext({ ...scope, sources, testAdapter: config.testAdapter, coverage: config.coverage, examples: config.examples, reviewScope }, contextFiles ? { files: contextFiles } : { names: [...new Set(extra)] });
    io.stdout(format === "json" ? `${JSON.stringify(report, null, 2)}\n` : formatContext(report));
    return exitCode(report.diagnostics) === 2 ? 2 : report.ok ? 0 : 1;
  }
  if (command === "lock") {
    const report = runLock(scope);
    return print(report, formatLockReport(report));
  }
  if (command === "review") {
    const sources = diagnostics.length > 0 ? { implementations: [], tests: [] } : discoverSources(root, config);
    const phaseOptions = { ...scope, sources, testAdapter: config.testAdapter, coverage: config.coverage, examples: config.examples, reviewScope };
    if (values.record !== undefined) {
      const report = recordVerdicts(phaseOptions, path.resolve(io.cwd, values.record));
      return print(report, formatRecordReport(report));
    }
    if (values.accept) {
      const report = acceptContracts(phaseOptions, extra.length > 0 ? extra : values.all ? "all" : "needed");
      return print(report, formatAcceptReport(report));
    }
    // Without names the index; with names the packets. An export succeeds with structural errors in the material; it fails when it could not be made.
    const report = extra.length > 0 ? runReview(phaseOptions, extra, values.files as Included | undefined) : runReviewIndex(phaseOptions, values.all ? "all" : "needed");
    io.stdout(format === "json" ? `${JSON.stringify(report, null, 2)}\n` : "included" in report ? formatReviewMarkdown(report) : formatReviewIndexMarkdown(report));
    return exitCode(report.diagnostics) === 2 ? 2 : report.ok ? 0 : 1;
  }
  throw new UsageError(`Unknown command "${command}".`);
}

/**
 * `check`, from the configuration to the printed report. `refused` is why the index cannot be checked (`--staged`): the
 * only diagnostic then, with the defaults and nothing discovered, as an unusable configuration is reported.
 */
function runCheckCommand(io: CliIo, root: string, values: { config?: string; base?: string; phase?: string; staged?: boolean }, format: string, maxDiagnostics: Config["maxDiagnostics"] | undefined, refused?: Diagnostic[]): number {
  // The base is resolved to a commit before anything else is read; what is wrong with it is reported where locks are compared.
  const lockBase = values.base === undefined || refused ? undefined : span("open-base", () => openLockBase(root, values.base!));
  const { config, diagnostics } = refused ? { config: defaultConfig, diagnostics: refused } : span("config", () => {
    const { read, file } = readConfig(root, values.config);
    return configFrom(read, file);
  });
  const scope = {
    root,
    tsconfig: config.tsconfig,
    designImportableTypes: config.designImportableTypes,
    // With an unusable configuration there is no scope: only its errors are reported.
    designs: diagnostics.length > 0 ? [] : span("discover-designs", () => discoverDesigns(root, config)),
    designPatterns: config.designs,
    problems: diagnostics,
  };
  // Review fingerprints skip what the project excludes from its scope, and what it excludes from them on top.
  const reviewScope = { ...config.reviewDependencies, exclude: [...config.exclude, ...config.reviewDependencies.exclude] };
  const phase = values.phase === "lint" ? "lint" : values.phase === "design" ? "design" : "implementation";
  // A pre-commit run (`--staged`) leaves out what `hooks.preCommit` excludes, from the full check only: the design phase
  // runs none of the groups, and a lint phase that excludes lint would run nothing.
  const preCommit = values.staged === true && !refused ? excludedBy(config, "preCommit") : [];
  if (phase === "lint" && preCommit.includes("lint")) throw new UsageError("check --staged --phase lint runs only lint, which hooks.preCommit excludes: nothing would run.");
  const excluded = phase === "implementation" ? preCommit : [];
  if (excluded.length > 0) note("excluded", { by: "hooks.preCommit", groups: excluded });
  // An excluded group is its own setting turned off, for this run only; the base comparison keeps the configuration as it is.
  const run = withoutGroups(config, excluded);
  // Design and lint do not look at implementation/test files, so they do not search for them either.
  const sources = phase !== "implementation" || diagnostics.length > 0 ? { implementations: [], tests: [] } : span("discover-sources", () => discoverSources(root, config));
  const report = span("check", () => runCheck({ ...scope, sources, testAdapter: config.testAdapter, coverage: run.coverage, examples: run.examples, lint: run.lint, reviewScope }, phase, { lockBase, review: run.review, compareGuarantees: true, config, staged: values.staged === true && !refused, excluded: { by: "hooks.preCommit", groups: excluded } }));
  // What is shown is limited; the exit code is of everything that was found. JSON limits single diagnostics, text groups.
  const max = maxDiagnostics ?? config.maxDiagnostics;
  io.stdout(span("format-report", () => format === "json" ? `${JSON.stringify(limitCheckReport(report, max), null, 2)}\n` : formatCheckReport(report, max)));
  return exitCode(report.diagnostics);
}

/** The designs of the scope: none with an unusable configuration, since only its errors are reported. */
function scopeOf(root: string, config: Config, problems: Diagnostic[]) {
  return {
    root,
    tsconfig: config.tsconfig,
    designImportableTypes: config.designImportableTypes,
    designs: problems.length > 0 ? [] : span("discover-designs", () => discoverDesigns(root, config)),
    designPatterns: config.designs,
    problems,
  };
}

const CHANGE_ACTIONS = ["start", "status", "record", "verify", "close", "schema", "hook"];

/** `change <action> …`: the form only; what the names and files mean is the command's to say. */
function parseChangeArguments(extra: readonly string[], values: { kind?: string; id?: string; format?: string }): void {
  const [action, ...rest] = extra;
  if (action === undefined || !CHANGE_ACTIONS.includes(action)) throw new UsageError(`change needs an action: ${CHANGE_ACTIONS.join(", ")}.`);
  if (action !== "start" && values.kind !== undefined) throw new UsageError("--kind is an option of change start.");
  if (values.kind !== undefined && !(CHANGE_KINDS as readonly string[]).includes(values.kind)) throw new UsageError(`Unknown change kind "${values.kind}"; expected ${CHANGE_KINDS.join(", ")}.`);
  if (values.id !== undefined && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(values.id)) throw new UsageError("--id needs lowercase letters, digits and dashes.");
  if (action === "start" && (rest.length === 0 || rest.some((name) => !/^[A-Z][\p{ID_Continue}$]*$/u.test(name)))) throw new UsageError("change start needs the names of the contracts the change is about.");
  if (action === "record" && rest.length !== 1) throw new UsageError("change record needs one file, or - for stdin.");
  if (action === "schema" && rest.length !== 1) throw new UsageError("change schema needs a record kind.");
  if (action === "close" && values.id === undefined) throw new UsageError("change close needs --id.");
  if (["status", "verify", "close", "hook"].includes(action) && rest.length > 0) throw new UsageError(`Unexpected argument "${rest[0]}".`);
  if (action === "hook" && (values.id !== undefined || values.format !== undefined)) throw new UsageError("change hook reads the hook's JSON on stdin and takes no --id or --format.");
}

/** The project as `cage change` and the gate's change check use it: each costly part built on first use. */
function changeProjectOf(root: string, config: Config, problems: Diagnostic[]): ChangeProject {
  let ts: TypeScript | undefined;
  const phase = () => ({
    ...scopeOf(root, config, problems), sources: problems.length > 0 ? { implementations: [], tests: [] } : discoverSources(root, config),
    testAdapter: config.testAdapter, coverage: config.coverage, examples: config.examples, reviewScope: reviewScopeOf(config),
  });
  return {
    root, config,
    ts: () => (ts ??= loadTypeScript(root).ts),
    context: (names) => runContext(phase(), { names }),
    check: () => runCheck(phase(), "implementation", { review: config.review }).diagnostics,
  };
}

function runChangeCommand(io: CliIo, root: string, config: Config, problems: Diagnostic[], extra: readonly string[], values: { kind?: string; id?: string; format?: string }, format: string): number {
  const [action, argument] = extra;
  if (action === "hook") {
    // A hook never fails the tool: anything unexpected lets it run, and nothing is printed.
    try {
      if (problems.length > 0) return 0;
      const input = JSON.parse(io.stdin ?? "") as Record<string, unknown>;
      const session = typeof input.session_id === "string" ? input.session_id : undefined;
      const { shown, save } = shownInSession(root, session);
      const answer = changeHook(changeProjectOf(root, config, problems), input, sessionBaseline(root, config, session), shown);
      save();
      io.stdout(answer.stdout);
    } catch {
      // Let the tool run.
    }
    return 0;
  }
  const fail = (diagnostics: Diagnostic[]) => {
    io.stdout(format === "json" ? `${JSON.stringify({ schemaVersion: 1, command: "change", ok: false, diagnostics }, null, 2)}\n` : diagnostics.map(formatDiagnostic).join(""));
    return 2;
  };
  if (problems.length > 0) return fail(problems);
  try {
    if (action === "schema") {
      io.stdout(`${JSON.stringify(changeSchema(argument!), null, 2)}\n`);
      return 0;
    }
    if (action === "close") {
      closeChange(root, values.id!);
      io.stdout(format === "json" ? `${JSON.stringify({ schemaVersion: 1, command: "change", ok: true, closed: values.id }, null, 2)}\n` : `change ${values.id} closed\n`);
      return 0;
    }
    const project = changeProjectOf(root, config, problems);
    const status = action === "start" ? startChange(project, { contracts: [...new Set(extra.slice(1))], change: (values.kind ?? "feature") as ChangeKind, ...(values.id ? { id: values.id } : {}) })
      : action === "record" ? recordInput(project, values.id, argument === "-" ? (io.stdin ?? "") : fs.readFileSync(path.resolve(io.cwd, argument!), "utf8"))
      : action === "verify" ? verifyChange(project, values.id)
      : changeStatus(project, readChange(root, resolveChangeId(root, values.id)));
    io.stdout(format === "json" ? `${JSON.stringify(status, null, 2)}\n` : formatChangeStatus(status));
    return status.ok ? 0 : 1;
  } catch (cause) {
    if (cause instanceof ChangeInputError) return fail([{ code: "E_CHANGE_INPUT", severity: "error", message: cause.message }]);
    if (cause instanceof Error && "syscall" in cause) return fail([{ code: "E_CHANGE_INPUT", severity: "error", message: cause.message }]);
    throw cause;
  }
}

/** Review fingerprints skip what the project excludes from its scope, and what it excludes from them on top. */
const reviewScopeOf = (config: Config) => ({ ...config.reviewDependencies, exclude: [...config.exclude, ...config.reviewDependencies.exclude] });

/** A whole number from the environment, or undefined. */
const wholeNumber = (text: string | undefined) => (text !== undefined && /^\d+$/.test(text) ? Number(text) : undefined);

/** `context --files <path...>`: project-relative POSIX paths, each once; the form is checked before anything is read. */
function parseContextFiles(files: readonly string[]): string[] {
  return [...new Set(files.map((argument) => {
    if (!argument.trim() || path.isAbsolute(argument) || /^[A-Za-z]:/.test(argument) || /[\0-\x1f]/.test(argument) || argument.split(/[\\/]/).includes("..")) throw new UsageError(`Invalid file "${argument}"; use a project-relative path without "..".`);
    const file = argument.split(/[\\/]/).filter((part) => part && part !== ".").join("/");
    if (file === "") throw new UsageError(`Invalid file "${argument}"; name a file of the project.`);
    return file;
  }))];
}

/** `draft <action> <path>`: the action and the path as a project-relative POSIX path; the path's form is checked before anything is read. */
function parseMigrationArguments(extra: readonly string[]): string[] {
  if (extra[0] !== "gherkin" || extra.length < 2) throw new UsageError("migrate gherkin needs one or more module directories relative to the project root.");
  return [...new Set(extra.slice(1).map(argument => {
    if (!argument.trim() || path.isAbsolute(argument) || /^[A-Za-z]:/.test(argument) || /[\0-\x1f]/.test(argument) || argument.split(/[\\/]/).includes("..")) throw new UsageError(`Invalid module directory "${argument}"; use a project-relative path without "..".`);
    return argument.split(/[\\/]/).filter(part => part && part !== ".").join("/") || ".";
  }))];
}

function parseDraftArguments(extra: readonly string[]): { action: DraftAction; file: string } {
  const [action, argument, ...rest] = extra;
  if (action === undefined) throw new UsageError("draft needs an action: create, check or activate.");
  if (action !== "create" && action !== "check" && action !== "activate") throw new UsageError(`Unknown draft action "${action}"; expected create, check or activate.`);
  if (argument === undefined) throw new UsageError(`draft ${action} needs the path of ${action === "create" ? "a design document (*.cage.mdx)" : "a draft (*.cage.draft.mdx)"}, relative to the project root.`);
  if (rest.length > 0) throw new UsageError(`Unexpected argument "${rest[0]}": draft ${action} takes one path.`);
  const file = projectPathArgument(argument, action === "create" ? DESIGN_SUFFIX : DRAFT_SUFFIX);
  if (typeof file === "object") throw new UsageError(`draft ${action}: ${file.problem}`);
  return { action, file };
}

/** The exit code of an init whose question was left unanswered: the shell's code for an interrupted command. */
const CANCELLED = 130;
/** Answers to the question of `init`; there is no default, a person picks one. */
const AGENT_CHOICES: Record<string, Agent[]> = { "1": ["claude"], claude: ["claude"], "2": ["codex"], codex: ["codex"], "3": ["claude", "codex"], both: ["claude", "codex"], "4": [], none: [] };
const AGENT_QUESTION = `Which agent should cage hold to the designs here? Its Stop gate, rules and skills go to the Git repository of the project.
  1) claude  Claude Code: .claude/settings.json, CLAUDE.md, .claude/skills/
  2) codex   Codex: .codex/config.toml, AGENTS.md, .agents/skills/
  3) both
  4) none    no Stop gate: .cage/config.json only
Files that are already there are kept or added to; nothing is overwritten.
`;
/** Answers that pick nothing before `init` gives up: a person who means none says none. */
const MAX_ANSWERS = 5;

/** The agents a person picks at the terminal; null when the input ends first. */
function askAgents(io: CliIo, ask: (question: string) => string | null): Agent[] | null {
  io.stderr(AGENT_QUESTION);
  for (let attempt = 1; ; attempt++) {
    const answer = ask("Choose 1-4 or a name (claude, codex, both, none): ");
    if (answer === null) return null;
    const key = answer.trim().toLowerCase();
    if (Object.hasOwn(AGENT_CHOICES, key)) return [...AGENT_CHOICES[key]];
    if (attempt === MAX_ANSWERS) throw new UsageError(`No agent chosen after ${MAX_ANSWERS} answers; nothing was written. Pass --agent claude, --agent codex or --agent none.`);
    // What was typed is shown escaped: a stray control sequence does not reach the terminal.
    io.stderr(key === "" ? "There is no default; type one of the choices.\n" : `${JSON.stringify(answer.trim().slice(0, 40))} is not one of the choices.\n`);
  }
}

/** `--max-diagnostics` as typed: a whole number or "all"; undefined when not given, so that the configuration decides. */
function parseMaxDiagnostics(given: string | undefined): Config["maxDiagnostics"] | undefined {
  if (given === undefined) return undefined;
  const text = given.trim();
  const value = text === "all" ? "all" : /^\d+$/.test(text) ? Number(text) : text;
  if (!isMaxDiagnostics(value)) throw new UsageError(`--max-diagnostics needs a whole number from 0 to ${MAX_DIAGNOSTICS_LIMIT}, or all; got "${given}".`);
  return value;
}

/** 2 when the configuration or environment is unusable, 1 for any other error, 0 otherwise. */
function exitCode(diagnostics: readonly Diagnostic[]): number {
  const errors = diagnostics.filter(isError);
  if (errors.some((diagnostic) => diagnostic.code === "E_CONFIG" || diagnostic.code === "E_ENVIRONMENT")) return 2;
  return errors.length > 0 ? 1 : 0;
}

/** Internal, for tests: the version the CLI takes for its own, in place of the package's. */
let ownVersion: string | undefined;
export function useVersion(version: string | undefined): void {
  ownVersion = version;
}

function readVersion(): string {
  if (ownVersion !== undefined) return ownVersion;
  const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return manifest.version;
}
