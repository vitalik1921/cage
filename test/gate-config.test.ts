import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { cli, editFile, writeFile } from "./helpers.ts";
import { commit, reason, recordReviews, repository, start, stop, temporary, type Run } from "./gate-helpers.ts";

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
    // The control: the configuration as it started, the stale review blocks.
    const control = stop(root, tmp, "s1");
    assert.equal(control.code, 2);
    assert.match(control.stderr, /^E_REVIEW_STALE: Quota /m);
    assert.equal(reason(control), undefined);

    configure(root, loosened);
    assert.equal(cli(root, "check").code, 0, "under the loosened configuration nothing is wrong");
    const run = stop(root, tmp, "s1");
    assert.equal(run.code, 2);
    assert.match(run.stderr, /^cage gate: blocked — 1 outdated review\n/);
    assert.match(run.stderr, /^E_REVIEW_STALE: Quota /m);
    assert.ok(run.stderr.includes(CHANGED("1 error (1 E_REVIEW_STALE)", 1)), run.stderr);
    assert.equal(reason(run), STRICT);
    // Blocked again and again, then let go with the report, as any block.
    // The control was the first block, this the second.
    assert.equal(stop(root, tmp, "s1", {}, true).code, 2);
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
    assert.deepEqual(restored, control);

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
    writeFile(root, "src/mail/mail.cage.mdx", "# Mail\n\n```ts design\n/**\n * @contract\n * @description Sends mail.\n */\nexport interface Mailer {\n  send(to: string): Promise<void>;\n}\n```\n");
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
});
