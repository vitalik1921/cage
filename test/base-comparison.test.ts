import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { compareIndexes, formatBaseReport, type BaseFact, type BaseReport } from "../src/base-comparison.ts";
import { buildGuaranteeIndex } from "../src/guarantee-index.ts";
import { loadTypeScript } from "../src/typescript.ts";
import { memorySource } from "./memory-source.ts";
import type { CheckReport } from "../src/check.ts";
import { configFrom } from "../src/config.ts";
import type { Finding } from "../src/review-record.ts";
import type { ReviewReport } from "../src/review.ts";
import { BASELINE_CLI, CANDIDATE_CLI, runCliProcess } from "./baseline-compare.ts";
import { comparisonSeam } from "../src/base-comparison.ts";
import { cli, cliWithStdin, contract, copyFixture, designFile, designProject, editFile, find, mdx, readFile, writeFile } from "./helpers.ts";

const DESIGN = "src/quota.cage.mdx";
const TESTS = "src/quota.test.ts";
const EMPTY_TEST = "refuses when nothing is left";
const CONSUME_TEST = "takes exactly one send";
const SUITE = "MemoryQuota";
/** Words that would judge a change instead of stating it. */
const JUDGEMENT = /weak|strong|ASSERTION_|loosen|tighten|lost assertion|fewer assertions/i;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
const commit = (repo: string, message: string) => {
  git(repo, "add", "--all");
  git(repo, "commit", "--quiet", "--allow-empty", "--message", message);
  return git(repo, "rev-parse", "HEAD").trim();
};

/** Records an adequate verdict for every invariant of a contract, from its review packet, through the CLI. */
function recordReview(root: string, name: string): void {
  const packet = JSON.parse(cli(root, "review", "--format", "json", name).stdout) as ReviewReport;
  const [contract] = packet.contracts;
  const findings: Finding[] = contract.invariants.map(({ id }) => ({ invariant: id, assessment: "adequate", reason: "judged.", evidence: `${TESTS}:1`, suggestedChange: null }));
  const verdicts = path.join(root, "..", `${path.basename(root)}-verdicts.json`);
  fs.writeFileSync(verdicts, JSON.stringify({ version: 1, verdicts: [{ contract: name, fingerprint: contract.fingerprint, findings }] }));
  const recorded = cli(root, "review", "--record", verdicts);
  fs.rmSync(verdicts);
  assert.equal(recorded.code, 0, recorded.stderr);
}

/**
 * The quota fixture as a Git repository with a recorded adequate review, committed on `main`; `prepare` changes the
 * base before that commit.
 */
function repository(t: TestContext, prepare: (root: string) => void = () => {}): string {
  const root = copyFixture(t, "quota-gherkin");
  prepare(root);
  git(root, "init", "--quiet", "--initial-branch=main");
  // Never let a test's git commands reach the harness's own repository.
  assert.equal(fs.realpathSync(git(root, "rev-parse", "--show-toplevel").trim()), fs.realpathSync(root));
  recordReview(root, "Quota");
  commit(root, "base");
  return root;
}

function checkJson(root: string, ...args: string[]): { code: number; report: CheckReport; base: BaseReport } {
  const { code, stdout, stderr } = cli(root, "check", "--format", "json", ...args);
  assert.equal(stderr, "");
  const report = JSON.parse(stdout) as CheckReport;
  return { code, report, base: report.base! };
}
const text = (root: string, ...args: string[]) => cli(root, "check", ...args);
const errors = (report: CheckReport) => report.diagnostics.filter(({ severity }) => severity === "error").map(({ code }) => code);
const line = (source: string, needle: string) => find(source, needle).line;
/** The statement of a test, as the source says it: from its call to the end of the call. */
const statement = (source: string, title: string) => {
  const start = source.indexOf(`it("${title}"`);
  return source.slice(start, source.indexOf("\n  });", start) + "\n  });".length);
};
const short = (fact: BaseFact) => `${fact.kind} ${fact.contract}.${fact.id ?? ""}`;
const removeRule = (root: string, id: string) => editFile(root, DESIGN, (text) => text.replace(new RegExp(`\\n  @Quota\\.take\\n  Rule: ${id} [\\s\\S]*?(?=\\n\\n  @|\\n\`\`\`)`), ""));
const removeTest = (root: string, title: string) => editFile(root, TESTS, (text) => text.replace(new RegExp(`\\n  /\\*\\* @covers \\w+ \\*/\\n  it\\("${title}"[\\s\\S]*?\\n  \\}\\);\\n`), "\n"));
/** A fact with every field that does not apply to it empty, as the report's documentation says. */
const F = (kind: BaseFact["kind"], contract: string, id: string | null, base: { file: string; line: number }, rest: Partial<BaseFact> = {}): BaseFact => ({
  kind, contract, id, covers: [], test: null, currentTitle: null, via: null, example: null, base, current: null, before: null, after: null, links: [], inheritedBy: [], guarantees: [], through: [], gone: false, outOfPatterns: null, ...rest,
});
/** The block a text report prints for the comparison, without its header. */
const block = (printed: string) => printed.slice(printed.indexOf("Compared with"), printed.lastIndexOf("\ncheck: ")).split("\n").slice(1);

/** The comparison with nothing to say. */
const EMPTY = (ref: string, commit: string | null): BaseReport => ({
  ref, commit, removed: [], changed: [], moved: [], notCompared: [], failed: null,
  counts: { removed: 0, changed: 0, moved: 0, notCompared: 0, addedGuarantees: 0, addedLinks: 0, withheldGuarantees: 0, withheldLinks: 0 },
});

/** @tests Cli
 * @covers base-losses */
