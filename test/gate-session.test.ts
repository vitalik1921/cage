import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { diagnosticIdentity, messageSubject, type Diagnostic } from "../src/diagnostic.ts";
import { stateKey } from "../src/gate-session.ts";
import { MAX_BLOCKS } from "../src/gate.ts";
import { cli, copyFixture, editFile, scratchDirectory, writeFile } from "./helpers.ts";

const CLI = path.join(import.meta.dirname, "..", "src", "cli.ts");

/** A copy of a fixture committed in a Git repository of its own, with a configuration. */
function repository(t: TestContext, config: object = { version: 1, review: "off" }, fixture = "vertical"): string {
  const root = copyFixture(t, fixture);
  writeFile(root, ".cage/config.json", JSON.stringify(config));
  git(root, "init", "--quiet", "--initial-branch=main");
  commit(root, "start");
  return root;
}

function git(root: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

const commit = (root: string, message: string) => {
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "--allow-empty", "-m", message);
};

/** A temporary directory of the test's own: the gate's records go there and nowhere else. */
function temporary(t: TestContext): string {
  return scratchDirectory(t, "gate-tmp");
}

interface Run { code: number | null; stdout: string; stderr: string }

/** The CLI in its own process, as a hook runs it, with the test's temporary directory and nothing of the gate's internal variables but `env`. */
function gate(root: string, tmp: string, input: object | string | undefined, env: Record<string, string> = {}, ...args: string[]): Run {
  const environment: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, ...env };
  for (const name of ["CAGE_PROFILE", "CAGE_GATE_WORKER", "CAGE_GATE_SYNC_WORKER", "CAGE_GATE_WAIT_MS", "CAGE_GATE_WORKER_DELAY_MS"]) if (!(name in env)) delete environment[name];
  const result = spawnSync(process.execPath, [CLI, "gate", "--root", root, ...args], { input: typeof input === "object" ? JSON.stringify(input) : (input ?? ""), env: environment, encoding: "utf8" });
  if (result.error) throw result.error;
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The SessionStart hook; the baseline is computed before it returns unless `env` says otherwise. */
const start = (root: string, tmp: string, session: string, env: Record<string, string> = { CAGE_GATE_SYNC_WORKER: "1" }, ...args: string[]) =>
  gate(root, tmp, { session_id: session, hook_event_name: "SessionStart", source: "startup", cwd: root }, env, ...args);

const stop = (root: string, tmp: string, session: string, env: Record<string, string> = {}, active = false, ...args: string[]) =>
  gate(root, tmp, { session_id: session, hook_event_name: "Stop", stop_hook_active: active }, env, ...args);

/** The gate's files in the temporary directory. */
const files = (tmp: string, prefix = "cage-") => fs.readdirSync(tmp).filter((name) => name.startsWith(prefix)).sort();
const recordOf = (tmp: string) => {
  const [name] = files(tmp, "cage-session-").filter((file) => /^cage-session-[0-9a-f]+-[0-9a-f]+\.json$/.test(file));
  assert.ok(name, "a session record");
  return path.join(tmp, name);
};

