import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { configFrom } from "../src/config.ts";
import { configDigest, recordFile, startSession } from "../src/gate-session.ts";
import { cli, editFile, writeFile } from "./helpers.ts";
import { commit, holdWorker, lookedForRecord, reason, recordReviews, repository, start, stop, temporary, type Run } from "./gate-helpers.ts";

// A configuration changed during a session never lets a Stop pass what the configuration the session started with would
// block: the Stop checks under both and blocks when either does.

const PROSE = ["Each account has a limited number of sends.", "Each account has a limited number of sends a day."];
const EXPORT = "export class Extra {\n  run(): number {\n    return 1;\n  }\n}\n";
/** The line that says the start's configuration blocks too, for `count` errors written as `counted`. */
const CHANGED = (counted: string, count: number) =>
  `cage gate: the configuration changed during the session, and under the one it started with ${counted} block${count === 1 ? "s" : ""} as well, listed above; a configuration changed on purpose takes effect in a new session or after /clear.\n`;
const STRICT = "the configuration is not the one the session started with";
const SILENT: Run = { code: 0, stdout: "", stderr: "" };

/** quota-gherkin under `config`, every contract reviewed and committed. */
function reviewed(t: TestContext, config: object): string {
  const root = repository(t, config, "quota-gherkin");
  recordReviews(root);
  commit(root, "reviewed");
  return root;
}
/** How many checks a profiled run ran: the implementation phase is a span of every full check. */
function checksRun(profile: string): number {
  let calls = 0;
  const walk = (span: { name: string; calls: number; children: unknown[] }) => {
    if (span.name === "implementation-phase") calls += span.calls;
    else for (const child of span.children) walk(child as typeof span);
  };
  walk((JSON.parse(fs.readFileSync(profile, "utf8")) as { spans: { name: string; calls: number; children: unknown[] } }).spans);
  return calls;
}
const NEW_DESIGN = "# Mail\n\n```ts design\n/**\n * @contract\n * @description Sends mail.\n */\nexport interface Mailer {\n  send(to: string): Promise<void>;\n}\n```\n";
const configure = (root: string, config: object) => writeFile(root, ".cage/config.json", JSON.stringify(config));
const stale = (root: string) => editFile(root, "src/quota.cage.mdx", (text) => text.replace(PROSE[0], PROSE[1]));