test("a guarantee removed with its test and a fresh review passes check and is named by check --base", (t) => {
  const root = repository(t);
  const design = readFile(root, DESIGN);
  const tests = readFile(root, TESTS);
  const sha = git(root, "rev-parse", "HEAD").trim();
  removeRule(root, "consume");
  removeTest(root, CONSUME_TEST);
  recordReview(root, "Quota");

  const plain = checkJson(root);
  assert.equal(plain.code, 0);
  assert.deepEqual(errors(plain.report), []);
  assert.equal(plain.report.base, undefined);

  const { code, report, base } = checkJson(root, "--base", "main");
  assert.equal(code, 0);
  assert.deepEqual(errors(report), []);
  assert.equal(report.scope.lockBase, "main");
  assert.deepEqual(base.removed, [F("guarantee", "Quota", "consume", { file: DESIGN, line: line(design, "Rule: consume") }, {
    before: "each successful request consumes exactly one send from that account", covers: ["Quota.consume"],
    links: [{ file: TESTS, line: line(tests, `it("${CONSUME_TEST}"`), test: [SUITE, CONSUME_TEST], covers: ["Quota.consume"] }],
  })]);
  assert.deepEqual([base.changed, base.moved, base.notCompared], [[], [], []]);
  assert.equal(base.commit, sha);

  const printed = text(root, "--base", "main");
  assert.equal(printed.code, 0);
  assert.ok(printed.stdout.includes([
    `Compared with main (${sha.slice(0, 12)}):`,
    `  removed guarantee Quota.consume (base ${DESIGN}:${line(design, "Rule: consume")})`,
    `    with its test "${SUITE} > ${CONSUME_TEST}" (base ${TESTS}:${line(tests, `it("${CONSUME_TEST}"`)})`,
    "  added: 0 guarantees, 0 test links, not listed",
  ].join("\n")), printed.stdout);
  assert.ok(printed.stdout.endsWith("Locks compared with main. Against main: 1 guarantee removed.\n"), printed.stdout);
});

/** @tests Cli
 * @covers base-losses */
test("a linked test whose body changed is one changed entry with the differing lines, and no judgement", (t) => {
  const root = repository(t);
  const before = readFile(root, TESTS);
  const after = editFile(root, TESTS, (text) => text.replace('    assert.equal(await quota.take("unknown"), false);\n', ""));
  recordReview(root, "Quota");

  const { code, base } = checkJson(root, "--base", "main");
  assert.equal(code, 0);
  assert.deepEqual(base.changed, [F("test", "Quota", "empty", { file: TESTS, line: line(before, `it("${EMPTY_TEST}"`) }, {
    covers: ["Quota.empty"], test: [SUITE, EMPTY_TEST], current: { file: TESTS, line: line(after, `it("${EMPTY_TEST}"`) },
    before: statement(before, EMPTY_TEST), after: statement(after, EMPTY_TEST),
  })]);
  assert.deepEqual([base.removed, base.moved], [[], []]);

  const printed = text(root, "--base", "main").stdout;
  const shown = block(printed);
  assert.deepEqual(shown, [
    `  changed test "${SUITE} > ${EMPTY_TEST}" linked to Quota.empty (base ${TESTS}:${line(before, `it("${EMPTY_TEST}"`)}, now ${TESTS}:${line(after, `it("${EMPTY_TEST}"`)})`,
    '    -     assert.equal(await quota.take("unknown"), false);',
  ]);
  // The summary's own "found weak" is about reviews; the comparison's block and clause judge nothing.
  assert.doesNotMatch(shown.join("\n"), JUDGEMENT);
  assert.doesNotMatch(printed.slice(printed.indexOf("Against main")), JUDGEMENT);
  assert.doesNotMatch(JSON.stringify(base), JUDGEMENT);
  assert.ok(printed.endsWith("Against main: 1 linked test changed.\n"), printed);
});

/** @tests Cli
 * @covers base-losses */
test("an Example removed from a kept rule, a reworded statement, an unlinked test and a skipped test are each reported", (t) => {
  const SECOND = "refuses an account it does not know";
  const root = repository(t, (root) => {
    editFile(root, DESIGN, (text) => text.replace("      Then the request is refused\n", `      Then the request is refused\n    Example: ${SECOND}\n      When a send is requested for "unknown"\n      Then the request is refused\n`));
    editFile(root, TESTS, (text) => text.replace("  /** @covers consume */", `  /** @covers empty */\n  it("${SECOND}", async () => {\n    assert.equal(await new MemoryQuota({}).take("unknown"), false);\n  });\n\n  /** @covers consume */`));
  });
  const design = readFile(root, DESIGN);
  const tests = readFile(root, TESTS);
  editFile(root, DESIGN, (text) => text.replace(new RegExp(`    Example: ${SECOND}\\n[\\s\\S]*?Then the request is refused\\n`), "").replace("consumes exactly one send", "consumes one send"));
  const now = editFile(root, TESTS, (text) => text.replace(`  /** @covers empty */\n  it("${EMPTY_TEST}"`, `  it("${EMPTY_TEST}"`).replace(`it("${CONSUME_TEST}"`, `it.skip("${CONSUME_TEST}"`));
  const nowDesign = readFile(root, DESIGN);

  const { base } = checkJson(root, "--base", "main");
  assert.deepEqual(base.removed, [
    F("example", "Quota", "empty", { file: DESIGN, line: line(design, `Example: ${SECOND}`) }, { example: SECOND, current: { file: DESIGN, line: line(nowDesign, "Rule: empty") } }),
    F("link", "Quota", "empty", { file: TESTS, line: line(tests, `it("${EMPTY_TEST}"`) }, { covers: ["Quota.empty"], test: [SUITE, EMPTY_TEST], current: { file: TESTS, line: line(now, `it("${EMPTY_TEST}"`) } }),
  ]);
  assert.deepEqual(base.changed.map(({ kind, contract, id, before, after }) => ({ kind, contract, id, before, after })), [
    { kind: "statement", contract: "Quota", id: "consume", before: "each successful request consumes exactly one send from that account", after: "each successful request consumes one send from that account" },
    { kind: "status", contract: "Quota", id: "consume", before: "active", after: "skipped" },
  ]);
  const printed = text(root, "--base", "main").stdout;
  assert.ok(printed.includes(`  status of test "${SUITE} > ${CONSUME_TEST}" linked to Quota.consume: active → skipped`), printed);
  assert.ok(printed.includes(`  removed Example "${SECOND}" of Quota.empty (base ${DESIGN}:${line(design, `Example: ${SECOND}`)}`), printed);
  assert.ok(printed.includes(`Against main: 1 Example removed, 1 test link removed, 1 statement changed, 1 linked test changed.`), printed);
  // --max-diagnostics bounds the facts shown too; the clause still counts them all.
  const limited = text(root, "--base", "main", "--max-diagnostics", "1").stdout;
  const lines = ["", ...block(limited)];
  assert.deepEqual(lines.slice(2), ["  3 more not shown; --max-diagnostics all shows every one", "  added: 0 guarantees, 0 test links, not listed"]);
  assert.ok(lines[1].startsWith(`  removed Example "${SECOND}"`), lines[1]);
  assert.ok(limited.includes(`Against main: 1 Example removed, 1 test link removed, 1 statement changed, 1 linked test changed.`));
});

/** @tests Cli
 * @covers base-losses */
test("renames of a design file, a test file, a test title and a contract are moves, and an ambiguous pairing is a removal", (t) => {
  // A design file renamed: guarantees are compared by contract and id, so there is nothing to say.
  const renamedDesign = repository(t);
  git(renamedDesign, "mv", DESIGN, "src/sending-quota.cage.mdx");
  assert.deepEqual(checkJson(renamedDesign, "--base", "main").base, EMPTY("main", git(renamedDesign, "rev-parse", "HEAD").trim()));

  // A test file renamed with the same tests: each test moved.
  const renamedTests = repository(t);
  const tests = readFile(renamedTests, TESTS);
  git(renamedTests, "mv", TESTS, "src/take.test.ts");
  const moved = checkJson(renamedTests, "--base", "main").base;
  assert.deepEqual(moved.moved.map(({ kind, covers, before, after, base, current }) => ({ kind, covers, before, after, base, current })), [
    { kind: "test-file", covers: ["Quota.consume"], before: TESTS, after: "src/take.test.ts", base: { file: TESTS, line: line(tests, `it("${CONSUME_TEST}"`) }, current: { file: "src/take.test.ts", line: line(tests, `it("${CONSUME_TEST}"`) } },
    { kind: "test-file", covers: ["Quota.empty"], before: TESTS, after: "src/take.test.ts", base: { file: TESTS, line: line(tests, `it("${EMPTY_TEST}"`) }, current: { file: "src/take.test.ts", line: line(tests, `it("${EMPTY_TEST}"`) } },
  ]);
  assert.deepEqual([moved.removed, moved.changed], [[], []]);

  // A test retitled in the same file.
  const retitled = repository(t);
  editFile(retitled, TESTS, (text) => text.replace(`it("${CONSUME_TEST}"`, 'it("takes one send per request"'));
  const titled = checkJson(retitled, "--base", "main").base;
  assert.deepEqual(titled.moved.map(({ kind, covers, before, after }) => ({ kind, covers, before, after })), [{ kind: "test-title", covers: ["Quota.consume"], before: `${SUITE} > ${CONSUME_TEST}`, after: `${SUITE} > takes one send per request` }]);
  assert.deepEqual([titled.removed, titled.changed], [[], []]);
  assert.ok(text(retitled, "--base", "main").stdout.includes(`  retitled test "${SUITE} > ${CONSUME_TEST}" → "${SUITE} > takes one send per request" linked to Quota.consume`));

  // A contract renamed, with its tests.
  const renamedContract = repository(t);
  editFile(renamedContract, DESIGN, (text) => text.replaceAll("Quota.take", "SendQuota.take").replace("export interface Quota ", "export interface SendQuota "));
  editFile(renamedContract, TESTS, (text) => text.replace("@tests Quota", "@tests SendQuota"));
  editFile(renamedContract, "src/memory-quota.ts", (text) => text.replace("@implements Quota", "@implements SendQuota"));
  const contract = checkJson(renamedContract, "--base", "main").base;
  assert.deepEqual(contract.moved.map(({ kind, contract, before, after }) => ({ kind, contract, before, after })), [{ kind: "contract", contract: "Quota", before: "Quota", after: "SendQuota" }]);
  assert.deepEqual([contract.removed, contract.changed], [[], []]);
  assert.equal(contract.counts.addedGuarantees, 0);

  // One test copied into two new files: two candidates, no guess.
  const ambiguous = repository(t);
  fs.writeFileSync(path.join(ambiguous, "src/one.test.ts"), readFile(ambiguous, TESTS));
  fs.writeFileSync(path.join(ambiguous, "src/two.test.ts"), readFile(ambiguous, TESTS));
  fs.rmSync(path.join(ambiguous, TESTS));
  const guessed = checkJson(ambiguous, "--base", "main").base;
  assert.deepEqual(guessed.removed.map(short), ["link Quota.consume", "link Quota.empty"]);
  assert.deepEqual(guessed.moved, []);
  assert.equal(guessed.counts.addedLinks, 4);
});

/** @tests Cli
 * @covers base-losses */
test("the base is read with its own configuration, and a base configuration that cannot be used is not compared", (t) => {
  const SPEC = "src/quota.spec.ts";
  const root = repository(t, (root) => {
    writeFile(root, ".cage/config.json", JSON.stringify({ ...JSON.parse(readFile(root, ".cage/config.json")), tests: ["src/**/*.spec.ts"] }));
    fs.renameSync(path.join(root, TESTS), path.join(root, SPEC));
  });
  git(root, "tag", "spec");
  // The branch goes back to the default patterns: its tests moved, none was lost.
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, review: "require", coverage: "require", examples: "require" }));
  git(root, "mv", SPEC, TESTS);
  recordReview(root, "Quota");
  commit(root, "default patterns");
  const moved = checkJson(root, "--base", "spec");
  assert.equal(moved.code, 0);
  assert.deepEqual(moved.base.moved.map(({ kind, before, after }) => `${kind} ${before} → ${after}`), [`test-file ${SPEC} → ${TESTS}`, `test-file ${SPEC} → ${TESTS}`]);
  assert.deepEqual(moved.base.removed, []);

  // A base without a configuration uses the defaults; one with a configuration that does not parse is not compared.
  const config = readFile(root, ".cage/config.json");
  fs.rmSync(path.join(root, ".cage/config.json"));
  git(root, "tag", "no-config", commit(root, "no configuration"));
  writeFile(root, ".cage/config.json", "{ not json");
  git(root, "tag", "broken", commit(root, "broken configuration"));
  writeFile(root, ".cage/config.json", config);
  commit(root, "configuration back");
  assert.deepEqual(checkJson(root, "--base", "no-config").base, EMPTY("no-config", git(root, "rev-parse", "no-config").trim()));
  const broken = checkJson(root, "--base", "broken");
  assert.equal(broken.code, 0);
  const expected = configFrom({ text: "{ not json" }, ".cage/config.json").diagnostics.map(({ message }) => message).join("; ");
  assert.deepEqual(broken.base.notCompared, [{ side: "base", file: ".cage/config.json", reason: `${expected}; nothing was compared`, withholds: { guarantees: 0, links: 0 } }]);
  assert.ok(text(root, "--base", "broken").stdout.includes(`  not compared: base .cage/config.json: ${expected}; nothing was compared\n`));
});

/** @tests Cli
 * @covers base-losses */
