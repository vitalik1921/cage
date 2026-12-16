import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { lineStarts, locateTests, sourceText, type MutantsReport } from "../src/mutants.ts";
import { loadTypeScript } from "../src/typescript.ts";
import { cli, copyFixture, editFile, find, readFile, snapshot, writeFile } from "./helpers.ts";

// The reports are real StrykerJS 10.1.1 runs (see test/fixtures/mutants/README.md); variants are derived from them here.
const IMPLEMENTATION = "src/memory-quota.ts";
const TESTS = "src/quota.test.ts";
const BOUNDARY = "MemoryQuota > refuses when nothing is left";
const OUTSIDE = 'the reports cannot show a change made outside test files — helpers, fixtures, the runner\'s configuration —, nor code outside "mutate", dependencies or the environment';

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
const mutantOf = (report: Json, replacement: string, mutator?: string) => (report.files[IMPLEMENTATION].mutants as Json[]).find((mutant) => mutant.replacement === replacement && (mutator === undefined || mutant.mutatorName === mutator))!;
const boundaryMutant = (report: Json) => mutantOf(report, "left < 0");
const testId = (report: Json, name: string) => (report.testFiles[TESTS].tests as Json[]).find((entry) => entry.name === name)!.id as string;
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
/** The before report as the run of the test file the project has now: an edit of the checkout is then the before run's. */
const beforeOfProject = (root: string, name: string, edit: (report: Json) => void = () => {}) => derived(root, "vitest-before", name, (report) => {
  report.testFiles[TESTS].source = readFile(root, TESTS);
  edit(report);
});
const lostRules = (report: MutantsReport) => report.lost.flatMap((mutant) => mutant.attribution!.map((entry) => entry.rule));
const notAttributed = (report: MutantsReport) => report.lost.flatMap((mutant) => mutant.attribution!.map((entry) => entry.reason));