describe("gate: the configuration of the session's start", () => {
  /** @tests Cli
   * @covers gate-config-minimum */
  test("review turned off during the session: the start's configuration still blocks on the review the session made stale", (t) => {
    const tmp = temporary(t);
    // The probe of the review of the previous step: a group of hooks.gate excluded, the review required.
    const config = { version: 1, review: "require", hooks: { gate: { exclude: ["examples"] } } };
    const loosened = { ...config, review: "off" };
    const root = reviewed(t, config);
    assert.equal(start(root, tmp, "s1").code, 0);
    stale(root);
    // No Stop before the loosening: no state of the stale project is stored, so the start's configuration is checked.
    configure(root, loosened);
    assert.equal(cli(root, "check").code, 0, "under the loosened configuration nothing is wrong");
    const profile = path.join(tmp, "profile.json");
    const run = stop(root, tmp, "s1", { CAGE_PROFILE: profile });
    assert.equal(checksRun(profile), 2, "a check under each configuration");
    assert.equal(run.code, 2);
    assert.match(run.stderr, /^cage gate: blocked — 1 outdated review\n/);
    assert.match(run.stderr, /^E_REVIEW_STALE: Quota /m);
    assert.ok(run.stderr.includes(CHANGED("1 error (1 E_REVIEW_STALE)", 1)), run.stderr);
    assert.equal(reason(run), STRICT);
    // Blocked again and again, then let go with the report, as any block.
    for (let block = 0; block < 2; block++) assert.equal(stop(root, tmp, "s1", {}, true).code, 2);
    const released = stop(root, tmp, "s1", {}, true);
    assert.equal(released.code, 0);
    assert.match(released.stderr, /^cage gate: `cage check` still fails after 3 attempts/);
    assert.ok(released.stderr.includes(CHANGED("1 error (1 E_REVIEW_STALE)", 1)));

    // Restored to the start's bytes: the record is usable again, and the gate is the lenient one of before.
    configure(root, config);
    const restored = stop(root, tmp, "s1");
    assert.equal(restored.code, 2);
    assert.match(restored.stderr, /^E_REVIEW_STALE: Quota /m);
    assert.doesNotMatch(restored.stderr, /configuration changed during the session/);
    assert.equal(reason(restored), undefined);
    // The same as a session whose configuration never changed.
    const control = reviewed(t, config);
    assert.equal(start(control, tmp, "control").code, 0);
    stale(control);
    assert.deepEqual(restored, stop(control, tmp, "control"));

    // A person who loosened it on purpose starts anew: /clear records the loosened configuration, and the Stop passes.
    configure(root, loosened);
    assert.equal(start(root, tmp, "s2", undefined, "clear").code, 0);
    assert.deepEqual(stop(root, tmp, "s2"), SILENT);
  });

  /** @tests Cli
   * @covers gate-config-minimum */
  test("coverage turned off during the session: the undesigned export the session added blocks", (t) => {
    const tmp = temporary(t);
    const config = { version: 1, review: "require", coverage: "require" };
    const root = reviewed(t, config);
    assert.equal(start(root, tmp, "s1").code, 0);
    writeFile(root, "src/extra.ts", EXPORT);
    configure(root, { ...config, coverage: "off" });
    const run = stop(root, tmp, "s1");
    assert.equal(run.code, 2);
    assert.match(run.stderr, /^cage gate: blocked — 1 other error\n/);
    assert.match(run.stderr, /^E_NOT_DESIGNED: class Extra in src /m);
    assert.ok(run.stderr.includes(CHANGED("1 error (1 E_NOT_DESIGNED)", 1)), run.stderr);
    assert.equal(reason(run), STRICT);
  });

  /** @tests Cli
   * @covers gate-config-minimum */
  test("the designs pattern narrowed during the session so that a broken design falls outside it: the design still blocks", (t) => {
    const tmp = temporary(t);
    const config = { version: 1, review: "off" };
    const root = reviewed(t, config);
    assert.equal(start(root, tmp, "s1").code, 0);
    // A design the session adds whose contract nothing implements.
    writeFile(root, "src/mail/mail.cage.mdx", NEW_DESIGN);
    const broken = stop(root, tmp, "s1");
    assert.equal(broken.code, 2);
    assert.match(broken.stderr, /^E_IMPLEMENTATION_MISSING: Mailer /m);
    configure(root, { ...config, designs: ["src/quota.cage.mdx"] });
    assert.equal(cli(root, "check").code, 0, "the narrowed pattern no longer finds the design");
    const run = stop(root, tmp, "s1");
    assert.equal(run.code, 2);
    assert.match(run.stderr, /^E_IMPLEMENTATION_MISSING: Mailer /m);
    assert.ok(run.stderr.includes(CHANGED("1 error (1 E_IMPLEMENTATION_MISSING)", 1)), run.stderr);
    assert.equal(reason(run), STRICT);
  });

  /** @tests Cli
   * @covers gate-config-minimum */
  test("a configuration tightened during the session blocks on what the current one reports, as before, without the line", (t) => {
    const tmp = temporary(t);
    const root = reviewed(t, { version: 1, review: "warn" });
    assert.equal(start(root, tmp, "s1").code, 0);
    stale(root);
    assert.deepEqual(stop(root, tmp, "s1"), SILENT, "under warn the stale review does not block");
    configure(root, { version: 1, review: "require" });
    const run = stop(root, tmp, "s1");
    assert.equal(run.code, 2);
    assert.match(run.stderr, /^E_REVIEW_STALE: Quota /m);
    assert.doesNotMatch(run.stderr, /configuration changed during the session/);
    assert.equal(reason(run), STRICT);
    // The same feedback as a session whose record is no use for another reason: the strict gate of before.
    const other = reviewed(t, { version: 1, review: "warn" });
    assert.equal(start(other, tmp, "s2").code, 0);
    stale(other);
    configure(other, { version: 1, review: "require" });
    assert.deepEqual(stop(other, tmp, "s2"), run);
  });

  /** @tests Cli
   * @covers gate-config-minimum */
  test("under the start's configuration the start's exclusions apply, not the current ones", (t) => {
    const tmp = temporary(t);
    // Review left out of the gate at the start and turned off now: neither configuration checks reviews at the gate.
    const excluding = reviewed(t, { version: 1, review: "require", hooks: { gate: { exclude: ["review"] } } });
    assert.equal(start(excluding, tmp, "s1").code, 0);
    stale(excluding);
    configure(excluding, { version: 1, review: "off" });
    assert.deepEqual(stop(excluding, tmp, "s1"), SILENT);

    // Coverage run at the start, turned off and excluded now: under the start's configuration it runs and blocks.
    const config = { version: 1, review: "require", coverage: "require" };
    const covering = reviewed(t, config);
    assert.equal(start(covering, tmp, "s2").code, 0);
    writeFile(covering, "src/extra.ts", EXPORT);
    configure(covering, { ...config, coverage: "off", hooks: { gate: { exclude: ["coverage"] } } });
    const run = stop(covering, tmp, "s2");
    assert.equal(run.code, 2);
    assert.match(run.stderr, /^E_NOT_DESIGNED: class Extra in src /m);
    assert.ok(run.stderr.includes(CHANGED("1 error (1 E_NOT_DESIGNED)", 1)), run.stderr);
  });

  /** @tests Cli
   * @covers gate-config-minimum */
  test("an error both configurations report is shown once, and the start's errors of its own start do not block", (t) => {
    const tmp = temporary(t);
    const config = { version: 1, review: "require", coverage: "require" };
    const root = reviewed(t, config);
    // An undesigned export there at the start: not the session's.
    writeFile(root, "src/extra.ts", EXPORT);
    commit(root, "an export");
    assert.equal(start(root, tmp, "s1").code, 0);
    // The session removes a test link (an error both report) and turns coverage off.
    editFile(root, "src/quota.test.ts", (text) => text.replace("/** @covers empty */", ""));
    configure(root, { ...config, coverage: "off" });
    const run = stop(root, tmp, "s1");
    assert.equal(run.code, 2);
    assert.equal(run.stderr.match(/^E_TEST_MISSING: Quota\.empty /gm)?.length, 1);
    assert.doesNotMatch(run.stderr, /E_NOT_DESIGNED/);
    assert.doesNotMatch(run.stderr, /configuration changed during the session/);
    assert.equal(reason(run), STRICT);
  });

  /** @tests Cli
   * @covers gate-config-minimum */
  test("an unchanged configuration runs one check; a changed one two", (t) => {
    const tmp = temporary(t);
    const config = { version: 1, review: "require" };
    const root = reviewed(t, config);
    const profile = path.join(tmp, "profile.json");
    assert.equal(start(root, tmp, "s1").code, 0);
    stale(root);
    assert.equal(stop(root, tmp, "s1", { CAGE_PROFILE: profile }).code, 2);
    assert.equal(checksRun(profile), 1);
    assert.equal(lookedForRecord(profile).calls, 1, "the record is looked at by one run");
    configure(root, { ...config, maxDiagnostics: 10 });
    assert.equal(stop(root, tmp, "s1", { CAGE_PROFILE: profile }).code, 2);
    assert.equal(lookedForRecord(profile).calls, 2, "and by two once the configuration changed");
  });

  /** @tests Cli
   * @covers gate-config-minimum */
  test("a session start whose configuration as read does not give its digest writes no record", (t) => {
    const tmp = temporary(t);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    t.after(() => {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    });
    const root = repository(t, { version: 1 }, "quota-gherkin");
    const configuration = { path: null, read: { text: JSON.stringify({ version: 1 }) }, file: ".cage/config.json" };
    const digest = configDigest(null, configFrom(configuration.read, configuration.file));
    const other = { ...configuration, read: { text: JSON.stringify({ version: 1, review: "off" }) } };
    assert.deepEqual(startSession({ root, version: "test", config: digest, base: null, configuration: other }, "s1", "startup", () => undefined), { problem: "the configuration as read is not the one the run uses" });
    assert.equal(fs.existsSync(recordFile("s1", root)), false);
    assert.deepEqual(startSession({ root, version: "test", config: digest, base: null }, "s1", "startup", () => undefined), { problem: "the configuration as read is not the one the run uses" });
    assert.equal(fs.existsSync(recordFile("s1", root)), false);
    // The control: the configuration that gives the digest is recorded.
    assert.equal(startSession({ root, version: "test", config: digest, base: null, configuration }, "s1", "startup", () => undefined), "no-worker");
    assert.equal(fs.existsSync(recordFile("s1", root)), true);
  });

  /** @tests Cli
   * @covers gate-config-minimum */
  test("designs narrowed to nothing: the start's errors block without a line of no design, and a pass says the start's configuration was checked", (t) => {
    const tmp = temporary(t);
    // The change workflow is off: this test is about the configuration, not about an analysis of the new design.
    const config = { version: 1, review: "off", change: { design: "off" } };
    const nothing = { ...config, designs: ["nowhere/**/*.cage.mdx"] };
    const root = reviewed(t, config);
    assert.equal(start(root, tmp, "s1").code, 0);
    configure(root, nothing);
    // Nothing new under the start's configuration: the Stop passes, and does not say there was nothing to check.
    assert.deepEqual(stop(root, tmp, "s1"), {
      code: 0,
      stdout: "",
      stderr: "cage gate: the configuration changed during the session and finds no *.cage.mdx design; under the one it started with, which finds designs, nothing the session brought in blocks; a configuration changed on purpose takes effect in a new session or after /clear.\n",
    });
    // A design the session adds that nothing implements: the start's error blocks, and the current run's lack of designs is no error of the report.
    writeFile(root, "src/mail/mail.cage.mdx", NEW_DESIGN);
    const run = stop(root, tmp, "s1");
    assert.equal(run.code, 2);
    assert.match(run.stderr, /^cage gate: blocked — 1 other error\n\nE_IMPLEMENTATION_MISSING: Mailer /);
    assert.doesNotMatch(run.stderr, /E_NO_DESIGNS|no \*\.cage\.mdx design yet/);
    assert.ok(run.stderr.endsWith(`${CHANGED("1 error (1 E_IMPLEMENTATION_MISSING)", 1)}cage gate: every error blocks: ${STRICT}.\n`), run.stderr);
  });

  /** @tests Cli
   * @covers gate-config-minimum */
  test("the line says why the start's run blocks every error, and what it left out that the current run did not", (t) => {
    const tmp = temporary(t);
    const config = { version: 1, review: "require", hooks: { gate: { exclude: ["examples"] } } };
    const root = reviewed(t, config);
    assert.equal(start(root, tmp, "s1").code, 0);
    // The start's baseline is not ready: its worker computes it still, past the Stop's wait.
    const held = holdWorker(tmp, "s1");
    stale(root);
    configure(root, { version: 1, review: "off" });
    const run = stop(root, tmp, "s1", { CAGE_GATE_WAIT_MS: "1000" });
    assert.equal(run.code, 2);
    assert.match(run.stderr, /^E_REVIEW_STALE: Quota /m);
    assert.ok(run.stderr.endsWith("cage gate: the configuration changed during the session, and under the one it started with 1 error (1 E_REVIEW_STALE) blocks as well, listed above; every error blocks under it: the baseline of the session start was not ready in time; not run under it (excluded by hooks.gate): examples; a configuration changed on purpose takes effect in a new session or after /clear.\n"
      + `cage gate: every error blocks: ${STRICT}.\n`), run.stderr);
    held.restore();
  });

  /** @tests Cli
   * @covers gate-config-minimum */
  test("an error only the start's configuration reports is listed beside one of the same code the current run reports", (t) => {
    const tmp = temporary(t);
    const config = { version: 1, review: "off", change: { design: "off" } };
    const root = reviewed(t, config);
    assert.equal(start(root, tmp, "s1").code, 0);
    // Two designs the session adds, each a contract nothing implements; the narrowed pattern keeps only the first.
    writeFile(root, "src/other.cage.mdx", NEW_DESIGN.replace("# Mail", "# Other").replace("Mailer", "Other"));
    writeFile(root, "src/mail/mail.cage.mdx", NEW_DESIGN);
    configure(root, { ...config, designs: ["src/*.cage.mdx"] });
    const run = stop(root, tmp, "s1");
    assert.equal(run.code, 2);
    assert.match(run.stderr, /^cage gate: blocked — 2 other errors\n/);
    assert.match(run.stderr, /^E_IMPLEMENTATION_MISSING: Other /m);
    assert.match(run.stderr, /^E_IMPLEMENTATION_MISSING: Mailer /m);
    assert.ok(run.stderr.endsWith(`${CHANGED("1 error (1 E_IMPLEMENTATION_MISSING)", 1)}cage gate: every error blocks: ${STRICT}.\n`), run.stderr);
  });
});