test("a project in a subdirectory is compared with the same directory at the base, and an equal base says nothing", (t) => {
  const repo = copyFixture(t, "quota-gherkin");
  const root = path.join(repo, "apps", "quota");
  fs.mkdirSync(root, { recursive: true });
  for (const name of fs.readdirSync(repo)) if (name !== "apps") fs.renameSync(path.join(repo, name), path.join(root, name));
  git(repo, "init", "--quiet", "--initial-branch=main");
  writeFile(repo, "README.md", "outside the project\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "--quiet", "--message", "nothing of the project yet");
  git(repo, "tag", "before");
  recordReview(root, "Quota");
  commit(repo, "the project");

  // A base without the project's directory had nothing to lose.
  const fresh = checkJson(root, "--base", "before");
  assert.equal(fresh.code, 0);
  assert.deepEqual({ ...fresh.base, counts: { ...fresh.base.counts, addedGuarantees: 0, addedLinks: 0 } }, EMPTY("before", git(repo, "rev-parse", "before").trim()));
  assert.deepEqual([fresh.base.counts.addedGuarantees, fresh.base.counts.addedLinks], [2, 2]);

  // The same directory at the base: a removal there is named with project-relative paths.
  const design = readFile(root, DESIGN);
  removeRule(root, "consume");
  assert.deepEqual(checkJson(root, "--base", "main").base.removed.map(({ kind, base }) => `${kind} ${base.file}:${base.line}`), [`guarantee ${DESIGN}:${line(design, "Rule: consume")}`]);
  git(repo, "checkout", "--quiet", "--", ".");

  // Equal to the working tree: the text is the 1.0.1 release's, byte for byte.
  for (const args of [["check", "--base", "main"], ["check", "--base", "main", "--phase", "design"]]) {
    const expected = runCliProcess(BASELINE_CLI, root, args);
    const actual = runCliProcess(CANDIDATE_CLI, root, args);
    assert.deepEqual({ status: actual.status, stdout: actual.stdout, stderr: actual.stderr }, { status: expected.status, stdout: expected.stdout, stderr: expected.stderr });
  }
});

/** @tests Cli
 * @covers base-losses */
test("a staged or uncommitted change never stands in for the base, and the comparison writes nothing", (t) => {
  const root = repository(t);
  const before = readFile(root, TESTS);
  // Staged: the test lost a line. Unstaged on top: a second line gone. The base is the commit, where both are.
  editFile(root, TESTS, (text) => text.replace('    assert.equal(await quota.take("unknown"), false);\n', ""));
  git(root, "add", TESTS);
  const after = editFile(root, TESTS, (text) => text.replace('    assert.equal(await quota.take("b"), false);\n', ""));
  const state = repositoryState(root);
  const { base } = checkJson(root, "--base", "HEAD");
  assert.deepEqual(base.changed.map(({ test, before, after }) => ({ test, before, after })), [
    { test: [SUITE, CONSUME_TEST], before: statement(before, CONSUME_TEST), after: statement(after, CONSUME_TEST) },
    { test: [SUITE, EMPTY_TEST], before: statement(before, EMPTY_TEST), after: statement(after, EMPTY_TEST) },
  ]);
  text(root, "--base", "HEAD");
  assert.deepEqual(repositoryState(root), state);
});

/** @tests Cli
 * @covers base-losses */
test("lock errors and design errors come with the comparison, the JSON shape is stable, and the gate says what it said", (t) => {
  const root = repository(t, (root) => {
    editFile(root, DESIGN, (text) => text.replace(" * @contract\n", " * @contract\n * @final\n"));
    assert.equal(cli(root, "lock").code, 0);
  });
  const sha = git(root, "rev-parse", "HEAD").trim();
  // Nothing lost: the shape is there with empty lists; without --base there is no `base` at all.
  assert.deepEqual(checkJson(root, "--base", "main").base, EMPTY("main", sha));
  assert.equal(checkJson(root).report.base, undefined);
  assert.ok(!("base" in JSON.parse(cli(root, "check", "--format", "json", "--phase", "design").stdout)));

  // A lock lifted and a rule removed: the lock error and the comparison side by side; the exit code is the lock's.
  editFile(root, DESIGN, (text) => text.replace(" * @final\n", ""));
  fs.writeFileSync(path.join(root, ".cage/lock.json"), JSON.stringify({ ...JSON.parse(readFile(root, ".cage/lock.json")), locks: [] }));
  removeRule(root, "consume");
  removeTest(root, CONSUME_TEST);
  const both = checkJson(root, "--base", "main");
  assert.equal(both.code, 1);
  assert.ok(errors(both.report).includes("E_LOCK_BASE"), JSON.stringify(both.report.diagnostics));
  assert.deepEqual(both.base.removed.map(short), ["guarantee Quota.consume"]);

  // A design with errors: the comparison still runs.
  editFile(root, DESIGN, (text) => text.replace("@Quota.take\n  Rule: empty", "@Quota.give\n  Rule: empty"));
  const broken = checkJson(root, "--base", "main");
  assert.equal(broken.code, 1);
  assert.ok(errors(broken.report).length > 0);
  assert.ok(broken.base.removed.some((fact) => short(fact) === "guarantee Quota.consume"));

  // The gate blocks on errors only, and says what the 1.0.1 release says.
  const sessions = [`base-comparison-baseline-${process.pid}`, `base-comparison-candidate-${process.pid}`];
  const project = crypto.createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 12);
  t.after(() => { for (const session of sessions) fs.rmSync(path.join(os.tmpdir(), `cage-gate-${session.replace(/[^A-Za-z0-9_-]/g, "")}-${project}`), { force: true }); });
  const expected = runCliProcess(BASELINE_CLI, root, ["gate", "--base", "main"], JSON.stringify({ session_id: sessions[0] }));
  const actual = runCliProcess(CANDIDATE_CLI, root, ["gate", "--base", "main"], JSON.stringify({ session_id: sessions[1] }));
  // With a session id and no session-start record the gate is the strict one of 1.0.1, plus its last line saying why.
  const strictLine = "cage gate: every error blocks: there is no session-start record for this session; the SessionStart hook that `cage init --agent claude` adds keeps one, and then only errors the session brings in block.\n";
  assert.ok(actual.stderr.endsWith(strictLine));
  assert.deepEqual({ status: actual.status, stdout: actual.stdout, stderr: actual.stderr.slice(0, -strictLine.length) }, { status: expected.status, stdout: expected.stdout, stderr: expected.stderr });
  assert.doesNotMatch(actual.stderr, /Compared with|Against main/);
  const inProcess = cliWithStdin(root, JSON.stringify({ session_id: sessions[1] }), "gate", "--base", "main");
  assert.doesNotMatch(inProcess.stderr + inProcess.stdout, /Compared with|Against main/);
});

/** @tests Cli
 * @covers base-losses */
test("two runs print the same bytes, in an order that does not follow the file system", (t) => {
  const runs = ["forward", "backward"].map((order) => {
    const root = repository(t, (root) => {
      // Two more test files linked to the same guarantees, written in a different order in each project.
      const files = ["src/a.test.ts", "src/b.test.ts"];
      for (const file of order === "forward" ? files : files.reverse()) writeFile(root, file, readFile(root, TESTS).replace(`describe("${SUITE}"`, `describe("${path.basename(file)}"`));
    });
    removeRule(root, "consume");
    for (const file of ["src/b.test.ts", TESTS, "src/a.test.ts"]) editFile(root, file, (text) => text.replace('    assert.equal(await quota.take("unknown"), false);\n', ""));
    const sha = git(root, "rev-parse", "HEAD").trim();
    const first = cli(root, "check", "--base", "main", "--format", "json").stdout;
    assert.equal(cli(root, "check", "--base", "main", "--format", "json").stdout, first);
    assert.equal(text(root, "--base", "main").stdout, text(root, "--base", "main").stdout);
    return first.replaceAll(sha, "<sha>");
  });
  assert.equal(runs[0], runs[1]);
  const { base } = JSON.parse(runs[0]) as CheckReport;
  assert.deepEqual(base!.removed.map(({ kind, base }) => `${kind} ${base.file}`), ["guarantee src/quota.cage.mdx"]);
  assert.deepEqual(base!.changed.map(({ base }) => base.file), ["src/a.test.ts", "src/b.test.ts", TESTS]);
});

function repositoryState(repo: string) {
  // The index is read before `git status`, which could refresh it; that one does not, with optional locks off.
  const index = fs.readFileSync(path.join(repo, ".git", "index")).toString("base64");
  const read = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { index, status: read("status", "--porcelain=v1", "-z"), stash: read("stash", "list"), head: read("rev-parse", "HEAD"), branch: read("symbolic-ref", "HEAD") };
}

/** @tests Cli
 * @covers base-losses */
