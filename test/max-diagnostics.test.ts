import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { CheckReport } from "../src/check.ts";
import { type Diagnostic, isError } from "../src/diagnostic.ts";
import { formatCheckReport, limitCheckReport } from "../src/report.ts";
import { assertSameOutput, BASELINE_CLI, CANDIDATE_CLI, reviewErrorsAfterOthers, reviewErrorsAfterOthersInText, runCliProcess } from "./baseline-compare.ts";
import { cli, cliWithStdin, contract, designProject, inFile, mdx, outdatedReviewProject, writeFile } from "./helpers.ts";

/** Three modules, each with a contract of two invariants and one without any, and no code: errors and warnings of several codes. */
function noisyProject(t: TestContext): string {
  const designs: Record<string, string> = {};
  for (const module of ["a", "b", "c"]) {
    designs[module] = mdx(contract(`Service${module.toUpperCase()}`, "run(): void;", "@invariant one Does one thing.", "@invariant two Does another."), contract(`Port${module.toUpperCase()}`, "open(): void;"));
  }
  return designProject(t, designs);
}

function check(root: string, ...args: string[]): { code: number; report: CheckReport } {
  const { code, stdout, stderr } = cli(root, "check", "--format", "json", ...args);
  assert.equal(stderr, "");
  return { code, report: JSON.parse(stdout) };
}

/** What a reader who sees only part of the report needs first, decided here on its own: unusable, failing, a review that fails, blocking the gate, the rest. */
const rank = (diagnostic: Diagnostic) => (diagnostic.code === "E_CONFIG" || diagnostic.code === "E_ENVIRONMENT" ? 0 : isError(diagnostic) ? (/^E_REVIEW_(MISSING|STALE|WEAK)$/.test(diagnostic.code) ? 2 : 1) : /REVIEW_(MISSING|STALE)$/.test(diagnostic.code) ? 3 : 4);
const key = ({ code, file, line, column }: Diagnostic) => `${code} ${file}:${line}:${column}`;

/** @tests Cli
 * @covers check-limit */
