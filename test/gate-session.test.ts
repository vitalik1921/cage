import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { diagnosticIdentity, messageSubject, type Diagnostic } from "../src/diagnostic.ts";
import { configFrom } from "../src/config.ts";
import { configDigest, contextKey, MAX_DELAY_MS, NO_RECORD, RECORD_FORMAT } from "../src/gate-session.ts";
import { MAX_BLOCKS } from "../src/gate.ts";
import { cli, editFile, scratchDirectory, writeFile } from "./helpers.ts";
import { commit, delayed, files, gate, git, holdWorker, lookedForRecord, ranCheck, reason, recordOf, release, repository, start, stop, storedStates, temporary, waitFor } from "./gate-helpers.ts";

const SEND_TEST = "src/modules/campaigns/send.test.ts";
/** Unlinks the test of Send's sender-error: E_TEST_MISSING. */
const unlinkSenderError = (root: string) => editFile(root, SEND_TEST, (text) => text.replace("/** @covers sender-error */", "/** unlinked */"));
const unlinkLimit = (root: string) => editFile(root, SEND_TEST, (text) => text.replace("/** @covers limit */", "/** unlinked */"));

/** Records an adequate verdict for every contract. */
function reviewAll(root: string): void {
  const index = JSON.parse(cli(root, "review", "--all", "--format", "json").stdout) as { contracts: { contract: string; fingerprint: string; invariants: string[] }[] };
  const verdicts = index.contracts.map(({ contract, fingerprint, invariants }) => ({
    contract,
    fingerprint,
    findings: (invariants.length === 0 ? [null] : invariants).map((invariant) => ({ invariant, assessment: "adequate", reason: "Judged.", evidence: "a test", suggestedChange: null })),
  }));
  writeFile(root, "verdicts.json", JSON.stringify({ version: 1, verdicts }));
  assert.equal(cli(root, "review", "--record", "verdicts.json").code, 0);
  fs.rmSync(path.join(root, "verdicts.json"));
}