test("what one side cannot see is not compared and never a loss: an unreadable base file, a submodule, a sparse path", (t) => {
  // The base's test blob is gone from the object store, and the branch removed a test from that file.
  const missing = repository(t);
  const object = git(missing, "rev-parse", `HEAD:${TESTS}`).trim();
  fs.rmSync(path.join(missing, ".git", "objects", object.slice(0, 2), object.slice(2)));
  removeTest(missing, CONSUME_TEST);
  const unreadable = checkJson(missing, "--base", "main").base;
  assert.deepEqual(unreadable.notCompared.map(({ side, file }) => `${side} ${file}`), [`base ${TESTS}`]);
  assert.match(unreadable.notCompared[0].reason, /^cannot read the source file: /);
  // The branch's link in that file went uncompared, and the section says so.
  assert.deepEqual(unreadable.notCompared[0].withholds, { guarantees: 0, links: 1 });
  assert.deepEqual([unreadable.removed, unreadable.changed], [[], []]);

  // A repository checked out inside the project: the working tree does not look into it.
  const nested = repository(t);
  writeFile(nested, "src/vendor/.git", "gitdir: ../elsewhere\n");
  writeFile(nested, "src/vendor/v.cage.mdx", readFile(nested, DESIGN).replaceAll("Quota", "Vendor"));
  const submodule = checkJson(nested, "--base", "main").base;
  assert.deepEqual(submodule.notCompared, [{ side: "branch", file: "src/vendor", reason: "it is a submodule", withholds: { guarantees: 0, links: 0 } }]);
  assert.equal(submodule.counts.addedGuarantees, 0);
  assert.ok(text(nested, "--base", "main").stdout.includes("  not compared: src/vendor: it is a submodule\n"));

  // A path git keeps out of the working tree is not a removed one.
  const sparse = repository(t);
  git(sparse, "update-index", "--skip-worktree", TESTS);
  fs.rmSync(path.join(sparse, TESTS));
  const outside = checkJson(sparse, "--base", "main").base;
  assert.deepEqual(outside.notCompared.map(({ side, file }) => `${side} ${file}`), [`branch ${TESTS}`]);
  assert.deepEqual(outside.removed, []);
});

/** @tests Cli
 * @covers base-losses */
test("two tests with one title in one file are two tests: each edit, deletion and rename is stated for the one it happened to", (t) => {
  const twin = (marker: string) => `  /** @covers empty */\n  it("twice", async () => {\n    assert.equal(await new MemoryQuota({}).take("${marker}"), false);\n  });\n\n`;
  const root = repository(t, (root) => editFile(root, TESTS, (text) => text.replace("  /** @covers consume */", `${twin("first")}${twin("second")}  /** @covers consume */`)));
  const before = readFile(root, TESTS);
  const lineOf = (text: string, marker: string) => line(text, `take("${marker}")`) - 1;

  // Both edited: two facts, each with its own lines.
  const edited = editFile(root, TESTS, (text) => text.replaceAll(/take\("(first|second)"\), false\);/g, 'take("$1"), false);\n    assert.equal(await new MemoryQuota({}).take("$1 again"), false);'));
  const both = checkJson(root, "--base", "main").base;
  assert.deepEqual(both.changed.map(({ kind, test, base, current, after }) => ({ kind, test, base, current, after })), [
    { kind: "test", test: [SUITE, "twice"], base: { file: TESTS, line: lineOf(before, "first") }, current: { file: TESTS, line: lineOf(edited, "first") }, after: statement(edited.slice(edited.indexOf('it("twice"')), "twice") },
    { kind: "test", test: [SUITE, "twice"], base: { file: TESTS, line: lineOf(before, "second") }, current: { file: TESTS, line: lineOf(edited, "second") }, after: statement(edited.slice(edited.indexOf('take("second")') - 80), "twice") },
  ]);
  assert.deepEqual([both.removed, both.moved], [[], []]);

  // One deleted: its link is removed, and nothing points at the one that stays.
  editFile(root, TESTS, () => before.replace(twin("second"), ""));
  const deleted = checkJson(root, "--base", "main").base;
  assert.deepEqual(deleted.removed.map(({ kind, base, current }) => ({ kind, base, current })), [{ kind: "link", base: { file: TESTS, line: lineOf(before, "second") }, current: null }]);
  assert.deepEqual([deleted.changed, deleted.moved], [[], []]);

  // The suite renamed: each test is retitled, once.
  editFile(root, TESTS, () => before.replace(`describe("${SUITE}"`, 'describe("Renamed"'));
  const renamed = checkJson(root, "--base", "main").base;
  assert.deepEqual(renamed.moved.filter((fact) => fact.test?.at(-1) === "twice").map(({ kind, base }) => `${kind} ${base.line}`), [`test-title ${lineOf(before, "first")}`, `test-title ${lineOf(before, "second")}`]);

  // The two in the other order: each is still itself, and nothing changed.
  editFile(root, TESTS, () => before.replace(`${twin("first")}${twin("second")}`, `${twin("second")}${twin("first")}`));
  const swapped = checkJson(root, "--base", "main").base;
  assert.deepEqual([swapped.removed, swapped.changed, swapped.moved], [[], [], []]);
});

/** A design project with its own repository, committed on `main`. */
function designRepository(t: TestContext, designs: Record<string, string>, files: Record<string, string> = {}): string {
  const root = designProject(t, designs, files);
  git(root, "init", "--quiet", "--initial-branch=main");
  assert.equal(fs.realpathSync(git(root, "rev-parse", "--show-toplevel").trim()), fs.realpathSync(root));
  commit(root, "base");
  return root;
}
const declare = (name: string, ...ids: string[]) => contract(name, "run(): void;", ...ids.map((id) => `@invariant ${id} ${id} holds.`));
const extending = (name: string, parent: string, ...ids: string[]) => declare(name, ...ids).replace(`export interface ${name} {`, `export interface ${name} extends ${parent} {`);
const importing = (name: string, module: string) => `import type { ${name} } from "../${module}/${module}.cage.mdx";`;
const family = (name: string, ...ids: string[]) => ["/**", " * @family", ` * @description ${name}.`, ...ids.map((id) => ` * @invariant ${id} ${id} holds.`), " */", `export interface ${name} {}`].join("\n");
/** A test file: one suite per entry, `@tests` the named contracts, one test per title covering the ids. */
const suite = (name: string, contracts: string, tests: Record<string, string>) =>
  [`/** @tests ${contracts} */`, `describe(${JSON.stringify(name)}, () => {`, ...Object.entries(tests).flatMap(([title, covers]) => [`  /** @covers ${covers} */`, `  it(${JSON.stringify(title)}, () => { void 0; });`]), "});"].join("\n");
const testFile = (...suites: string[]) => ['import { describe, it } from "node:test";', ...suites, ""].join("\n");
/** A document whose MDX does not parse. */
const breakDocument = (root: string, module: string) => editFile(root, designFile(module), (text) => text.replace("What the module is for.", "What the module is for.\n\n<div>"));
const kinds = (report: BaseReport) => [...report.removed, ...report.changed, ...report.moved].map((fact) => `${fact.kind} ${fact.contract}${fact.id === null ? "" : `.${fact.id}`}`);

/** @tests Cli
 * @covers base-losses */
test("a loss is stated only when every file that determines it was read on both sides, and the section counts what it withholds", (t) => {
  const designs = { parent: mdx(declare("Parent", "p1")), child: mdx(importing("Parent", "parent"), extending("Child", "Parent", "c1")), other: mdx(declare("Other", "o1")) };
  const files = { "src/child/child.test.ts": testFile(suite("both", "Child Other", { both: "p1 o1" }), suite("child", "Child", { own: "c1" })) };

  // The child's document cannot be read on the branch: nothing about Child, or about a test that names it, is stated.
  const childBroken = designRepository(t, designs, files);
  breakDocument(childBroken, "child");
  const first = checkJson(childBroken, "--base", "main").base;
  assert.deepEqual(kinds(first), []);
  assert.deepEqual(first.notCompared.map(({ side, file }) => `${side} ${file}`), [`branch ${designFile("child")}`]);
  assert.ok(first.notCompared[0].withholds.guarantees + first.notCompared[0].withholds.links > 0);
  assert.doesNotMatch(first.notCompared[0].reason, /\bE_[A-Z_]+/);

  // Another contract the test names cannot be read: the test's link to Child is not said to be lost.
  const otherBroken = designRepository(t, designs, files);
  breakDocument(otherBroken, "other");
  assert.deepEqual(kinds(checkJson(otherBroken, "--base", "main").base), []);

  // The ts design of a contract cannot be read while a Gherkin rule for it sits in another document of its module.
  const rule = designRepository(t, { other: mdx(declare("Other", "o1")) }, {
    "src/other/rules.cage.mdx": ["# Rules", "", "Prose.", "", "```gherkin design", "Feature: Rules", "", "  @Other", "  Rule: r1 — a rule of Other", "", "```", ""].join("\n"),
  });
  editFile(rule, designFile("other"), (text) => text.replace("export interface Other {", "export interface Other {{"));
  const ruled = checkJson(rule, "--base", "main").base;
  assert.deepEqual(kinds(ruled), []);
  assert.match(ruled.notCompared[0].reason, /^the TypeScript does not parse: /);

  // A document neither side can read: its contracts are unknown on both, so what names one of them is withheld.
  const both = designRepository(t, designs, files);
  breakDocument(both, "parent");
  commit(both, "a broken parent");
  editFile(both, designFile("child"), (text) => text.replace(" * @invariant c1 c1 holds.\n", ""));
  const unknown = checkJson(both, "--base", "main").base;
  assert.deepEqual(kinds(unknown), []);
  assert.deepEqual(unknown.notCompared.map(({ side, file }) => `${side} ${file}`), [`base ${designFile("parent")}`, `branch ${designFile("parent")}`]);
  // The same removal with every document read is stated.
  const read = designRepository(t, designs, files);
  editFile(read, designFile("child"), (text) => text.replace(" * @invariant c1 c1 holds.\n", ""));
  assert.deepEqual(kinds(checkJson(read, "--base", "main").base), ["guarantee Child.c1"]);
});

/** @tests Cli
 * @covers base-losses */