test("check shows at most maxDiagnostics, the ones that matter most, in the order of the report, and counts the rest by code", (t) => {
  const root = noisyProject(t);
  const full = check(root, "--max-diagnostics", "all");
  assert.equal(full.code, 1);
  assert.deepEqual(full.report.omitted, { limit: null, count: 0, errors: 0, warnings: 0, byCode: {} });
  // Per module: an implementation missing for each contract, a test missing for each invariant, a review missing for each contract, one contract without invariants.
  const codes = full.report.diagnostics.map(({ code }) => code);
  assert.equal(codes.filter((code) => code === "E_IMPLEMENTATION_MISSING").length, 6);
  assert.equal(codes.filter((code) => code === "E_TEST_MISSING").length, 6);
  assert.equal(codes.filter((code) => code === "W_REVIEW_MISSING").length, 6);
  assert.equal(codes.filter((code) => code === "W_NO_INVARIANTS").length, 3);
  assert.equal(full.report.diagnostics.length, 21);

  // The expected selection, computed here: by rank, then by the report's order; shown in the report's order.
  const all = full.report.diagnostics;
  const expectedShown = (limit: number) =>
    all
      .map((diagnostic, index) => ({ diagnostic, index }))
      .sort((a, b) => rank(a.diagnostic) - rank(b.diagnostic) || a.index - b.index)
      .slice(0, limit)
      .sort((a, b) => a.index - b.index)
      .map(({ diagnostic }) => key(diagnostic));

  const limited = check(root, "--max-diagnostics", "14");
  // The exit code and `ok` are of everything found.
  assert.equal(limited.code, 1);
  assert.equal(limited.report.ok, false);
  assert.deepEqual(limited.report.diagnostics.map(key), expectedShown(14));
  // 12 errors, then two of the six review warnings; left: four review warnings and the three without invariants.
  assert.ok(limited.report.diagnostics.every((diagnostic) => isError(diagnostic) || diagnostic.code === "W_REVIEW_MISSING"));
  assert.deepEqual(limited.report.omitted, { limit: 14, count: 7, errors: 0, warnings: 7, byCode: { W_REVIEW_MISSING: 4, W_NO_INVARIANTS: 3 } });
  assert.deepEqual(limited.report.counts, full.report.counts);

  const text = cli(root, "check", "--max-diagnostics", "14").stdout;
  const lines = text.trimEnd().split("\n");
  assert.equal(lines.filter((line) => /^[EW]_[A-Z_]+: /.test(line)).length, 14);
  assert.equal(lines.at(-2), "7 more not shown (4 W_REVIEW_MISSING, 3 W_NO_INVARIANTS); --max-diagnostics all shows every one");
  // The summary counts every diagnostic, shown or not.
  assert.match(lines.at(-1)!, /; 12 errors, 9 warnings\. TypeScript/);

  // Fewer than the errors: the first errors in the report's order, and the omitted line names errors too.
  const few = check(root, "--max-diagnostics", "5");
  assert.deepEqual(few.report.diagnostics.map(key), expectedShown(5));
  assert.equal(few.report.omitted.errors, 7);
  assert.deepEqual(few.report.omitted.byCode, { E_IMPLEMENTATION_MISSING: 4, W_REVIEW_MISSING: 6, E_TEST_MISSING: 3, W_NO_INVARIANTS: 3 });

  // Zero: the counts by code and the summary only, still exit 1.
  const none = cli(root, "check", "--max-diagnostics", "0");
  assert.equal(none.code, 1);
  assert.equal(none.stdout.split("\n").length, 3);
  assert.match(none.stdout, /^21 more not shown \(6 E_IMPLEMENTATION_MISSING, 6 E_TEST_MISSING, 6 W_REVIEW_MISSING, 3 W_NO_INVARIANTS\); --max-diagnostics all shows every one$/m);

  // The default is 50, from the configuration: everything here is shown.
  assert.deepEqual(check(root).report.omitted, { limit: 50, count: 0, errors: 0, warnings: 0, byCode: {} });
  assert.doesNotMatch(cli(root, "check").stdout, /more not shown/);
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, maxDiagnostics: 3 }));
  assert.equal(check(root).report.omitted.limit, 3);
  assert.equal(check(root).report.diagnostics.length, 3);
  // The flag overrides the configuration.
  assert.equal(check(root, "--max-diagnostics", "all").report.diagnostics.length, 21);
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, maxDiagnostics: "all" }));
  assert.deepEqual(check(root).report.omitted, { limit: null, count: 0, errors: 0, warnings: 0, byCode: {} });
});

/** @tests Cli
 * @covers check-limit */
test("the gate limits only blocking diagnostics and counts every blocker", (t) => {
  const root = noisyProject(t);
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, maxDiagnostics: 2 }));
  const gate = (...args: string[]) => cliWithStdin(root, JSON.stringify({ session_id: "max-diagnostics-test" }), "gate", ...args);
  const blocked = gate();
  assert.equal(blocked.code, 2);
  assert.equal(blocked.stderr.split("\n").filter((line) => /^E_[A-Z_]+: /.test(line)).length, 2);
  // Codes by count, equal counts by name.
  assert.match(blocked.stderr, /^10 more not shown \(6 E_IMPLEMENTATION_MISSING, 4 E_TEST_MISSING\); --max-diagnostics all shows every one$/m);
  assert.doesNotMatch(blocked.stderr, /W_NO_INVARIANTS|W_REVIEW_MISSING/);
  assert.doesNotMatch(blocked.stderr, /^check:/m);
  assert.match(blocked.stderr, /^cage gate: blocked — 12 other errors/);
  const whole = gate("--max-diagnostics", "all");
  assert.equal(whole.code, 2);
  assert.doesNotMatch(whole.stderr, /more not shown/);
  assert.equal(whole.stderr.split("\n").filter((line) => /^[EW]_[A-Z_]+: /.test(line)).length, 12);
  assert.doesNotMatch(whole.stderr, /W_NO_INVARIANTS|W_REVIEW_MISSING/);
  const none = gate("--max-diagnostics", "0");
  assert.equal(none.code, 2);
  assert.match(none.stderr, /^12 more not shown \(6 E_IMPLEMENTATION_MISSING, 6 E_TEST_MISSING\); --max-diagnostics all shows every one$/m);
  assert.doesNotMatch(none.stderr, /W_NO_INVARIANTS|W_REVIEW_MISSING/);
});

