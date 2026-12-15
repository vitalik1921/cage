import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { MutantsReport } from "../src/mutants.ts";
import { cli, copyFixture, editFile, find, readFile, snapshot } from "./helpers.ts";

// The reports are real StrykerJS 10.1.1 runs (see test/fixtures/mutants/README.md); variants are derived from them here.
const IMPLEMENTATION = "src/memory-quota.ts";
const TESTS = "src/quota.test.ts";
const BOUNDARY = "MemoryQuota > refuses when nothing is left";

type Json = Record<string, any>;
const readReport = (root: string, name: string) => JSON.parse(readFile(root, `reports/${name}.json`)) as Json;
/** Writes a derived report next to the fixture's and returns its path relative to the root. */
function derived(root: string, from: string, name: string, edit: (report: Json) => void): string {
  const report = readReport(root, from);
  edit(report);
  fs.mkdirSync(path.join(root, "derived"), { recursive: true });
  fs.writeFileSync(path.join(root, "derived", `${name}.json`), JSON.stringify(report, null, 2));
  return `derived/${name}.json`;
}
const boundaryMutant = (report: Json) => (report.files[IMPLEMENTATION].mutants as Json[]).find((mutant) => mutant.replacement === "left < 0")!;
const mutants = (root: string, before: string, after: string, ...args: string[]) => {
  const run = cli(root, "mutants", before, after, "--format", "json", ...args);
  return { code: run.code, report: JSON.parse(run.stdout) as MutantsReport, stderr: run.stderr };
};
/** The boundary mutant's place, from the fixture's own source text. */
const boundaryPlace = (root: string) => {
  const start = find(readFile(root, IMPLEMENTATION), "left <= 0");
  return { file: IMPLEMENTATION, line: start.line, column: start.column, endLine: start.line, endColumn: start.column + "left <= 0".length };
};
const project = (t: TestContext) => copyFixture(t, "mutants");