test("a retitled test is found by the place of its title, whatever the title holds, and a computed title prints as its expression", (t) => {
  const root = designRepository(t, { a: mdx(declare("Alpha", "a1")) }, {
    // Two bodies of their own: a body two tests share pairs neither.
    "src/a/a.test.ts": ['import { describe, it } from "node:test";', "/** @tests Alpha */", 'describe("s", () => {', "  /** @covers a1 */", '  it("t", () => { void 1; });', "  /** @covers a1 */", '  it("quoted \\"q\\"", () => { void 2; });', "});", ""].join("\n"),
  });
  editFile(root, "src/a/a.test.ts", (text) => text.replace('it("t"', 'it("u"').replace('it("quoted \\"q\\""', 'it("quoted \\"r\\""'));
  const { base } = checkJson(root, "--base", "main");
  assert.deepEqual(base.moved.map(({ kind, before, after }) => `${kind} ${before} → ${after}`), ['test-title s > quoted "q" → s > quoted "r"', "test-title s > t → s > u"]);
  assert.deepEqual(base.removed, []);

  const computed = designRepository(t, { a: mdx(declare("Alpha", "a1")) }, {
    "src/a/a.test.ts": ['import { describe, it } from "node:test";', "const n = 2;", "/** @tests Alpha */", 'describe("s", () => {', "  /** @covers a1 */", "  it(`takes ${n}`, () => { void 0; });", "});", ""].join("\n"),
  });
  editFile(computed, "src/a/a.test.ts", (text) => text.replace("/** @covers a1 */", "/** no longer covers */"));
  const printed = text(computed, "--base", "main").stdout;
  assert.ok(printed.includes('  removed test link of Alpha.a1: "s > <expression `takes ${n}`>"'), printed);
  assert.deepEqual(checkJson(computed, "--base", "main").base.removed[0].test, ["s", "<expression `takes ${n}`>"]);
});

/** @tests Cli
 * @covers base-losses */
test("a design or test file still there but out of the configured patterns is a loss that says why", (t) => {
  const root = designRepository(t, { a: mdx(declare("Alpha", "a1")), b: mdx(declare("Beta", "b1")) }, {
    "src/a/a.test.ts": testFile(suite("s", "Alpha", { linked: "a1" })),
  });
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, designs: ["src/a/**/*.cage.mdx"], tests: ["src/b/**/*.test.ts"] }));
  const { base } = checkJson(root, "--base", "main");
  assert.deepEqual(base.removed.map(({ kind, contract, id, outOfPatterns }) => `${kind} ${contract}.${id} ${outOfPatterns}`), ["link Alpha.a1 tests", "guarantee Beta.b1 designs"]);
  const printed = text(root, "--base", "main").stdout;
  assert.ok(printed.includes("; the file is still there and no longer matches the design patterns)"), printed);
  assert.ok(printed.includes("; the file is still there and no longer matches the test patterns)"), printed);
  // Deleted, it is a plain loss.
  fs.rmSync(path.join(root, designFile("b")));
  assert.equal(checkJson(root, "--base", "main").base.removed.find((fact) => fact.kind === "guarantee")?.outOfPatterns, null);
});

/** @tests Cli
 * @covers base-losses */
test("an Example whose steps changed is a changed Example, with its steps before and after", (t) => {
  const root = repository(t);
  const design = readFile(root, DESIGN);
  const now = editFile(root, DESIGN, (text) => text.replace("      Then the request is refused\n\n  @Quota.take\n  Rule: consume", "      Then the request is accepted\n\n  @Quota.take\n  Rule: consume"));
  const { base } = checkJson(root, "--base", "main");
  const steps = ['Given account "a" has zero sends', 'When a send is requested for "a"'];
  assert.deepEqual(base.changed, [F("example-steps", "Quota", "empty", { file: DESIGN, line: line(design, "Example: refuses when nothing is left") }, {
    example: "refuses when nothing is left", current: { file: DESIGN, line: line(now, "Example: refuses when nothing is left") },
    before: [...steps, "Then the request is refused"].join("\n"), after: [...steps, "Then the request is accepted"].join("\n"),
  })]);
  assert.deepEqual(block(text(root, "--base", "main").stdout).slice(1), ["    - Then the request is refused", "    + Then the request is accepted"]);
});

/** @tests Cli
 * @covers base-losses */
test("a test turned skip whose body also changed is two facts", (t) => {
  const root = repository(t);
  editFile(root, TESTS, (text) => text.replace(`it("${CONSUME_TEST}"`, `it.skip("${CONSUME_TEST}"`).replace('    assert.equal(await quota.take("b"), false);\n', ""));
  assert.deepEqual(checkJson(root, "--base", "main").base.changed.map(({ kind, before, after }) => (kind === "status" ? `status ${before} → ${after}` : kind)), ["status active → skipped", "test"]);
});

/** @tests Cli
 * @covers base-losses */
test("a guarantee removed from a parent is stated once where it is declared, and a child that stops extending it is one fact", (t) => {
  const designs = {
    parent: mdx(declare("Parent", "p1", "p2")),
    kids: mdx(importing("Parent", "parent"), extending("Left", "Parent", "l1"), extending("Right", "Parent", "r1")),
  };
  // One test of Right covers both of what it inherits: it is listed once.
  const root = designRepository(t, designs, { "src/kids/kids.test.ts": testFile(suite("left", "Left", { inherited: "p1" }), suite("right", "Right", { both: "p1 p2" })) });
  const parent = readFile(root, designFile("parent"));
  const kids = readFile(root, designFile("kids"));
  const tests = readFile(root, "src/kids/kids.test.ts");
  const at = (title: string, covers: string[]) => ({ file: "src/kids/kids.test.ts", line: line(tests, `it("${title}"`), test: [title === "both" ? "right" : "left", title], covers });
  editFile(root, designFile("parent"), (text) => text.replace(" * @invariant p1 p1 holds.\n", ""));
  const once = checkJson(root, "--base", "main").base;
  assert.deepEqual(once.removed, [F("guarantee", "Parent", "p1", { file: designFile("parent"), line: line(parent, "@invariant p1") }, {
    before: "p1 holds.", covers: ["Left.p1", "Parent.p1", "Right.p1"], inheritedBy: ["Left", "Right"], links: [at("inherited", ["Left.p1"]), at("both", ["Right.p1"])],
  })]);
  assert.ok(text(root, "--base", "main").stdout.includes(`  removed guarantee Parent.p1 (base ${designFile("parent")}:${line(parent, "@invariant p1")}; inherited by Left, Right)`));

  git(root, "checkout", "--quiet", "--", ".");
  const now = editFile(root, designFile("kids"), (text) => text.replace("export interface Right extends Parent {", "export interface Right {"));
  const stopped = checkJson(root, "--base", "main").base;
  const declared = { file: designFile("kids"), line: line(kids, "export interface Right") };
  assert.deepEqual(stopped.removed, [F("extends", "Right", null, declared, {
    before: "Parent", current: { file: designFile("kids"), line: line(now, "export interface Right") }, guarantees: ["p1", "p2"], covers: ["Right.p1", "Right.p2"], links: [at("both", ["Right.p1", "Right.p2"])],
  })]);
  assert.deepEqual(block(text(root, "--base", "main").stdout).slice(0, 2), [
    `  Right no longer extends Parent: 2 guarantees, p1, p2 (base ${declared.file}:${declared.line}, now ${declared.file}:${line(now, "export interface Right")})`,
    `    with its test "right > both" (base src/kids/kids.test.ts:${line(tests, 'it("both"')})`,
  ]);
});

/** Both states of a project in memory, compared as `check --base` compares them; `text` is the printed block. */
function compareFiles(base: Record<string, string>, branch: Record<string, string>) {
  const after = buildGuaranteeIndex(ts, memorySource(branch));
  assert.ok(!("problem" in after));
  const before = buildGuaranteeIndex(ts, memorySource(base), { reuse: after });
  assert.ok(!("problem" in before));
  const report = compareIndexes("main", "0".repeat(40), before, after);
  return { report, text: formatBaseReport(report, "all").slice(1) };
}
const { ts } = loadTypeScript(path.join(import.meta.dirname, ".."));
const files = (designs: Record<string, string>, more: Record<string, string> = {}) => ({ ...Object.fromEntries(Object.entries(designs).map(([module, text]) => [designFile(module), text])), ...more });

/** @tests Cli
 * @covers base-losses */