/** The first line of the type error of a broken implementation of `outdatedReviewProject`, its place computed here. */
function typeError(root: string, unit: string): string {
  const file = `src/m00${unit <= "unit0004" ? 1 : 2}/${unit}.ts`;
  const name = `Unit${unit.slice(4)}Impl`;
  const { line, column } = inFile(root, file, name);
  return `E_TYPE_MISMATCH: ${name} does not fit Unit${unit.slice(4)} (${file}:${line}:${column}, TS1360)`;
}

const diagnosticLines = (text: string) => text.split("\n").filter((line) => /^[EW]_[A-Z_]+: /.test(line));

const LIMITS: [string, string[], number][] = [["1", ["--max-diagnostics", "1"], 8], ["3", ["--max-diagnostics", "3"], 6], ["default", [], 0], ["all", ["--max-diagnostics", "all"], 0]];

/** @tests Cli
 * @covers check-limit */
test("under review require, check lists the error to fix before the outdated reviews it made outdated, and a limit leaves out the reviews first", (t) => {
  const root = outdatedReviewProject(t, ["unit0008"]);
  const expected = typeError(root, "unit0008");
  // In the order of the check every outdated review, found in the designs, comes before the error, found in the
  // implementation: 1.0.1's order.
  const checkOrder = diagnosticLines(runCliProcess(BASELINE_CLI, root, ["check", "--max-diagnostics", "all"]).stdout);
  assert.equal(checkOrder.length, 9);
  assert.equal(checkOrder.at(-1), expected);
  // This build lists the error first, then the reviews in the order of the check.
  const everything = diagnosticLines(cli(root, "check", "--max-diagnostics", "all").stdout);
  assert.deepEqual(everything, [expected, ...checkOrder.slice(0, -1)]);
  const fullJson = check(root, "--max-diagnostics", "all").report.diagnostics;
  assert.deepEqual(fullJson.map(({ code }) => code), ["E_TYPE_MISMATCH", ...Array(8).fill("E_REVIEW_STALE")]);
  for (const [limit, args, left] of LIMITS) {
    const text = cli(root, "check", ...args);
    assert.equal(text.code, 1, limit);
    // A limit shows the start of that order: the error, then as many reviews as there is room for.
    assert.deepEqual(diagnosticLines(text.stdout), everything.slice(0, 9 - left), limit);
    if (left === 0) assert.doesNotMatch(text.stdout, /more not shown/, limit);
    else assert.match(text.stdout, new RegExp(`^${left} more not shown \\(${left} E_REVIEW_STALE\\); --max-diagnostics all shows every one$`, "m"), limit);
    assert.match(text.stdout, /; 9 errors, 0 warnings\. TypeScript/, limit);

    const json = check(root, ...args).report;
    assert.deepEqual(json.diagnostics.map(key), fullJson.slice(0, 9 - left).map(key), limit);
    assert.deepEqual(json.omitted.byCode, left === 0 ? {} : { E_REVIEW_STALE: left }, limit);
  }
  // A limit from the configuration is the default limit of a run.
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, coverage: "require", examples: "require", review: "require", maxDiagnostics: 2 }));
  const configured = cli(root, "check").stdout;
  assert.deepEqual(diagnosticLines(configured), [expected, checkOrder[0]]);
  assert.match(configured, /^7 more not shown \(7 E_REVIEW_STALE\); --max-diagnostics all shows every one$/m);
});

