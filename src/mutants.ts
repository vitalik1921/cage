import fs from "node:fs";
import path from "node:path";
import type { TestDeclaration } from "./design-model.ts";
import { compareText, type Diagnostic } from "./diagnostic.ts";
import { checkImplementationPhase, type ImplementationPhaseOptions } from "./implementation-phase.ts";
import { formatDiagnostic } from "./report.ts";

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

/**
 * Why a lost detection is, or is not, put on a rule: for each test that killed the mutant before, the rule it is linked to
 * in the project (`rule`, with the test's `declaration`), or null with the `reason`. `inAfter`: whether the after report
 * lists a test of the same file and name.
 */
export interface MutantAttribution {
  test: MutantTest;
  inAfter: boolean;
  rule: { contract: string; invariant: string } | null;
  declaration: { file: string; line: number; column: number } | null;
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
 * A condition under which a change of status means a change of the tests. `required`: a claim (lost, gained) needs it to
 * hold; `not-verifiable` means the reports do not carry what it needs, `assumed` that it is taken from how Stryker works.
 */
export interface MutantPrecondition {
  check: "framework" | "config" | "fresh-results" | "environment" | "unmutated-run";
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
  /** Whether every required precondition holds: only then is any transition claimed. */
  comparable: boolean;
  reports: { before: ReportSummary | null; after: ReportSummary | null };
  preconditions: MutantPrecondition[];
  files: MutantFile[];
  counts: { matched: number; lost: number; gained: number; unchanged: number; unknown: number; onlyBefore: number; onlyAfter: number };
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
  projectRoot: string | null;
  framework: Record<string, unknown> | null;
  config: Record<string, unknown> | null;
  system: unknown;
  files: Map<string, ReadFile>;
  /** Tests by id. */
  tests: Map<string, { file: string; name: string }>;
}

class ReportError extends Error {
  readonly code: "E_CONFIG" | "E_ENVIRONMENT";
  constructor(code: "E_CONFIG" | "E_ENVIRONMENT", message: string) {
    super(message);
    this.code = code;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A report path as a POSIX path: `\` becomes `/`, a leading `./` goes, and a path under the report's project root becomes relative. Case is kept. */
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
  if (json.testFiles !== undefined) {
    if (!isRecord(json.testFiles)) throw not('"testFiles" is not an object');
    for (const [key, entry] of Object.entries(json.testFiles)) {
      if (!isRecord(entry) || !Array.isArray(entry.tests)) throw not(`testFiles[${JSON.stringify(key)}] has no "tests" array`);
      for (const test of entry.tests as unknown[]) {
        if (!isRecord(test) || typeof test.id !== "string" || typeof test.name !== "string") throw not(`testFiles[${JSON.stringify(key)}] has a test without "id" or "name"`);
        tests.set(test.id, { file: reportPath(key, projectRoot), name: test.name });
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
    projectRoot, framework, config, system: json.system, files, tests,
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
  // The framework: its name, version and the versions of the dependencies it records (TypeScript, the runner's).
  const frameworkOf = (report: ReadReport) => report.framework && { name: report.framework.name, version: report.framework.version, dependencies: report.framework.dependencies ?? null };
  const [fb, fa] = [frameworkOf(before), frameworkOf(after)];
  const describe = (framework: NonNullable<typeof fb>) => {
    const dependencies = isRecord(framework.dependencies) ? Object.entries(framework.dependencies).sort(([a], [b]) => compareText(a, b)).map(([name, version]) => `${name} ${String(version)}`) : [];
    return `${String(framework.name)} ${String(framework.version)}${dependencies.length > 0 ? ` (${dependencies.join(", ")})` : ""}`;
  };
  if (!fb || !fa) result.push({ check: "framework", status: "not-verifiable", required: true, detail: `the ${!fb && !fa ? "reports do" : !fb ? "before report does" : "after report does"} not record the framework` });
  else if (canonical(fb) === canonical(fa)) result.push({ check: "framework", status: "holds", required: true, detail: `${describe(fb)} in both` });
  else result.push({ check: "framework", status: "fails", required: true, detail: `${describe(fb)} before, ${describe(fa)} after` });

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

const mutantKey = (file: string, mutant: ReadMutant) => JSON.stringify([file, mutant.start.line, mutant.start.column, mutant.end.line, mutant.end.column, mutant.mutator, mutant.replacement]);

/** The text between two report positions (line and column from 1, end exclusive, UTF-16 columns); null outside the source. */
export function sourceText(source: string | null, start: Position, end: Position): string | null {
  if (source === null) return null;
  const starts = [0];
  for (const match of source.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) starts.push(match.index + match[0].length);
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

function attribute(killer: MutantTest, after: ReadReport, links: () => ProjectLinks): MutantAttribution {
  const inAfter = killer.file !== null && [...after.tests.values()].some((test) => test.file === killer.file && test.name === killer.name);
  const none = (reason: string): MutantAttribution => ({ test: killer, inAfter, rule: null, declaration: null, reason });
  if (killer.file === null || killer.name === null) return none(`the before report does not list test ${JSON.stringify(killer.id)}`);
  if (killer.name === killer.file) return none("the runner reports the whole file as one test: a result of the suite, not of a test of one rule");
  const { tests, problem } = links();
  if (tests === null) return none(problem!);
  const named = tests.filter((test) => test.location.file === killer.file && namedAs(test, killer.name!));
  const places = [...new Map(named.map((test) => [`${test.location.line}:${test.location.column}`, test.location])).values()];
  if (places.length === 0) return none(`no test of a contract in ${killer.file} is named ${JSON.stringify(killer.name)} in the project`);
  if (places.length > 1) return none(`${places.length} tests in ${killer.file} are named ${JSON.stringify(killer.name)} (lines ${places.map((place) => place.line).join(", ")}): which one killed it is not shown`);
  const rules = [...new Set(named.flatMap((test) => test.covers.map((id) => `${test.contract}.${id}`)))].sort(compareText);
  const declaration = { file: places[0].file, line: places[0].line, column: places[0].column };
  if (rules.length === 0) return { ...none("the test covers no rule"), declaration };
  if (rules.length > 1) return { ...none(`the test covers ${rules.length} rules (${rules.join(", ")}): which of them lost the detection is not shown`), declaration };
  const covering = named.find((test) => test.covers.length > 0)!;
  return { test: killer, inAfter, rule: { contract: covering.contract, invariant: covering.covers[0] }, declaration, reason: null };
}

function emptyReport(): MutantsReport {
  return {
    schemaVersion: 1, command: "mutants", ok: false, comparable: false,
    reports: { before: null, after: null }, preconditions: [], files: [],
    counts: { matched: 0, lost: 0, gained: 0, unchanged: 0, unknown: 0, onlyBefore: 0, onlyAfter: 0 },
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

  let links: ProjectLinks | undefined;
  const readLinks = () => (links ??= projectLinks(options.project()));
  const testOf = (side: ReadReport, id: string): MutantTest => {
    const test = side.tests.get(id);
    return { id, file: test?.file ?? null, name: test?.name ?? null };
  };

  for (const file of [...new Set([...before.files.keys(), ...after.files.keys()])].sort(compareText)) {
    const [fb, fa] = [before.files.get(file), after.files.get(file)];
    const source = !fb || !fa ? "one-report" : fb.source === null || fa.source === null ? "missing" : fb.source === fa.source ? "same" : "different";
    report.files.push({ file, source, mutantsBefore: fb?.mutants.length ?? 0, mutantsAfter: fa?.mutants.length ?? 0 });
    // Mutants by key; a key two mutants of one report share matches nothing for sure.
    const keyed = (read: ReadFile | undefined) => {
      const map = new Map<string, ReadMutant[]>();
      for (const mutant of read?.mutants ?? []) map.set(mutantKey(file, mutant), [...(map.get(mutantKey(file, mutant)) ?? []), mutant]);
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
        original: sourceText(fb!.source, m.start, m.end),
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
        unknown(`${[db === null ? `${m.status} before` : null, da === null ? `${n.status} after` : null].filter(Boolean).join(" and ")} is no definite result`);
        continue;
      }
      if (db === da) {
        report.counts.unchanged++;
        continue;
      }
      // A change of detection is claimed only when the reports are comparable and the file is the same in both.
      const reasons = [
        ...blocking.map((condition) => `${condition.check}: ${condition.detail}`),
        ...(source === "different" ? [`the source of ${file} differs between the reports`] : source === "missing" ? [`a report does not carry the source of ${file}`] : []),
      ];
      if (reasons.length > 0) {
        unknown(reasons.join("; "));
        continue;
      }
      if (db === "detected") report.lost.push({ ...comparison, attribution: m.killedBy.length === 0
        ? [{ test: { id: "", file: null, name: null }, inAfter: false, rule: null, declaration: null, reason: "the before report names no test that killed it" }]
        : m.killedBy.map((id) => attribute(testOf(before, id), after, readLinks)) });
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

// ---------------------------------------------------------------------------------------------------------------------
// Text

const at = (mutant: { file: string; line: number; column: number }) => `${mutant.file}:${mutant.line}:${mutant.column}`;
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
    lines.push(`  source        ${file.source === "different" ? "fails" : "not-verifiable"}: ${file.file} ${file.source === "different" ? "differs between the reports" : "is not carried by a report"}`);
  }
  if (!report.comparable) lines.push("The reports are not comparable: no change of detection is claimed; changed statuses are listed as unknown.");
  lines.push(`lost detection (${report.lost.length}):`);
  for (const mutant of report.lost) {
    lines.push(`  ${describeMutant(mutant)}`);
    for (const attribution of mutant.attribution ?? []) {
      const killer = attribution.test.id === "" ? "killed before by no test the report names" : `killed before by ${testLabel(attribution.test)}, ${attribution.inAfter ? "still in the after report" : "not in the after report"}`;
      lines.push(`    ${killer}`);
      lines.push(attribution.rule
        ? `    rule: ${attribution.rule.contract}.${attribution.rule.invariant} (the test at ${at(attribution.declaration!)})`
        : `    not attributed: ${attribution.reason}`);
    }
  }
  lines.push(`gained detection (${report.gained.length}):`);
  for (const mutant of report.gained) lines.push(`  ${describeMutant(mutant)}`);
  lines.push(`unknown (${report.unknown.length}):`);
  for (const mutant of report.unknown) lines.push(`  ${describeMutant(mutant)}`, `    ${mutant.reason}`);
  lines.push(`only in one report (${report.unmatched.length}):`);
  for (const mutant of report.unmatched) lines.push(`  ${mutant.in === "before" ? "before" : "after"} only: ${at(mutant)} ${mutant.mutator} → ${code(mutant.replacement)}: ${mutant.status}`);
  const { counts } = report;
  lines.push(`mutants: ${counts.matched} matched: ${counts.lost} lost, ${counts.gained} gained, ${counts.unchanged} unchanged, ${counts.unknown} unknown; ${counts.onlyBefore} only before, ${counts.onlyAfter} only after. Cage ran no test and no mutant: a recorded result is evidence only for the run that recorded it; re-run a lost mutant to confirm it.`);
  return `${lines.join("\n")}\n`;
}