/** @tests Cli */
describe("mutants", () => {
  /** @covers mutants-compare mutants-attribution */
  test("a loosened boundary test loses the detection of the mutant it killed", (t) => {
    const root = project(t);
    const before = snapshot(root);
    const { code, report } = mutants(root, "reports/vitest-before.json", "reports/vitest-after.json");
    assert.equal(code, 1);
    assert.equal(report.ok, true);
    assert.equal(report.comparable, true);
    assert.deepEqual(report.counts, { matched: 12, lost: 1, gained: 0, unchanged: 11, unknown: 0, onlyBefore: 0, onlyAfter: 0 });
    const [lost] = report.lost;
    const { file, line, column, endLine, endColumn, mutator, original, replacement } = lost;
    assert.deepEqual({ file, line, column, endLine, endColumn, mutator, original, replacement }, { ...boundaryPlace(root), mutator: "EqualityOperator", original: "left <= 0", replacement: "left < 0" });
    assert.equal(lost.before.status, "Killed");
    assert.equal(lost.after.status, "Survived");
    assert.deepEqual(lost.before.killedBy.map((killer) => [killer.file, killer.name]), [[TESTS, BOUNDARY]]);
    assert.deepEqual(snapshot(root), before);

    const text = cli(root, "mutants", "reports/vitest-before.json", "reports/vitest-after.json");
    assert.equal(text.code, 1);
    const place = boundaryPlace(root);
    assert.match(text.stdout, new RegExp(`^  ${place.file}:${place.line}:${place.column} EqualityOperator \`left <= 0\` → \`left < 0\`: Killed → Survived$`, "m"));
    assert.match(text.stdout, /^mutants: 12 matched: 1 lost, 0 gained, 11 unchanged, 0 unknown; 0 only before, 0 only after\. Cage ran no test and no mutant/m);
    assert.deepEqual(snapshot(root), before);
  });

  /** @covers mutants-compare */
  test("the reports the other way round show the detection gained", (t) => {
    const root = project(t);
    const { code, report } = mutants(root, "reports/vitest-after.json", "reports/vitest-before.json");
    assert.equal(code, 0);
    assert.equal(report.lost.length, 0);
    assert.equal(report.gained.length, 1);
    assert.equal(report.gained[0].line, boundaryPlace(root).line);
    assert.deepEqual([report.gained[0].before.status, report.gained[0].after.status], ["Survived", "Killed"]);
    assert.equal(report.gained[0].attribution, undefined);
  });

  /** @covers mutants-compare */
  test("a mutant of one report is unmatched, never lost", (t) => {
    const root = project(t);
    const after = derived(root, "vitest-after", "without-boundary", (report) => {
      report.files[IMPLEMENTATION].mutants = report.files[IMPLEMENTATION].mutants.filter((mutant: Json) => mutant.replacement !== "left < 0");
    });
    const { code, report } = mutants(root, "reports/vitest-before.json", after);
    assert.equal(code, 0);
    assert.equal(report.lost.length, 0);
    assert.deepEqual(report.unmatched.map(({ in: side, line, column, replacement, status }) => ({ side, line, column, replacement, status })), [{ side: "before", line: boundaryPlace(root).line, column: boundaryPlace(root).column, replacement: "left < 0", status: "Killed" }]);
    assert.deepEqual([report.counts.onlyBefore, report.counts.onlyAfter, report.counts.matched], [1, 0, 11]);
  });

  /** @covers mutants-compare mutants-attribution */
  test("paths with backslashes match, paths that differ in case do not", (t) => {
    const root = project(t);
    const backslashed = derived(root, "vitest-before", "backslashes", (report) => {
      report.files = { "src\\memory-quota.ts": report.files[IMPLEMENTATION] };
      report.testFiles = { "src\\quota.test.ts": report.testFiles[TESTS] };
    });
    const { code, report } = mutants(root, backslashed, "reports/vitest-after.json");
    assert.equal(code, 1);
    assert.equal(report.lost[0].file, IMPLEMENTATION);
    assert.deepEqual(report.lost[0].attribution!.map((entry) => entry.rule), [{ contract: "Quota", invariant: "empty" }]);

    const otherCase = derived(root, "vitest-after", "other-case", (report) => {
      report.files = { "src/Memory-quota.ts": report.files[IMPLEMENTATION] };
    });
    const cased = mutants(root, "reports/vitest-before.json", otherCase);
    assert.equal(cased.code, 0);
    assert.deepEqual([cased.report.counts.matched, cased.report.counts.onlyBefore, cased.report.counts.onlyAfter], [0, 12, 12]);
    assert.deepEqual(cased.report.files.map((entry) => [entry.file, entry.source]), [["src/Memory-quota.ts", "one-report"], [IMPLEMENTATION, "one-report"]]);
  });

  /** @covers mutants-unknown */
  test("a changed source makes the change unknown", (t) => {
    const root = project(t);
    const after = derived(root, "vitest-after", "changed-source", (report) => {
      report.files[IMPLEMENTATION].source = `// changed\n${report.files[IMPLEMENTATION].source}`;
    });
    const { code, report } = mutants(root, "reports/vitest-before.json", after);
    assert.equal(code, 0);
    assert.equal(report.lost.length, 0);
    assert.equal(report.unknown.length, 1);
    assert.match(report.unknown[0].reason!, /the source of src\/memory-quota\.ts differs/);
    assert.deepEqual(report.files.map((entry) => entry.source), ["different"]);
    assert.match(cli(root, "mutants", "reports/vitest-before.json", after).stdout, /^unknown \(1\):$/m);
  });

  /** @covers mutants-unknown */
  test("a timeout is unknown, no coverage after a kill is lost", (t) => {
    const root = project(t);
    const timeout = derived(root, "vitest-after", "timeout", (report) => {
      Object.assign(boundaryMutant(report), { status: "Timeout" });
    });
    const timedOut = mutants(root, "reports/vitest-before.json", timeout);
    assert.equal(timedOut.code, 0);
    assert.equal(timedOut.report.lost.length, 0);
    assert.deepEqual(timedOut.report.unknown.map((mutant) => [mutant.line, mutant.reason]), [[boundaryPlace(root).line, "Timeout after is no definite result"]]);

    const uncovered = derived(root, "vitest-after", "no-coverage", (report) => {
      Object.assign(boundaryMutant(report), { status: "NoCoverage", coveredBy: [] });
    });
    const lost = mutants(root, "reports/vitest-before.json", uncovered);
    assert.equal(lost.code, 1);
    assert.deepEqual(lost.report.lost.map((mutant) => [mutant.line, mutant.before.status, mutant.after.status]), [[boundaryPlace(root).line, "Killed", "NoCoverage"]]);
  });

  /** @covers mutants-unknown */
  test("missing configuration or incremental mode makes the change unknown", (t) => {
    const root = project(t);
    const bare = derived(root, "vitest-after", "no-config", (report) => {
      delete report.config;
    });
    const missing = mutants(root, "reports/vitest-before.json", bare);
    assert.equal(missing.code, 0);
    assert.equal(missing.report.comparable, false);
    assert.deepEqual(missing.report.preconditions.filter((condition) => condition.required && condition.status !== "holds").map((condition) => [condition.check, condition.status]), [["config", "not-verifiable"], ["fresh-results", "not-verifiable"]]);
    assert.equal(missing.report.unknown.length, 1);
    assert.match(missing.report.unknown[0].reason!, /config: the after report does not record the Stryker configuration/);

    const incremental = derived(root, "vitest-after", "incremental", (report) => {
      report.config.incremental = true;
    });
    const reused = mutants(root, "reports/vitest-before.json", incremental);
    assert.equal(reused.code, 0);
    assert.deepEqual(reused.report.preconditions.find((condition) => condition.check === "fresh-results")!.status, "fails");
    assert.match(reused.report.unknown[0].reason!, /incremental mode is on in the after run/);
  });

  /** @covers mutants-attribution */
  test("the killing test's one rule is named", (t) => {
    const root = project(t);
    const at = find(readFile(root, TESTS), 'it("refuses when nothing is left"');
    const { report } = mutants(root, "reports/vitest-before.json", "reports/vitest-after.json");
    assert.deepEqual(report.lost[0].attribution, [{
      test: { id: boundaryMutant(readReport(root, "vitest-before")).killedBy[0], file: TESTS, name: BOUNDARY },
      inAfter: true,
      rule: { contract: "Quota", invariant: "empty" },
      declaration: { file: TESTS, line: at.line, column: at.column },
      reason: null,
    }]);
    const text = cli(root, "mutants", "reports/vitest-before.json", "reports/vitest-after.json").stdout;
    assert.match(text, new RegExp(`^    rule: Quota\\.empty \\(the test at ${TESTS}:${at.line}:${at.column}\\)$`, "m"));
    // A test the after report no longer lists is still attributed while the project has it.
    const gone = derived(root, "vitest-after", "test-gone", (report) => {
      report.testFiles[TESTS].tests = report.testFiles[TESTS].tests.filter((entry: Json) => entry.name !== BOUNDARY);
    });
    const attribution = mutants(root, "reports/vitest-before.json", gone).report.lost[0].attribution![0];
    assert.deepEqual([attribution.inAfter, attribution.rule], [false, { contract: "Quota", invariant: "empty" }]);
  });

  /** @covers mutants-attribution */
  test("a test linked to two rules is not attributed", (t) => {
    const root = project(t);
    editFile(root, TESTS, (text) => text.replace("/** @covers empty */", "/** @covers empty consume */"));
    const { code, report } = mutants(root, "reports/vitest-before.json", "reports/vitest-after.json");
    assert.equal(code, 1);
    const [attribution] = report.lost[0].attribution!;
    assert.equal(attribution.rule, null);
    assert.equal(attribution.reason, "the test covers 2 rules (Quota.consume, Quota.empty): which of them lost the detection is not shown");
    assert.match(cli(root, "mutants", "reports/vitest-before.json", "reports/vitest-after.json").stdout, /^    not attributed: the test covers 2 rules/m);
  });

  /** @covers mutants-attribution */
  test("a renamed test is not attributed", (t) => {
    const root = project(t);
    const renamed = "MemoryQuota > refuses below zero";
    editFile(root, TESTS, (text) => text.replace('it("refuses when nothing is left"', 'it("refuses below zero"'));
    const after = derived(root, "vitest-after", "renamed", (report) => {
      report.testFiles[TESTS].tests.find((entry: Json) => entry.name === BOUNDARY).name = renamed;
    });
    const { code, report } = mutants(root, "reports/vitest-before.json", after);
    assert.equal(code, 1);
    const [attribution] = report.lost[0].attribution!;
    assert.deepEqual([attribution.inAfter, attribution.rule, attribution.declaration], [false, null, null]);
    assert.equal(attribution.reason, `no test of a contract in ${TESTS} is named "${BOUNDARY}" in the project`);
  });

  /** @covers mutants-attribution mutants-compare */
  test("a whole-file result of the tap runner is not attributed", (t) => {
    const root = project(t);
    const { code, report } = mutants(root, "reports/tap-before.json", "reports/tap-after.json");
    assert.equal(code, 1);
    assert.equal(report.reports.before!.testRunner, "tap");
    assert.equal(report.lost.length, 1);
    assert.equal(report.lost[0].line, boundaryPlace(root).line);
    const [attribution] = report.lost[0].attribution!;
    assert.deepEqual([attribution.test.name, attribution.rule], [TESTS, null]);
    assert.match(attribution.reason!, /whole file as one test: a result of the suite/);
    // Reports of two runners are not comparable: their configurations differ.
    const mixed = mutants(root, "reports/tap-before.json", "reports/vitest-after.json");
    assert.equal(mixed.code, 0);
    assert.equal(mixed.report.comparable, false);
    assert.match(mixed.report.unknown[0].reason!, /config: the Stryker configuration differs in tap, testRunner, vitest/);
  });

  /** @covers mutants-input exit-codes */
  test("a file that is not a Stryker report is refused", (t) => {
    const root = project(t);
    fs.writeFileSync(path.join(root, "not-json.json"), "{ nope");
    fs.writeFileSync(path.join(root, "check.json"), JSON.stringify({ schemaVersion: 1, command: "check", diagnostics: [] }));
    const future = derived(root, "vitest-after", "schema-2", (report) => {
      report.schemaVersion = "2";
    });
    const refused = (after: string) => {
      const run = cli(root, "mutants", "reports/vitest-before.json", after, "--format", "json");
      const report = JSON.parse(run.stdout) as MutantsReport;
      assert.equal(run.code, 2);
      assert.equal(report.ok, false);
      assert.deepEqual([report.lost, report.unknown, report.reports], [[], [], { before: null, after: null }]);
      return report.diagnostics.map(({ code, message }) => ({ code, message }));
    };
    assert.deepEqual(refused("missing.json").map(({ code }) => code), ["E_ENVIRONMENT"]);
    assert.deepEqual(refused("not-json.json").map(({ code }) => code), ["E_CONFIG"]);
    assert.deepEqual(refused("check.json"), [{ code: "E_CONFIG", message: 'check.json is not a Stryker mutation-testing report: no "files" object' }]);
    assert.deepEqual(refused(future), [{ code: "E_CONFIG", message: `${future}: schema version "2" is not supported; expected 1 (mutation-testing-report-schema 1.x)` }]);
    const text = cli(root, "mutants", "reports/vitest-before.json", "check.json");
    assert.equal(text.code, 2);
    assert.match(text.stdout, /^E_CONFIG: check\.json is not a Stryker mutation-testing report/m);
    const usage = cli(root, "mutants", "reports/vitest-before.json");
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /mutants needs two Stryker reports/);
  });
});