test("a contract that became a family is one fact naming where its guarantees remain, and what no child carries is a loss", () => {
  const designs = { base: mdx(declare("Base", "b1", "b2"), extending("Kid", "Base", "k1"), extending("Other", "Base")), lone: mdx(declare("Lone", "l1", "l2")) };
  const tests = { "src/base/base.test.ts": testFile(suite("base", "Base", { own: "b1" }), suite("other", "Other", { inherited: "b2" })) };
  const before = files(designs, tests);
  const document = before[designFile("base")];
  const where = (name: string) => ({ file: designFile("base"), line: line(document, `export interface ${name}`) });
  const familyOf = (text: string) => text.replace(declare("Base", "b1", "b2"), family("Base", "b1", "b2"));
  const baseTest = { file: "src/base/base.test.ts", line: line(tests["src/base/base.test.ts"], 'it("own"'), test: ["base", "own"], covers: ["Base.b1"] };

  // A family: its guarantees remain through both children; its own test links nothing now.
  const became = compareFiles(before, { ...before, [designFile("base")]: familyOf(document) }).report;
  assert.deepEqual(became.moved, [F("family", "Base", null, where("Base"), { current: where("Base"), guarantees: ["b1", "b2"], through: ["Kid", "Other"], covers: ["Base.b1", "Base.b2"], links: [baseTest] })]);
  assert.deepEqual(became.removed, []);

  // And a child stops extending it: the child's loss is its own fact, with its test; the family fact is about Base only.
  const both = compareFiles(before, { ...before, [designFile("base")]: familyOf(document).replace("export interface Other extends Base {", "export interface Other {") });
  assert.deepEqual(both.report.moved.map(({ kind, contract, through, covers }) => ({ kind, contract, through, covers })), [{ kind: "family", contract: "Base", through: ["Kid"], covers: ["Base.b1", "Base.b2"] }]);
  assert.deepEqual(both.report.removed.map(({ kind, contract, before, covers, links }) => ({ kind, contract, before, covers, links: links.map((link) => link.test.join(" > ")) })), [
    { kind: "extends", contract: "Other", before: "Base", covers: ["Other.b1", "Other.b2"], links: ["other > inherited"] },
  ]);
  assert.ok(both.text.includes(`  Base is now a family: 2 guarantees, b1, b2, remain through Kid (base ${designFile("base")}:${where("Base").line}, now ${designFile("base")}:${where("Base").line})`), both.text.join("\n"));

  // A family no contract extends: what it promised is carried by none, a loss.
  const alone = compareFiles(before, { ...before, [designFile("lone")]: before[designFile("lone")].replace(declare("Lone", "l1", "l2"), family("Lone", "l1", "l2")) });
  assert.deepEqual(alone.report.removed.map(({ kind, contract, guarantees, through, covers }) => ({ kind, contract, guarantees, through, covers })), [{ kind: "family", contract: "Lone", guarantees: ["l1", "l2"], through: [], covers: ["Lone.l1", "Lone.l2"] }]);
  assert.ok(alone.text[0].startsWith("  Lone is now a family: 2 guarantees, l1, l2, no contract carries them now (base "), alone.text[0]);
  assert.equal(alone.report.counts.addedGuarantees, 0);
  // A family nothing extends promised nothing `check` counts: an invariant it drops is no loss.
  const lone = { ...before, [designFile("lone")]: before[designFile("lone")].replace(declare("Lone", "l1", "l2"), family("Lone", "l1", "l2")) };
  const dropped = compareFiles(lone, { ...lone, [designFile("lone")]: lone[designFile("lone")].replace(" * @invariant l2 l2 holds.\n", "") }).report;
  assert.deepEqual([dropped.removed, dropped.moved], [[], []]);
});

/** @tests Cli
 * @covers base-losses */
test("a guarantee moved up or down between a parent and its child is lost only where no contract carries it any more", () => {
  const before = files({ family: mdx(declare("Parent", "pp"), extending("Kid", "Parent", "k1")) }, { "src/family/kid.test.ts": testFile(suite("kid", "Kid", { inherited: "pp" })) });
  const document = before[designFile("family")];
  // Up: Kid still carries k1, by inheritance now; Parent gained it.
  const up = compareFiles(before, { ...before, [designFile("family")]: document.replace(" * @invariant k1 k1 holds.\n", "").replace(" * @invariant pp pp holds.", " * @invariant pp pp holds.\n * @invariant k1 k1 holds.") }).report;
  assert.deepEqual([up.removed, up.moved], [[], []]);
  assert.equal(up.counts.addedGuarantees, 1);
  // Down: Parent lost pp; Kid carries it as its own, and its test still links it.
  const down = compareFiles(before, { ...before, [designFile("family")]: document.replace(" * @invariant pp pp holds.\n", "").replace(" * @invariant k1 k1 holds.", " * @invariant k1 k1 holds.\n * @invariant pp pp holds.") });
  assert.deepEqual(down.report.removed, [F("guarantee", "Parent", "pp", { file: designFile("family"), line: line(document, "@invariant pp") }, { before: "pp holds.", covers: ["Parent.pp"] })]);
  assert.deepEqual([down.report.counts.addedGuarantees, down.report.counts.addedLinks], [0, 0]);
  assert.deepEqual(down.text, [`  removed guarantee Parent.pp (base ${designFile("family")}:${line(document, "@invariant pp")})`, "  added: 0 guarantees, 0 test links, not listed"]);
});

/** @tests Cli
 * @covers base-losses */
test("an unreadable document withholds only the losses it could decide, and a contract it does not name is stated as removed", () => {
  const kid = (name: string) => mdx(importing("Parent", "parent"), extending(name, "Parent"));
  const before = files({ parent: mdx(declare("Parent", "pp", "pq")), k1: kid("K1"), k2: kid("K2"), k3: kid("K3"), lone: mdx(declare("Lone", "l1")), spare: mdx(declare("Spare", "s1")) }, {
    "src/k1/k.test.ts": testFile(suite("k1", "K1", { t: "pp" })), "src/k2/k.test.ts": testFile(suite("k2", "K2", { t: "pp pq" })),
  });
  // Parent loses pp while K3's document does not parse: K3's share is withheld, the rest is certain.
  const broken = compareFiles(before, {
    ...before, [designFile("parent")]: before[designFile("parent")].replace(" * @invariant pp pp holds.\n", ""), [designFile("k3")]: before[designFile("k3")].replace("export interface K3", "export interface {{{ K3"),
  }).report;
  assert.deepEqual(broken.removed.map(({ kind, contract, id, covers, inheritedBy, links }) => ({ kind, contract, id, covers, inheritedBy, links: links.map((link) => `${link.test.join(" > ")} ${link.covers.join(" ")}`) })), [
    { kind: "guarantee", contract: "Parent", id: "pp", covers: ["K1.pp", "K2.pp", "Parent.pp"], inheritedBy: ["K1", "K2"], links: ["k1 > t K1.pp", "k2 > t K2.pp"] },
  ]);
  assert.deepEqual(broken.notCompared.map(({ side, file, withholds }) => ({ side, file, withholds })), [{ side: "branch", file: designFile("k3"), withholds: { guarantees: 2, links: 0 } }]);

  // Lone is deleted while a document whose bytes do not name it cannot be read: it cannot declare Lone, so the removal is stated.
  const { [designFile("lone")]: _, ...withoutLone } = before;
  const unnamed = compareFiles(before, { ...withoutLone, [designFile("spare")]: "# Spare\n\n<div>\n" }).report;
  assert.deepEqual(unnamed.removed.map(({ kind, contract, id }) => `${kind} ${contract}.${id}`), ["guarantee Lone.l1"]);
  assert.deepEqual(unnamed.notCompared.map(({ file, withholds }) => ({ file, withholds })), [{ file: designFile("spare"), withholds: { guarantees: 1, links: 0 } }]);
  // One whose bytes name it might declare it: then the removal is withheld.
  const named = compareFiles(before, { ...withoutLone, [designFile("spare")]: "# Spare, maybe Lone\n\n<div>\n" }).report;
  assert.deepEqual(named.removed, []);
  assert.deepEqual(named.notCompared.map(({ withholds }) => withholds), [{ guarantees: 2, links: 0 }]);

  // Alpha renamed Beta while an unread document of the branch names Alpha: it may still declare Alpha, so no rename
  // is paired, and Alpha's loss is withheld, counted once.
  const alpha = files({ greek: mdx(declare("Alpha", "a1")), spare: mdx(declare("Spare", "s1")) });
  const beta = { ...alpha, [designFile("greek")]: mdx(declare("Beta", "a1")) };
  const branchNames = compareFiles(alpha, { ...beta, [designFile("spare")]: "# Spare, maybe Alpha\n\n<div>\n" });
  assert.deepEqual([branchNames.report.removed, branchNames.report.moved], [[], []]);
  assert.equal(branchNames.text.length, 2, branchNames.text.join("\n"));
  assert.equal(branchNames.text[0], "  withheld: 2 lost guarantees and 0 lost test links, which depend on files not compared");
  assert.ok(branchNames.text[1].startsWith(`  not compared: ${designFile("spare")}: `) && branchNames.text[1].endsWith("; 2 guarantees and 0 test links depend on it"), branchNames.text[1]);
  assert.deepEqual(branchNames.report.notCompared.map(({ side, file, withholds }) => ({ side, file, withholds })), [{ side: "branch", file: designFile("spare"), withholds: { guarantees: 2, links: 0 } }]);
  assert.deepEqual([branchNames.report.counts.withheldGuarantees, branchNames.report.counts.withheldLinks], [2, 0]);
  // An unread document of the base names Beta: Beta may have been there, so no rename is paired; Alpha's loss is
  // stated, and Beta's guarantee is counted as added.
  const baseNames = compareFiles({ ...alpha, "src/other/other.cage.mdx": "# Other, maybe Beta\n\n<div>\n" }, beta);
  assert.deepEqual(baseNames.report.moved, []);
  assert.deepEqual(baseNames.report.removed.map(({ kind, contract, id }) => `${kind} ${contract}.${id}`), ["guarantee Alpha.a1"]);
  assert.deepEqual(baseNames.text.slice(0, 2), [`  removed guarantee Alpha.a1 (base ${designFile("greek")}:${line(alpha[designFile("greek")], "@invariant a1")})`, "  added: 1 guarantee, 0 test links, not listed"]);
  assert.equal(baseNames.text.length, 3, baseNames.text.join("\n"));
  assert.ok(baseNames.text[2].startsWith("  not compared: base src/other/other.cage.mdx: "), baseNames.text[2]);
  assert.deepEqual([baseNames.report.counts.addedGuarantees, baseNames.report.counts.withheldGuarantees], [1, 0]);
});

/** @tests Cli
 * @covers base-losses */
