import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { CheckReport } from "../src/check.ts";
import { CHECK_GROUPS, defaultConfig, loadConfig, type CheckGroup } from "../src/config.ts";
import { cli, editFile, readFile, writeFile } from "./helpers.ts";
import { commit, gate, git, reason, recordOf, repository, start, stop, temporary } from "./gate-helpers.ts";

// Per-hook exclusions: `check --staged` reads `hooks.preCommit`, `gate` reads `hooks.gate`, nothing else reads `hooks`.

const CLI = path.join(import.meta.dirname, "..", "src", "cli.ts");
const LINT = { severity: { W_MODULE_SIZE: "error" }, limits: { contractsPerModule: 0, membersPerContract: 7, rulesPerContract: 7 }, historyPatterns: [] };
/** Every group blocks here: coverage, reviews and examples required, the lint finding raised to an error. */
const BASE = { version: 1, review: "require", coverage: "require", examples: "require", lint: LINT };
/** What a group's own setting is when it is turned off. */
const OFF: Record<CheckGroup, "off" | false> = { coverage: "off", review: "off", examples: "off", lint: false };
/** The codes each group reports in `project`: what leaving it out must take away. */
const CODES: Record<CheckGroup, string> = { coverage: "E_NOT_DESIGNED", review: "E_REVIEW_MISSING", examples: "E_EXAMPLE_UNLINKED", lint: "W_MODULE_SIZE" };
const LINE = (by: string, groups: readonly string[]) => `Not run (excluded by ${by}): ${groups.join(", ")}; cage check runs ${groups.length === 1 ? "it" : "them"}.\n`;
const GATE_LINE = (groups: readonly string[]) => `cage gate: not run (excluded by hooks.gate): ${groups.join(", ")}; \`cage check\` runs ${groups.length === 1 ? "it" : "them"}.\n`;

/**
 * quota-gherkin, committed in a Git repository of its own with `config`, and a finding of every group: an undesigned
 * export (coverage), no recorded review (review), an Example whose test has another title (examples), a module over its
 * lint limit (lint).
 */
function project(t: TestContext, config: object): string {
  const root = repository(t, config, "quota-gherkin");
  writeFile(root, "src/extra.ts", "export class Extra {\n  run(): number {\n    return 1;\n  }\n}\n");
  editFile(root, "src/quota.test.ts", (text) => text.replace('it("takes exactly one send"', 'it("takes one send"'));
  commit(root, "a finding of every group");
  return root;
}

const json = (root: string, ...args: string[]) => {
  const run = cli(root, ...args, "--format", "json");
  return { code: run.code, report: JSON.parse(run.stdout) as CheckReport };
};
const codes = (report: CheckReport) => report.diagnostics.map(({ code }) => code);
const remove = (text: string, line: string) => {
  assert.equal(text.split(line).length, 2, `once: ${line}`);
  return text.replace(line, "");
};

/** The names of the spans a profiled run went through. */
function spanNames(file: string): string[] {
  const names: string[] = [];
  const walk = (span: { name: string; children: unknown[] }) => {
    names.push(span.name);
    for (const child of span.children) walk(child as typeof span);
  };
  walk((JSON.parse(fs.readFileSync(file, "utf8")) as { spans: { name: string; children: unknown[] } }).spans);
  return names;
}