describe("the gate remembers where a session started", () => {
  /** @tests Cli
   * @covers gate-unchanged */
  test("a session that changed nothing stops without a check, with the errors of its start counted", (t) => {
    const tmp = temporary(t);
    const clean = repository(t);
    assert.deepEqual(start(clean, tmp, "s-clean"), { code: 0, stdout: "", stderr: "" });
    const profile = path.join(tmp, "profile.json");
    assert.deepEqual(stop(clean, tmp, "s-clean", { CAGE_PROFILE: profile }), { code: 0, stdout: "", stderr: "" });
    assert.equal(ranCheck(profile), false);

    // Missing reviews required: errors at the start; nothing changed, so they do not block and no check runs.
    const required = repository(t, { version: 1, review: "require" });
    assert.equal(start(required, tmp, "s-required").code, 0);
    const answered = stop(required, tmp, "s-required", { CAGE_PROFILE: profile });
    assert.deepEqual(answered, { code: 0, stdout: "", stderr: "cage gate: nothing changed since the session started; 3 errors (3 E_REVIEW_MISSING) that were there at its start do not block; `cage check` lists them.\n" });
    assert.equal(ranCheck(profile), false);
    // The strict gate, for comparison, runs the check and blocks on the same errors.
    assert.equal(gate(required, tmp, undefined, { CAGE_PROFILE: profile }).code, 2);
    assert.equal(ranCheck(profile), true);
    // A commit moves HEAD but changes nothing the check read: still nothing changed, and no check runs.
    git(required, "commit", "--quiet", "--allow-empty", "-m", "nothing");
    assert.deepEqual(stop(required, tmp, "s-required", { CAGE_PROFILE: profile }), answered);
    assert.equal(ranCheck(profile), false);
  });

  /** @tests Cli
   * @covers gate-new-errors */
  test("only errors the session brought in block; those there at its start are counted, and fixed ones too", (t) => {
    const tmp = temporary(t);
    const root = repository(t);
    unlinkSenderError(root);
    commit(root, "a test missing");
    assert.equal(start(root, tmp, "s1").code, 0);

    // Lines inserted above the pre-existing error move it; it is the same error.
    editFile(root, "src/modules/campaigns/campaigns.cage.mdx", (text) => text.replace("# Відправлення\n", "# Відправлення\n\nA line.\n\nAnother line.\n"));
    const moved = stop(root, tmp, "s1");
    assert.deepEqual(moved, { code: 0, stdout: "", stderr: "cage gate: 1 error (1 E_TEST_MISSING) that was there when the session started does not block; `cage check` lists it.\n" });

    // A new error blocks, reported as today; the old one is a count line after the report.
    unlinkLimit(root);
    const blocked = stop(root, tmp, "s1");
    assert.equal(blocked.code, 2);
    assert.match(blocked.stderr, /^cage gate: blocked — 1 other error\n/);
    assert.match(blocked.stderr, /^E_TEST_MISSING: Send\.limit \(/m);
    assert.doesNotMatch(blocked.stderr, /Send\.sender-error/);
    assert.ok(blocked.stderr.endsWith("cage gate: 1 error (1 E_TEST_MISSING) that was there when the session started does not block; `cage check` lists it.\n"));

    // Fixing both: the new one is gone without a word, the old one is counted as gone.
    git(root, "checkout", "--quiet", "--", ".");
    editFile(root, SEND_TEST, (text) => text.replace("/** unlinked */", "/** @covers sender-error */"));
    assert.deepEqual(stop(root, tmp, "s1"), { code: 0, stdout: "", stderr: "cage gate: 1 error that was there when the session started is gone.\n" });
  });

  /** @tests Cli
   * @covers gate-new-errors */
  test("an error of the start that was fixed is gone; one whose material the session changed changed and blocks, and is never counted gone", (t) => {
    const tmp = temporary(t);
    const lines = (run: { stderr: string }) => run.stderr.split("\n").filter((line) => line.startsWith("cage gate: ") && !line.startsWith("cage gate: blocked"));
    // Material changed: the contract's prose edited, so its missing review is another error now. It blocks; not gone.
    const changed = repository(t, { version: 1, review: "require" });
    assert.equal(start(changed, tmp, "c1").code, 0);
    editFile(changed, "src/modules/quota/quota.cage.mdx", (text) => text.replace("Квота визначає", "Квота задає"));
    const edited = stop(changed, tmp, "c1");
    assert.equal(edited.code, 2);
    assert.match(edited.stderr, /^E_REVIEW_MISSING: Quota /m);
    assert.deepEqual(lines(edited), [
      "cage gate: 2 errors (2 E_REVIEW_MISSING) that were there when the session started do not block; `cage check` lists them.",
      "cage gate: 1 error that was there when the session started changed with the session's edits and now blocks.",
    ]);

    // One of each: the missing test link fixed (gone), and that edit of the test changed Send's material (changed).
    const both = repository(t, { version: 1, review: "require" });
    unlinkSenderError(both);
    commit(both, "a test missing");
    assert.equal(start(both, tmp, "c2").code, 0);
    editFile(both, SEND_TEST, (text) => text.replace("/** unlinked */", "/** @covers sender-error */"));
    const mixed = stop(both, tmp, "c2");
    assert.equal(mixed.code, 2);
    assert.match(mixed.stderr, /^E_REVIEW_MISSING: Send /m);
    assert.deepEqual(lines(mixed), [
      "cage gate: 2 errors (2 E_REVIEW_MISSING) that were there when the session started do not block; `cage check` lists them.",
      "cage gate: 1 error that was there when the session started changed with the session's edits and now blocks.",
      "cage gate: 1 error that was there when the session started is gone.",
    ]);
  });

  /** @tests Cli
   * @covers gate-new-errors */
  test("an error of the start fixed while one of its code appears on another contract is gone, and the new one blocks", (t) => {
    const tmp = temporary(t);
    const lines = (run: { stderr: string }) => run.stderr.split("\n").filter((line) => line.startsWith("cage gate: ") && !line.startsWith("cage gate: blocked"));
    const root = repository(t);
    unlinkSenderError(root);
    commit(root, "a test missing");
    assert.equal(start(root, tmp, "s1").code, 0);
    // Send's missing link fixed; Quota's link removed: the same code, another contract, invariant and file.
    editFile(root, SEND_TEST, (text) => text.replace("/** unlinked */", "/** @covers sender-error */"));
    editFile(root, "src/modules/quota/quota.test.ts", (text) => text.replace("/** @covers accounts */", "/** unlinked */"));
    const run = stop(root, tmp, "s1");
    assert.equal(run.code, 2);
    assert.match(run.stderr, /^E_TEST_MISSING: .*accounts/m);
    assert.doesNotMatch(run.stderr, /sender-error/);
    assert.deepEqual(lines(run), ["cage gate: 1 error that was there when the session started is gone."]);
  });

  /** @tests Cli
   * @covers gate-new-errors */
  test("an error of the start fixed while one of its code appears in the same file, for another invariant or another contract, is gone, and the new one blocks", (t) => {
    const tmp = temporary(t);
    const lines = (run: { stderr: string }) => run.stderr.split("\n").filter((line) => line.startsWith("cage gate: ") && !line.startsWith("cage gate: blocked"));
    const DESIGN = "src/modules/campaigns/campaigns.cage.mdx";
    // A second contract in Send's design document, implemented and tested.
    const project = () => {
      const root = repository(t);
      editFile(root, DESIGN, (text) => `${text}\n\`\`\`ts design\n/**\n * @contract\n * @description Pauses sending.\n */\nexport interface Pause {\n  /**\n   * @description Pauses.\n   * @invariant paused Returns true.\n   */\n  pause(): boolean;\n}\n\`\`\`\n`);
      writeFile(root, "src/modules/campaigns/pause.ts", "/** @implements Pause */\nexport class Pauser {\n  pause(): boolean {\n    return true;\n  }\n}\n");
      writeFile(root, "src/modules/campaigns/pause.test.ts", 'import assert from "node:assert/strict";\nimport { describe, it } from "node:test";\nimport { Pauser } from "./pause.ts";\n\n/** @tests Pause */\ndescribe("Pause", () => {\n  /** @covers paused */\n  it("pauses", () => {\n    assert.equal(new Pauser().pause(), true);\n  });\n});\n');
      unlinkSenderError(root);
      commit(root, "a second contract, and a test missing");
      return root;
    };
    // [what, the other link removed: the same code in the same file]
    const cases: [string, string, string, RegExp][] = [
      ["another invariant of the same contract", SEND_TEST, "/** @covers limit */", /^E_TEST_MISSING: .*\blimit\b/m],
      ["another contract of the same design document", "src/modules/campaigns/pause.test.ts", "/** @covers paused */", /^E_TEST_MISSING: .*\bpaused\b/m],
    ];
    for (const [index, [what, file, link, error]] of cases.entries()) {
      const root = project();
      const before = cli(root, "check", "--format", "json");
      const missing = (JSON.parse(before.stdout) as { diagnostics: { code: string; file: string; severity: string }[] }).diagnostics.filter((diagnostic) => diagnostic.severity === "error");
      assert.deepEqual(missing.map(({ code, file: at }) => [code, at]), [["E_TEST_MISSING", DESIGN]], what);
      assert.equal(start(root, tmp, `s${index}`).code, 0);
      editFile(root, SEND_TEST, (text) => text.replace("/** unlinked */", "/** @covers sender-error */"));
      editFile(root, file, (text) => text.replace(link, "/** unlinked */"));
      const after = (JSON.parse(cli(root, "check", "--format", "json").stdout) as { diagnostics: { code: string; file: string; severity: string }[] }).diagnostics.filter((diagnostic) => diagnostic.severity === "error");
      assert.deepEqual(after.map(({ code, file: at }) => [code, at]), [["E_TEST_MISSING", DESIGN]], `${what}: the same code in the same file`);
      const run = stop(root, tmp, `s${index}`);
      assert.equal(run.code, 2, what);
      assert.match(run.stderr, error, what);
      assert.doesNotMatch(run.stderr, /sender-error/, what);
      assert.deepEqual(lines(run), ["cage gate: 1 error that was there when the session started is gone."], what);
    }
  });

  /** @tests Cli
   * @covers gate-new-errors */
  test("an error of no contract pairs with a current one only of the same TypeScript code in the same file", (t) => {
    const tmp = temporary(t);
    const lines = (run: { stderr: string }) => run.stderr.split("\n").filter((line) => line.startsWith("cage gate: ") && !line.startsWith("cage gate: blocked"));
    const file = "src/modules/quota/memory-quota.ts";
    const root = repository(t);
    fs.appendFileSync(path.join(root, file), 'export const broken: number = "a";\n');
    commit(root, "a type error");
    assert.equal(start(root, tmp, "s1").code, 0);
    // Fixed, and an unrelated type error of another TypeScript code in the same file: gone, and a new error.
    editFile(root, file, (text) => text.replace('export const broken: number = "a";', "export const other = missingName;"));
    const unrelated = stop(root, tmp, "s1");
    assert.equal(unrelated.code, 2);
    assert.match(unrelated.stderr, /^E_TYPESCRIPT: .*missingName/m);
    assert.deepEqual(lines(unrelated), ["cage gate: 1 error that was there when the session started is gone."]);
    // The same TypeScript code in the same file on another declaration: the error changed with the session's edits.
    editFile(root, file, (text) => text.replace("export const other = missingName;", 'export const other: string = 1;'));
    const same = stop(root, tmp, "s1", {}, true);
    assert.equal(same.code, 2);
    assert.deepEqual(lines(same), ["cage gate: 1 error that was there when the session started changed with the session's edits and now blocks."]);
  });

  /** @tests Cli
   * @covers gate-new-errors */
  test("an error of a contract pairs with a current one only in the same file: one that follows its class into another file is gone, and the new one blocks", (t) => {
    const tmp = temporary(t);
    const lines = (run: { stderr: string }) => run.stderr.split("\n").filter((line) => line.startsWith("cage gate: ") && !line.startsWith("cage gate: blocked"));
    const SERVICE = "src/modules/campaigns/send-service.ts";
    const MOVED = "src/modules/campaigns/send-runner.ts";
    const extraMember = () =>
      (JSON.parse(cli(root, "check", "--format", "json").stdout) as { diagnostics: Diagnostic[] }).diagnostics.filter((diagnostic) => diagnostic.severity === "error").map(({ code, file, contract, invariant }) => [code, file, contract ?? null, invariant ?? null]);
    const root = repository(t);
    // A public member no contract describes.
    editFile(root, SERVICE, (text) => text.replace("  async run(", "  extra(): void {}\n\n  async run("));
    commit(root, "a member without a contract");
    assert.deepEqual(extraMember(), [["E_CONTRACT_EXTRA_MEMBER", SERVICE, "Send", null]]);
    assert.equal(start(root, tmp, "s1").code, 0);
    // The implementation moves to another file, the member with it: the same code, contract and invariant, another file.
    writeFile(root, MOVED, fs.readFileSync(path.join(root, SERVICE), "utf8"));
    fs.rmSync(path.join(root, SERVICE));
    editFile(root, SEND_TEST, (text) => text.replace('"./send-service.ts"', '"./send-runner.ts"'));
    assert.deepEqual(extraMember(), [["E_CONTRACT_EXTRA_MEMBER", MOVED, "Send", null]]);
    const run = stop(root, tmp, "s1");
    assert.equal(run.code, 2);
    assert.match(run.stderr, /^E_CONTRACT_EXTRA_MEMBER: .*extra/m);
    assert.deepEqual(lines(run), ["cage gate: 1 error that was there when the session started is gone."]);
  });

  /** @tests Cli
   * @covers gate-new-errors */
  test("a fixed error of the start never pairs with a current error that was there at the start: it is gone", (t) => {
    const tmp = temporary(t);
    const lines = (run: { stderr: string }) => run.stderr.split("\n").filter((line) => line.startsWith("cage gate: ") && !line.startsWith("cage gate: blocked"));
    const file = "src/modules/quota/memory-quota.ts";
    const root = repository(t);
    // Two equal type errors: the same code, file and TypeScript code.
    fs.appendFileSync(path.join(root, file), 'export const one: number = "a";\nexport const two: number = "b";\n');
    commit(root, "two type errors");
    assert.equal(start(root, tmp, "s1").code, 0);
    editFile(root, file, (text) => text.replace('export const two: number = "b";\n', ""));
    const run = stop(root, tmp, "s1");
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(lines(run), [
      "cage gate: 1 error (1 E_TYPESCRIPT) that was there when the session started does not block; `cage check` lists it.",
      "cage gate: 1 error that was there when the session started is gone.",
    ]);
  });

  /** @tests Cli
   * @covers gate-new-errors */
  test("a current error pairs with at most one error of the start: of two that could claim it, one changed and the other is gone", (t) => {
    const tmp = temporary(t);
    const lines = (run: { stderr: string }) => run.stderr.split("\n").filter((line) => line.startsWith("cage gate: ") && !line.startsWith("cage gate: blocked"));
    const file = "src/modules/quota/memory-quota.ts";
    const root = repository(t);
    fs.appendFileSync(path.join(root, file), 'export const one: number = "a";\nexport const two: number = "b";\n');
    commit(root, "two type errors");
    assert.equal(start(root, tmp, "s1").code, 0);
    // Both fixed, and one type error of the same TypeScript code in the same file under another identity.
    editFile(root, file, (text) => text.replace('export const one: number = "a";\nexport const two: number = "b";\n', "export const other: string = 1;\n"));
    const run = stop(root, tmp, "s1");
    assert.equal(run.code, 2);
    assert.equal(run.stderr.match(/^E_TYPESCRIPT: /gm)?.length, 1);
    assert.deepEqual(lines(run), [
      "cage gate: 1 error that was there when the session started changed with the session's edits and now blocks.",
      "cage gate: 1 error that was there when the session started is gone.",
    ]);
  });

  /** @tests Cli
   * @covers diagnostic-identity */
  test("a diagnostic keeps its identity when lines move; equal diagnostics count apart; a review's identity is its material", (t) => {
    const tmp = temporary(t);
    // Two equal diagnostics are two: one `@covers` without `@tests` at the start, a second equal one blocks.
    const root = repository(t);
    editFile(root, SEND_TEST, (text) => `${text}\n/** @covers quota */\nit("one", () => {});\n`);
    commit(root, "one test without @tests");
    assert.equal(start(root, tmp, "s-twice").code, 0);
    editFile(root, SEND_TEST, (text) => `${text}\n/** @covers quota */\nit("two", () => {});\n`);
    const twice = stop(root, tmp, "s-twice");
    assert.equal(twice.code, 2);
    assert.equal(twice.stderr.match(/^E_TEST_CONTEXT: /gm)?.length, 1);
    assert.match(twice.stderr, /1 error \(1 E_TEST_CONTEXT\) that was there when the session started does not block/);

    // Unit: the key has no line or column, keeps everything else, and names the material of a review.
    const at = (line: number): Diagnostic => ({ code: "E_TEST_INACTIVE", severity: "error", message: `Send.quota: "a" has an empty body (\`() => {}\`, line ${line}) (src/a.test.ts:${line}:3)`, file: "src/a.test.ts", line, column: 3, contract: "Send", invariant: "quota" });
    assert.equal(diagnosticIdentity(at(3)), diagnosticIdentity(at(30)));
    assert.equal(messageSubject("X (src/a.ts:3:4) and src/b.ts:12 (line 4, column 5)\n  y"), "X src/a.ts and src/b.ts y");
    assert.notEqual(diagnosticIdentity(at(3)), diagnosticIdentity({ ...at(3), invariant: "limit" }));
    assert.notEqual(diagnosticIdentity(at(3)), diagnosticIdentity({ ...at(3), tsCode: 2322 }));
    const stale: Diagnostic = { code: "E_REVIEW_STALE", severity: "error", message: "Send\n- test \"a\" (src/a.test.ts) changed", file: "src/x.cage.mdx", line: 3, column: 1, contract: "Send" };
    const material = (fingerprint: string) => ({ fingerprint: (contract: string) => (contract === "Send" ? fingerprint : undefined) });
    // The same material is the same review diagnostic whatever its message says; other material is another one.
    assert.equal(diagnosticIdentity(stale, material("f1")), diagnosticIdentity({ ...stale, message: "Send\n- other parts" }, material("f1")));
    assert.notEqual(diagnosticIdentity(stale, material("f1")), diagnosticIdentity(stale, material("f2")));
    const weak: Diagnostic = { ...stale, code: "E_REVIEW_WEAK", review: { finding: { assessment: "weak", reason: "r" } } };
    assert.notEqual(diagnosticIdentity(weak, material("f1")), diagnosticIdentity({ ...weak, review: { finding: { assessment: "unrelated", reason: "r" } } }, material("f1")));
    assert.equal(diagnosticIdentity(weak, material("f1")), diagnosticIdentity({ ...weak, review: { finding: { assessment: "weak", reason: "other words" } } }, material("f1")));
    // A record of a deleted contract has no contract: its message decides.
    const orphan: Diagnostic = { code: "E_REVIEW_STALE", severity: "error", message: "Gone (src/m) is not in the designs", file: ".cage/review.json" };
    assert.equal(diagnosticIdentity(orphan, material("f1")), JSON.stringify(["E_REVIEW_STALE", ".cage/review.json", null, null, null, "Gone src/m is not in the designs", null, null]));
  });

  /** @tests Cli
   * @covers gate-new-errors */
  test("a stale review blocks once the session touches its contract's material", (t) => {
    const tmp = temporary(t);
    const root = repository(t, { version: 1, review: "require" });
    reviewAll(root);
    // Both reviews outdated before the session: a statement added to a test of Send and of Quota.
    const limitTest = 'it("не передає повідомлення без квоти", async () => {';
    editFile(root, SEND_TEST, (text) => text.replace(limitTest, `${limitTest}\n    void 1;`));
    const emptyTest = 'it("відмовляє для нульового та невідомого залишку", async () => {';
    editFile(root, "src/modules/quota/quota.test.ts", (text) => text.replace(emptyTest, `${emptyTest}\n    void 1;`));
    commit(root, "reviews outdated");
    const checked = cli(root, "check").stdout;
    assert.match(checked, /^E_REVIEW_STALE: Send /m);
    assert.match(checked, /^E_REVIEW_STALE: Quota /m);
    assert.equal(start(root, tmp, "s1").code, 0);

    // The session touches Send's material only: Send's outdated review is new, Quota's is not.
    editFile(root, SEND_TEST, (text) => text.replace("    void 1;", "    void 2;"));
    const blocked = stop(root, tmp, "s1");
    assert.equal(blocked.code, 2);
    assert.match(blocked.stderr, /^cage gate: blocked — 1 outdated review\n/);
    assert.match(blocked.stderr, /^E_REVIEW_STALE: Send/m);
    assert.doesNotMatch(blocked.stderr, /E_REVIEW_STALE: Quota/);
    assert.match(blocked.stderr, /1 error \(1 E_REVIEW_STALE\) that was there when the session started does not block/);
    // Back to the material of the start: Send's outdated review is the one that was there, and nothing blocks.
    editFile(root, SEND_TEST, (text) => text.replace("    void 2;", "    void 1;"));
    assert.equal(stop(root, tmp, "s1").code, 0);
  });

  /** @tests Cli
   * @covers gate-new-errors */
  test("a violation a merge brings in blocks, and the counter releases after three blocks of new errors", (t) => {
    const tmp = temporary(t);
    const root = repository(t, { version: 1, review: "require" });
    git(root, "checkout", "--quiet", "-b", "topic");
    unlinkSenderError(root);
    commit(root, "a test missing");
    git(root, "checkout", "--quiet", "main");
    assert.equal(start(root, tmp, "s1").code, 0);
    git(root, "merge", "--quiet", "--no-edit", "topic");
    const attempt = (active: boolean) => stop(root, tmp, "s1", {}, active);
    const first = attempt(false);
    assert.equal(first.code, 2);
    // The merged error blocks, and so does the missing review of Send, whose material the merge changed; the other missing reviews are a count.
    assert.match(first.stderr, /^cage gate: blocked — 1 missing review, 1 other error\n/);
    assert.match(first.stderr, /^E_REVIEW_MISSING: Send /m);
    assert.doesNotMatch(first.stderr, /^E_REVIEW_MISSING: (Quota|Sender) /m);
    assert.match(first.stderr, /2 errors \(2 E_REVIEW_MISSING\) that were there when the session started do not block/);
    for (let block = 1; block < MAX_BLOCKS; block++) assert.equal(attempt(true).code, 2);
    const released = attempt(true);
    assert.equal(released.code, 0);
    assert.match(released.stderr, /still fails after 3 attempts; letting the agent stop/);
    assert.match(released.stderr, /^E_TEST_MISSING: Send\.sender-error/m);
    assert.doesNotMatch(released.stderr, /^E_REVIEW_MISSING: (Quota|Sender) /m);
  });

  /** @tests Cli
   * @covers gate-session-record */
  test("a record is written only when a session starts or is cleared, prints nothing, and is kept and marked used, never made by a Stop", (t) => {
    const tmp = temporary(t);
    const root = repository(t);
    const records = () => files(tmp, "cage-session-").filter((name) => /^cage-session-[0-9a-f]+-[0-9a-f]+\.json$/.test(name));
    const noRecord = `cage gate: every error blocks: ${NO_RECORD}.\n`;
    // A Stop with a session id and no record is strict and makes no record; while no record of the project shows that
    // the SessionStart hook is installed, it says nothing about records, as 1.0.x.
    unlinkSenderError(root);
    const strict = stop(root, tmp, "s1");
    assert.equal(strict.code, 2);
    assert.match(strict.stderr, /^cage gate: blocked — 1 other error\n/);
    assert.doesNotMatch(strict.stderr, /every error blocks/);
    assert.deepEqual(files(tmp, "cage-session-"), []);
    // Without hook input the gate is the strict one and says nothing more.
    const plain = gate(root, tmp, undefined);
    assert.equal(plain.code, 2);
    assert.doesNotMatch(plain.stderr, /every error blocks/);

    // A resumed, compacted or forked session, or one whose source is missing or unknown, gets no record: its Stop is strict.
    for (const source of ["resume", "compact", "fork", null, "something-new"]) {
      assert.deepEqual(start(root, tmp, `other-${source}`, { CAGE_GATE_SYNC_WORKER: "1" }, source), { code: 0, stdout: "", stderr: "" });
      assert.deepEqual(files(tmp, "cage-session-"), [], String(source));
      const resumed = stop(root, tmp, `other-${source}`);
      assert.equal(resumed.code, 2);
      assert.doesNotMatch(resumed.stderr, /every error blocks/);
    }

    // The record is made at the start, in the state with the error, and is the current user's alone.
    assert.deepEqual(start(root, tmp, "s1"), { code: 0, stdout: "", stderr: "" });
    const record = recordOf(tmp);
    assert.equal(fs.statSync(record).mode & 0o777, 0o600);
    const written = fs.readFileSync(record, "utf8");
    // With a record of the project there, a session without one is told why it is strict.
    const resumed = stop(root, tmp, "other-resume");
    assert.equal(resumed.code, 2);
    assert.ok(resumed.stderr.endsWith(noRecord), resumed.stderr);
    // A resume, a compaction or /clear of the same session after an edit keeps it, marked used: the edit is not laundered.
    const aged = (file: string) => {
      const old = (Date.now() - 3 * 24 * 60 * 60 * 1000) / 1000;
      fs.utimesSync(file, old, old);
    };
    const fresh = (file: string) => Date.now() - fs.statSync(file).mtimeMs < 60_000;
    const baseline = record.replace(/\.json$/, ".baseline.json");
    unlinkLimit(root);
    for (const source of ["resume", "compact", "clear"]) {
      aged(record);
      aged(baseline);
      assert.deepEqual(start(root, tmp, "s1", { CAGE_GATE_SYNC_WORKER: "1" }, source), { code: 0, stdout: "", stderr: "" });
      assert.equal(fs.readFileSync(record, "utf8"), written);
      assert.ok(fresh(record) && fresh(baseline), source);
    }
    aged(record);
    aged(baseline);
    const blocked = stop(root, tmp, "s1");
    assert.equal(blocked.code, 2);
    assert.match(blocked.stderr, /^E_TEST_MISSING: Send\.limit/m);
    assert.doesNotMatch(blocked.stderr, /^E_TEST_MISSING: Send\.sender-error/m);
    // A Stop that uses the record marks it used and leaves it as it is.
    assert.equal(fs.readFileSync(record, "utf8"), written);
    assert.ok(fresh(record) && fresh(baseline));
    // A new session that is cleared, or started by the event name alone without the option, gets its own record.
    assert.equal(start(root, tmp, "s2", { CAGE_GATE_SYNC_WORKER: "1" }, "clear").code, 0);
    assert.equal(records().length, 2);
    assert.equal(stop(root, tmp, "s2").code, 0);
    assert.deepEqual(gate(root, tmp, { session_id: "s5", hook_event_name: "SessionStart", source: "startup" }, { CAGE_GATE_SYNC_WORKER: "1" }), { code: 0, stdout: "", stderr: "" });
    assert.equal(records().length, 3);

    // The option without a usable session id: 0, nothing written.
    const before = files(tmp);
    for (const input of [{ hook_event_name: "SessionStart", source: "startup" }, { session_id: "", source: "startup" }, "not json", undefined]) {
      assert.deepEqual(gate(root, tmp, input, { CAGE_GATE_SYNC_WORKER: "1" }, "--session-start"), { code: 0, stdout: "", stderr: "" });
    }
    assert.deepEqual(files(tmp), before);
    // A broken project, a broken configuration or a root that is not there: the start still prints nothing and ends with 0.
    writeFile(root, ".cage/config.json", "{ nope");
    assert.deepEqual(start(root, tmp, "s3"), { code: 0, stdout: "", stderr: "" });
    assert.deepEqual(start(path.join(root, "not-there"), tmp, "s3"), { code: 0, stdout: "", stderr: "" });
    assert.deepEqual(start(root, tmp, "s3", {}, "startup", "--no-such-option"), { code: 0, stdout: "", stderr: "" });
    // The option belongs to gate.
    assert.equal(cli(root, "check", "--session-start").code, 2);

    // Two projects in one session: each has its own record and its own errors.
    const other = repository(t);
    assert.equal(start(other, tmp, "s1").code, 0);
    assert.equal(stop(other, tmp, "s1").code, 0);
    unlinkSenderError(other);
    assert.equal(stop(other, tmp, "s1").code, 2);
    // Nothing of the gate went into either project.
    assert.equal(git(other, "status", "--porcelain", "--ignored").trim(), `M ${SEND_TEST}`);
  });

  /** @tests Cli
   * @covers gate-session-record */
  test("a record the gate cannot trust, or of another version, configuration or base, makes the gate strict and says why", (t) => {
    const tmp = temporary(t);
    const root = repository(t, { version: 1, review: "require" });
    assert.equal(start(root, tmp, "s1").code, 0);
    const record = recordOf(tmp);
    const original = JSON.parse(fs.readFileSync(record, "utf8")) as Record<string, string | null>;
    const write = (file: string, text: string, mode = 0o600) => {
      fs.rmSync(file, { force: true });
      fs.writeFileSync(file, text, { mode });
    };
    // The same record, mismatched: the strict gate blocks on the missing reviews of the start.
    const forge = (fields: Record<string, string | null>) => {
      const forged = { ...original, ...fields };
      write(record, JSON.stringify({ ...forged, key: contextKey(forged as { version: string; config: string; base: string | null }) }));
      return stop(root, tmp, "s1");
    };
    assert.equal(reason(forge({ version: "0.0.1" })), `the session started with cage 0.0.1, and this is ${JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8")).version}`);
    // Another configuration, kept with its digest: a configuration of another start. A digest that does not follow from
    // the configuration kept beside it is not cage's.
    const other = { path: null, file: ".cage/config.json", read: { text: JSON.stringify({ version: 1 }) } };
    assert.equal(reason(forge({ config: configDigest(null, configFrom(other.read, other.file)), configuration: other } as unknown as Record<string, string | null>)), "the configuration is not the one the session started with");
    assert.equal(reason(forge({ config: "0".repeat(64) })), "the session-start record cannot be used: its configuration does not match its digest");
    assert.equal(reason(forge({ base: "1".repeat(40) })), "--base is not the commit the session started with");
    // A record whose key does not follow from its version, configuration and base is not cage's.
    write(record, JSON.stringify({ ...original, key: "2".repeat(32) }));
    assert.equal(reason(stop(root, tmp, "s1")), "the session-start record cannot be used: its key does not match its version, configuration and base");
    write(record, "{ corrupt");
    assert.match(reason(stop(root, tmp, "s1")) ?? "", /^the session-start record cannot be used: it is not JSON/);
    write(record, JSON.stringify({ kind: "cage-gate-session", errors: [] }));
    assert.equal(reason(stop(root, tmp, "s1")), "the session-start record cannot be used: it is not a record this version of cage wrote");
    write(record, JSON.stringify(original), 0o644);
    assert.equal(reason(stop(root, tmp, "s1")), "the session-start record cannot be used: others may write or read it");
    write(record, JSON.stringify(original));
    assert.equal(stop(root, tmp, "s1").code, 0);
    // A baseline of another shape, of another record's key, or one that failed, is no baseline.
    const baseline = record.replace(/\.json$/, ".baseline.json");
    const good = JSON.parse(fs.readFileSync(baseline, "utf8")) as Record<string, unknown>;
    write(baseline, JSON.stringify({ kind: "cage-gate-baseline", format: 3, status: "complete", errors: ["anything"] }));
    assert.equal(reason(stop(root, tmp, "s1")), "the baseline cannot be used: it is not one cage wrote for this record");
    write(baseline, JSON.stringify({ ...good, key: "3".repeat(32) }));
    assert.equal(reason(stop(root, tmp, "s1")), "the baseline cannot be used: it is not one cage wrote for this record");
    write(baseline, JSON.stringify({ ...good, status: "failed", reason: "it broke" }));
    assert.equal(reason(stop(root, tmp, "s1")), "the baseline of the session start could not be computed: it broke");
    write(baseline, JSON.stringify(good));
    assert.equal(stop(root, tmp, "s1").code, 0);

    // The configuration changed during the session.
    const configured = repository(t, { version: 1, review: "require" });
    assert.equal(start(configured, tmp, "s2").code, 0);
    writeFile(configured, ".cage/config.json", JSON.stringify({ version: 1, review: "require", maxDiagnostics: 10 }));
    assert.equal(reason(stop(configured, tmp, "s2")), "the configuration is not the one the session started with");
    // --base at the stop that was not given at the start.
    const based = repository(t, { version: 1, review: "require" });
    assert.equal(start(based, tmp, "s3").code, 0);
    assert.equal(reason(stop(based, tmp, "s3", {}, false, "--base", "HEAD")), "--base is not the commit the session started with");

    // No Git repository: no record, and no record of the project anywhere — the strict gate of 1.0.x, without a word on records.
    const outside = scratchDirectory(t, "no-git");
    fs.cpSync(path.join(import.meta.dirname, "fixtures", "vertical"), outside, { recursive: true });
    writeFile(outside, ".cage/config.json", JSON.stringify({ version: 1, review: "require" }));
    const ceiling = { GIT_CEILING_DIRECTORIES: path.dirname(outside) };
    const before = files(tmp);
    assert.deepEqual(start(outside, tmp, "s4", { ...ceiling, CAGE_GATE_SYNC_WORKER: "1" }), { code: 0, stdout: "", stderr: "" });
    assert.deepEqual(files(tmp), before);
    const outsideStop = stop(outside, tmp, "s4", ceiling);
    assert.equal(outsideStop.code, 2);
    assert.doesNotMatch(outsideStop.stderr, /every error blocks/);
  });

  /** @tests Cli
   * @covers gate-session-record */
  test("a baseline computed while the project changed, or not ready in time, makes the gate strict", async (t) => {
    const tmp = temporary(t);
    // The real detached worker: the start returns at once, the Stop waits for its baseline and leans on it.
    const root = repository(t, { version: 1, review: "require" });
    assert.deepEqual(start(root, tmp, "s1", {}), { code: 0, stdout: "", stderr: "" });
    const record = recordOf(tmp);
    waitFor(record.replace(/\.json$/, ".baseline.json"));
    assert.match(stop(root, tmp, "s1").stderr, /^cage gate: nothing changed since the session started; 3 errors/);

    // The project changes while the worker computes: the baseline is tainted and the gate strict.
    // The worker holds after its check until the test has changed the project and lets it go on.
    const changing = repository(t, { version: 1, review: "require" });
    const marks = files(tmp, "cage-gate-delay-");
    assert.equal(start(changing, tmp, "s2", { CAGE_GATE_WORKER_DELAY_MS: String(MAX_DELAY_MS) }).code, 0);
    await delayed(tmp, marks);
    unlinkSenderError(changing);
    release(tmp, marks);
    const blocked = stop(changing, tmp, "s2");
    assert.equal(reason(blocked), "the project changed while the baseline of the session start was computed");
    assert.match(blocked.stderr, /^E_REVIEW_MISSING/m);

    // A worker that is not done within the bound, or within a deadline shared with other projects: strict. The worker
    // is held busy (this process stands for it) until the test lets its baseline appear.
    const slow = repository(t, { version: 1, review: "require" });
    assert.equal(start(slow, tmp, "s3").code, 0);
    const held = holdWorker(tmp, "s3");
    const profile = path.join(tmp, "profile.json");
    assert.equal(reason(stop(slow, tmp, "s3", { CAGE_GATE_WAIT_MS: "200" })), "the baseline of the session start was not ready in time");
    const late = stop(slow, tmp, "s3", { CAGE_GATE_WAIT_UNTIL: String(Math.floor(Date.now() / 1000)), CAGE_PROFILE: profile });
    assert.equal(reason(late), "the baseline of the session start was not ready in time");
    // The shared deadline, passed already, bounds the wait: the looks for the baseline took no part of a wait.
    assert.ok(lookedForRecord(profile).ms < 3500, `the shared deadline bounds the wait (${lookedForRecord(profile).ms} ms)`);
    held.restore();
    // Once it is there, the same session leans on it.
    assert.equal(stop(slow, tmp, "s3").code, 0);

    // A design error at the start hides the rest of the check: the record is usable only while nothing changed.
    const masked = repository(t, { version: 1, review: "require" });
    editFile(masked, "src/modules/mail/mail.cage.mdx", (text) => `${text}\n\`\`\`ts design\n\`\`\`\n`);
    commit(masked, "an empty design block");
    assert.equal(start(masked, tmp, "s4").code, 0);
    assert.match(stop(masked, tmp, "s4").stderr, /^cage gate: nothing changed since the session started; 1 error \(1 E_DESIGN_BLOCK_EMPTY\)/);
    // A test file is not read by a check that stopped at the design: changing it changes nothing.
    unlinkSenderError(masked);
    assert.match(stop(masked, tmp, "s4").stderr, /^cage gate: nothing changed since the session started; 1 error \(1 E_DESIGN_BLOCK_EMPTY\)/);
    editFile(masked, "src/modules/mail/mail.cage.mdx", (text) => `${text}\nMore prose.\n`);
    assert.equal(reason(stop(masked, tmp, "s4")), "a design error at the session start hid the rest of its check, and the project changed since");
  });

  /** @tests Cli
   * @covers gate-session-record gate-checked-states */
  test("a record, a baseline and a states file of the previous format are never answered from: the Stop is strict, a start checks, and old states are replaced or swept", (t) => {
    const tmp = temporary(t);
    const root = repository(t, { version: 1, review: "require" });
    const profile = path.join(tmp, "profile.json");
    const write = (file: string, value: unknown) => {
      fs.rmSync(file, { force: true });
      fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
    };
    /** The number the format had before this one: written here, not computed, so that a format left unchanged fails. */
    const PREVIOUS = 5;
    assert.equal(RECORD_FORMAT, PREVIOUS + 1);
    assert.equal(start(root, tmp, "s1").code, 0);
    const [statesName] = files(tmp, "cage-states-");
    const statesPath = path.join(tmp, statesName);
    type States = { format: number; keys: string[]; variants: [string, string | null][][]; states: { at: number[] }[] };
    const current = JSON.parse(fs.readFileSync(statesPath, "utf8")) as States;
    // The shape format 4 wrote: a lookup was an input only when it found nothing, keyed by its plain path. (Format 5
    // wrote the states as this one does: only its number differs.)
    const kept = current.keys.flatMap((key, index) => {
      if (!/^l?kind:/.test(key)) return [{ key, index }];
      return current.variants[index].every(([identity]) => identity === "missing") ? [{ key: key.replace(/^l?kind:/, ""), index }] : [];
    });
    const previous = {
      ...current,
      format: PREVIOUS - 1,
      keys: kept.map(({ key }) => key),
      variants: kept.map(({ index }) => current.variants[index]),
      states: current.states.map((state) => ({ ...state, at: kept.map(({ index }) => state.at[index]) })),
    };
    // Every input is as the fixtures say, so only their format keeps a start from taking its baseline from them.
    for (const [index, fixture] of [previous, { ...current, format: RECORD_FORMAT - 1 }].entries()) {
      write(statesPath, fixture);
      assert.equal(start(root, tmp, `old-${index}`, { CAGE_GATE_SYNC_WORKER: "1", CAGE_PROFILE: profile }).code, 0);
      assert.equal(ranCheck(profile), true, `fixture ${index}: the start checks`);
      assert.equal((JSON.parse(fs.readFileSync(statesPath, "utf8")) as States).format, RECORD_FORMAT, `fixture ${index}: replaced by a state of this format`);
    }
    // The control: the current file answers a start without a check.
    assert.equal(start(root, tmp, "current", { CAGE_GATE_SYNC_WORKER: "1", CAGE_PROFILE: profile }).code, 0);
    assert.equal(ranCheck(profile), false);

    // A record or a baseline of the previous format makes the Stop strict.
    const record = recordOf(tmp, "s1");
    const baseline = record.replace(/\.json$/, ".baseline.json");
    const [goodRecord, goodBaseline] = [record, baseline].map((file) => JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>);
    // The previous format's record is this one's without the configuration it started with (1.1.0's lacks `exclude` too).
    const { configuration, ...withoutConfiguration } = goodRecord;
    assert.ok(configuration);
    const { exclude: _, ...ofRelease } = withoutConfiguration;
    for (const [format, older] of [[PREVIOUS - 1, goodRecord], [PREVIOUS, goodRecord], [PREVIOUS, withoutConfiguration], [PREVIOUS, ofRelease]] as const) {
      write(record, { ...older, format });
      assert.equal(reason(stop(root, tmp, "s1")), "the session-start record cannot be used: it is not a record this version of cage wrote");
      write(record, goodRecord);
      write(baseline, { ...goodBaseline, format });
      assert.equal(reason(stop(root, tmp, "s1")), "the baseline cannot be used: it is not one cage wrote for this record");
      write(baseline, goodBaseline);
    }
    assert.equal(stop(root, tmp, "s1").code, 0);

    // The sweep: a states file of the previous format untouched for a week, and every per-snapshot file of the
    // format before, are removed; the states file in use stays.
    const old = path.join(tmp, `cage-states-${"a".repeat(12)}-${"b".repeat(32)}.json`);
    write(old, previous);
    const week = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(old, week, week);
    const snapshot = path.join(tmp, `cage-state-${"c".repeat(12)}.json`);
    write(snapshot, "{}");
    assert.equal(start(root, tmp, "sweeping").code, 0);
    assert.ok(!fs.existsSync(old) && !fs.existsSync(snapshot));
    assert.ok(fs.existsSync(statesPath));
  });

  /** @tests Cli
   * @covers gate-session-record */
  test("a session starting at a known state takes its baseline from a checked state without a check", (t) => {
    const tmp = temporary(t);
    const root = repository(t, { version: 1, review: "require" });
    const profile = path.join(tmp, "profile.json");
    assert.equal(start(root, tmp, "s1", { CAGE_GATE_SYNC_WORKER: "1", CAGE_PROFILE: profile }).code, 0);
    assert.equal(ranCheck(profile), true);
    assert.equal(storedStates(tmp), 1);
    // The next session starts where the last one stopped: no worker, no check.
    assert.equal(start(root, tmp, "s2", { CAGE_GATE_SYNC_WORKER: "1", CAGE_PROFILE: profile }).code, 0);
    assert.equal(ranCheck(profile), false);
    assert.match(stop(root, tmp, "s2").stderr, /^cage gate: nothing changed since the session started; 3 errors/);
    // A Stop that ran the check on a state that held still stores that state too.
    unlinkSenderError(root);
    assert.equal(stop(root, tmp, "s2").code, 2);
    assert.equal(storedStates(tmp), 2);
    assert.equal(start(root, tmp, "s3", { CAGE_GATE_SYNC_WORKER: "1", CAGE_PROFILE: profile }).code, 0);
    assert.equal(ranCheck(profile), false);
    // A state never seen needs the check.
    unlinkLimit(root);
    assert.equal(start(root, tmp, "s4", { CAGE_GATE_SYNC_WORKER: "1", CAGE_PROFILE: profile }).code, 0);
    assert.equal(ranCheck(profile), true);
    // Old states are swept by the next run, and so is a state file of the previous format, whatever its age.
    const previous = path.join(tmp, "cage-state-000000000000-00000000000000000000000000000000.json");
    fs.writeFileSync(previous, "{}", { mode: 0o600 });
    const old = path.join(tmp, "cage-states-000000000000-00000000000000000000000000000000.json");
    fs.writeFileSync(old, "{}", { mode: 0o600 });
    const week = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(old, week, week);
    assert.equal(start(root, tmp, "s5", { CAGE_GATE_SYNC_WORKER: "1" }).code, 0);
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(previous), false);
  });
});