/** @tests Cli
 * @covers check-limit */
test("under a limit of one, of two errors to fix among outdated reviews one is shown and the other is counted", (t) => {
  const root = outdatedReviewProject(t, ["unit0007", "unit0008"]);
  const text = cli(root, "check", "--max-diagnostics", "1").stdout;
  // The first of the two in the order of the check.
  assert.deepEqual(diagnosticLines(text), [typeError(root, "unit0007")]);
  assert.match(text, /^9 more not shown \(8 E_REVIEW_STALE, 1 E_TYPE_MISMATCH\); --max-diagnostics all shows every one$/m);
  const json = check(root, "--max-diagnostics", "1").report;
  assert.deepEqual(json.diagnostics.map(({ code, file }) => [code, file]), [["E_TYPE_MISMATCH", "src/m002/unit0007.ts"]]);
  assert.deepEqual(json.omitted, { limit: 1, count: 9, errors: 9, warnings: 0, byCode: { E_REVIEW_STALE: 8, E_TYPE_MISMATCH: 1 } });
  // With a place for each, neither is left out; only reviews are.
  const two = cli(root, "check", "--max-diagnostics", "2").stdout;
  assert.deepEqual(diagnosticLines(two), [typeError(root, "unit0007"), typeError(root, "unit0008")]);
  assert.match(two, /^8 more not shown \(8 E_REVIEW_STALE\); --max-diagnostics all shows every one$/m);
});

/** @tests Cli
 * @covers check-limit */
test("the gate's feedback lists the error to fix before the outdated reviews, and a limit leaves out the reviews first", (t) => {
  const root = outdatedReviewProject(t, ["unit0008"]);
  const expected = typeError(root, "unit0008");
  const reviews = diagnosticLines(cli(root, "check", "--max-diagnostics", "all").stdout).filter((line) => line.startsWith("E_REVIEW_STALE: "));
  assert.equal(reviews.length, 8);
  // No session id: the strict gate, every error blocks.
  for (const [limit, args, left] of LIMITS) {
    const gate = cliWithStdin(root, "", "gate", ...args);
    assert.equal(gate.code, 2, limit);
    assert.match(gate.stderr, /^cage gate: blocked — 8 outdated reviews, 1 other error\n/, limit);
    assert.deepEqual(diagnosticLines(gate.stderr), [expected, ...reviews].slice(0, 9 - left), limit);
    if (left === 0) assert.doesNotMatch(gate.stderr, /more not shown/, limit);
    else assert.match(gate.stderr, new RegExp(`^${left} more not shown \\(${left} E_REVIEW_STALE\\); --max-diagnostics all shows every one$`, "m"), limit);
  }
});

/** @tests Cli
 * @covers check-limit */