describe("hooks: per entry point exclusions", () => {
  /** @tests ConfigLoader
   * @covers hooks-config */
  test("a hooks block is read, and each wrong shape, unknown group or repeated group is an E_CONFIG naming it", (t) => {
    const root = repository(t, { version: 1 }, "quota-gherkin");
    const load = (hooks: unknown) => {
      writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, hooks }));
      return loadConfig(root);
    };
    const messages = (hooks: unknown) => {
      const { config, diagnostics } = load(hooks);
      assert.deepEqual(config, defaultConfig, "an invalid file applies nothing");
      return diagnostics.map(({ code, file, message }) => {
        assert.equal(code, "E_CONFIG");
        assert.equal(file, ".cage/config.json");
        return message;
      });
    };
    const hooks = { gate: { exclude: ["review", "coverage"] }, preCommit: { exclude: [] } };
    assert.deepEqual(load(hooks), { config: { ...defaultConfig, hooks }, diagnostics: [] });
    // Excluding a group whose own setting is already off is allowed.
    writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, review: "off", hooks: { gate: { exclude: ["review"] } } }));
    assert.deepEqual(loadConfig(root).diagnostics, []);
    // Without the block the configuration has no `hooks` at all.
    writeFile(root, ".cage/config.json", JSON.stringify({ version: 1 }));
    assert.ok(!("hooks" in loadConfig(root).config));

    assert.deepEqual(messages([]), ['"hooks" must be an object with "gate" and/or "preCommit"']);
    assert.deepEqual(messages("gate"), ['"hooks" must be an object with "gate" and/or "preCommit"']);
    assert.deepEqual(messages({ stop: "gate" }), ['unknown field "hooks.stop"']);
    assert.deepEqual(messages({ gate: ["review"] }), ['"hooks.gate" must be an object with "exclude"']);
    assert.deepEqual(messages({ preCommit: {} }), ['"hooks.preCommit" must be an object with "exclude"']);
    assert.deepEqual(messages({ gate: { exclude: [], only: ["review"] } }), ['unknown field "hooks.gate.only"']);
    assert.deepEqual(messages({ gate: { exclude: "review" } }), ['"hooks.gate.exclude" must be an array of "coverage", "review", "examples" or "lint"']);
    assert.deepEqual(messages({ gate: { exclude: [1] } }), ['"hooks.gate.exclude" must be an array of "coverage", "review", "examples" or "lint"']);
    assert.deepEqual(messages({ preCommit: { exclude: ["tests", "review"] } }), ['"hooks.preCommit.exclude" names an unknown group "tests"; expected "coverage", "review", "examples" or "lint"']);
    assert.deepEqual(messages({ gate: { exclude: ["review", "lint", "review", "review"] } }), ['"hooks.gate.exclude" names "review" more than once']);
    assert.deepEqual(messages({ gate: { exclude: ["designs"] }, preCommit: { exclude: ["lint", "lint"] }, ci: {} }), [
      '"hooks.gate.exclude" names an unknown group "designs"; expected "coverage", "review", "examples" or "lint"',
      '"hooks.preCommit.exclude" names "lint" more than once',
      'unknown field "hooks.ci"',
    ]);
    // On the command line: exit 2, as every configuration error.
    writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, hooks: { gate: { exclude: ["locks"] } } }));
    const run = cli(root, "check");
    assert.equal(run.code, 2);
    assert.match(run.stdout, /^E_CONFIG: "hooks\.gate\.exclude" names an unknown group "locks"; expected "coverage", "review", "examples" or "lint" \(\.cage\/config\.json\)$/m);
  });

  /** @tests Cli
   * @covers hook-exclusion */
  test("each excluded group gives the report of its setting turned off, with one line or key more", (t) => {
    const tmp = temporary(t);
    const full = json(project(t, BASE), "check", "--staged");
    for (const group of CHECK_GROUPS) assert.ok(codes(full.report).includes(CODES[group]), `the full check reports ${CODES[group]}`);
    for (const group of CHECK_GROUPS) {
      const excluded = project(t, { ...BASE, hooks: { preCommit: { exclude: [group] }, gate: { exclude: [group] } } });
      const off = project(t, { ...BASE, [group]: OFF[group] });

      const narrowed = json(excluded, "check", "--staged");
      const oracle = json(off, "check", "--staged");
      assert.deepEqual(narrowed.report.scope.excluded, { by: "hooks.preCommit", groups: [group] });
      assert.ok(!codes(narrowed.report).includes(CODES[group]), `${group} is not run`);
      const { excluded: _, ...scope } = narrowed.report.scope;
      assert.deepEqual({ ...narrowed, report: { ...narrowed.report, scope } }, oracle, `${group}: JSON`);
      const text = cli(excluded, "check", "--staged");
      const plain = cli(off, "check", "--staged");
      assert.deepEqual({ ...text, stdout: remove(text.stdout, LINE("hooks.preCommit", [group])) }, plain, `${group}: text`);
      // The line comes right before the summary.
      assert.match(text.stdout, new RegExp(`${LINE("hooks.preCommit", [group]).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}check: [^\n]*\n$`));

      // The gate: the same, with its own line after the report of what blocks.
      const blocked = gate(excluded, tmp, undefined);
      const oracleGate = gate(off, tmp, undefined);
      assert.equal(blocked.code, 2);
      assert.ok(blocked.stderr.endsWith(GATE_LINE([group])));
      assert.deepEqual({ ...blocked, stderr: remove(blocked.stderr, GATE_LINE([group])) }, oracleGate, `${group}: gate`);
    }
    // A group already off may be excluded: the run is the one with it off, and says what the hook left out.
    const already = project(t, { ...BASE, coverage: "off", hooks: { preCommit: { exclude: ["coverage", "lint"] } } });
    const both = project(t, { ...BASE, coverage: "off", lint: false });
    const text = cli(already, "check", "--staged");
    assert.deepEqual({ ...text, stdout: remove(text.stdout, LINE("hooks.preCommit", ["coverage", "lint"])) }, cli(both, "check", "--staged"));
  });

  /** @tests Cli
   * @covers hook-exclusion */
  test("a passing gate says nothing of what it left out; a released one does", (t) => {
    const tmp = temporary(t);
    const root = project(t, { ...BASE, hooks: { gate: { exclude: [...CHECK_GROUPS] } } });
    assert.deepEqual(gate(root, tmp, undefined), { code: 0, stdout: "", stderr: "" });
    // An error no group holds: a test link removed.
    editFile(root, "src/quota.test.ts", (text) => text.replace("/** @covers empty */", ""));
    const input = { session_id: "released", stop_hook_active: true };
    for (let block = 0; block < 3; block++) assert.equal(gate(root, tmp, input).code, 2);
    const released = gate(root, tmp, input);
    assert.equal(released.code, 0);
    assert.match(released.stderr, /^cage gate: `cage check` still fails after 3 attempts/);
    assert.ok(released.stderr.endsWith(GATE_LINE(CHECK_GROUPS)));
  });

  /** @tests Cli
   * @covers hook-exclusion */
  test("locks hold and the lock base is compared with every group excluded", (t) => {
    const tmp = temporary(t);
    const every = { gate: { exclude: [...CHECK_GROUPS] }, preCommit: { exclude: [...CHECK_GROUPS] } };
    const root = repository(t, { version: 1, hooks: every }, "quota-gherkin");
    editFile(root, "src/quota.cage.mdx", (text) => text.replace(" * @contract\n", " * @contract\n * @final\n"));
    assert.equal(cli(root, "lock").code, 0);
    commit(root, "Quota locked");

    // A change to the locked declaration, staged: refused by check --staged and by the gate.
    editFile(root, "src/quota.cage.mdx", (text) => text.replace("take(accountId: AccountId): Promise<boolean>;", "take(accountId: AccountId, count: number): Promise<boolean>;"));
    git(root, "add", "-A");
    const changed = json(root, "check", "--staged");
    assert.equal(changed.code, 1);
    assert.ok(codes(changed.report).includes("E_LOCK_VIOLATION"));
    assert.deepEqual(changed.report.scope.excluded, { by: "hooks.preCommit", groups: [...CHECK_GROUPS] });
    const stopped = gate(root, tmp, undefined);
    assert.equal(stopped.code, 2);
    assert.match(stopped.stderr, /^E_LOCK_VIOLATION: /m);

    // The lock lifted, its tag and its entry removed: the base still has it.
    git(root, "checkout", "--quiet", "HEAD", "--", ".");
    editFile(root, "src/quota.cage.mdx", (text) => text.replace(" * @final\n", ""));
    const lock = JSON.parse(readFile(root, ".cage/lock.json")) as { locks: { name: string }[] };
    writeFile(root, ".cage/lock.json", JSON.stringify({ ...lock, locks: lock.locks.filter(({ name }) => name !== "Quota") }));
    git(root, "add", "-A");
    const lifted = json(root, "check", "--staged", "--base", "HEAD");
    assert.equal(lifted.code, 1);
    assert.deepEqual(codes(lifted.report), ["E_LOCK_BASE"]);
    const refused = gate(root, tmp, undefined, {}, "--base", "HEAD");
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /^E_LOCK_BASE: /m);
  });

  /** @tests Cli
   * @covers hook-exclusion */
  test("the design phase ignores the exclusions and a lint phase that excludes lint is refused", (t) => {
    const hooked = project(t, { ...BASE, hooks: { preCommit: { exclude: [...CHECK_GROUPS] } } });
    const others = project(t, { ...BASE, hooks: { preCommit: { exclude: ["coverage", "review", "examples"] } } });
    const plain = project(t, BASE);
    for (const args of [["check", "--staged", "--phase", "design"], ["check", "--staged", "--phase", "design", "--format", "json"]]) assert.deepEqual(cli(hooked, ...args), cli(plain, ...args));
    // A lint phase runs no other group: excluding them changes nothing there.
    for (const args of [["check", "--staged", "--phase", "lint"], ["check", "--staged", "--phase", "lint", "--format", "json"]]) assert.deepEqual(cli(others, ...args), cli(plain, ...args));
    assert.deepEqual(cli(hooked, "check", "--staged", "--phase", "lint"), {
      code: 2,
      stdout: "",
      stderr: "cage: check --staged --phase lint runs only lint, which hooks.preCommit excludes: nothing would run.\nRun `cage --help` for usage.\n",
    });
    // Without --staged no hook is in play: the lint phase runs.
    assert.deepEqual(cli(hooked, "check", "--phase", "lint"), cli(plain, "check", "--phase", "lint"));
  });

  /** @tests Cli
   * @covers hook-exclusion */
  test("under the profile an excluded review is not run, and the exclusions are noted", (t) => {
    const tmp = temporary(t);
    const profiled = (root: string, ...args: string[]) => {
      const file = path.join(tmp, `profile-${args[0]}.json`);
      const run = spawnSync(process.execPath, [CLI, ...args, "--root", root], { encoding: "utf8", env: { ...process.env, TMPDIR: tmp, CAGE_PROFILE: file }, input: "" });
      assert.ok(run.status === 1 || run.status === 2, run.stderr);
      return { spans: spanNames(file), notes: (JSON.parse(fs.readFileSync(file, "utf8")) as { notes: Record<string, unknown> }).notes };
    };
    const hooked = project(t, { ...BASE, hooks: { preCommit: { exclude: ["review"] }, gate: { exclude: ["review", "lint"] } } });
    const plain = project(t, BASE);
    for (const [args, by, groups] of [[["check", "--staged"], "hooks.preCommit", ["review"]], [["gate"], "hooks.gate", ["review", "lint"]]] as const) {
      const full = profiled(plain, ...args);
      assert.ok(full.spans.includes("reviews"), `${args[0]}: the full run checks reviews`);
      assert.ok(!("excluded" in full.notes));
      const narrowed = profiled(hooked, ...args);
      assert.ok(narrowed.spans.includes("implementation-phase"), `${args[0]}: the check ran`);
      assert.ok(!narrowed.spans.includes("reviews"), `${args[0]}: no review was checked`);
      assert.deepEqual(narrowed.notes.excluded, { by, groups });
    }
    assert.equal(json(hooked, "check", "--staged").report.counts.reviewedInvariants, null);
  });

  /** @tests Cli
   * @covers hook-entry-points */
  test("plain check, check --base, review, graph and lock print what they print without hooks, and each hook reads only its own block", (t) => {
    const every = { gate: { exclude: [...CHECK_GROUPS] }, preCommit: { exclude: [...CHECK_GROUPS] } };
    const hooked = project(t, { ...BASE, hooks: every });
    const plain = project(t, BASE);
    const commands = [
      ["check"], ["check", "--format", "json"], ["check", "--base", "HEAD"], ["check", "--base", "HEAD", "--format", "json"], ["check", "--phase", "design"], ["check", "--phase", "lint"],
      ["review"], ["review", "--format", "json"], ["review", "--all"], ["review", "Quota"], ["graph", "--format", "json"], ["lock", "--format", "json"], ["codes"],
    ];
    // The two repositories' commits differ by the configuration they hold: the base's commit is all that may.
    const sameBut = (run: { stdout: string }) => ({ ...run, stdout: run.stdout.replace(/"commit": "[0-9a-f]{40}"/g, '"commit": "<sha>"') });
    for (const args of commands) assert.deepEqual(sameBut(cli(hooked, ...args)), sameBut(cli(plain, ...args)), args.join(" "));
    const full = json(hooked, "check");
    for (const group of CHECK_GROUPS) assert.ok(codes(full.report).includes(CODES[group]), `check runs ${group}`);

    // check --staged reads preCommit and not gate; gate reads gate and not preCommit.
    const tmp = temporary(t);
    const gateOnly = project(t, { ...BASE, hooks: { gate: { exclude: [...CHECK_GROUPS] } } });
    const preCommitOnly = project(t, { ...BASE, hooks: { preCommit: { exclude: [...CHECK_GROUPS] } } });
    for (const args of [["check", "--staged"], ["check", "--staged", "--format", "json"]]) assert.deepEqual(cli(gateOnly, ...args), cli(plain, ...args), args.join(" "));
    assert.deepEqual(gate(preCommitOnly, tmp, undefined), gate(plain, tmp, undefined));
    assert.deepEqual(json(preCommitOnly, "check", "--staged").report.scope.excluded, { by: "hooks.preCommit", groups: [...CHECK_GROUPS] });
    // Every group left out, nothing else is wrong: the gate passes, silently.
    assert.deepEqual(gate(gateOnly, tmp, undefined), { code: 0, stdout: "", stderr: "" });
  });

  /** @tests Cli
   * @covers hook-session-minimum */
  test("a group taken out of hooks.gate during the session is run at once and its new error blocks", (t) => {
    const tmp = temporary(t);
    const config = { version: 1, review: "require", coverage: "require" };
    const root = repository(t, { ...config, hooks: { gate: { exclude: ["review", "coverage"] } } }, "quota-gherkin");
    recordReviews(root);
    commit(root, "reviewed");
    assert.equal(start(root, tmp, "taken-out").code, 0);
    writeFile(root, "src/extra.ts", "export class Extra {\n  run(): number {\n    return 1;\n  }\n}\n");
    // Excluded at the start, the export does not block.
    assert.deepEqual(stop(root, tmp, "taken-out"), { code: 0, stdout: "", stderr: "" });
    // coverage taken out of the list: the configuration changed, the gate is strict, and leaves out only review.
    writeFile(root, ".cage/config.json", JSON.stringify({ ...config, hooks: { gate: { exclude: ["review"] } } }));
    const run = stop(root, tmp, "taken-out");
    assert.equal(run.code, 2);
    assert.match(run.stderr, /^cage gate: blocked — 1 other error\n/);
    assert.match(run.stderr, /^E_NOT_DESIGNED: class Extra in src /m);
    assert.ok(run.stderr.includes(GATE_LINE(["review"])));
    assert.equal(reason(run), "the configuration is not the one the session started with");
  });

  /** @tests Cli
   * @covers hook-session-minimum */
  test("a session-start record that cannot be read, or that lacks the start's list, leaves nothing out", (t) => {
    const tmp = temporary(t);
    const root = repository(t, { version: 1, review: "require", hooks: { gate: { exclude: ["review"] } } }, "quota-gherkin");
    recordReviews(root);
    commit(root, "reviewed");
    assert.equal(start(root, tmp, "unreadable").code, 0);
    editFile(root, "src/quota.cage.mdx", (text) => text.replace("Each account has a limited number of sends.", "Each account has a limited number of sends a day."));
    // The usable record: review stays out, and the stale review does not block.
    assert.deepEqual(stop(root, tmp, "unreadable"), { code: 0, stdout: "", stderr: "" });
    const record = recordOf(tmp, "unreadable");
    const good = JSON.parse(fs.readFileSync(record, "utf8")) as Record<string, unknown>;
    const { exclude, ...older } = good;
    assert.deepEqual(exclude, ["review"]);
    for (const [text, why] of [["{ not json", /^the session-start record cannot be used: it is not JSON/], [JSON.stringify(older), /^the session-start record cannot be used: it is not a record this version of cage wrote$/]] as const) {
      fs.rmSync(record);
      fs.writeFileSync(record, text, { mode: 0o600 });
      const run = stop(root, tmp, "unreadable");
      assert.equal(run.code, 2);
      assert.match(run.stderr, /^E_REVIEW_STALE: Quota /m);
      assert.doesNotMatch(run.stderr, /not run \(/);
      assert.match(reason(run) ?? "", why);
    }
  });

  /** @tests Cli
   * @covers hook-session-minimum */
  test("a group added to hooks.gate during the session is still run and its new error blocks", (t) => {
    const tmp = temporary(t);
    const PROSE = ["Each account has a limited number of sends.", "Each account has a limited number of sends a day."];
    const reviewed = (config: object) => {
      const root = repository(t, config, "quota-gherkin");
      recordReviews(root);
      commit(root, "reviewed");
      return root;
    };
    const configure = (root: string, config: object) => writeFile(root, ".cage/config.json", JSON.stringify(config));
    const stale = (root: string) => editFile(root, "src/quota.cage.mdx", (text) => text.replace(PROSE[0], PROSE[1]));

    // The control: review excluded from the start, the session's stale review is not checked, and the passing Stop is silent.
    const excluding = { version: 1, review: "require", hooks: { gate: { exclude: ["review"] } } };
    const control = reviewed(excluding);
    assert.equal(start(control, tmp, "control").code, 0);
    stale(control);
    assert.equal(cli(control, "check").code, 1, "the review is stale");
    assert.deepEqual(stop(control, tmp, "control"), { code: 0, stdout: "", stderr: "" });
    // An error the session brings in that no group holds blocks, and the feedback names what was left out; the same
    // again from a checked state, or from a check where the state was not stored.
    editFile(control, "src/quota.test.ts", (text) => text.replace("/** @covers empty */", ""));
    const first = stop(control, tmp, "control");
    assert.equal(first.code, 2);
    assert.match(first.stderr, /^E_TEST_MISSING: Quota\.empty /m);
    assert.ok(first.stderr.endsWith(GATE_LINE(["review"])));
    assert.deepEqual(stop(control, tmp, "control"), first);

    // Review checked at the start; the session makes it stale and adds review to the exclusions: the Stop still checks it.
    const widened = reviewed({ version: 1, review: "require" });
    assert.equal(start(widened, tmp, "widened").code, 0);
    stale(widened);
    configure(widened, excluding);
    const blocked = stop(widened, tmp, "widened");
    assert.equal(blocked.code, 2);
    assert.match(blocked.stderr, /^cage gate: blocked — 1 outdated review\n/);
    assert.match(blocked.stderr, /^E_REVIEW_STALE: Quota /m);
    assert.doesNotMatch(blocked.stderr, /not run \(/);
    assert.equal(reason(blocked), "the configuration is not the one the session started with");

    // From one exclusion to two: only the one of the start stays out, the added one runs and blocks.
    const coverage = { version: 1, review: "require", coverage: "require" };
    const narrowing = reviewed({ ...coverage, hooks: { gate: { exclude: ["review"] } } });
    assert.equal(start(narrowing, tmp, "narrowing").code, 0);
    stale(narrowing);
    writeFile(narrowing, "src/extra.ts", "export class Extra {\n  run(): number {\n    return 1;\n  }\n}\n");
    configure(narrowing, { ...coverage, hooks: { gate: { exclude: ["review", "coverage"] } } });
    const both = stop(narrowing, tmp, "narrowing");
    assert.equal(both.code, 2);
    assert.match(both.stderr, /^cage gate: blocked — 1 other error\n/);
    assert.match(both.stderr, /^E_NOT_DESIGNED: class Extra in src /m);
    assert.doesNotMatch(both.stderr, /REVIEW/);
    assert.ok(both.stderr.includes(GATE_LINE(["review"])));

    // Without a record of the session the configuration as it is decides, as it does for "review" itself.
    const unrecorded = reviewed(excluding);
    stale(unrecorded);
    assert.deepEqual(stop(unrecorded, tmp, "unrecorded"), { code: 0, stdout: "", stderr: "" });
  });
});

/** Records an adequate verdict for every contract. */
function recordReviews(root: string): void {
  const index = JSON.parse(cli(root, "review", "--all", "--format", "json").stdout) as { contracts: { contract: string; fingerprint: string; invariants: string[] }[] };
  const verdicts = index.contracts.map(({ contract, fingerprint, invariants }) => ({
    contract,
    fingerprint,
    findings: invariants.map((invariant) => ({ invariant, assessment: "adequate", reason: "Judged.", evidence: "a test", suggestedChange: null })),
  }));
  writeFile(root, "verdicts.json", JSON.stringify({ version: 1, verdicts }));
  assert.equal(cli(root, "review", "--record", "verdicts.json").code, 0);
  fs.rmSync(path.join(root, "verdicts.json"));
}