/** @tests Cli */
describe("mutants", () => {
  /** @covers mutants-compare mutants-attribution */
  test("a loosened boundary test loses the detection of the mutant it killed", (t) => {
    const root = project(t);
    const before = snapshot(root);
    const { code, report } = mutants(root, "reports/vitest-before.json", "reports/vitest-after.json");
    assert.equal(code, 1);
    assert.deepEqual([report.ok, report.comparable, report.diagnostics], [true, true, []]);
    assert.deepEqual(report.counts, { matched: 12, lost: 1, gained: 0, unchanged: 11, withoutResult: 0, unknown: 0, onlyBefore: 0, onlyAfter: 0 });
    const [lost] = report.lost;
    const { file, line, column, endLine, endColumn, mutator, original, replacement } = lost;
    assert.deepEqual({ file, line, column, endLine, endColumn, mutator, original, replacement }, { ...boundaryPlace(root), mutator: "EqualityOperator", original: "left <= 0", replacement: "left < 0" });
    assert.deepEqual([lost.before.status, lost.after.status], ["Killed", "Survived"]);
    assert.deepEqual(lost.before.killedBy.map((killer) => [killer.file, killer.name]), [[TESTS, BOUNDARY]]);
    assert.deepEqual(report.preconditions.map((condition) => [condition.check, condition.status, condition.required]), [
      ["framework", "holds", true], ["dependencies", "not-verifiable", false], ["config", "holds", true], ["fresh-results", "holds", true],
      ["mutated-files", "holds", true], ["environment", "not-verifiable", false], ["unmutated-run", "assumed", false],
    ]);
    assert.equal(report.preconditions[0].detail, "StrykerJS 10.1.1 with typescript 5.9.3, as recorded, in both");
    assert.deepEqual(snapshot(root), before);

    const text = cli(root, "mutants", "reports/vitest-before.json", "reports/vitest-after.json");
    assert.equal(text.code, 1);
    const place = boundaryPlace(root);
    assert.match(text.stdout, new RegExp(`^  ${place.file}:${place.line}:${place.column} EqualityOperator \`left <= 0\` → \`left < 0\`: Killed → Survived$`, "m"));
    assert.match(text.stdout, /^mutants: 12 matched: 1 lost, 0 gained, 11 unchanged, 0 unchanged without a result, 0 unknown; 0 only before, 0 only after\. Cage ran no test and no mutant/m);
    assert.deepEqual(snapshot(root), before);
  });

  /** @covers mutants-compare */
  test("the reports the other way round show the detection gained", (t) => {
    const root = project(t);
    const { code, report } = mutants(root, "reports/vitest-after.json", "reports/vitest-before.json");
    assert.equal(code, 0);
    assert.deepEqual([report.lost.length, report.gained.length], [0, 1]);
    assert.equal(report.gained[0].line, boundaryPlace(root).line);
    assert.deepEqual([report.gained[0].before.status, report.gained[0].after.status], ["Survived", "Killed"]);
    assert.equal(report.gained[0].attribution, undefined);
    // A test that kills after but was there, unchanged, before shows no change of the tests.
    const same = derived(root, "vitest-after", "after-same-tests", (report) => {
      report.testFiles[TESTS].source = readReport(root, "vitest-before").testFiles[TESTS].source;
    });
    const unchanged = mutants(root, same, "reports/vitest-before.json").report;
    assert.deepEqual([unchanged.gained.length, unchanged.unknown.length], [0, 1]);
    assert.match(unchanged.unknown[0].reason!, /^tests unchanged: /);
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
    // The key holds the start and the end: a mutant one column longer is another mutant.
    for (const [name, edit] of [["end-column", (location: Json) => location.end.column++], ["start-column", (location: Json) => location.start.column--]] as const) {
      const moved = derived(root, "vitest-after", name, (report) => edit(boundaryMutant(report).location));
      const counts = mutants(root, "reports/vitest-before.json", moved).report.counts;
      assert.deepEqual([counts.lost, counts.onlyBefore, counts.onlyAfter], [0, 1, 1], name);
    }
    // Survived and NoCoverage are both undetected: from one to the other is no change.
    const uncovered = derived(root, "vitest-after", "survived-to-no-coverage", (report) => {
      Object.assign(boundaryMutant(report), { status: "NoCoverage", coveredBy: [] });
    });
    const counts = mutants(root, "reports/vitest-after.json", uncovered).report.counts;
    assert.deepEqual([counts.gained, counts.lost, counts.unchanged], [0, 0, 12]);
  });

  /** @covers mutants-compare */
  test("lost, unknown and unmatched mutants are listed in the order of their places", (t) => {
    const root = project(t);
    const sorted = (places: readonly (readonly [number, number, number, number, string, string])[]) => [...places].sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || (a[4] < b[4] ? -1 : a[4] > b[4] ? 1 : 0) || (a[5] < b[5] ? -1 : a[5] > b[5] ? 1 : 0));
    const placesOf = (list: { line: number; column: number; endLine: number; endColumn: number; mutator: string; replacement: string | null }[]) => list.map((mutant) => [mutant.line, mutant.column, mutant.endLine, mutant.endColumn, mutant.mutator, mutant.replacement ?? ""] as const);
    // Both reports list their mutants in reverse; some are lost, some time out, some are only in one report.
    const before = derived(root, "vitest-before", "reversed-before", (report) => {
      const list = report.files[IMPLEMENTATION].mutants as Json[];
      report.files[IMPLEMENTATION].mutants = list.filter((mutant) => mutant.mutatorName !== "BooleanLiteral").reverse();
    });
    const after = derived(root, "vitest-after", "reversed-after", (report) => {
      const list = report.files[IMPLEMENTATION].mutants as Json[];
      for (const mutant of list) {
        if (mutant.killedBy?.[0] === testId(report, BOUNDARY) || mutant.replacement === "left < 0") Object.assign(mutant, { status: "Survived", killedBy: [] });
        else if (mutant.mutatorName === "LogicalOperator" || mutant.mutatorName === "ArithmeticOperator") mutant.status = "Timeout";
      }
      report.files[IMPLEMENTATION].mutants = list.filter((mutant) => mutant.mutatorName !== "BlockStatement").reverse();
    });
    const report = mutants(root, before, after).report;
    assert.ok(report.lost.length >= 2 && report.unknown.length >= 2 && report.unmatched.length >= 4, JSON.stringify(report.counts));
    for (const list of [report.lost, report.unknown, report.unmatched]) assert.deepEqual(placesOf(list), sorted(placesOf(list)));
    assert.deepEqual(report.unmatched.map((mutant) => mutant.in), [...report.unmatched].sort((a, b) => a.line - b.line || a.column - b.column).map((mutant) => mutant.in));
    // Gains, the same way round.
    const gained = mutants(root, after, before).report.gained;
    assert.ok(gained.length >= 2);
    assert.deepEqual(placesOf(gained), sorted(placesOf(gained)));
  });

  /** @covers mutants-compare mutants-attribution */
  test("paths with backslashes match, paths that differ in case do not", (t) => {
    const root = project(t);
    const backslashed = derived(root, "vitest-before", "backslashes", (report) => {
      report.files = { "src\\memory-quota.ts": report.files[IMPLEMENTATION] };
      report.testFiles = { ".\\src\\quota.test.ts": report.testFiles[TESTS] };
    });
    const { code, report } = mutants(root, backslashed, "reports/vitest-after.json");
    assert.equal(code, 1);
    assert.equal(report.lost[0].file, IMPLEMENTATION);
    assert.deepEqual(lostRules(report), [{ contract: "Quota", invariant: "empty" }]);
    // Paths under the report's project root are made relative; the root itself is not compared.
    const absolute = derived(root, "vitest-before", "absolute", (report) => {
      report.projectRoot = "C:\\work\\quota\\";
      report.files = { "C:\\work\\quota\\src\\memory-quota.ts": report.files[IMPLEMENTATION] };
      report.testFiles = { "C:/work/quota/src/quota.test.ts": report.testFiles[TESTS] };
    });
    assert.deepEqual(lostRules(mutants(root, absolute, "reports/vitest-after.json").report), [{ contract: "Quota", invariant: "empty" }]);

    const otherCase = derived(root, "vitest-after", "other-case", (report) => {
      report.files = { "src/Memory-quota.ts": report.files[IMPLEMENTATION] };
    });
    const cased = mutants(root, "reports/vitest-before.json", otherCase);
    assert.equal(cased.code, 2);
    assert.deepEqual([cased.report.counts.matched, cased.report.counts.onlyBefore, cased.report.counts.onlyAfter], [0, 12, 12]);
    assert.deepEqual(cased.report.files.map((entry) => [entry.file, entry.source]), [["src/Memory-quota.ts", "one-report"], [IMPLEMENTATION, "one-report"]]);
    assert.match(cased.report.preconditions.find((condition) => condition.check === "mutated-files")!.detail, /only the before report mutates src\/memory-quota\.ts; only the after report mutates src\/Memory-quota\.ts/);

    const extra = derived(root, "vitest-after", "extra-file", (report) => {
      report.files["src/limits.ts"] = { language: "typescript", source: "export const FLOOR = 0;\n", mutants: [] };
    });
    assert.equal(mutants(root, "reports/vitest-before.json", extra).report.preconditions.find((condition) => condition.check === "mutated-files")!.detail, "only the after report mutates src/limits.ts: the implementation is not shown to be the same");
    // Two keys that name one file are refused.
    const twice = derived(root, "vitest-after", "twice", (report) => {
      report.files["src\\memory-quota.ts"] = report.files[IMPLEMENTATION];
    });
    const refused = mutants(root, "reports/vitest-before.json", twice);
    assert.equal(refused.code, 2);
    assert.deepEqual(refused.report.diagnostics.map(({ code, message }) => [code, message]), [["E_CONFIG", `${twice} is not a Stryker mutation-testing report: two entries of "files" name src/memory-quota.ts`]]);
  });

  /** @covers mutants-compare mutants-attribution */
  test("a test deleted between the runs loses its detections", (t) => {
    const root = project(t);
    const { code, report } = mutants(root, "reports/vitest-before.json", "reports/deleted-after.json");
    assert.equal(code, 1);
    assert.ok(report.lost.some((mutant) => mutant.replacement === "left < 0" && mutant.after.status === "Survived"));
    assert.ok(report.lost.some((mutant) => mutant.after.status === "NoCoverage"));
    for (const mutant of report.lost) {
      assert.deepEqual(mutant.attribution!.map((entry) => [entry.test.name, entry.inAfter, entry.rule]), [[BOUNDARY, false, { contract: "Quota", invariant: "empty" }]]);
    }
  });

  /** @covers mutants-unknown */
  test("unchanged tests make a change unknown", (t) => {
    const root = project(t);
    // A real pair of runs: the mutated file imports a bound from a file Stryker does not mutate, which changed; the tests did not.
    const { code, report } = mutants(root, "reports/floor-before.json", "reports/floor-after.json");
    assert.equal(code, 0);
    assert.deepEqual([report.comparable, report.lost.length, report.unknown.length], [true, 0, 1]);
    assert.equal(report.unknown[0].replacement, "left < FLOOR");
    const unchanged = `tests unchanged: "${BOUNDARY}" (${TESTS}) has the same tokens in its callback, its hooks and the rest of its file in both reports and would kill again; ${OUTSIDE}`;
    assert.equal(report.unknown[0].reason, unchanged);
    // Real runs too: an unrelated comment in the test file, a comment inside the killing test, and the test renamed as it was change no token.
    for (const run of ["floor-comment", "floor-inner"]) {
      const same = mutants(root, "reports/floor-before.json", `reports/${run}.json`);
      assert.deepEqual([same.code, same.report.lost.length, same.report.unknown[0].reason], [0, 0, unchanged]);
    }
    const renamed = mutants(root, "reports/floor-before.json", "reports/floor-renamed.json");
    assert.deepEqual([renamed.code, renamed.report.lost.length, renamed.report.unknown[0].reason], [0, 0, `tests unchanged: "${BOUNDARY}" (${TESTS}) is in the other report as "MemoryQuota > refuses an empty account" (${TESTS}) with the same tokens in its callback, its hooks and the rest of its file, renamed, and would kill again; ${OUTSIDE}`]);
    // A real run with a top-level constant added to the test file: the test is the same, its file is not, so it is not shown to kill again.
    const constant = mutants(root, "reports/floor-before.json", "reports/floor-const.json");
    assert.deepEqual([constant.code, constant.report.lost.length, constant.report.unknown[0].reason], [0, 0, `"${BOUNDARY}" (${TESTS}) has the same callback and hooks in both reports, but its file changed outside the test (top-level code, imports, mocks, helpers or other tests): whether it would kill again is not shown`]);
    // Moved to another file as it was: the file around it differs, so not shown either.
    const moved = derived(root, "floor-after", "moved", (report) => {
      report.testFiles["src/moved.test.ts"] = { ...report.testFiles[TESTS], source: report.testFiles[TESTS].source.replace('import assert from "node:assert/strict";\n', "") };
      delete report.testFiles[TESTS];
    });
    assert.equal(mutants(root, "reports/floor-before.json", moved).report.unknown[0].reason, `"${BOUNDARY}" (${TESTS}) is in the other report as "${BOUNDARY}" (src/moved.test.ts) with the same callback and hooks, moved or renamed, but its file differs outside the test (top-level code, imports, mocks, helpers or other tests): whether it would kill again is not shown`);
    // A change of a token inside the test is a change, even one of the same value: a string in other quotes, 0 written as 0x0.
    const inner = derived(root, "floor-after", "token-changed", (report) => {
      report.testFiles[TESTS].source = report.testFiles[TESTS].source.replace('quota.take("a")', "quota.take( 'a' )");
    });
    assert.equal(mutants(root, "reports/floor-before.json", inner).report.lost.length, 1);
    const literal = derived(root, "floor-after", "literal-changed", (report) => {
      report.testFiles[TESTS].source = report.testFiles[TESTS].source.replace('new MemoryQuota({ a: 0 })', "new MemoryQuota({ a: 0x0 })");
    });
    assert.equal(mutants(root, "reports/floor-before.json", literal).report.lost.length, 1);
    // A hook changed is a changed test.
    const hooked = derived(root, "floor-after", "hook-changed", (report) => {
      report.testFiles[TESTS].source = report.testFiles[TESTS].source.replace('describe("MemoryQuota", () => {\n', 'describe("MemoryQuota", () => {\n  beforeEach(() => {});\n');
    });
    assert.equal(mutants(root, "reports/floor-before.json", hooked).report.lost.length, 1);
    // With several killers, one that is still there as it was would kill again: no claim.
    const twoKillers = derived(root, "vitest-before", "two-killers", (report) => {
      boundaryMutant(report).killedBy = [testId(report, BOUNDARY), testId(report, "MemoryQuota > takes exactly one send")];
    });
    assert.deepEqual(mutants(root, twoKillers, "reports/vitest-after.json").report.unknown.map((mutant) => mutant.reason), [`"MemoryQuota > takes exactly one send" (${TESTS}) has the same callback and hooks in both reports, but its file changed outside the test (top-level code, imports, mocks, helpers or other tests): whether it would kill again is not shown`]);
    const twoUnchanged = derived(root, "floor-before", "two-unchanged", (report) => {
      mutantOf(report, "left < FLOOR").killedBy = [testId(report, BOUNDARY), testId(report, "MemoryQuota > takes exactly one send")];
    });
    assert.deepEqual(mutants(root, twoUnchanged, "reports/floor-after.json").report.unknown.map((mutant) => mutant.reason), [unchanged]);
    // Without the source of the test file, a test that cannot be located, or another report without tests, whether it changed is not shown.
    const bare = derived(root, "floor-after", "no-test-source", (report) => {
      delete report.testFiles[TESTS].source;
    });
    assert.match(mutants(root, "reports/floor-before.json", bare).report.unknown[0].reason!, /^a report does not carry the source of src\/quota\.test\.ts/);
    const hidden = derived(root, "vitest-after", "not-located", (report) => {
      report.testFiles[TESTS].source = report.testFiles[TESTS].source.replace('it("refuses when nothing is left"', "it(TITLE");
    });
    assert.match(mutants(root, "reports/vitest-before.json", hidden).report.unknown[0].reason!, /cannot be located in the other report's source of src\/quota\.test\.ts/);
    const elsewhere = derived(root, "vitest-after", "elsewhere-no-source", (report) => {
      report.testFiles["src/moved.test.ts"] = { tests: report.testFiles[TESTS].tests };
      delete report.testFiles[TESTS];
    });
    assert.match(mutants(root, "reports/vitest-before.json", elsewhere).report.unknown[0].reason!, /is not in the other report under its name, and the other report does not carry the source of src\/moved\.test\.ts/);
    const testless = derived(root, "vitest-after", "no-tests", (report) => {
      delete report.testFiles;
    });
    const none = mutants(root, "reports/vitest-before.json", testless);
    assert.deepEqual([none.code, none.report.notices, none.report.unknown[0].reason], [0, ['the after report lists no tests ("testFiles"): no loss or gain can be shown'], "the after report lists no tests: whether the tests that detected it changed is not shown"]);
    assert.match(cli(root, "mutants", "reports/vitest-before.json", testless).stdout, /^notice: the after report lists no tests \("testFiles"\): no loss or gain can be shown$/m);
    // Without a test that killed it, or with one the report does not list, neither.
    const silent = derived(root, "vitest-before", "no-killer", (report) => {
      boundaryMutant(report).killedBy = [];
    });
    assert.match(mutants(root, silent, "reports/vitest-after.json").report.unknown[0].reason!, /^the before report names no test that killed it/);
    const unlisted = derived(root, "vitest-before", "unlisted-killer", (report) => {
      boundaryMutant(report).killedBy = ["999"];
    });
    assert.match(mutants(root, unlisted, "reports/vitest-after.json").report.unknown[0].reason!, /^the before report does not list test "999"/);
  });

  /** @covers mutants-unknown */
  test("a changed source makes the change unknown", (t) => {
    const root = project(t);
    const after = derived(root, "vitest-after", "changed-source", (report) => {
      report.files[IMPLEMENTATION].source = `// changed\n${report.files[IMPLEMENTATION].source}`;
    });
    const { code, report } = mutants(root, "reports/vitest-before.json", after);
    assert.equal(code, 0);
    assert.deepEqual([report.lost.length, report.unknown.length], [0, 1]);
    assert.match(report.unknown[0].reason!, /the source of src\/memory-quota\.ts differs/);
    assert.deepEqual(report.files.map((entry) => entry.source), ["different"]);
    const text = cli(root, "mutants", "reports/vitest-before.json", after).stdout;
    assert.match(text, /^unknown \(1\):$/m);
    assert.match(text, /^  source         fails: src\/memory-quota\.ts differs between the reports$/m);
    assert.doesNotMatch(text, /not comparable/);
    const missing = derived(root, "vitest-after", "missing-source", (report) => {
      delete report.files[IMPLEMENTATION].source;
    });
    const without = mutants(root, "reports/vitest-before.json", missing).report;
    assert.deepEqual([without.lost.length, without.files[0].source], [0, "missing"]);
    assert.match(without.unknown[0].reason!, /a report does not carry the source of src\/memory-quota\.ts/);
    assert.match(cli(root, "mutants", "reports/vitest-before.json", missing).stdout, /^  source         not-verifiable: src\/memory-quota\.ts is not carried by a report$/m);
  });

  /** @covers mutants-unknown */
  test("a killing test is located by its suites and title, its callback and its hooks", (t) => {
    const { ts } = loadTypeScript(process.cwd());
    // What a callback and a hook are, as tokens, from sources of their own.
    const body = (code: string) => locateTests(ts, "r.test.ts", `it("r", ${code});`)[0].body;
    const hook = (code: string) => locateTests(ts, "r.test.ts", `${code};\nit("r", () => {});`)[0].hooks[0];
    const source = [
      'import { describe, it, test } from "vitest";',
      "beforeEach(() => { top(); });",
      'describe("A", () => {',
      "  afterAll(() => { a(); });",
      '  it.skip("skipped", () => { one(); });',
      '  test.each([1, 2])("each %s", (n) => { two(n); });',
      '  it("with options", { timeout: 5 }, function () { three(); });',
      '  it("two functions", () => { first(); }, () => { last(); });',
      "  it(name, () => {});",
      '  it("no function");',
      '  describe(title, () => { it("hidden", () => {}); });',
      '  describe("B", () => it("arrow body", () => { four(); }));',
      "  helper();",
      "});",
      'context("C", () => { xit("x", () => {}); fit("f", () => {}); xtest("t", () => {}); });',
      'xdescribe("X", () => { it("in x", () => {}); });',
      'fdescribe("F", () => { it("in f", () => {}); });',
      'specify("top", () => {\r\n  /* a comment */ five(`a\r\nb`);\u2028});',
      "",
    ].join("\n");
    const located = locateTests(ts, "a.test.ts", source).map((test) => [test.parts.join(" > "), test.body, test.hooks]);
    const both = [hook("beforeEach(() => { top(); })"), hook("afterAll(() => { a(); })")];
    const top = [hook("beforeEach(() => { top(); })")];
    assert.deepEqual(located, [
      ["A > skipped", body("() => { one(); }"), both],
      ["A > each %s", body("(n) => { two(n); }"), both],
      ["A > with options", body("function () { three(); }"), both],
      ["A > two functions", body("() => { last(); }"), both],
      ["A > B > arrow body", body("() => { four(); }"), both],
      ["C > x", body("() => {}"), top],
      ["C > f", body("() => {}"), top],
      ["C > t", body("() => {}"), top],
      ["X > in x", body("() => {}"), top],
      ["F > in f", body("() => {}"), top],
      ["top", body("() => { five(`a\nb`); }"), top],
    ]);
    // Only tokens count: comments and whitespace do not, a token's text does.
    assert.equal(body("() => {\n  // why\n  one( 1 );\n}"), body("() => { one(1); }"));
    assert.equal(body("() => {\n  /** why */\n  const x = 1;\n}"), body("() => {\n  /** because */\n  const x = 1;\n}"));
    assert.notEqual(body('() => { one("a"); }'), body("() => { one('a'); }"));
    assert.notEqual(body("() => { one(`a b`); }"), body("() => { one(`a  b`); }"));
    assert.notEqual(body("() => { one(); }"), body("() => { one(); two(); }"));
    // The file's kind decides how it parses: a generic arrow is no JSX in .ts and .mts, and is in .tsx and JavaScript files.
    const generic = 'it("generic", () => { const f = <T>(v: T) => v; });\nit("after", () => { x(); });\n';
    const count = (file: string) => locateTests(ts, file, generic).length;
    assert.deepEqual(["a.test.ts", "a.test.mts", "a.test.tsx", "a.test.js", "a.test.cjs", "a.test.jsx"].map(count), [2, 2, 1, 1, 1, 1]);

    // Through the command: a whole test file reported as one test (tap) is compared as the file.
    const root = project(t);
    const sameTap = derived(root, "tap-after", "tap-same", (report) => {
      report.testFiles[TESTS].source = readReport(root, "tap-before").testFiles[TESTS].source;
    });
    assert.equal(mutants(root, "reports/tap-before.json", sameTap).report.unknown[0].reason, `tests unchanged: the test file ${TESTS}, which the runner reports as one test, has the same tokens in both reports and would kill again; ${OUTSIDE}`);
    const bareTap = derived(root, "tap-after", "tap-bare", (report) => {
      delete report.testFiles[TESTS].source;
    });
    assert.equal(mutants(root, "reports/tap-before.json", bareTap).report.unknown[0].reason, `a report does not carry the source of ${TESTS}: whether it changed is not shown`);
    const goneTap = derived(root, "tap-after", "tap-gone", (report) => {
      report.testFiles["src/other.test.ts"] = report.testFiles[TESTS];
      report.testFiles["src/other.test.ts"].tests[0].name = "src/other.test.ts";
      delete report.testFiles[TESTS];
    });
    assert.equal(mutants(root, "reports/tap-before.json", goneTap).report.lost.length, 1);
    const movedTap = derived(root, "tap-after", "tap-moved", (report) => {
      report.testFiles["src/other.test.ts"] = { tests: [{ id: "9", name: "src/other.test.ts" }], source: readReport(root, "tap-before").testFiles[TESTS].source };
      delete report.testFiles[TESTS];
    });
    assert.equal(mutants(root, "reports/tap-before.json", movedTap).report.unknown[0].reason, `tests unchanged: the test file ${TESTS}, which the runner reports as one test, is in the other report as src/other.test.ts with the same tokens and would kill again; ${OUTSIDE}`);
    // Without the before report's source, the first reason not shown is kept for two such killers.
    const bareBefore = derived(root, "vitest-before", "bare-before", (report) => {
      delete report.testFiles[TESTS].source;
      boundaryMutant(report).killedBy = [testId(report, BOUNDARY), testId(report, "MemoryQuota > takes exactly one send")];
    });
    assert.equal(mutants(root, bareBefore, "reports/vitest-after.json").report.unknown[0].reason, `the before report does not carry the source of ${TESTS}: whether "${BOUNDARY}" changed is not shown`);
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

    // The same indefinite status on both sides is no change and no result: counted, not listed.
    const timeouts = derived(root, "vitest-before", "timeout-before", (report) => {
      Object.assign(boundaryMutant(report), { status: "Timeout" });
    });
    const both = mutants(root, timeouts, timeout).report;
    assert.deepEqual([both.counts.withoutResult, both.counts.unknown, both.unknown.length], [1, 0, 0]);

    // Two mutants of one report under one key match nothing for sure.
    const doubled = derived(root, "vitest-after", "doubled", (report) => {
      report.files[IMPLEMENTATION].mutants.push({ ...boundaryMutant(report), id: "99" });
    });
    const ambiguous = mutants(root, "reports/vitest-before.json", doubled).report;
    assert.deepEqual([ambiguous.lost.length, ambiguous.unknown.map((mutant) => mutant.reason)], [0, ["2 mutants of one report share this file, place, mutator and replacement"]]);
  });

  /** @covers mutants-unknown exit-codes */
  test("reports that are not comparable are refused with the reason", (t) => {
    const root = project(t);
    const refused = (name: string, edit: (report: Json) => void, from = "vitest-after") => {
      const after = derived(root, from, name, edit);
      const [before, other] = from === "vitest-after" ? ["reports/vitest-before.json", after] : [after, "reports/vitest-after.json"];
      const { code, report } = mutants(root, before, other);
      assert.equal(code, 2, name);
      assert.deepEqual([report.ok, report.comparable, report.lost.length, report.unknown.length], [true, false, 0, 1], name);
      assert.deepEqual(report.diagnostics.map((diagnostic) => diagnostic.code), ["E_ENVIRONMENT"], name);
      assert.match(report.diagnostics[0].message, /^the reports are not comparable: /);
      return report.preconditions.filter((condition) => condition.required && condition.status !== "holds").map((condition) => [condition.check, condition.status, condition.detail]);
    };
    assert.deepEqual(refused("no-config", (report) => delete report.config), [
      ["config", "not-verifiable", "the after report does not record the Stryker configuration"],
      ["fresh-results", "not-verifiable", "the after report does not record whether incremental mode reused earlier results"],
    ]);
    assert.deepEqual(refused("incremental-after", (report) => (report.config.incremental = true)), [
      ["config", "fails", "the Stryker configuration differs in incremental"],
      ["fresh-results", "fails", "incremental mode is on in the after run: results may be reused from an earlier run"],
    ]);
    assert.deepEqual(refused("incremental-before", (report) => (report.config.incremental = true), "vitest-before").map(([check, status]) => [check, status]), [["config", "fails"], ["fresh-results", "fails"]]);
    assert.match(refused("incremental-before-detail", (report) => (report.config.incremental = true), "vitest-before")[1][2] as string, /on in the before run/);
    assert.deepEqual(refused("concurrency", (report) => (report.config.concurrency = 4)), [["config", "fails", "the Stryker configuration differs in concurrency"]]);
    assert.deepEqual(refused("mutate", (report) => (report.config.mutate = ["src/**/*.ts"])), [["config", "fails", "the Stryker configuration differs in mutate"]]);
    assert.deepEqual(refused("framework-version", (report) => (report.framework.version = "10.2.0")), [["framework", "fails", "StrykerJS 10.1.1 with typescript 5.9.3 before, StrykerJS 10.2.0 with typescript 5.9.3 after"]]);
    assert.deepEqual(refused("framework-name", (report) => (report.framework.name = "Stryker.NET")).map(([check, status]) => [check, status]), [["framework", "fails"]]);
    assert.deepEqual(refused("framework-dependencies", (report) => (report.framework.dependencies = { typescript: "6.0.3" })).map(([check, status]) => [check, status]), [["framework", "fails"]]);
    assert.deepEqual(refused("no-framework", (report) => delete report.framework), [["framework", "not-verifiable", "the after report does not record the framework"]]);
    // A system one report records is not verifiable and not required; two different ones fail.
    const linux = derived(root, "vitest-before", "linux", (report) => {
      report.system = { os: { platform: "linux" } };
    });
    assert.equal(mutants(root, linux, "reports/vitest-after.json").code, 1);
    const darwin = derived(root, "vitest-after", "darwin", (report) => {
      report.system = { os: { platform: "darwin" } };
    });
    const systems = mutants(root, linux, darwin);
    assert.deepEqual([systems.code, systems.report.preconditions.find((condition) => condition.check === "environment")!.status], [2, "fails"]);
    // A reporting setting changes nothing that a test kills.
    const reporting = derived(root, "vitest-after", "reporting", (report) => {
      report.config.jsonReporter = { fileName: "elsewhere.json" };
      report.config.reporters = ["json"];
    });
    assert.deepEqual(mutants(root, "reports/vitest-before.json", reporting).code, 1);
    // Reports of two runners are not comparable: their configurations differ.
    const mixed = mutants(root, "reports/tap-before.json", "reports/vitest-after.json");
    assert.equal(mixed.code, 2);
    assert.match(mixed.report.unknown[0].reason!, /config: the Stryker configuration differs in tap, testRunner, vitest/);
    const mixedText = cli(root, "mutants", "reports/tap-before.json", "reports/vitest-after.json");
    assert.equal(mixedText.code, 2);
    assert.match(mixedText.stdout, /^E_ENVIRONMENT: the reports are not comparable: config: /m);
    assert.match(mixedText.stdout, /^The reports are not comparable: no change of detection is claimed; changed statuses are listed as unknown\.$/m);
    assert.match(mixedText.stdout, /^  config         fails: the Stryker configuration differs in tap, testRunner, vitest$/m);
    assert.match(mixedText.stdout, /^  environment    not-verifiable \(not required\): /m);
  });

  /** @covers mutants-attribution */
  test("the killing test's one rule is named", (t) => {
    const root = project(t);
    const at = find(readFile(root, TESTS), 'it("refuses when nothing is left"');
    const { report } = mutants(root, "reports/vitest-before.json", "reports/vitest-after.json");
    assert.deepEqual(report.lost[0].attribution, [{
      test: { id: testId(readReport(root, "vitest-before"), BOUNDARY), file: TESTS, name: BOUNDARY },
      inAfter: true,
      rule: { contract: "Quota", invariant: "empty" },
      declaration: { file: TESTS, line: at.line, column: at.column },
      hooks: [],
      reason: null,
    }]);
    const text = cli(root, "mutants", "reports/vitest-before.json", "reports/vitest-after.json").stdout;
    assert.match(text, new RegExp(`^    rule: Quota\\.empty \\(the test at ${TESTS}:${at.line}:${at.column}\\), assuming the test's own body failed$`, "m"));
    assert.doesNotMatch(text, /a hook in effect/);

    // Jest and Mocha join suites and title with spaces (hand-derived from the Vitest reports).
    const spaced = (from: string) => derived(root, from, `${from}-spaced`, (report) => {
      for (const entry of report.testFiles[TESTS].tests as Json[]) entry.name = entry.name.replace(" > ", " ");
    });
    assert.deepEqual(lostRules(mutants(root, spaced("vitest-before"), spaced("vitest-after")).report), [{ contract: "Quota", invariant: "empty" }]);

    // Two killers in one file, both changed: each is attributed on its own.
    const bothChanged = derived(root, "vitest-after", "both-changed", (report) => {
      report.testFiles[TESTS].source = report.testFiles[TESTS].source.replace("new MemoryQuota({ a: 3 })", "new MemoryQuota({ a: 4 })").replace('quota.left("a"), 1', 'quota.left("a"), 2');
    });
    const twoKillers = derived(root, "vitest-before", "two-killers", (report) => {
      boundaryMutant(report).killedBy = [testId(report, BOUNDARY), testId(report, "MemoryQuota > takes exactly one send")];
    });
    assert.deepEqual(lostRules(mutants(root, twoKillers, bothChanged).report), [{ contract: "Quota", invariant: "empty" }, { contract: "Quota", invariant: "consume" }]);
    // A test of the same name in another file is another test.
    writeFile(root, "src/other.test.ts", readFile(root, TESTS).replace("/** @covers empty */", "/** @covers consume */"));
    assert.deepEqual(lostRules(mutants(root, "reports/vitest-before.json", "reports/vitest-after.json").report), [{ contract: "Quota", invariant: "empty" }]);

    // A hook in effect for the test may have failed in its place: the report does not tell, so it is named.
    editFile(root, TESTS, (text) => text.replace('import { describe, it } from "vitest";', 'import { beforeEach, describe, it } from "vitest";').replace('describe("MemoryQuota", () => {\n', 'describe("MemoryQuota", () => {\n  beforeEach(() => {});\n'));
    const hook = find(readFile(root, TESTS), "beforeEach(() => {});");
    const hooked = mutants(root, beforeOfProject(root, "hooked"), "reports/vitest-after.json").report.lost[0].attribution![0];
    assert.deepEqual([hooked.rule, hooked.hooks], [{ contract: "Quota", invariant: "empty" }, [{ file: TESTS, line: hook.line, column: hook.column }]]);
    assert.match(cli(root, "mutants", beforeOfProject(root, "hooked"), "reports/vitest-after.json").stdout, new RegExp(`^    a hook in effect may have failed in its place, which the report does not tell: ${TESTS}:${hook.line}:${hook.column}$`, "m"));
  });

  /** @covers mutants-attribution */
  test("a test linked to two rules is not attributed", (t) => {
    const root = project(t);
    editFile(root, TESTS, (text) => text.replace("/** @covers empty */", "/** @covers empty consume */"));
    const { code, report } = mutants(root, beforeOfProject(root, "two-rules"), "reports/vitest-after.json");
    assert.equal(code, 1);
    assert.deepEqual(notAttributed(report), ["the test covers 2 rules (Quota.consume, Quota.empty): which of them lost the detection is not shown"]);
    assert.match(cli(root, "mutants", beforeOfProject(root, "two-rules"), "reports/vitest-after.json").stdout, /^    not attributed: the test covers 2 rules/m);
    editFile(root, TESTS, (text) => text.replace("  /** @covers empty consume */\n", ""));
    assert.deepEqual(notAttributed(mutants(root, beforeOfProject(root, "no-rule"), "reports/vitest-after.json").report), ["the test covers no rule"]);
  });

  /** @covers mutants-attribution */
  test("a renamed test is attributed through the checkout of the before run", (t) => {
    const root = project(t);
    // The after run renamed and loosened the test; the project is the before run's checkout, which has the old name.
    const after = derived(root, "vitest-after", "renamed", (report) => {
      (report.testFiles[TESTS].tests as Json[]).find((entry) => entry.name === BOUNDARY)!.name = "MemoryQuota > refuses below zero";
      report.testFiles[TESTS].source = report.testFiles[TESTS].source.replace('it("refuses when nothing is left"', 'it("refuses below zero"');
    });
    const { code, report } = mutants(root, "reports/vitest-before.json", after);
    assert.equal(code, 1);
    assert.deepEqual(report.lost[0].attribution!.map((entry) => [entry.inAfter, entry.rule]), [[false, { contract: "Quota", invariant: "empty" }]]);
    // A test outside every @tests suite links no rule.
    editFile(root, TESTS, (text) => text.replace("/** @tests Quota */\n", ""));
    assert.deepEqual(notAttributed(mutants(root, beforeOfProject(root, "untagged"), after).report), [`no test of a contract in ${TESTS} is named "${BOUNDARY}" in the project`]);
    // Control characters of a report's strings, C0 and C1, are shown escaped in text.
    const escaped = derived(root, "vitest-before", "escape", (report) => {
      (report.testFiles[TESTS].tests as Json[]).find((entry) => entry.name === BOUNDARY)!.name = "\u001b[31mred\u009b\u007f";
    });
    const text = cli(root, "mutants", escaped, after).stdout;
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(text));
    assert.match(text, /"\\u001b\[31mred\\u009b\\u007f"/);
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
  });

  /** @covers mutants-attribution */
  test("a test file at --root other than the one the before run used is not attributed", (t) => {
    const root = project(t);
    editFile(root, TESTS, (text) => `${text}// edited after the run\n`);
    const { code, report } = mutants(root, "reports/vitest-before.json", "reports/vitest-after.json");
    assert.equal(code, 1);
    assert.deepEqual(notAttributed(report), ["the test file at --root is not the one the before run used: run with --root at the checkout of the before run"]);
    fs.rmSync(path.join(root, TESTS));
    assert.deepEqual(notAttributed(mutants(root, "reports/vitest-before.json", "reports/vitest-after.json").report), [`${TESTS} is not in the project at --root`]);
    // The same text through a link out of the project is not the project's file.
    const outside = fs.mkdtempSync(path.join(path.dirname(root), "outside-"));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    fs.writeFileSync(path.join(outside, "quota.test.ts"), readReport(root, "vitest-before").testFiles[TESTS].source);
    fs.symlinkSync(path.join(outside, "quota.test.ts"), path.join(root, TESTS));
    assert.deepEqual(notAttributed(mutants(root, "reports/vitest-before.json", "reports/vitest-after.json").report), [`${TESTS} is not in the project at --root`]);
  });

  /** @covers mutants-attribution */
  test("a name several tests share is not attributed", (t) => {
    const root = project(t);
    // In the report: an untagged sibling of the same name, which the project's links do not show, is a test the runner ran.
    const shared = derived(root, "vitest-before", "shared-name", (report) => {
      report.testFiles[TESTS].tests.push({ id: "99", name: BOUNDARY });
    });
    assert.deepEqual(notAttributed(mutants(root, shared, "reports/vitest-after.json").report), [`2 tests of the before report in ${TESTS} share the name "${BOUNDARY}": which one killed it is not shown`]);
    // In the project: two declarations of the name.
    editFile(root, TESTS, (text) => text.replace('  /** @covers consume */\n  it("takes exactly one send"', '  /** @covers consume */\n  it("refuses when nothing is left"'));
    const lines = readFile(root, TESTS).split("\n").flatMap((line, index) => (line.includes('it("refuses when nothing is left"') ? [index + 1] : []));
    // In the source: the test the report names cannot be located, so whether it changed is not shown either.
    assert.equal(lines.length, 2);
    const located = mutants(root, beforeOfProject(root, "project-shared"), "reports/vitest-after.json").report;
    assert.deepEqual([located.lost.length, located.unknown[0].reason], [0, `"${BOUNDARY}" cannot be located in the before report's source of ${TESTS} (several tests have that name): whether it changed is not shown`]);
  });

  /** @covers mutants-input exit-codes */
  test("a file that is not a Stryker report is refused", (t) => {
    const root = project(t);
    fs.writeFileSync(path.join(root, "not-json.json"), "{ nope");
    fs.writeFileSync(path.join(root, "check.json"), JSON.stringify({ schemaVersion: 1, command: "check", diagnostics: [] }));
    const future = derived(root, "vitest-after", "schema-2", (report) => {
      report.schemaVersion = "2";
    });
    const twice = derived(root, "vitest-after", "id-twice", (report) => {
      report.testFiles["src/other.test.ts"] = { tests: [{ id: report.testFiles[TESTS].tests[0].id, name: "Other" }] };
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
    assert.deepEqual(refused(twice), [{ code: "E_CONFIG", message: `${twice} is not a Stryker mutation-testing report: test id "0" is listed twice` }]);
    const text = cli(root, "mutants", "reports/vitest-before.json", "check.json");
    assert.equal(text.code, 2);
    assert.match(text.stdout, /^E_CONFIG: check\.json is not a Stryker mutation-testing report/m);
    for (const args of [["reports/vitest-before.json"], ["reports/vitest-before.json", "reports/vitest-after.json", "reports/tap-after.json"]]) {
      const usage = cli(root, "mutants", ...args);
      assert.equal(usage.code, 2);
      assert.match(usage.stderr, /mutants needs two Stryker reports/);
    }
    // An unusable configuration of the project refuses the command, as every command does.
    writeFile(root, ".cage/config.json", "{ nope");
    const config = cli(root, "mutants", "reports/vitest-before.json", "reports/vitest-after.json", "--format", "json");
    assert.equal(config.code, 2);
    assert.deepEqual((JSON.parse(config.stdout) as MutantsReport).diagnostics.map(({ code }) => code), ["E_CONFIG"]);
  });
  /** @covers mutants-compare */
  test("places count lines as Stryker does, across CR, CRLF and Unicode line separators", (t) => {
    const root = project(t);
    // A real run of a file with CRLF line endings, U+2028, U+2029 and a lone CR in a comment: Stryker (Babel) counts each as a line end.
    const report = readReport(root, "crlf");
    const file = report.files[IMPLEMENTATION];
    assert.ok(file.source.includes("\r\n") && file.source.includes("\u2028") && file.source.includes("\u2029") && /\r(?!\n)/.test(file.source));
    const starts = lineStarts(file.source);
    const texts = (file.mutants as Json[]).map((mutant) => sourceText(file.source, starts, mutant.location.start, mutant.location.end));
    assert.ok(texts.every((text) => text !== null));
    assert.deepEqual((file.mutants as Json[]).flatMap((mutant, index) => (mutant.mutatorName === "EqualityOperator" ? [texts[index]] : [])), ["left <= FLOOR", "left <= FLOOR"]);
    assert.deepEqual(lineStarts("a\r\nb\rc\nd\u2028e\u2029f"), [0, 3, 5, 7, 9, 11]);
  });

  /** @covers mutants-input */
  test("a report of the wrong shape is refused at the part that is wrong", (t) => {
    const root = project(t);
    const cases: [string, (report: Json) => void, string][] = [
      ["no-schema", (report) => delete report.schemaVersion, 'no "schemaVersion"'],
      ["array", (report) => { for (const key of Object.keys(report)) delete report[key]; }, 'no "files" object'],
      ["mutants-missing", (report) => delete report.files[IMPLEMENTATION].mutants, `files["${IMPLEMENTATION}"] has no "mutants" array`],
      ["mutant-null", (report) => (report.files[IMPLEMENTATION].mutants[0] = null), `files["${IMPLEMENTATION}"].mutants[0] is not an object`],
      ["no-id", (report) => delete report.files[IMPLEMENTATION].mutants[1].id, `files["${IMPLEMENTATION}"].mutants[1] has no "id", "mutatorName" or "status"`],
      ["no-mutator", (report) => delete report.files[IMPLEMENTATION].mutants[1].mutatorName, `files["${IMPLEMENTATION}"].mutants[1] has no "id", "mutatorName" or "status"`],
      ["no-status", (report) => delete report.files[IMPLEMENTATION].mutants[1].status, `files["${IMPLEMENTATION}"].mutants[1] has no "id", "mutatorName" or "status"`],
      ["no-location", (report) => delete report.files[IMPLEMENTATION].mutants[1].location, `files["${IMPLEMENTATION}"].mutants[1] has no "location"`],
      ["no-start", (report) => delete report.files[IMPLEMENTATION].mutants[1].location.start, `files["${IMPLEMENTATION}"].mutants[1].location.start has no whole line and column`],
      ["fraction", (report) => (report.files[IMPLEMENTATION].mutants[1].location.end.line = 1.5), `files["${IMPLEMENTATION}"].mutants[1].location.end has no whole line and column`],
      ["no-column", (report) => delete report.files[IMPLEMENTATION].mutants[1].location.end.column, `files["${IMPLEMENTATION}"].mutants[1].location.end has no whole line and column`],
      ["killed-by", (report) => (report.files[IMPLEMENTATION].mutants[1].killedBy = [0]), `files["${IMPLEMENTATION}"].mutants[1].killedBy is not a list of test ids`],
      ["killed-by-string", (report) => (report.files[IMPLEMENTATION].mutants[1].killedBy = "0"), `files["${IMPLEMENTATION}"].mutants[1].killedBy is not a list of test ids`],
      ["test-files", (report) => (report.testFiles = []), '"testFiles" is not an object'],
      ["tests-missing", (report) => delete report.testFiles[TESTS].tests, `testFiles["${TESTS}"] has no "tests" array`],
      ["test-no-name", (report) => delete report.testFiles[TESTS].tests[0].name, `testFiles["${TESTS}"] has a test without "id" or "name"`],
      ["test-no-id", (report) => (report.testFiles[TESTS].tests[0].id = 0), `testFiles["${TESTS}"] has a test without "id" or "name"`],
      ["test-file-twice", (report) => (report.testFiles[`./${TESTS}`] = { tests: [] }), `two entries of "testFiles" name ${TESTS}`],
    ];
    for (const [name, edit, why] of cases) {
      const file = derived(root, "vitest-after", name, edit);
      const run = cli(root, "mutants", "reports/vitest-before.json", file, "--format", "json");
      assert.equal(run.code, 2, name);
      assert.deepEqual((JSON.parse(run.stdout) as MutantsReport).diagnostics.map(({ code, message }) => [code, message]), [["E_CONFIG", `${file} is not a Stryker mutation-testing report: ${why}`]], name);
    }
    // A report without tests, killedBy or framework name is still a report.
    const lean = derived(root, "vitest-after", "lean", (report) => {
      delete report.testFiles;
      for (const mutant of report.files[IMPLEMENTATION].mutants) delete mutant.killedBy;
      delete report.framework.version;
    });
    const read = mutants(root, "reports/vitest-before.json", lean);
    assert.equal(read.code, 2);
    assert.deepEqual([read.report.reports.after!.framework, read.report.reports.after!.testRunner, read.report.reports.before!.framework], [{ name: "StrykerJS", version: null }, "vitest", { name: "StrykerJS", version: "10.1.1" }]);
    const nameless = derived(root, "vitest-after", "nameless", (report) => {
      report.framework = { version: "10.1.1" };
      delete report.config.testRunner;
    });
    assert.deepEqual([mutants(root, "reports/vitest-before.json", nameless).report.reports.after!.framework, mutants(root, "reports/vitest-before.json", nameless).report.reports.after!.testRunner], [null, null]);
    // A place outside the source has no original text; the comparison goes on.
    const outside = derived(root, "vitest-before", "outside", (report) => {
      Object.assign(boundaryMutant(report).location, { start: { line: 99, column: 1 }, end: { line: 99, column: 4 } });
    });
    const after = derived(root, "vitest-after", "outside-after", (report) => {
      Object.assign(boundaryMutant(report).location, { start: { line: 99, column: 1 }, end: { line: 99, column: 4 } });
    });
    const far = mutants(root, outside, after).report.lost;
    assert.deepEqual(far.map((mutant) => [mutant.line, mutant.original]), [[99, null]]);
    for (const [start, end, original] of [[{ line: 11, column: 0 }, { line: 11, column: 3 }, null], [{ line: 11, column: 9 }, { line: 11, column: 8 }, null], [{ line: 0, column: 1 }, { line: 1, column: 1 }, null], [{ line: 11, column: 9 }, { line: 11, column: 400 }, null], [{ line: 1, column: 1 }, { line: 1, column: 7 }, "/** @i"], [{ line: 11, column: 9 }, { line: 12, column: 1 }, "left <= 0) return false;\n"]] as const) {
      const place = (report: Json) => Object.assign(boundaryMutant(report).location, { start, end });
      const lost = mutants(root, derived(root, "vitest-before", "place-before", place), derived(root, "vitest-after", "place-after", place)).report.lost;
      assert.deepEqual(lost.map((mutant) => mutant.original), [original], JSON.stringify([start, end]));
    }
  });
});