test("under a limit of one, check and the gate show an error that is not about a review before a weak review finding, and 1.0.1 shows the finding", (t) => {
  // Unit0001's review is recorded weak; an exported function no design describes is the other error, under coverage "require".
  const root = outdatedReviewProject(t, [], "require", ["Unit0001"]);
  writeFile(root, "src/m002/extra.ts", "export function extra(): number {\n  return 1;\n}\n");
  // In the order of the check the weak findings, one per invariant at the designs, come first; this build lists them
  // after the other error.
  const codesOf = (text: string) => diagnosticLines(text).map((line) => line.split(":")[0]);
  assert.deepEqual(codesOf(runCliProcess(BASELINE_CLI, root, ["check", "--max-diagnostics", "all"]).stdout), ["E_REVIEW_WEAK", "E_REVIEW_WEAK", "E_NOT_DESIGNED"]);
  assert.deepEqual(codesOf(cli(root, "check", "--max-diagnostics", "all").stdout), ["E_NOT_DESIGNED", "E_REVIEW_WEAK", "E_REVIEW_WEAK"]);
  const { line, column } = inFile(root, "src/m002/extra.ts", "extra");
  const undesigned = new RegExp(`^E_NOT_DESIGNED: [^\\n]*\\(src/m002/extra\\.ts:${line}:${column}\\)$`);
  const text = cli(root, "check", "--max-diagnostics", "1").stdout;
  assert.equal(diagnosticLines(text).length, 1);
  assert.match(diagnosticLines(text)[0], undesigned);
  assert.match(text, /^2 more not shown \(2 E_REVIEW_WEAK\); --max-diagnostics all shows every one$/m);
  const json = check(root, "--max-diagnostics", "1").report;
  assert.deepEqual(json.diagnostics.map(({ code }) => code), ["E_NOT_DESIGNED"]);
  assert.deepEqual(json.omitted, { limit: 1, count: 2, errors: 2, warnings: 0, byCode: { E_REVIEW_WEAK: 2 } });
  const gate = cliWithStdin(root, "", "gate", "--max-diagnostics", "1");
  assert.equal(gate.code, 2);
  assert.deepEqual(diagnosticLines(gate.stderr).map((entry) => entry.split(":")[0]), ["E_NOT_DESIGNED"]);
  assert.match(gate.stderr, /^2 more not shown \(2 E_REVIEW_WEAK\); --max-diagnostics all shows every one$/m);
  // 1.0.1 fills the place in the order of the check: the weak review.
  const old = runCliProcess(BASELINE_CLI, root, ["check", "--max-diagnostics", "1"]).stdout;
  assert.deepEqual(diagnosticLines(old).map((entry) => entry.split(":")[0]), ["E_REVIEW_WEAK"]);
  assert.match(old, /^2 more not shown \(1 E_NOT_DESIGNED, 1 E_REVIEW_WEAK\); --max-diagnostics all shows every one$/m);
});

/** @tests Cli
 * @covers check-limit */
test("with nothing left out, the report under review require is 1.0.1's with the review errors listed after the other errors", (t) => {
  const root = outdatedReviewProject(t, ["unit0007", "unit0008"]);
  // Text shows no severity: the codes that are errors here, from the JSON.
  const errorCodes = new Set(check(root, "--max-diagnostics", "all").report.diagnostics.filter(isError).map(({ code }) => code));
  assert.deepEqual([...errorCodes].sort(), ["E_REVIEW_STALE", "E_TYPE_MISMATCH"]);
  for (const args of [["check"], ["check", "--max-diagnostics", "all"], ["check", "--format", "json", "--max-diagnostics", "all"], ["check", "--format", "json"], ["gate"]]) {
    const [old, now] = [runCliProcess(BASELINE_CLI, root, args), runCliProcess(CANDIDATE_CLI, root, args)];
    assert.equal(now.status, old.status, args.join(" "));
    assert.equal(now.stderr, reviewErrorsAfterOthersInText(old.stderr, errorCodes), args.join(" "));
    if (args.includes("json")) {
      const before = JSON.parse(old.stdout) as CheckReport;
      assert.deepEqual(JSON.parse(now.stdout), { ...before, diagnostics: reviewErrorsAfterOthers(before.diagnostics, ({ code }) => code, isError) }, args.join(" "));
    } else assert.equal(now.stdout, reviewErrorsAfterOthersInText(old.stdout, errorCodes), args.join(" "));
    // And the order is not 1.0.1's: something moved.
    assert.notEqual(now.stdout + now.stderr, old.stdout + old.stderr, args.join(" "));
  }
});

/** @tests Cli
 * @covers check-limit */
