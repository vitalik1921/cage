import type ts from "typescript";
import fs from "node:fs";
import path from "node:path";
import type { TestDeclaration } from "./design-model.ts";
import { compareText, type Diagnostic } from "./diagnostic.ts";
import { checkImplementationPhase, type ImplementationPhaseOptions } from "./implementation-phase.ts";
import { insideRoot } from "./location.ts";
import { formatDiagnostic } from "./report.ts";
import { loadTypeScript, type TypeScript } from "./typescript.ts";

/**
 * `cage mutants <before> <after>`: what two recorded Stryker reports (the `mutation-testing-report-schema` JSON) say about
 * the detection of the same mutants by two versions of the tests. Cage runs nothing — no test, no Stryker — and writes
 * nothing; the test links of the project at `--root` are read only to attribute a lost detection to a rule.
 */

/** A test of a report as a mutant names it: its id, and the file and name the report lists it under (null when it lists none). */
export interface MutantTest {
  id: string;
  file: string | null;
  name: string | null;
}

/** One side of a matched mutant: its id in that report (ids are not stable across runs), its status and the tests that killed it. */
export interface MutantSide {
  id: string;
  status: string;
  killedBy: MutantTest[];
}

/** A place in a project file: line and column from 1, UTF-16 columns. */
export interface MutantPlace {
  file: string;
  line: number;
  column: number;
}

/**
 * Why a lost detection is, or is not, put on a rule: for each test that killed the mutant before, the rule it is linked to
 * in the project (`rule`, with the test's `declaration` and the runner `hooks` in effect for it, any of which may have
 * failed in its place), or null with the `reason`. `inAfter`: whether the after report lists a test of the same file and name.
 */
export interface MutantAttribution {
  test: MutantTest;
  inAfter: boolean;
  rule: { contract: string; invariant: string } | null;
  declaration: MutantPlace | null;
  hooks: MutantPlace[];
  reason: string | null;
}

/**
 * A mutant of both reports, matched by file, place, mutator and replacement. `original`: the mutated text from the
 * report's source, null when the source is missing or the place is outside it. `end*` is the report's exclusive end.
 * `reason`: why it is unknown (unknown mutants only); `attribution`: lost mutants only.
 */
export interface MutantComparison {
  file: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  mutator: string;
  original: string | null;
  replacement: string | null;
  before: MutantSide;
  after: MutantSide;
  reason?: string;
  attribution?: MutantAttribution[];
}

/** A mutant only one report has: nothing is compared for it. */
export interface UnmatchedMutant {
  in: "before" | "after";
  file: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  mutator: string;
  replacement: string | null;
  id: string;
  status: string;
}

/**
 * A condition under which a change of status means a change of the tests. `required`: no claim (lost, gained) is made
 * unless it holds; `not-verifiable` means the reports do not carry what it needs, `assumed` that it is taken from how
 * Stryker works.
 */
export interface MutantPrecondition {
  check: "framework" | "dependencies" | "config" | "fresh-results" | "mutated-files" | "environment" | "unmutated-run";
  status: "holds" | "fails" | "not-verifiable" | "assumed";
  required: boolean;
  detail: string;
}

/** A mutated file of either report: whether both carry the same source text, and how many mutants each has. */
export interface MutantFile {
  file: string;
  source: "same" | "different" | "missing" | "one-report";
  mutantsBefore: number;
  mutantsAfter: number;
}

export interface MutantsReport {
  schemaVersion: 1;
  command: "mutants";
  /** Both reports and the project's configuration were read; false with an `E_CONFIG` or `E_ENVIRONMENT` diagnostic, and then nothing else is filled. */
  ok: boolean;
  /** Whether every required precondition holds: only then is any transition claimed; otherwise an `E_ENVIRONMENT` says why (exit 2). */
  comparable: boolean;
  reports: { before: ReportSummary | null; after: ReportSummary | null };
  preconditions: MutantPrecondition[];
  files: MutantFile[];
  /** `withoutResult`: matched mutants with the same indefinite status on both sides (Timeout → Timeout): no change, and no result. */
  counts: { matched: number; lost: number; gained: number; unchanged: number; withoutResult: number; unknown: number; onlyBefore: number; onlyAfter: number };
  /** What limits every claim: a report that lists no tests, so that no change of the tests can be shown. */
  notices: string[];
  lost: MutantComparison[];
  gained: MutantComparison[];
  unknown: MutantComparison[];
  unmatched: UnmatchedMutant[];
  diagnostics: Diagnostic[];
}

export interface ReportSummary {
  /** The path as given on the command line. */
  path: string;
  schemaVersion: string;
  framework: { name: string; version: string | null } | null;
  testRunner: string | null;
}