test("an unreadable document of a contract above, or a test file that may hold a test, withholds what it could decide", () => {
  const before = files({ p: mdx(declare("Parent", "pp", "pk")), c: mdx(importing("Parent", "p"), extending("Child", "Parent", "c1")) }, {
    "src/c/a.test.ts": testFile(suite("a", "Child", { inherited: "pp", kept: "pk", own: "c1" })),
    "src/c/b.test.ts": testFile(suite("b", "Child", { other: "c1" })),
  });
  const notes = (...names: string[]) => ["# Notes", "", `About ${names.join(" and ")}.`, "", "<div>", ""].join("\n");
  // Parent loses pp while another document of its module, which names Parent, cannot be read: a rule there could
  // carry pp for Parent, so neither Parent's loss nor Child's inherited one is stated.
  const extra = compareFiles(before, { ...before, [designFile("p")]: before[designFile("p")].replace(" * @invariant pp pp holds.\n", ""), "src/p/extra.cage.mdx": notes("Parent") }).report;
  assert.deepEqual([extra.removed, extra.moved], [[], []]);
  assert.deepEqual(extra.notCompared.map(({ side, file, withholds }) => ({ side, file, withholds })), [{ side: "branch", file: "src/p/extra.cage.mdx", withholds: { guarantees: 2, links: 1 } }]);
  assert.deepEqual([extra.counts.withheldGuarantees, extra.counts.withheldLinks], [2, 1]);
  // The same document naming something else decides nothing about Parent: the loss is stated.
  const elsewhere = compareFiles(before, { ...before, [designFile("p")]: before[designFile("p")].replace(" * @invariant pp pp holds.\n", ""), "src/p/extra.cage.mdx": notes("Other") }).report;
  assert.deepEqual(elsewhere.removed.map(({ kind, contract, covers }) => `${kind} ${contract} ${covers.join(" ")}`), ["guarantee Parent Child.pp Parent.pp"]);

  // A test deleted from one file while another test file naming the same contract cannot be read: the test may be
  // there now, so its link is withheld; with the file naming another contract it is stated.
  const deleted = before["src/c/a.test.ts"].replace('  /** @covers c1 */\n  it("own", () => { void 0; });\n', "");
  const held = compareFiles(before, { ...before, "src/c/a.test.ts": deleted, "src/c/b.test.ts": `${before["src/c/b.test.ts"]}const broken = ((( ;\n` }).report;
  assert.deepEqual([held.removed, held.moved], [[], []]);
  assert.deepEqual(held.notCompared.map(({ file, withholds }) => ({ file, withholds })), [{ file: "src/c/b.test.ts", withholds: { guarantees: 0, links: 2 } }]);
  // Its own test, unread now, is withheld as well: two links, each counted once.
  assert.deepEqual([held.counts.withheldGuarantees, held.counts.withheldLinks], [0, 2]);
  const named = compareFiles(before, { ...before, "src/c/a.test.ts": deleted, "src/c/b.test.ts": `${testFile(suite("b", "Parent", { other: "pp" }))}const broken = ((( ;\n` }).report;
  assert.deepEqual(named.removed.filter((fact) => fact.test?.join(" > ") === "a > own").map(({ kind, covers }) => `${kind} ${covers.join(" ")}`), ["link Child.c1"]);
});

/** @tests Cli
 * @covers base-losses */
test("a loss below a middle contract that dropped its extension is one fact of the middle, with what inherited it", () => {
  const before = files({ chain: mdx(declare("Parent", "pp"), extending("Mid", "Parent", "m1"), extending("Grand", "Mid", "g1")) }, {
    "src/chain/chain.test.ts": testFile(suite("grand", "Grand", { inherited: "pp" })),
  });
  const document = before[designFile("chain")];
  const now = document.replace("export interface Mid extends Parent {", "export interface Mid {");
  const { report, text } = compareFiles(before, { ...before, [designFile("chain")]: now });
  const mid = { file: designFile("chain"), line: line(document, "export interface Mid") };
  assert.deepEqual(report.removed, [F("extends", "Mid", null, mid, {
    before: "Parent", current: { file: designFile("chain"), line: line(now, "export interface Mid") }, guarantees: ["pp"], covers: ["Grand.pp", "Mid.pp"], inheritedBy: ["Grand"],
    links: [{ file: "src/chain/chain.test.ts", line: line(before["src/chain/chain.test.ts"], 'it("inherited"'), test: ["grand", "inherited"], covers: ["Grand.pp"] }],
  })]);
  assert.equal(text[0], `  Mid no longer extends Parent: 1 guarantee, pp (base ${mid.file}:${mid.line}, now ${mid.file}:${line(now, "export interface Mid")}; inherited by Grand)`);
});

/** @tests Cli
 * @covers base-losses */
test("a contract reached through a @data declaration is lost through that declaration, and the fact says what changed there", () => {
  const dataOf = (name: string, clause: string) => ["/**", " * @data", ` * @description ${name}.`, " */", `export interface ${name}${clause} { x: string; }`].join("\n");
  const document = mdx(declare("Root", "r1"), dataOf("Shape", " extends Root"), extending("Leaf", "Shape", "l1"));
  const before = files({ m: document });
  const leaf = { file: designFile("m"), line: line(document, "export interface Leaf") };
  for (const [now, change, says] of [
    [document.replace("export interface Shape extends Root {", "export interface Shape {"), "no-longer-extends", "Shape no longer extends it"],
    [mdx(declare("Root", "r1"), extending("Leaf", "Shape", "l1")).replace(" extends Shape", ""), "gone", "Shape is gone"],
    [document.replace("export interface Leaf extends Shape {", "export interface Leaf {"), "no-longer-reached", "it no longer reaches Shape"],
  ] as const) {
    const { report, text } = compareFiles(before, { [designFile("m")]: now });
    assert.deepEqual(report.removed.map(({ kind, contract, before, via, covers }) => ({ kind, contract, before, via, covers })), [{ kind: "extends", contract: "Leaf", before: "Root", via: { data: "Shape", change }, covers: ["Leaf.r1"] }]);
    assert.equal(text[0], `  Leaf no longer extends Root through @data Shape, as ${says}: 1 guarantee, r1 (base ${leaf.file}:${leaf.line}, now ${leaf.file}:${line(now, "export interface Leaf")})`);
  }
});

/** @tests Cli
 * @covers base-losses */
test("a contract without invariants of its own renamed alone in its module is a rename, and two such are not paired", () => {
  const kids = (...names: string[]) => mdx(importing("Parent", "parent"), ...names.map((name) => extending(name, "Parent")));
  const tests = (name: string) => ({ "src/kids/k.test.ts": testFile(suite("k", name, { inherited: "pp" })) });
  const before = files({ parent: mdx(declare("Parent", "pp")), kids: kids("K1", "K2") }, tests("K1"));
  // K1 is now Kid, and its test follows: one rename, nothing lost.
  const renamed = compareFiles(before, { ...before, [designFile("kids")]: kids("Kid", "K2"), ...tests("Kid") });
  assert.deepEqual(renamed.report.removed, []);
  assert.deepEqual(renamed.report.moved.map(({ kind, before, after }) => `${kind} ${before} → ${after}`), ["contract K1 → Kid"]);
  // Both renamed at once: either could be either, so both are removals.
  const both = compareFiles(before, { ...before, [designFile("kids")]: kids("Kid", "Kad"), ...tests("Kid") }).report;
  assert.deepEqual(both.moved, []);
  assert.deepEqual(both.removed.filter((fact) => fact.kind === "extends").map(({ contract, gone }) => `${contract} ${gone}`), ["K1 true", "K2 true"]);
  // Renamed and extending another contract: not the same contract by what it carries, so a removal.
  const spare = { ...before, [designFile("parent")]: mdx(declare("Parent", "pp"), declare("Spare", "pp")) };
  const moved = compareFiles(spare, { ...spare, [designFile("kids")]: mdx(`import type { Parent, Spare } from "../parent/parent.cage.mdx";`, extending("Kid", "Spare"), extending("K2", "Parent")), ...tests("Kid") }).report;
  assert.deepEqual(moved.moved, []);
  assert.deepEqual(moved.removed.filter((fact) => fact.kind === "extends").map(({ contract, gone }) => `${contract} ${gone}`), ["K1 true"]);
  // Renamed into another module: alone there, but not in its own module, so a removal.
  const elsewhere = compareFiles(before, { ...before, [designFile("kids")]: kids("K2"), [designFile("j")]: kids("Kid"), ...tests("Kid") });
  assert.deepEqual(elsewhere.report.moved, []);
  assert.deepEqual(elsewhere.report.removed.map(({ kind, contract, gone }) => `${kind} ${contract} ${gone}`), ["extends K1 true"]);
  assert.ok(elsewhere.text[0].startsWith("  removed contract K1, which carried 1 guarantee of Parent: pp (base "), elsewhere.text.join("\n"));
});

/** @tests Cli
 * @covers base-losses */
test("each unreadable file says what depends on it, and the section counts each withheld loss once", () => {
  const LONE_TESTS = "src/lone/lone.test.ts";
  const before = files({ lone: mdx(declare("Lone", "l1")), a: mdx(declare("A", "a1")), b: mdx(declare("B", "b1")) }, { [LONE_TESTS]: testFile(suite("lone", "Lone", { t: "l1" })) });
  const { [designFile("lone")]: _, [LONE_TESTS]: __, ...after } = before;
  const unreadable = (text: string) => text.replace("What the module is for.", "Maybe Lone.\n\n<div>");
  const { report, text } = compareFiles(before, { ...after, [designFile("a")]: unreadable(after[designFile("a")]), [designFile("b")]: unreadable(after[designFile("b")]) });
  assert.deepEqual(report.removed, []);
  // Lone depends on both files: each says so, and it is one withheld guarantee with A's and B's own, and one withheld
  // test link, its test's, though both files withhold it.
  assert.deepEqual(report.notCompared.map(({ file, withholds }) => ({ file, withholds })), [{ file: designFile("a"), withholds: { guarantees: 2, links: 1 } }, { file: designFile("b"), withholds: { guarantees: 2, links: 1 } }]);
  assert.deepEqual([report.counts.withheldGuarantees, report.counts.withheldLinks], [3, 1]);
  assert.ok(text.includes("  withheld: 3 lost guarantees and 1 lost test link, which depend on files not compared"), text.join("\n"));
  assert.ok(text.some((printed) => printed.includes(`${designFile("a")}`) && printed.includes("2 guarantees and 1 test link depend on it")), text.join("\n"));
});