test("review errors move to directly after the last other error, warnings keep their places among the other diagnostics, and every limit shows the first errors of that order", (t) => {
  const base = check(noisyProject(t), "--max-diagnostics", "all").report;
  const at = (code: string, severity: Diagnostic["severity"], line: number): Diagnostic => ({ code, severity, message: code, file: "src/a.ts", line, column: 1 });
  // In the order of the check: reviews before, between and after the other errors, warnings among them.
  const diagnostics = [at("E_REVIEW_STALE", "error", 1), at("W_NO_INVARIANTS", "warning", 2), at("E_TEST_MISSING", "error", 3), at("W_REVIEW_MISSING", "warning", 4), at("E_REVIEW_MISSING", "error", 5), at("E_TYPE_MISMATCH", "error", 6), at("E_REVIEW_WEAK", "error", 7), at("W_MODULE_SIZE", "warning", 8)];
  const report: CheckReport = { ...base, diagnostics };
  const lines = (shown: readonly Diagnostic[]) => shown.map(({ line }) => line!);
  const displayed = [2, 3, 4, 6, 1, 5, 7, 8];
  assert.deepEqual(lines(limitCheckReport(report, "all").diagnostics), displayed);
  const textLines = (max: number | "all") => formatCheckReport(report, max).split("\n").flatMap((line) => (/^[EW]_/.test(line) ? [Number(/:(\d+):1\)$/.exec(line)![1])] : []));
  assert.deepEqual(textLines("all"), displayed);
  const errorsOf = (shown: readonly number[]) => shown.filter((line) => diagnostics[line - 1].severity === "error");
  for (let limit = 0; limit <= diagnostics.length; limit++) {
    const shown = lines(limitCheckReport(report, limit).diagnostics);
    // The errors shown are the first errors of the displayed order, and what is shown keeps that order.
    assert.deepEqual(errorsOf(shown), errorsOf(displayed).slice(0, Math.min(limit, 6)), String(limit));
    assert.deepEqual(shown, displayed.filter((line) => shown.includes(line)), String(limit));
    assert.deepEqual(textLines(limit), shown, String(limit));
  }
  // Without another error, or without a review error, nothing moves.
  for (const only of [diagnostics.filter(({ code }) => !/^E_(TEST_MISSING|TYPE_MISMATCH)$/.test(code)), diagnostics.filter(({ code }) => !code.startsWith("E_REVIEW_"))]) {
    assert.deepEqual(lines(limitCheckReport({ ...base, diagnostics: only }, "all").diagnostics), lines(only));
  }
});

/** @tests Cli
 * @covers check-limit */
test("with review warn, outdated reviews are warnings and the report is 1.0.1's", (t) => {
  const root = outdatedReviewProject(t, ["unit0008"], "warn");
  for (const args of [["check"], ["check", "--max-diagnostics", "3"], ["check", "--format", "json", "--max-diagnostics", "3"], ["check", "--format", "json", "--max-diagnostics", "all"], ["gate"]]) {
    assertSameOutput(root, args);
  }
});

test("--max-diagnostics and maxDiagnostics take a whole number or all, for check and gate only", (t) => {
  const root = noisyProject(t);
  for (const given of ["-1", "abc", "1.5", "", "10001"]) {
    const run = cli(root, "check", `--max-diagnostics=${given}`);
    assert.equal(run.code, 2, given);
    assert.match(run.stderr, /^cage: --max-diagnostics needs a whole number from 0 to 10000, or all; got /);
  }
  assert.match(cli(root, "lock", "--max-diagnostics", "3").stderr, /--max-diagnostics is an option of the check and gate commands\./);
  assert.match(cli(root, "review", "--max-diagnostics", "3").stderr, /--max-diagnostics is an option of the check and gate commands\./);
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, maxDiagnostics: "some" }));
  const invalid = cli(root, "check");
  assert.equal(invalid.code, 2);
  assert.match(invalid.stdout, /"maxDiagnostics" must be a whole number from 0 to 10000, or "all"/);
});