export interface MutantsOptions {
  /** The project root: where a killing test's file is read to see that it is the one the before run used. */
  root: string;
  /** The project whose test links attribute a lost detection; asked for only when there is one to attribute. */
  project: () => ImplementationPhaseOptions;
  /** What is wrong with the project's configuration: the command then refuses, as every command does. */
  problems?: Diagnostic[];
  /** The reports: the path as given and the absolute path. */
  before: { given: string; file: string };
  after: { given: string; file: string };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading a report

interface Position { line: number; column: number }
interface ReadMutant { id: string; mutator: string; replacement: string | null; status: string; killedBy: string[]; start: Position; end: Position }
interface ReadFile { file: string; source: string | null; mutants: ReadMutant[] }
interface ReadReport {
  summary: ReportSummary;
  framework: Record<string, unknown> | null;
  config: Record<string, unknown> | null;
  system: unknown;
  files: Map<string, ReadFile>;
  /** Tests by id. */
  tests: Map<string, { file: string; name: string }>;
  /** How many tests each test file lists under a name, by `testKey`. */
  testNames: Map<string, number>;
  /** The source of each test file, null when the report does not carry it. */
  testSources: Map<string, string | null>;
}

const testKey = (file: string, name: string) => `${file}\0${name}`;

class ReportError extends Error {
  readonly code: "E_CONFIG" | "E_ENVIRONMENT";
  constructor(code: "E_CONFIG" | "E_ENVIRONMENT", message: string) {
    super(message);
    this.code = code;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A report path as a POSIX path: `\` becomes `/`, a leading `./` goes, and a path under the report's project root
 * becomes relative to it. Case is kept. The project root itself is never compared: it names the machine that ran.
 */
export function reportPath(file: string, projectRoot: string | null): string {
  let posix = file.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  const root = projectRoot?.replace(/\\/g, "/").replace(/\/+$/, "");
  if (root && posix.startsWith(`${root}/`)) posix = posix.slice(root.length + 1);
  return posix;
}

function readReport(given: string, file: string): ReadReport {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (cause) {
    throw new ReportError("E_ENVIRONMENT", `cannot read the report ${given}: ${(cause as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (cause) {
    throw new ReportError("E_CONFIG", `${given} is not JSON: ${(cause as Error).message}`);
  }
  const not = (why: string) => new ReportError("E_CONFIG", `${given} is not a Stryker mutation-testing report: ${why}`);
  if (!isRecord(json)) throw not("not a JSON object");
  if (!isRecord(json.files)) throw not('no "files" object');
  if (typeof json.schemaVersion !== "string") throw not('no "schemaVersion"');
  if (!/^1(\.\d+)*$/.test(json.schemaVersion)) throw new ReportError("E_CONFIG", `${given}: schema version ${JSON.stringify(json.schemaVersion)} is not supported; expected 1 (mutation-testing-report-schema 1.x)`);
  const projectRoot = typeof json.projectRoot === "string" ? json.projectRoot : null;
  const position = (value: unknown, where: string): Position => {
    if (!isRecord(value) || !Number.isInteger(value.line) || !Number.isInteger(value.column)) throw not(`${where} has no whole line and column`);
    return { line: value.line as number, column: value.column as number };
  };
  const files = new Map<string, ReadFile>();
  for (const [key, entry] of Object.entries(json.files)) {
    const where = `files[${JSON.stringify(key)}]`;
    if (!isRecord(entry) || !Array.isArray(entry.mutants)) throw not(`${where} has no "mutants" array`);
    const mutants = entry.mutants.map((mutant: unknown, at: number): ReadMutant => {
      const here = `${where}.mutants[${at}]`;
      if (!isRecord(mutant)) throw not(`${here} is not an object`);
      if (typeof mutant.id !== "string" || typeof mutant.mutatorName !== "string" || typeof mutant.status !== "string") throw not(`${here} has no "id", "mutatorName" or "status"`);
      if (!isRecord(mutant.location)) throw not(`${here} has no "location"`);
      const killedBy = mutant.killedBy === undefined ? [] : mutant.killedBy;
      if (!Array.isArray(killedBy) || killedBy.some((id) => typeof id !== "string")) throw not(`${here}.killedBy is not a list of test ids`);
      return {
        id: mutant.id, mutator: mutant.mutatorName, status: mutant.status,
        replacement: typeof mutant.replacement === "string" ? mutant.replacement : null,
        killedBy: killedBy as string[],
        start: position(mutant.location.start, `${here}.location.start`),
        end: position(mutant.location.end, `${here}.location.end`),
      };
    });
    const name = reportPath(key, projectRoot);
    if (files.has(name)) throw not(`two entries of "files" name ${name}`);
    files.set(name, { file: name, source: typeof entry.source === "string" ? entry.source : null, mutants });
  }
  const tests = new Map<string, { file: string; name: string }>();
  const testNames = new Map<string, number>();
  const testSources = new Map<string, string | null>();
  if (json.testFiles !== undefined) {
    if (!isRecord(json.testFiles)) throw not('"testFiles" is not an object');
    for (const [key, entry] of Object.entries(json.testFiles)) {
      const where = `testFiles[${JSON.stringify(key)}]`;
      if (!isRecord(entry) || !Array.isArray(entry.tests)) throw not(`${where} has no "tests" array`);
      const file = reportPath(key, projectRoot);
      if (testSources.has(file)) throw not(`two entries of "testFiles" name ${file}`);
      testSources.set(file, typeof entry.source === "string" ? entry.source : null);
      for (const test of entry.tests as unknown[]) {
        if (!isRecord(test) || typeof test.id !== "string" || typeof test.name !== "string") throw not(`${where} has a test without "id" or "name"`);
        // An id names one test: listed twice, a killedBy that names it could mean either.
        if (tests.has(test.id)) throw not(`test id ${JSON.stringify(test.id)} is listed twice`);
        tests.set(test.id, { file, name: test.name });
        testNames.set(testKey(file, test.name), (testNames.get(testKey(file, test.name)) ?? 0) + 1);
      }
    }
  }
  const framework = isRecord(json.framework) ? json.framework : null;
  const config = isRecord(json.config) ? json.config : null;
  return {
    summary: {
      path: given,
      schemaVersion: json.schemaVersion,
      framework: framework && typeof framework.name === "string" ? { name: framework.name, version: typeof framework.version === "string" ? framework.version : null } : null,
      testRunner: config && typeof config.testRunner === "string" ? config.testRunner : null,
    },
    framework, config, system: json.system, files, tests, testNames, testSources,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Preconditions

/** Settings of a Stryker configuration that change where and how a report is shown, never which mutant a test kills. */
export const REPORTING_SETTINGS = ["allowConsoleColors", "cleanTempDir", "clearTextReporter", "dashboard", "eventReporter", "fileLogLevel", "htmlReporter", "jsonReporter", "logLevel", "reporters", "tempDirName"];

/** JSON with sorted keys: equal values give equal text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort(compareText).map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function preconditions(before: ReadReport, after: ReadReport): MutantPrecondition[] {
  const result: MutantPrecondition[] = [];
  // The framework: its name, version and the versions of the dependencies it records (Stryker's own: TypeScript).
  const frameworkOf = (report: ReadReport) => report.framework && { name: report.framework.name, version: report.framework.version, dependencies: report.framework.dependencies ?? null };
  const [fb, fa] = [frameworkOf(before), frameworkOf(after)];
  const describe = (framework: NonNullable<typeof fb>) => {
    const dependencies = isRecord(framework.dependencies) ? Object.entries(framework.dependencies).sort(([a], [b]) => compareText(a, b)).map(([name, version]) => `${name} ${String(version)}`) : [];
    return `${String(framework.name)} ${String(framework.version)}${dependencies.length > 0 ? ` with ${dependencies.join(", ")}` : ""}`;
  };
  if (!fb || !fa) result.push({ check: "framework", status: "not-verifiable", required: true, detail: `the ${!fb && !fa ? "reports do" : !fb ? "before report does" : "after report does"} not record the framework` });
  else if (canonical(fb) === canonical(fa)) result.push({ check: "framework", status: "holds", required: true, detail: `${describe(fb)}, as recorded, in both` });
  else result.push({ check: "framework", status: "fails", required: true, detail: `${describe(fb)} before, ${describe(fa)} after` });
  result.push({ check: "dependencies", status: "not-verifiable", required: false, detail: "the test runner's and the project's dependencies are not recorded: a change of them alone shows as unchanged tests, never as a loss" });

  const [cb, ca] = [before.config, after.config];
  if (!cb || !ca) {
    const missing = !cb && !ca ? "reports do" : !cb ? "before report does" : "after report does";
    result.push({ check: "config", status: "not-verifiable", required: true, detail: `the ${missing} not record the Stryker configuration` });
    result.push({ check: "fresh-results", status: "not-verifiable", required: true, detail: `the ${missing} not record whether incremental mode reused earlier results` });
  } else {
    const keys = [...new Set([...Object.keys(cb), ...Object.keys(ca)])].filter((key) => !REPORTING_SETTINGS.includes(key)).sort(compareText);
    const differing = keys.filter((key) => canonical(cb[key]) !== canonical(ca[key]));
    result.push(differing.length === 0
      ? { check: "config", status: "holds", required: true, detail: "the same Stryker configuration but for reporting settings" }
      : { check: "config", status: "fails", required: true, detail: `the Stryker configuration differs in ${differing.join(", ")}` });
    const reused = [cb.incremental === true ? "before" : null, ca.incremental === true ? "after" : null].filter((side) => side !== null);
    result.push(reused.length === 0
      ? { check: "fresh-results", status: "holds", required: true, detail: "incremental mode is off in both runs: every result was computed in its run" }
      : { check: "fresh-results", status: "fails", required: true, detail: `incremental mode is on in the ${reused.join(" and ")} run: results may be reused from an earlier run` });
  }
  const only = (mine: ReadReport, theirs: ReadReport) => [...mine.files.keys()].filter((file) => !theirs.files.has(file)).sort(compareText);
  const [onlyBefore, onlyAfter] = [only(before, after), only(after, before)];
  result.push(onlyBefore.length === 0 && onlyAfter.length === 0
    ? { check: "mutated-files", status: "holds", required: true, detail: `the same ${before.files.size === 1 ? "mutated file" : `${before.files.size} mutated files`} in both` }
    : { check: "mutated-files", status: "fails", required: true, detail: `${[onlyBefore.length > 0 ? `only the before report mutates ${onlyBefore.join(", ")}` : null, onlyAfter.length > 0 ? `only the after report mutates ${onlyAfter.join(", ")}` : null].filter(Boolean).join("; ")}: the implementation is not shown to be the same` });
  if (before.system === undefined || after.system === undefined) {
    result.push({ check: "environment", status: "not-verifiable", required: false, detail: "the reports do not record the Node.js version or the platform: hold them fixed between the runs" });
  } else if (canonical(before.system) === canonical(after.system)) {
    result.push({ check: "environment", status: "holds", required: false, detail: "the same recorded system in both" });
  } else {
    result.push({ check: "environment", status: "fails", required: true, detail: "the recorded system differs" });
  }
  result.push({ check: "unmutated-run", status: "assumed", required: false, detail: "Stryker writes a report only after the tests pass without a mutant" });
  return result;
}

// ---------------------------------------------------------------------------------------------------------------------
// Comparing

type Detection = "detected" | "undetected";
/** Killed is a detection; Survived and NoCoverage are none (no test failed, or none ran the mutant); every other status is no definite result. */
function detection(status: string): Detection | null {
  return status === "Killed" ? "detected" : status === "Survived" || status === "NoCoverage" ? "undetected" : null;
}

const mutantKey = (mutant: ReadMutant) => JSON.stringify([mutant.start.line, mutant.start.column, mutant.end.line, mutant.end.column, mutant.mutator, mutant.replacement]);

/** The offsets at which the lines of a text start. */
export function lineStarts(source: string): number[] {
  const starts = [0];
  for (const match of source.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) starts.push(match.index + match[0].length);
  return starts;
}

/** The text between two report positions (line and column from 1, end exclusive, UTF-16 columns); null outside the source. */
export function sourceText(source: string | null, starts: readonly number[], start: Position, end: Position): string | null {
  if (source === null) return null;
  const offset = ({ line, column }: Position) => line >= 1 && line <= starts.length && column >= 1 ? starts[line - 1] + column - 1 : -1;
  const [from, to] = [offset(start), offset(end)];
  if (from < 0 || to < from || to > source.length) return null;
  return source.slice(from, to);
}

/** Linked tests of the project, read once and only when a lost detection is to be attributed. */
interface ProjectLinks { tests: TestDeclaration[] | null; problem: string | null }

function projectLinks(options: ImplementationPhaseOptions): ProjectLinks {
  const result = checkImplementationPhase(options);
  if (result.linking === null) {
    const first = result.diagnostics.find((diagnostic) => diagnostic.severity === "error");
    return { tests: null, problem: `the project's test links were not read${first ? ` (${formatDiagnostic(first).split("\n")[0]})` : ""}` };
  }
  return { tests: result.linking.tests, problem: null };
}

/** Whether a declaration has the name a runner gives a test: its suites and title joined by " > " (Vitest) or by spaces (Jest, Mocha). */
const namedAs = (test: TestDeclaration, name: string) => {
  const parts = [...test.suitePath, test.title];
  return parts.join(" > ") === name || parts.join(" ") === name;
};

/** The runner functions whose calls declare a suite, a test or a hook, by the name at the root of the callee (`it.skip`, `describe.each(…)`). */
const SUITES = new Set(["describe", "suite", "context", "xdescribe", "fdescribe"]);
const TESTS = new Set(["it", "test", "specify", "xit", "fit", "xtest"]);
const HOOKS = new Set(["beforeEach", "beforeAll", "afterEach", "afterAll", "before", "after"]);

/** The name at the root of a callee: `it` of `it.skip.each(table)`. */
function calleeRoot(ts: TypeScript, callee: ts.Expression): string | null {
  let expression = callee;
  for (;;) {
    if (ts.isPropertyAccessExpression(expression) || ts.isCallExpression(expression)) expression = expression.expression;
    else break;
  }
  return ts.isIdentifier(expression) ? expression.text : null;
}

/** The test's function: the last function argument, after a title and options (`test(title, { timeout }, fn)`). */
const callback = (ts: TypeScript, call: ts.CallExpression) => [...call.arguments].reverse().find((argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument));
const title = (ts: TypeScript, call: ts.CallExpression) => {
  const first = call.arguments[0];
  return first !== undefined && ts.isStringLiteralLike(first) ? first.text : null;
};
/** Line endings inside a token (a template literal) are normalised; nothing else is. */
const normalised = (text: string) => text.replace(/\r\n?|[\u2028\u2029]/g, "\n");

/**
 * The tokens of a node as the parser read them, each its kind and text: comments, whitespace and line endings between
 * tokens are not tokens, so only a change of a token is a change. `skip`, when given, is left out as one marker.
 */
function tokens(ts: TypeScript, sourceFile: ts.SourceFile, node: ts.Node, skip?: ts.Node): string {
  const out: string[] = [];
  const walk = (current: ts.Node): void => {
    if (current === skip) {
      out.push("<test>");
      return;
    }
    if (current.kind >= ts.SyntaxKind.FirstJSDocNode && current.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const children = current.getChildren(sourceFile);
    if (children.length === 0) {
      if (current.kind !== ts.SyntaxKind.EndOfFileToken) out.push(`${current.kind} ${normalised(current.getText(sourceFile))}`);
      return;
    }
    for (const child of children) walk(child);
  };
  walk(node);
  return out.join("\n");
}

const scriptKind = (ts: TypeScript, file: string) => (/\.[cm]?jsx?$/.test(file) ? ts.ScriptKind.JSX : file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const parse = (ts: TypeScript, file: string, source: string) => ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind(ts, file));

/**
 * A test as its file has it: its name parts, the tokens of its callback, the tokens of each hook in effect for it, and
 * the tokens of its file without the test's call (`outside`, worked out when asked).
 */
interface LocatedTest { parts: string[]; body: string; hooks: string[]; outside: () => string }

/**
 * The tests of a test file's source, read with the TypeScript parser without types: a call of `it`, `test`, `specify`,
 * `xit`, `fit` or `xtest` with a literal title and a function, inside the calls of `describe`, `suite`, `context`,
 * `xdescribe` or `fdescribe` with a literal title (a suite of another title hides its tests), and the hook calls
 * (`beforeEach`, …) at the top level of the file or of a suite on its way. A test whose title is not a literal is no test here.
 */
export function locateTests(ts: TypeScript, file: string, source: string): LocatedTest[] {
  const sourceFile = parse(ts, file, source);
  const found: LocatedTest[] = [];
  const hooksOf = (statements: readonly ts.Statement[]) => statements.flatMap((statement) => {
    const call = ts.isExpressionStatement(statement) ? statement.expression : undefined;
    return call && ts.isCallExpression(call) && HOOKS.has(calleeRoot(ts, call.expression) ?? "") ? [tokens(ts, sourceFile, call)] : [];
  });
  const visit = (node: ts.Node, suites: string[], hooks: string[]): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeRoot(ts, node.expression);
      const fn = callback(ts, node);
      const text = title(ts, node);
      if (name !== null && TESTS.has(name)) {
        if (text !== null && fn) {
          let outside: string | undefined;
          found.push({ parts: [...suites, text], body: tokens(ts, sourceFile, fn), hooks, outside: () => (outside ??= tokens(ts, sourceFile, sourceFile, node)) });
        }
        return;
      }
      if (name !== null && SUITES.has(name)) {
        // A suite whose title is no literal hides its tests: their names cannot be told.
        if (text === null || !fn) return;
        const body = fn.body;
        if (ts.isBlock(body)) {
          const inner = [...hooks, ...hooksOf(body.statements)];
          ts.forEachChild(body, (child) => visit(child, [...suites, text], inner));
        } else visit(body, [...suites, text], hooks);
        return;
      }
    }
    ts.forEachChild(node, (child) => visit(child, suites, hooks));
  };
  const top = hooksOf(sourceFile.statements);
  ts.forEachChild(sourceFile, (child) => visit(child, [], top));
  return found;
}

/** Whether a located test has the name a runner gives it: its suites and title joined by " > " (Vitest) or by spaces (Jest, Mocha). */
const locatedAs = (test: LocatedTest, name: string) => test.parts.join(" > ") === name || test.parts.join(" ") === name;
/** What makes a test the same test: the tokens of its callback and of its hooks. */
const identity = (test: LocatedTest) => JSON.stringify([test.body, test.hooks]);

/** The tests of each test file of a report, located once. */
class TestTexts {
  private readonly files = new Map<string, LocatedTest[] | null>();
  private readonly wholes = new Map<string, string | null>();
  private readonly ts: () => TypeScript;
  readonly report: ReadReport;
  constructor(ts: () => TypeScript, report: ReadReport) {
    this.ts = ts;
    this.report = report;
  }
  /** The tests of a file as its source in the report has them; null when the report does not carry the source. */
  tests(file: string): LocatedTest[] | null {
    if (!this.files.has(file)) {
      const source = this.report.testSources.get(file) ?? null;
      this.files.set(file, source === null ? null : locateTests(this.ts(), file, source));
    }
    return this.files.get(file)!;
  }
  /** The tokens of a whole test file; null when the report does not carry its source. */
  whole(file: string): string | null {
    if (!this.wholes.has(file)) {
      const source = this.report.testSources.get(file) ?? null;
      const sourceFile = source === null ? null : parse(this.ts(), file, source);
      this.wholes.set(file, sourceFile === null ? null : tokens(this.ts(), sourceFile, sourceFile));
    }
    return this.wholes.get(file)!;
  }
  /** The one test of a file with the name: null when the source is not there, "none" or "several" otherwise. */
  find(file: string, name: string): LocatedTest | null | "none" | "several" {
    const tests = this.tests(file);
    if (tests === null) return null;
    const named = tests.filter((test) => locatedAs(test, name));
    return named.length === 1 ? named[0] : named.length === 0 ? "none" : "several";
  }
}

const OUTSIDE = "the reports cannot show a change made outside test files — helpers, fixtures, the runner's configuration —, nor code outside \"mutate\", dependencies or the environment";
const OUTSIDE_TEST = "top-level code, imports, mocks, helpers or other tests";

/**
 * Whether the tests that killed a mutant on one side changed on the other, test by test, by tokens: a test changed when
 * the other report has a test of its file and name whose callback or hooks differ, or has none and no test anywhere with
 * the same callback and hooks. A killer that is there as it was, in a file the same outside the test, would kill again:
 * then no change is claimed. One the same but in a file changed outside it is not shown to kill again. Null when every
 * killer changed; else why not.
 */
function killersChanged(killers: readonly string[], side: TestTexts, other: TestTexts, sideName: "before" | "after"): string | null {
  if (killers.length === 0) return `the ${sideName} report names no test that killed it: whether the tests that detected it changed is not shown`;
  if (other.report.tests.size === 0) return `the ${sideName === "before" ? "after" : "before"} report lists no tests: whether the tests that detected it changed is not shown`;
  let notShown: string | null = null;
  for (const id of killers) {
    const test = side.report.tests.get(id);
    if (!test) return `the ${sideName} report does not list test ${JSON.stringify(id)}: whether it changed is not shown`;
    const label = JSON.stringify(test.name);
    if (test.name === test.file) {
      // A runner that reports a whole file as one test (tap): the test is the file.
      const mine = side.whole(test.file);
      if (!other.report.testSources.has(test.file)) {
        // Gone under its path, unless a file of the other report has the same tokens: moved as it was.
        const moved = mine === null ? undefined : [...other.report.testSources.keys()].sort(compareText).find((file) => other.whole(file) === mine);
        if (moved !== undefined) return `tests unchanged: the test file ${test.file}, which the runner reports as one test, is in the other report as ${moved} with the same tokens and would kill again; ${OUTSIDE}`;
        continue;
      }
      const theirs = other.whole(test.file);
      if (mine === null || theirs === null) notShown ??= `a report does not carry the source of ${test.file}: whether it changed is not shown`;
      else if (mine === theirs) return `tests unchanged: the test file ${test.file}, which the runner reports as one test, has the same tokens in both reports and would kill again; ${OUTSIDE}`;
      continue;
    }
    const mine = side.find(test.file, test.name);
    if (mine === null) {
      notShown ??= `the ${sideName} report does not carry the source of ${test.file}: whether ${label} changed is not shown`;
      continue;
    }
    if (typeof mine === "string") {
      notShown ??= `${label} cannot be located in the ${sideName} report's source of ${test.file} (${mine === "none" ? "no test of a literal title has that name" : "several tests have that name"}): whether it changed is not shown`;
      continue;
    }
    if (other.report.testNames.has(testKey(test.file, test.name))) {
      const theirs = other.find(test.file, test.name);
      if (theirs === null) {
        notShown ??= `a report does not carry the source of ${test.file}: whether ${label} changed is not shown`;
        continue;
      }
      if (typeof theirs === "string") {
        notShown ??= `${label} cannot be located in the other report's source of ${test.file}: whether it changed is not shown`;
        continue;
      }
      if (identity(theirs) !== identity(mine)) continue;
      if (theirs.outside() === mine.outside()) return `tests unchanged: ${label} (${test.file}) has the same tokens in its callback, its hooks and the rest of its file in both reports and would kill again; ${OUTSIDE}`;
      notShown ??= `${label} (${test.file}) has the same callback and hooks in both reports, but its file changed outside the test (${OUTSIDE_TEST}): whether it would kill again is not shown`;
      continue;
    }
    // Not under its file and name on the other side: gone, unless it is there as it was under another file or name.
    let unreadable: string | null = null;
    let elsewhere: string | null = null;
    for (const file of [...other.report.testSources.keys()].sort(compareText)) {
      const tests = other.tests(file);
      if (tests === null) {
        unreadable ??= file;
        continue;
      }
      for (const same of tests.filter((candidate) => identity(candidate) === identity(mine))) {
        const where = `${JSON.stringify(same.parts.join(" > "))} (${file})`;
        if (same.outside() === mine.outside()) return `tests unchanged: ${label} (${test.file}) is in the other report as ${where} with the same tokens in its callback, its hooks and the rest of its file, renamed, and would kill again; ${OUTSIDE}`;
        elsewhere ??= where;
      }
    }
    if (elsewhere !== null) notShown ??= `${label} (${test.file}) is in the other report as ${elsewhere} with the same callback and hooks, moved or renamed, but its file differs outside the test (${OUTSIDE_TEST}): whether it would kill again is not shown`;
    else if (unreadable !== null) notShown ??= `${label} is not in the other report under its name, and the other report does not carry the source of ${unreadable}: whether it is there as it was is not shown`;
  }
  return notShown;
}

/** Reads a project file, null when it cannot be read or is not inside the root, links resolved. */
function projectFile(root: string, file: string): string | null {
  // insideRoot resolves the path and every link on it: an absolute path, `..` and a link out of the root are all outside.
  if (!insideRoot(root, file)) return null;
  try {
    return fs.readFileSync(path.resolve(root, file), "utf8");
  } catch {
    return null;
  }
}

function attribute(killer: MutantTest, before: ReadReport, after: ReadReport, root: string, links: () => ProjectLinks): MutantAttribution {
  const inAfter = killer.file !== null && killer.name !== null && after.testNames.has(testKey(killer.file, killer.name));
  const none = (reason: string): MutantAttribution => ({ test: killer, inAfter, rule: null, declaration: null, hooks: [], reason });
  if (killer.file === null || killer.name === null) return none(`the before report does not list test ${JSON.stringify(killer.id)}`);
  if (killer.name === killer.file) return none("the runner reports the whole file as one test: a result of the suite, not of a test of one rule");
  const sharing = before.testNames.get(testKey(killer.file, killer.name)) ?? 0;
  if (sharing > 1) return none(`${sharing} tests of the before report in ${killer.file} share the name ${JSON.stringify(killer.name)}: which one killed it is not shown`);
  // The links are those of the test as it ran: the file at --root must be the one the before run used.
  const used = before.testSources.get(killer.file) ?? null;
  if (used === null) return none(`the before report does not carry the source of ${killer.file}: the file at --root is not shown to be the one the before run used`);
  const present = projectFile(root, killer.file);
  if (present === null) return none(`${killer.file} is not in the project at --root`);
  if (present !== used) return none(`the test file at --root is not the one the before run used: run with --root at the checkout of the before run`);
  const { tests, problem } = links();
  if (tests === null) return none(problem!);
  const named = tests.filter((test) => test.location.file === killer.file && namedAs(test, killer.name!));
  const places = [...new Map(named.map((test) => [`${test.location.line}:${test.location.column}`, test.location])).values()];
  // A name two tests of the file share was not located, so no change was claimed: here one place or none is left.
  if (places.length !== 1) return none(`no test of a contract in ${killer.file} is named ${JSON.stringify(killer.name)} in the project`);
  const rules = [...new Set(named.flatMap((test) => test.covers.map((id) => `${test.contract}.${id}`)))].sort(compareText);
  const declaration = { file: places[0].file, line: places[0].line, column: places[0].column };
  if (rules.length === 0) return { ...none("the test covers no rule"), declaration };
  if (rules.length > 1) return { ...none(`the test covers ${rules.length} rules (${rules.join(", ")}): which of them lost the detection is not shown`), declaration };
  const covering = named.find((test) => test.covers.length > 0)!;
  const hooks = covering.setup.map(({ file, line, column }) => ({ file, line, column }));
  return { test: killer, inAfter, rule: { contract: covering.contract, invariant: covering.covers[0] }, declaration, hooks, reason: null };
}

function emptyReport(): MutantsReport {
  return {
    schemaVersion: 1, command: "mutants", ok: false, comparable: false,
    reports: { before: null, after: null }, preconditions: [], files: [],
    counts: { matched: 0, lost: 0, gained: 0, unchanged: 0, withoutResult: 0, unknown: 0, onlyBefore: 0, onlyAfter: 0 },
    notices: [],
    lost: [], gained: [], unknown: [], unmatched: [], diagnostics: [],
  };
}

const byPlace = <T extends { file: string; line: number; column: number; endLine: number; endColumn: number; mutator: string; replacement: string | null }>(a: T, b: T) =>
  compareText(a.file, b.file) || a.line - b.line || a.column - b.column || a.endLine - b.endLine || a.endColumn - b.endColumn || compareText(a.mutator, b.mutator) || compareText(a.replacement ?? "", b.replacement ?? "");

/** Compares two recorded Stryker reports; reads the project's test links only to attribute a lost detection. Writes nothing. */
export function runMutants(options: MutantsOptions): MutantsReport {
  const report = emptyReport();
  if ((options.problems?.length ?? 0) > 0) {
    report.diagnostics.push(...options.problems!);
    return report;
  }
  let before: ReadReport, after: ReadReport;
  try {
    before = readReport(options.before.given, options.before.file);
    after = readReport(options.after.given, options.after.file);
  } catch (cause) {
    if (!(cause instanceof ReportError)) throw cause;
    report.diagnostics.push({ code: cause.code, severity: "error", message: cause.message });
    return report;
  }
  report.ok = true;
  report.reports = { before: before.summary, after: after.summary };
  report.preconditions = preconditions(before, after);
  const blocking = report.preconditions.filter((condition) => condition.required && condition.status !== "holds");
  report.comparable = blocking.length === 0;
  if (!report.comparable) {
    report.diagnostics.push({ code: "E_ENVIRONMENT", severity: "error", message: `the reports are not comparable: ${blocking.map((condition) => `${condition.check}: ${condition.detail}`).join("; ")}` });
  }

  // The parser is loaded only when a test's text is to be compared.
  let parser: TypeScript | undefined;
  const typescript = () => (parser ??= loadTypeScript(options.root).ts);
  const [textsBefore, textsAfter] = [new TestTexts(typescript, before), new TestTexts(typescript, after)];
  for (const [side, read] of [["before", before], ["after", after]] as const) {
    if (read.tests.size === 0) report.notices.push(`the ${side} report lists no tests ("testFiles"): no loss or gain can be shown`);
  }
  let links: ProjectLinks | undefined;
  const readLinks = () => (links ??= projectLinks(options.project()));
  // A killer's attribution depends on the test alone: worked out once per test id.
  const attributions = new Map<string, MutantAttribution>();
  const attributed = (id: string) => {
    let attribution = attributions.get(id);
    if (!attribution) attributions.set(id, (attribution = attribute(testOf(before, id), before, after, options.root, readLinks)));
    return attribution;
  };
  const testOf = (side: ReadReport, id: string): MutantTest => {
    const test = side.tests.get(id);
    return { id, file: test?.file ?? null, name: test?.name ?? null };
  };

  for (const file of [...new Set([...before.files.keys(), ...after.files.keys()])].sort(compareText)) {
    const [fb, fa] = [before.files.get(file), after.files.get(file)];
    const source = !fb || !fa ? "one-report" : fb.source === null || fa.source === null ? "missing" : fb.source === fa.source ? "same" : "different";
    report.files.push({ file, source, mutantsBefore: fb?.mutants.length ?? 0, mutantsAfter: fa?.mutants.length ?? 0 });
    const starts = fb?.source ? lineStarts(fb.source) : [];
    // Mutants by key; a key two mutants of one report share matches nothing for sure.
    const keyed = (read: ReadFile | undefined) => {
      const map = new Map<string, ReadMutant[]>();
      for (const mutant of read?.mutants ?? []) {
        const key = mutantKey(mutant);
        const list = map.get(key);
        if (list) list.push(mutant);
        else map.set(key, [mutant]);
      }
      return map;
    };
    const [kb, ka] = [keyed(fb), keyed(fa)];
    const place = (mutant: ReadMutant) => ({ file, line: mutant.start.line, column: mutant.start.column, endLine: mutant.end.line, endColumn: mutant.end.column, mutator: mutant.mutator, replacement: mutant.replacement });
    for (const [mine, theirs, label] of [[kb, ka, "before"], [ka, kb, "after"]] as const) {
      for (const [key, list] of mine) {
        if (theirs.has(key)) continue;
        for (const mutant of list) report.unmatched.push({ in: label, ...place(mutant), id: mutant.id, status: mutant.status });
      }
    }
    for (const [key, listBefore] of kb) {
      const listAfter = ka.get(key);
      if (listAfter === undefined) continue;
      const m = listBefore[0], n = listAfter[0];
      const comparison: MutantComparison = {
        ...place(m),
        original: sourceText(fb!.source, starts, m.start, m.end),
        before: { id: m.id, status: m.status, killedBy: m.killedBy.map((id) => testOf(before, id)) },
        after: { id: n.id, status: n.status, killedBy: n.killedBy.map((id) => testOf(after, id)) },
      };
      report.counts.matched++;
      const [db, da] = [detection(m.status), detection(n.status)];
      const unknown = (reason: string) => {
        report.unknown.push({ ...comparison, reason });
      };
      if (listBefore.length > 1 || listAfter.length > 1) {
        unknown(`${Math.max(listBefore.length, listAfter.length)} mutants of one report share this file, place, mutator and replacement`);
        continue;
      }
      if (db === null || da === null) {
        if (m.status === n.status) report.counts.withoutResult++;
        else unknown(`${[db === null ? `${m.status} before` : null, da === null ? `${n.status} after` : null].filter(Boolean).join(" and ")} is no definite result`);
        continue;
      }
      if (db === da) {
        report.counts.unchanged++;
        continue;
      }
      // A change of detection is claimed only when the reports are comparable, the file is the same in both, and the
      // tests that detected it on the detecting side changed.
      const killers = db === "detected" ? killersChanged(m.killedBy, textsBefore, textsAfter, "before") : killersChanged(n.killedBy, textsAfter, textsBefore, "after");
      const reasons = [
        ...blocking.map((condition) => `${condition.check}: ${condition.detail}`),
        ...(source === "different" ? [`the source of ${file} differs between the reports`] : source === "missing" ? [`a report does not carry the source of ${file}`] : []),
        ...(killers === null ? [] : [killers]),
      ];
      if (reasons.length > 0) {
        unknown(reasons.join("; "));
        continue;
      }
      if (db === "detected") report.lost.push({ ...comparison, attribution: m.killedBy.map(attributed) });
      else report.gained.push(comparison);
    }
  }
  report.lost.sort(byPlace);
  report.gained.sort(byPlace);
  report.unknown.sort(byPlace);
  report.unmatched.sort((a, b) => byPlace(a, b) || compareText(a.in, b.in) || compareText(a.id, b.id));
  report.counts.lost = report.lost.length;
  report.counts.gained = report.gained.length;
  report.counts.unknown = report.unknown.length;
  report.counts.onlyBefore = report.unmatched.filter((mutant) => mutant.in === "before").length;
  report.counts.onlyAfter = report.unmatched.filter((mutant) => mutant.in === "after").length;
  return report;
}

/** 2 when the reports could not be read or compared, 1 with a lost detection, 0 otherwise. */
export function mutantsExitCode(report: MutantsReport): number {
  return report.diagnostics.some((diagnostic) => diagnostic.severity === "error") ? 2 : report.lost.length > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// Text

/** Control characters of a report's strings (an ANSI escape in a test name) are shown escaped, never sent to a terminal. */
const visible = (line: string) => line.replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
const at = (place: { file: string; line: number; column: number }) => `${place.file}:${place.line}:${place.column}`;
const code = (text: string | null) => (text === null ? "?" : `\`${text.replace(/\s+/g, " ")}\``);
const testLabel = (test: MutantTest) => (test.name === null ? `test id ${JSON.stringify(test.id)}` : `${JSON.stringify(test.name)} (${test.file})`);
const statuses = (mutant: MutantComparison) => `${mutant.before.status} → ${mutant.after.status}`;
const describeMutant = (mutant: MutantComparison) => `${at(mutant)} ${mutant.mutator} ${code(mutant.original)} → ${code(mutant.replacement)}: ${statuses(mutant)}`;

export function formatMutants(report: MutantsReport): string {
  if (!report.ok) return `${report.diagnostics.map((diagnostic) => formatDiagnostic(diagnostic)).join("\n")}\nmutants: the reports were not compared.\n`;
  const lines = [`mutants: ${report.reports.before!.path} → ${report.reports.after!.path}`, "preconditions:"];
  const width = Math.max(...report.preconditions.map((condition) => condition.check.length));
  for (const condition of report.preconditions) {
    lines.push(`  ${condition.check.padEnd(width)}  ${condition.status}${condition.required ? "" : " (not required)"}: ${condition.detail}`);
  }
  for (const file of report.files.filter((entry) => entry.source === "different" || entry.source === "missing")) {
    lines.push(`  ${"source".padEnd(width)}  ${file.source === "different" ? "fails" : "not-verifiable"}: ${file.file} ${file.source === "different" ? "differs between the reports" : "is not carried by a report"}`);
  }
  for (const notice of report.notices) lines.push(`notice: ${notice}`);
  if (!report.comparable) lines.push("The reports are not comparable: no change of detection is claimed; changed statuses are listed as unknown.");
  lines.push(`lost detection (${report.lost.length}):`);
  for (const mutant of report.lost) {
    lines.push(`  ${describeMutant(mutant)}`);
    for (const attribution of mutant.attribution ?? []) {
      lines.push(`    killed before by ${testLabel(attribution.test)}, ${attribution.inAfter ? "still in the after report" : "not in the after report"}`);
      if (!attribution.rule) {
        lines.push(`    not attributed: ${attribution.reason}`);
        continue;
      }
      lines.push(`    rule: ${attribution.rule.contract}.${attribution.rule.invariant} (the test at ${at(attribution.declaration!)}), assuming the test's own body failed`);
      if (attribution.hooks.length > 0) lines.push(`    a hook in effect may have failed in its place, which the report does not tell: ${attribution.hooks.map(at).join(", ")}`);
    }
  }
  lines.push(`gained detection (${report.gained.length}):`);
  for (const mutant of report.gained) lines.push(`  ${describeMutant(mutant)}`);
  lines.push(`unknown (${report.unknown.length}):`);
  for (const mutant of report.unknown) lines.push(`  ${describeMutant(mutant)}`, `    ${mutant.reason}`);
  lines.push(`only in one report (${report.unmatched.length}):`);
  for (const mutant of report.unmatched) lines.push(`  ${mutant.in} only: ${at(mutant)} ${mutant.mutator} → ${code(mutant.replacement)}: ${mutant.status}`);
  const { counts } = report;
  lines.push(...report.diagnostics.flatMap((diagnostic) => formatDiagnostic(diagnostic).split("\n")));
  lines.push(`mutants: ${counts.matched} matched: ${counts.lost} lost, ${counts.gained} gained, ${counts.unchanged} unchanged, ${counts.withoutResult} unchanged without a result, ${counts.unknown} unknown; ${counts.onlyBefore} only before, ${counts.onlyAfter} only after. Cage ran no test and no mutant: a recorded result is evidence only for the run that recorded it; re-run a lost mutant to confirm it.`);
  return `${lines.map(visible).join("\n")}\n`;
}