/** @tests Cli
 * @covers base-losses */
test("a test retitled and changed at once is one fact, and tests with computed titles stay apart", () => {
  const [PLAIN, COMPUTED, SUITES, MOVED] = ["src/a/a.test.ts", "src/a/computed.test.ts", "src/a/suites.test.ts", "src/a/moved.test.ts"];
  const header = ['import { describe, it } from "node:test";', "const n = 1;", "/** @tests Alpha */"];
  const linked = (title: string, body: number) => ["  /** @covers a1 */", `  it(${title}, () => { void ${body}; });`];
  const before = files({ a: mdx(declare("Alpha", "a1")) }, {
    [PLAIN]: [...header, 'describe("s", () => {', ...linked('"t"', 1), "});", ""].join("\n"),
    [COMPUTED]: [...header, "describe(`suite ${n}`, () => {", ...linked("`a ${n}`", 2), ...linked("`b ${n}`", 3), ...linked("`c ${n}`", 4), ...linked("`d ${n}`", 5), ...linked("`f ${n}`", 6), "});", ""].join("\n"),
    [SUITES]: [...header, "describe(`q ${n}`, () => {", ...linked('"q"', 7), "});", ""].join("\n"),
  });
  const after = {
    ...before,
    // Retitled to a computed title and changed at once.
    [PLAIN]: before[PLAIN].replace('it("t", () => { void 1; });', "it(`u ${n}`, () => { void 8; });"),
    // `a` deleted, `b` changed, `c` skipped, `d` retitled, `f` moved to a file of its own.
    [COMPUTED]: before[COMPUTED].replace("  /** @covers a1 */\n  it(`a ${n}`, () => { void 2; });\n", "").replace("void 3", "void 9").replace("it(`c ${n}`", "it.skip(`c ${n}`").replace("`d ${n}`", "`e ${n}`")
      .replace("  /** @covers a1 */\n  it(`f ${n}`, () => { void 6; });\n", ""),
    [MOVED]: [...header, "describe(`suite ${n}`, () => {", ...linked("`f ${n}`", 6), "});", ""].join("\n"),
    // A computed suite title whose expression changed.
    [SUITES]: before[SUITES].replace("`q ${n}`", "`r ${n}`"),
  };
  const { report, text } = compareFiles(before, after);
  const named = (fact: BaseFact) => ({ kind: fact.kind, file: fact.base.file, test: fact.test, currentTitle: fact.currentTitle, before: fact.kind === "test-title" || fact.kind === "status" ? fact.before : null, after: fact.kind === "test-title" || fact.kind === "status" ? fact.after : null });
  const suite = "<expression `suite ${n}`>";
  assert.deepEqual([...report.removed, ...report.changed, ...report.moved].map(named).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)), [
    { kind: "link", file: COMPUTED, test: [suite, "<expression `a ${n}`>"], currentTitle: null, before: null, after: null },
    { kind: "status", file: COMPUTED, test: [suite, "<expression `c ${n}`>"], currentTitle: null, before: "active", after: "skipped" },
    { kind: "test", file: COMPUTED, test: [suite, "<expression `b ${n}`>"], currentTitle: null, before: null, after: null },
    { kind: "test-file", file: COMPUTED, test: [suite, "<expression `f ${n}`>"], currentTitle: null, before: null, after: null },
    { kind: "test-rewritten", file: PLAIN, test: ["s", "t"], currentTitle: ["s", "<expression `u ${n}`>"], before: null, after: null },
    { kind: "test-title", file: COMPUTED, test: [suite, "<expression `d ${n}`>"], currentTitle: null, before: `${suite} > <expression \`d \${n}\`>`, after: `${suite} > <expression \`e \${n}\`>` },
    { kind: "test-title", file: SUITES, test: ["<expression `q ${n}`>", "q"], currentTitle: null, before: "<expression `q ${n}`> > q", after: "<expression `r ${n}`> > q" },
  ].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)));
  const at = (file: string, source: string, needle: string) => `${file}:${line(source, needle)}`;
  for (const expected of [
    `  removed test link of Alpha.a1: "${suite} > <expression \`a \${n}\`>" (base ${at(COMPUTED, before[COMPUTED], "it(`a")})`,
    `  retitled and changed test "s > t" → "s > <expression \`u \${n}\`>" linked to Alpha.a1 (base ${at(PLAIN, before[PLAIN], 'it("t"')}, now ${at(PLAIN, after[PLAIN], "it(`u")})`,
    `  retitled test "${suite} > <expression \`d \${n}\`>" → "${suite} > <expression \`e \${n}\`>" linked to Alpha.a1 (base ${at(COMPUTED, before[COMPUTED], "it(`d")}, now ${at(COMPUTED, after[COMPUTED], "it(`e")})`,
    `  retitled test "<expression \`q \${n}\`> > q" → "<expression \`r \${n}\`> > q" linked to Alpha.a1 (base ${at(SUITES, before[SUITES], 'it("q"')}, now ${at(SUITES, after[SUITES], 'it("q"')})`,
    `  moved test "${suite} > <expression \`f \${n}\`>" linked to Alpha.a1 (base ${at(COMPUTED, before[COMPUTED], "it(`f")}, now ${at(MOVED, after[MOVED], "it(`f")})`,
    `  changed test "${suite} > <expression \`b \${n}\`>" linked to Alpha.a1 (base ${at(COMPUTED, before[COMPUTED], "it(`b")}, now ${at(COMPUTED, after[COMPUTED], "it(`b")})`,
    `  status of test "${suite} > <expression \`c \${n}\`>" linked to Alpha.a1: active → skipped (base ${at(COMPUTED, before[COMPUTED], "it(`c")}, now ${at(COMPUTED, after[COMPUTED], "it.skip(`c")})`,
  ]) assert.ok(text.includes(expected), `${expected}\n---\n${text.join("\n")}`);
  const rewritten = text.findIndex((printed) => printed.startsWith("  retitled and changed test"));
  assert.deepEqual(text.slice(rewritten + 1, rewritten + 3), ['    - it("t", () => { void 1; });', "    + it(`u ${n}`, () => { void 8; });"]);
});

/** @tests Cli
 * @covers base-losses */
test("with removals the block ends with the count of what was added, which it does not list", (t) => {
  const root = designRepository(t, { a: mdx(declare("Alpha", "a1")) });
  editFile(root, designFile("a"), (text) => text.replace("Alpha", "Renamed").replaceAll("Alpha", "Renamed").replace("a1 a1 holds.", "a1 a1 holds always."));
  const printed = block(text(root, "--base", "main").stdout);
  assert.deepEqual(printed.slice(-1), ["  added: 1 guarantee, 0 test links, not listed"]);
});

/** @tests Cli
 * @covers base-losses */
test("a comparison that fails keeps the check's report and exit code and says that it failed", (t) => {
  const root = repository(t);
  removeRule(root, "consume");
  const expected = cli(root, "check", "--format", "json");
  t.after(() => { comparisonSeam.beforeCompare = undefined; });
  comparisonSeam.beforeCompare = () => { throw new Error("injected"); };
  const failed = checkJson(root, "--base", "main");
  assert.equal(failed.code, expected.code);
  const { base, ...rest } = failed.report;
  assert.deepEqual({ ...rest, scope: { ...rest.scope, lockBase: null } }, JSON.parse(expected.stdout));
  assert.equal(base?.failed, "injected");
  assert.deepEqual([base?.removed, base?.changed, base?.moved], [[], [], []]);
  const printed = text(root, "--base", "main").stdout;
  assert.ok(printed.includes("  the comparison failed: injected\n"), printed);
  assert.ok(printed.endsWith("Against main: the comparison failed.\n"), printed);

  // Printing is part of the comparison: what it throws there does not replace the check's text either.
  comparisonSeam.beforeCompare = undefined;
  const plain = text(root);
  t.after(() => { comparisonSeam.beforeFormat = undefined; });
  comparisonSeam.beforeFormat = () => { throw new Error("injected while printing"); };
  const whilePrinting = text(root, "--base", "main");
  assert.equal(whilePrinting.code, plain.code);
  assert.ok(whilePrinting.stdout.includes(`Compared with main (${git(root, "rev-parse", "HEAD").trim().slice(0, 12)}):\n  the comparison failed: injected while printing\n`), whilePrinting.stdout);
  assert.ok(whilePrinting.stdout.endsWith("Locks compared with main. Against main: the comparison failed.\n"), whilePrinting.stdout);
  assert.equal(whilePrinting.stdout.slice(0, whilePrinting.stdout.indexOf("Compared with")), plain.stdout.slice(0, plain.stdout.indexOf("check: ")));
});

/** @tests Cli
 * @covers base-losses */
test("a path marked skip-worktree and assume-unchanged is kept out of the working tree as well", (t) => {
  const root = repository(t);
  git(root, "update-index", "--assume-unchanged", TESTS);
  git(root, "update-index", "--skip-worktree", TESTS);
  assert.match(git(root, "ls-files", "-v", TESTS), /^s /);
  fs.rmSync(path.join(root, TESTS));
  const { base } = checkJson(root, "--base", "main");
  assert.deepEqual(base.notCompared.map(({ side, file }) => `${side} ${file}`), [`branch ${TESTS}`]);
  assert.deepEqual(base.removed, []);
});