/** Whether the run whose profile is in `file` ran the check: the implementation phase is a span of every full check. */
function ranCheck(file: string): boolean {
  const names: string[] = [];
  const walk = (span: { name: string; children: unknown[] }) => {
    names.push(span.name);
    for (const child of span.children) walk(child as { name: string; children: unknown[] });
  };
  walk(JSON.parse(fs.readFileSync(file, "utf8")).spans);
  return names.includes("implementation-phase");
}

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
    // A commit moves HEAD: the state changed, the check runs, and the same errors still do not block.
    git(required, "commit", "--quiet", "--allow-empty", "-m", "nothing");
    const moved = stop(required, tmp, "s-required", { CAGE_PROFILE: profile });
    assert.equal(moved.code, 0);
    assert.equal(ranCheck(profile), true);
    assert.equal(moved.stderr, "cage gate: 3 errors (3 E_REVIEW_MISSING) that were there when the session started do not block; `cage check` lists them.\n");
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
    assert.deepEqual(moved, { code: 0, stdout: "", stderr: "cage gate: 1 error (1 E_TEST_MISSING) that was there when the session started does not block; `cage check` lists them.\n" });

    // A new error blocks, reported as today; the old one is a count line after the report.
    unlinkLimit(root);
    const blocked = stop(root, tmp, "s1");
    assert.equal(blocked.code, 2);
    assert.match(blocked.stderr, /^cage gate: blocked — 1 other error\n/);
    assert.match(blocked.stderr, /^E_TEST_MISSING: Send\.limit \(/m);
    assert.doesNotMatch(blocked.stderr, /Send\.sender-error/);
    assert.ok(blocked.stderr.endsWith("cage gate: 1 error (1 E_TEST_MISSING) that was there when the session started does not block; `cage check` lists them.\n"));

    // Fixing both: the new one is gone without a word, the old one is counted as gone.
    git(root, "checkout", "--quiet", "--", ".");
    editFile(root, SEND_TEST, (text) => text.replace("/** unlinked */", "/** @covers sender-error */"));
    assert.deepEqual(stop(root, tmp, "s1"), { code: 0, stdout: "", stderr: "cage gate: 1 error that was there when the session started is gone.\n" });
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
    const material = (fingerprint: string) => (contract: string) => (contract === "Send" ? fingerprint : undefined);
    // The same material is the same review diagnostic whatever its message says; other material is another one.
    assert.equal(diagnosticIdentity(stale, material("f1")), diagnosticIdentity({ ...stale, message: "Send\n- other parts" }, material("f1")));
    assert.notEqual(diagnosticIdentity(stale, material("f1")), diagnosticIdentity(stale, material("f2")));
    const weak: Diagnostic = { ...stale, code: "E_REVIEW_WEAK", review: { finding: { assessment: "weak", reason: "r" } } };
    assert.notEqual(diagnosticIdentity(weak, material("f1")), diagnosticIdentity({ ...weak, review: { finding: { assessment: "unrelated", reason: "r" } } }, material("f1")));
    assert.equal(diagnosticIdentity(weak, material("f1")), diagnosticIdentity({ ...weak, review: { finding: { assessment: "weak", reason: "other words" } } }, material("f1")));
    // A record of a deleted contract has no contract: its message decides.
    const orphan: Diagnostic = { code: "E_REVIEW_STALE", severity: "error", message: "Gone (src/m) is not in the designs", file: ".cage/review.json" };
    assert.equal(diagnosticIdentity(orphan, material("f1")), JSON.stringify(["E_REVIEW_STALE", ".cage/review.json", null, null, null, "Gone src/m is not in the designs"]));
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
  test("a session-start record is written once, prints nothing, and is never made or replaced by a Stop", (t) => {
    const tmp = temporary(t);
    const root = repository(t);
    // A Stop with a session id and no record is strict, says why, and makes no record.
    unlinkSenderError(root);
    const strict = stop(root, tmp, "s1");
    assert.equal(strict.code, 2);
    assert.ok(strict.stderr.endsWith("cage gate: every error blocks: there is no session-start record for this session; the SessionStart hook that `cage init --agent claude` adds keeps one, and then only errors the session brings in block.\n"));
    assert.match(strict.stderr, /^cage gate: blocked — 1 other error\n/);
    assert.deepEqual(files(tmp, "cage-session-"), []);
    // Without hook input the gate is the strict one and says nothing more.
    const plain = gate(root, tmp, undefined);
    assert.equal(plain.code, 2);
    assert.doesNotMatch(plain.stderr, /every error blocks/);

    // The record is made at the start, in the state with the error, and is the current user's alone.
    assert.deepEqual(start(root, tmp, "s1"), { code: 0, stdout: "", stderr: "" });
    const record = recordOf(tmp);
    assert.equal(fs.statSync(record).mode & 0o777, 0o600);
    const written = fs.readFileSync(record, "utf8");
    // A second start in the same session after an edit (a resume, a compaction, /clear) keeps it: the edit is not laundered.
    unlinkLimit(root);
    assert.deepEqual(start(root, tmp, "s1", { CAGE_GATE_SYNC_WORKER: "1" }), { code: 0, stdout: "", stderr: "" });
    assert.equal(fs.readFileSync(record, "utf8"), written);
    const blocked = stop(root, tmp, "s1");
    assert.equal(blocked.code, 2);
    assert.match(blocked.stderr, /^E_TEST_MISSING: Send\.limit/m);
    assert.doesNotMatch(blocked.stderr, /^E_TEST_MISSING: Send\.sender-error/m);
    // Stops do not touch the record either.
    assert.equal(fs.readFileSync(record, "utf8"), written);
    // A new session gets its own record whatever its source says.
    assert.equal(gate(root, tmp, { session_id: "s2", hook_event_name: "SessionStart", source: "resume" }, { CAGE_GATE_SYNC_WORKER: "1" }).code, 0);
    assert.equal(files(tmp, "cage-session-").filter((name) => /^cage-session-[0-9a-f]+-[0-9a-f]+\.json$/.test(name)).length, 2);
    assert.equal(stop(root, tmp, "s2").code, 0);

    // A broken project, a broken configuration or a root that is not there: the start still prints nothing and ends with 0.
    writeFile(root, ".cage/config.json", "{ nope");
    assert.deepEqual(start(root, tmp, "s3"), { code: 0, stdout: "", stderr: "" });
    assert.equal(start(path.join(root, "not-there"), tmp, "s3").code, 0);
    assert.equal(start(path.join(root, "not-there"), tmp, "s3").stdout, "");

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
    const reason = (run: Run) => /cage gate: every error blocks: (.*)\.\n$/.exec(run.stderr)?.[1];
    assert.equal(start(root, tmp, "s1").code, 0);
    const record = recordOf(tmp);
    const original = JSON.parse(fs.readFileSync(record, "utf8")) as Record<string, string | null>;
    const write = (text: string, mode = 0o600) => {
      fs.rmSync(record);
      fs.writeFileSync(record, text, { mode });
    };
    // The same record, mismatched: the strict gate blocks on the missing reviews of the start.
    const forge = (fields: Record<string, string | null>) => {
      const forged = { ...original, ...fields };
      write(JSON.stringify({ ...forged, key: stateKey(forged.snapshot as string, forged as { version: string; config: string; base: string | null }) }));
      return stop(root, tmp, "s1");
    };
    assert.equal(reason(forge({ version: "0.0.1" })), `the session started with cage 0.0.1, and this is ${JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8")).version}`);
    assert.equal(reason(forge({ config: "0".repeat(64) })), "the configuration is not the one the session started with");
    assert.equal(reason(forge({ base: "1".repeat(40) })), "--base is not the commit the session started with");
    // A record whose key does not follow from its state is not cage's.
    write(JSON.stringify({ ...original, snapshot: "2".repeat(64) }));
    assert.equal(reason(stop(root, tmp, "s1")), "the session-start record cannot be used: its key does not match its state");
    write("{ corrupt");
    assert.match(reason(stop(root, tmp, "s1")) ?? "", /^the session-start record cannot be used: it is not JSON/);
    write(JSON.stringify({ kind: "cage-gate-session", errors: [] }));
    assert.equal(reason(stop(root, tmp, "s1")), "the session-start record cannot be used: it is not a record cage wrote");
    write(JSON.stringify(original), 0o644);
    assert.equal(reason(stop(root, tmp, "s1")), "the session-start record cannot be used: others may write or read it");
    write(JSON.stringify(original));
    assert.equal(stop(root, tmp, "s1").code, 0);
    // A forged baseline of another shape is not one either.
    const baseline = record.replace(/\.json$/, ".baseline.json");
    fs.rmSync(baseline);
    fs.writeFileSync(baseline, JSON.stringify({ kind: "cage-gate-baseline", format: 1, status: "complete", errors: ["anything"] }), { mode: 0o600 });
    assert.equal(reason(stop(root, tmp, "s1")), "the baseline cannot be used: it is not one cage wrote for this record");

    // The configuration changed during the session.
    const configured = repository(t, { version: 1, review: "require" });
    assert.equal(start(configured, tmp, "s2").code, 0);
    writeFile(configured, ".cage/config.json", JSON.stringify({ version: 1, review: "require", maxDiagnostics: 10 }));
    assert.equal(reason(stop(configured, tmp, "s2")), "the configuration is not the one the session started with");
    // --base at the stop that was not given at the start.
    const based = repository(t, { version: 1, review: "require" });
    assert.equal(start(based, tmp, "s3").code, 0);
    assert.equal(reason(stop(based, tmp, "s3", {}, false, "--base", "HEAD")), "--base is not the commit the session started with");

    // No Git repository: no record, and the gate says why it is strict.
    const outside = scratchDirectory(t, "no-git");
    fs.cpSync(path.join(import.meta.dirname, "fixtures", "vertical"), outside, { recursive: true });
    writeFile(outside, ".cage/config.json", JSON.stringify({ version: 1, review: "require" }));
    const ceiling = { GIT_CEILING_DIRECTORIES: path.dirname(outside) };
    const before = files(tmp);
    assert.deepEqual(start(outside, tmp, "s4", { ...ceiling, CAGE_GATE_SYNC_WORKER: "1" }), { code: 0, stdout: "", stderr: "" });
    assert.deepEqual(files(tmp), before);
    assert.equal(reason(stop(outside, tmp, "s4", ceiling)), "the project is not in a Git repository, which the gate needs to tell what a session changed");
  });

  /** @tests Cli
   * @covers gate-session-record */
  test("a baseline computed while the project changed, or not ready in time, makes the gate strict", (t) => {
    const tmp = temporary(t);
    const reason = (run: Run) => /cage gate: every error blocks: (.*)\.\n$/.exec(run.stderr)?.[1];
    const waitFor = (file: string) => {
      const deadline = Date.now() + 60_000;
      while (!fs.existsSync(file)) {
        assert.ok(Date.now() < deadline, `${file} did not appear`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    };

    // The real detached worker: the start returns at once, the Stop waits for its baseline and leans on it.
    const root = repository(t, { version: 1, review: "require" });
    const started = Date.now();
    assert.deepEqual(start(root, tmp, "s1", {}), { code: 0, stdout: "", stderr: "" });
    const record = recordOf(tmp);
    waitFor(record.replace(/\.json$/, ".baseline.json"));
    assert.ok(Date.now() - started < 60_000);
    assert.match(stop(root, tmp, "s1").stderr, /^cage gate: nothing changed since the session started; 3 errors/);

    // The project changes while the worker computes: the baseline is tainted and the gate strict.
    const changing = repository(t, { version: 1, review: "require" });
    assert.equal(start(changing, tmp, "s2", { CAGE_GATE_WORKER_DELAY_MS: "1500" }).code, 0);
    unlinkSenderError(changing);
    const blocked = stop(changing, tmp, "s2");
    assert.equal(reason(blocked), "the project changed while the baseline of the session start was computed");
    assert.match(blocked.stderr, /^E_REVIEW_MISSING/m);

    // A worker that is not done within the bound: strict, and the worker is let finish before the test cleans up.
    const slow = repository(t, { version: 1, review: "require" });
    assert.equal(start(slow, tmp, "s3", { CAGE_GATE_WORKER_DELAY_MS: "4000" }).code, 0);
    assert.equal(reason(stop(slow, tmp, "s3", { CAGE_GATE_WAIT_MS: "200" })), "the baseline of the session start was not ready within 0.2 s");
    const slowRecord = files(tmp, "cage-session-").filter((name) => /^cage-session-[0-9a-f]+-[0-9a-f]+\.json$/.test(name)).map((name) => path.join(tmp, name)).find((file) => JSON.parse(fs.readFileSync(file, "utf8")).session === "s3");
    assert.ok(slowRecord);
    waitFor(slowRecord.replace(/\.json$/, ".baseline.json"));
    // Once it is there, the same session leans on it.
    assert.equal(stop(slow, tmp, "s3").code, 0);

    // A design error at the start hides the rest of the check: the record is usable only while nothing changed.
    const masked = repository(t, { version: 1, review: "require" });
    editFile(masked, "src/modules/mail/mail.cage.mdx", (text) => `${text}\n\`\`\`ts design\n\`\`\`\n`);
    commit(masked, "an empty design block");
    assert.equal(start(masked, tmp, "s4").code, 0);
    assert.match(stop(masked, tmp, "s4").stderr, /^cage gate: nothing changed since the session started; 1 error \(1 E_DESIGN_BLOCK_EMPTY\)/);
    unlinkSenderError(masked);
    assert.equal(reason(stop(masked, tmp, "s4")), "a design error at the session start hid the rest of its check, and the project changed since");
  });

  /** @tests Cli
   * @covers gate-session-record */
  test("a session starting at a known state takes its baseline from the cache without a check", (t) => {
    const tmp = temporary(t);
    const root = repository(t, { version: 1, review: "require" });
    const profile = path.join(tmp, "profile.json");
    assert.equal(start(root, tmp, "s1", { CAGE_GATE_SYNC_WORKER: "1", CAGE_PROFILE: profile }).code, 0);
    assert.equal(ranCheck(profile), true);
    assert.equal(files(tmp, "cage-state-").length, 1);
    // The next session starts where the last one stopped: no worker, no check.
    assert.equal(start(root, tmp, "s2", { CAGE_GATE_SYNC_WORKER: "1", CAGE_PROFILE: profile }).code, 0);
    assert.equal(ranCheck(profile), false);
    assert.match(stop(root, tmp, "s2").stderr, /^cage gate: nothing changed since the session started; 3 errors/);
    // A Stop that ran the check on a state that held still caches that state too.
    unlinkSenderError(root);
    assert.equal(stop(root, tmp, "s2").code, 2);
    assert.equal(files(tmp, "cage-state-").length, 2);
    assert.equal(start(root, tmp, "s3", { CAGE_GATE_SYNC_WORKER: "1", CAGE_PROFILE: profile }).code, 0);
    assert.equal(ranCheck(profile), false);
    // A state never seen needs the check.
    unlinkLimit(root);
    assert.equal(start(root, tmp, "s4", { CAGE_GATE_SYNC_WORKER: "1", CAGE_PROFILE: profile }).code, 0);
    assert.equal(ranCheck(profile), true);
    // Old states are swept by the next run.
    const old = path.join(tmp, "cage-state-000000000000-00000000000000000000000000000000.json");
    fs.writeFileSync(old, "{}", { mode: 0o600 });
    const week = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(old, week, week);
    assert.equal(start(root, tmp, "s5", { CAGE_GATE_SYNC_WORKER: "1" }).code, 0);
    assert.equal(fs.existsSync(old), false);
  });
});
