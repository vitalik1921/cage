import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { editFile, readFile, scratchDirectory, writeFile } from "./helpers.ts";
import { commit, git, start, stop, temporary } from "./gate-helpers.ts";

// The change workflow as an agent drives it: `cage change` and the hooks in processes of their own, on small projects in
// Git repositories, each with a temporary directory of its own for the session records.

const CLI = path.join(import.meta.dirname, "..", "src", "cli.ts");

const RULES = [
  "  @Uploads.stage",
  "  Rule: stage-url — a staged upload URL is valid for 6 hours",
  "    Example: the URL expires after 6 hours",
  "      Given a staged upload",
  "      When 6 hours pass",
  "      Then its URL is no longer valid",
  "",
  "  @Uploads.cleanup",
  "  Rule: orphan-cleanup — an orphaned staged upload may be removed once 6 hours have passed",
  "    Example: an orphan is removed after 6 hours",
  "      Given an orphaned staged upload staged 6 hours ago",
  "      When cleanup runs",
  "      Then the upload is removed",
];
const RENEW = [
  "",
  "  @Uploads.renew",
  "  Rule: renew-url — renewing gives a staged upload a new URL valid for 6 hours",
  "    Example: a renewed URL is valid",
  "      Given a staged upload staged 5 hours ago",
  "      When its URL is renewed",
  "      Then the new URL is valid for 6 hours",
];
const design = (rules: readonly string[]) => [
  "# Uploads",
  "",
  "Staged uploads hold a file until it is attached.",
  "",
  "```gherkin design",
  "Feature: Staged uploads",
  "",
  ...rules,
  "```",
  "",
  "## Glossary",
  "- **Staged upload** — a file held until it is attached.",
  "",
  "```ts design",
  "/**",
  " * @contract",
  " * @description Holds staged uploads.",
  " */",
  "export interface Uploads {",
  "  stage(name: string): string;",
  "  cleanup(now: number): number;",
  "  renew(name: string): string;",
  "}",
  "```",
  "",
].join("\n");
const ATTACH = ["# Attachments", "", "Attaches staged uploads to messages.", "", "```ts design", "/**", " * @contract", " * @uses Uploads", " * @description Attaches uploads.", " */", "export interface Attachments {", "  attach(name: string): boolean;", "}", "```", ""].join("\n");
const IMPLEMENTATION = [
  "/** @implements Uploads */",
  "export class MemoryUploads {",
  "  stage(name: string): string {",
  "    return `/u/${name}`;",
  "  }",
  "  cleanup(now: number): number {",
  "    return now > 0 ? 1 : 0;",
  "  }",
  "  renew(name: string): string {",
  "    return this.stage(name);",
  "  }",
  "}",
  "",
].join("\n");
const TESTS: [string, string][] = [["stage-url", "the URL expires after 6 hours"], ["orphan-cleanup", "an orphan is removed after 6 hours"]];
const RENEW_TEST: [string, string] = ["renew-url", "a renewed URL is valid"];
const test_ = (tests: readonly [string, string][]) => [
  'import assert from "node:assert/strict";',
  'import { describe, it } from "node:test";',
  'import { MemoryUploads } from "./uploads.ts";',
  "",
  "/** @tests Uploads */",
  'describe("MemoryUploads", () => {',
  ...tests.flatMap(([rule, title]) => [`  /** @covers ${rule} */`, `  it(${JSON.stringify(title)}, () => {`, '    assert.equal(new MemoryUploads().stage("a"), "/u/a");', "  });"]),
  "});",
  "",
].join("\n");

/** The uploads project, committed: two rules, a consumer and their tests; `review` as the project sets it. */
function project(t: TestContext, change?: object): string {
  const root = scratchDirectory(t, "change");
  writeFile(root, "package.json", JSON.stringify({ private: true, type: "module" }));
  writeFile(root, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true, allowImportingTsExtensions: true }, include: ["src/**/*.ts"] }));
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, review: "warn", coverage: "off", ...(change ? { change } : {}) }));
  writeFile(root, "src/uploads/uploads.cage.mdx", design(RULES));
  writeFile(root, "src/uploads/uploads.ts", IMPLEMENTATION);
  writeFile(root, "src/uploads/uploads.test.ts", test_(TESTS));
  writeFile(root, "src/attach/attach.cage.mdx", ATTACH);
  writeFile(root, "src/attach/attach.ts", ["/** @implements Attachments */", "export class Attach {", "  attach(name: string): boolean {", '    return name !== "";', "  }", "}", ""].join("\n"));
  git(root, "init", "--quiet", "--initial-branch=main");
  commit(root, "start");
  return root;
}

interface Run { code: number | null; stdout: string; stderr: string }
function cage(root: string, tmp: string, args: readonly string[], input?: string): Run {
  const result = spawnSync(process.execPath, [CLI, ...args, "--root", root], { cwd: root, input: input ?? "", env: { ...process.env, TMPDIR: tmp }, encoding: "utf8" });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}
const change = (root: string, tmp: string, ...args: string[]) => {
  const run = cage(root, tmp, ["change", ...args, "--format", "json"]);
  return { code: run.code, report: JSON.parse(run.stdout || "{}"), stderr: run.stderr };
};
const record = (root: string, tmp: string, value: object, ...args: string[]) => {
  const run = cage(root, tmp, ["change", "record", "-", ...args, "--format", "json"], JSON.stringify(value));
  return { code: run.code, report: JSON.parse(run.stdout || "{}") };
};
const codes = (report: { diagnostics: { code: string }[] }) => report.diagnostics.map((diagnostic) => diagnostic.code);
const phase = (report: { phases: { phase: string; status: string }[] }, name: string) => report.phases.find((entry) => entry.phase === name)!.status;
const addRenew = (root: string) => editFile(root, "src/uploads/uploads.cage.mdx", () => design([...RULES, ...RENEW]));
const hook = (root: string, tmp: string, event: string, file: string, session = "s-hook") =>
  cage(root, tmp, ["change", "hook"], JSON.stringify({ session_id: session, hook_event_name: event, tool_name: "Edit", tool_input: { file_path: path.join(root, file) }, cwd: root }));

/** The analysis an agent records after cage-design: every fact the command can check is there. */
const analysis = (overrides: object = {}) => ({
  schemaVersion: 1,
  kind: "design",
  summary: "Renewing a staged URL",
  rules: [{ key: "Uploads.renew-url", change: "added", examples: ["a renewed URL is valid"], reason: "the person asked for renewal" }],
  consumers: [{ name: "Attachments", impact: "unaffected", reason: "attaches by name; the URL is not read" }],
  related: [
    { key: "Uploads.stage-url", relation: "refines", reason: "a renewal is a new validity window" },
    { key: "Uploads.orphan-cleanup", relation: "conflict", reason: "a renewed URL outlives the first 6 hours, when cleanup may already remove the upload", question: "cleanup-after-renew" },
  ],
  terms: [{ term: "Staged upload", meaning: "a file held until it is attached", source: "module" }],
  questions: [{ id: "cleanup-after-renew", question: "May cleanup remove an upload whose renewed URL is still valid?", choices: ["no", "yes"], recommendation: "no", blocks: ["Uploads.renew-url"] }],
  ...overrides,
});

/** @tests Cli */
describe("cage change", () => {
/** @covers change-design-required */
test("a session that adds a rule without cage-design cannot stop, and the code waits for the design", (t) => {
  const tmp = temporary(t);
  const root = project(t);
  assert.equal(start(root, tmp, "s1").code, 0);
  addRenew(root);
  // Designs and tests stay writable; the code of the module does not, while the promise changed without analysis.
  assert.equal(hook(root, tmp, "PreToolUse", "src/uploads/uploads.cage.mdx", "s1").stdout, "");
  assert.equal(hook(root, tmp, "PreToolUse", "src/uploads/uploads.test.ts", "s1").stdout, "");
  const denied = JSON.parse(hook(root, tmp, "PreToolUse", "src/uploads/uploads.ts", "s1").stdout);
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /E_CHANGE_DESIGN_MISSING: Uploads\.renew-url.*cage-design/);
  // Another module's code is not held by this module's promise.
  assert.equal(hook(root, tmp, "PreToolUse", "src/attach/attach.ts", "s1").stdout, "");
  // After the design write, the agent is told once, not on every edit.
  assert.match(hook(root, tmp, "PostToolUse", "src/uploads/uploads.cage.mdx", "s1").stdout, /E_CHANGE_DESIGN_MISSING/);
  assert.equal(hook(root, tmp, "PostToolUse", "src/uploads/uploads.cage.mdx", "s1").stdout, "");
  // The Stop checks the actual promise, whatever edited it.
  const blocked = stop(root, tmp, "s1");
  assert.equal(blocked.code, 2);
  assert.match(blocked.stderr, /E_CHANGE_DESIGN_MISSING: Uploads\.renew-url: the active promise was added in this session without a recorded design analysis; run cage change start Uploads, use the cage-design skill/);
  // A session without a start record (Codex, a resumed session) is measured against HEAD.
  assert.equal(stop(root, tmp, "no-start").code, 2);
  // Turning the policy off during the session does not let it stop: the start's configuration still asks for the design.
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, review: "warn", coverage: "off", change: { design: "off" } }));
  assert.match(stop(root, tmp, "s1").stderr, /E_CHANGE_DESIGN_MISSING: Uploads\.renew-url/);
});

/** @covers change-analysis */
test("a repair that changes the promise is reclassified, and an open conflict blocks until the person answers", (t) => {
  const tmp = temporary(t);
  const root = project(t);
  const started = change(root, tmp, "start", "Uploads", "--kind", "repair");
  assert.equal(started.code, 0, JSON.stringify(started.report));
  assert.equal(phase(started.report, "design"), "not-required");
  assert.equal(started.report.next.phase, "implement");
  addRenew(root);
  const status = change(root, tmp, "status");
  assert.equal(status.code, 1);
  assert.deepEqual(codes(status.report), ["W_CHANGE_RECLASSIFIED", "E_CHANGE_DESIGN_MISSING"]);
  assert.deepEqual([status.report.next.phase, status.report.next.skill], ["design", "cage-design"]);
  assert.equal(phase(status.report, "implement"), "blocked");

  // An analysis that leaves out a consumer, a neighbouring rule or an Example is incomplete.
  const partial = record(root, tmp, analysis({ consumers: [], related: [], rules: [{ key: "Uploads.renew-url", change: "added", examples: [], reason: "asked" }] }));
  assert.equal(partial.code, 1);
  const incomplete = partial.report.diagnostics.find((diagnostic: { code: string }) => diagnostic.code === "E_CHANGE_DESIGN_INCOMPLETE");
  for (const gap of ['Example "a renewed URL is valid"', "related rule Uploads.orphan-cleanup", "consumer Attachments"]) assert.ok(incomplete.message.includes(gap), `${gap}: ${incomplete.message}`);

  // The conflict with the orphan rule is the person's choice: the active rule blocks until it is answered.
  const open = record(root, tmp, analysis());
  assert.equal(open.code, 1);
  assert.ok(codes(open.report).includes("E_CHANGE_QUESTION_OPEN"));
  assert.equal(phase(open.report, "clarify"), "blocked");
  const [question] = open.report.questions;
  assert.equal(question.id, "cleanup-after-renew");
  // No invented approval: unknown fields, invented choices and stale keys are refused.
  assert.equal(record(root, tmp, { ...analysis(), approved: true }).code, 2);
  assert.equal(record(root, tmp, { schemaVersion: 1, kind: "answer", question: question.id, key: question.key, choice: "maybe", by: "person", quote: "maybe" }).code, 2);
  assert.equal(record(root, tmp, { schemaVersion: 1, kind: "answer", question: question.id, key: question.key, choice: "no", by: "agent", quote: "no" }).code, 2);
  assert.equal(record(root, tmp, { schemaVersion: 1, kind: "answer", question: question.id, key: "other", choice: "no", by: "person", quote: "no" }).code, 2);
  const answered = record(root, tmp, { schemaVersion: 1, kind: "answer", question: question.id, key: question.key, choice: "no", by: "person", quote: "No, keep it while the renewed URL is valid." });
  assert.equal(answered.code, 0, JSON.stringify(answered.report.diagnostics));
  assert.equal(phase(answered.report, "design"), "done");
  assert.equal(phase(answered.report, "implement"), "ready");
  // A changed question is asked again.
  const reworded = record(root, tmp, analysis({ questions: [{ ...analysis().questions[0], question: "Does a renewal extend the cleanup window?" }] }));
  assert.ok(codes(reworded.report).includes("E_CHANGE_QUESTION_OPEN"));
});

/** @covers change-freshness */
test("a design edited after its analysis makes it stale, and a repeated start continues the change", (t) => {
  const tmp = temporary(t);
  const root = project(t);
  assert.equal(start(root, tmp, "s2").code, 0);
  change(root, tmp, "start", "Uploads");
  addRenew(root);
  editFile(root, "src/uploads/uploads.test.ts", () => test_([...TESTS, RENEW_TEST]));
  const decided = analysis({ decisions: [{ question: "cleanup-after-renew", choice: "no", by: "person", quote: "No." }] });
  assert.equal(record(root, tmp, decided).code, 0);
  assert.equal(stop(root, tmp, "s2").code, 0);
  assert.equal(hook(root, tmp, "PreToolUse", "src/uploads/uploads.ts", "s2").stdout, "");
  // The same start again keeps the analysis; another kind for the same id is refused.
  assert.equal(phase(change(root, tmp, "start", "Uploads").report, "design"), "done");
  assert.equal(change(root, tmp, "start", "Uploads", "--kind", "refactor").code, 2);
  // The rule's text changes after the analysis: the analysis no longer holds.
  editFile(root, "src/uploads/uploads.cage.mdx", (text) => text.replace("valid for 6 hours\n    Example: a renewed", "valid for 12 hours\n    Example: a renewed"));
  const stale = change(root, tmp, "status");
  assert.deepEqual(codes(stale.report), ["E_CHANGE_DESIGN_STALE"]);
  assert.match(stale.report.diagnostics[0].message, /rule Uploads\.renew-url changed/);
  const blocked = stop(root, tmp, "s2");
  assert.equal(blocked.code, 2);
  assert.match(blocked.stderr, /E_CHANGE_DESIGN_STALE/);
  // A neighbouring rule changing invalidates the comparison too.
  assert.equal(record(root, tmp, decided).code, 0);
  editFile(root, "src/uploads/uploads.cage.mdx", (text) => text.replace("removed once 6 hours", "removed once 7 hours"));
  const neighbour = change(root, tmp, "status").report;
  assert.ok(neighbour.diagnostics.some((diagnostic: { message: string }) => diagnostic.message.includes("rule Uploads.orphan-cleanup changed")));
});

/** @covers change-rule-review */
test("under review warn, only the new rule needs a per-rule review, and its verdict does not review the contract", (t) => {
  const tmp = temporary(t);
  const root = project(t, { review: "changed" });
  change(root, tmp, "start", "Uploads");
  addRenew(root);
  editFile(root, "src/uploads/uploads.test.ts", () => test_([...TESTS, RENEW_TEST]));
  const recorded = record(root, tmp, analysis({ decisions: [{ question: "cleanup-after-renew", choice: "no", by: "person", quote: "No." }] }));
  // The old rules' missing reviews stay the check's warnings; the new rule's review is required here.
  assert.deepEqual(recorded.report.review.rules.map((rule: { key: string }) => rule.key), ["Uploads.renew-url"]);
  assert.deepEqual(codes(recorded.report), ["E_CHANGE_REVIEW_MISSING"]);
  const [rule] = recorded.report.review.rules;
  const verdict = (overrides: object) => ({ schemaVersion: 1, kind: "review", verdicts: [{ rule: rule.key, fingerprint: rule.fingerprint, assessment: "adequate", reason: "asserts the renewed URL", evidence: [{ file: "src/uploads/uploads.test.ts", line: 12 }], ...overrides }] });
  // Evidence outside the rule's material, a line that does not exist, a rule not in the change, a stale fingerprint: refused.
  assert.equal(record(root, tmp, verdict({ evidence: [{ file: "src/attach/attach.ts", line: 1 }] })).code, 2);
  assert.equal(record(root, tmp, verdict({ evidence: [{ file: "src/uploads/uploads.test.ts", line: 999 }] })).code, 2);
  assert.equal(record(root, tmp, verdict({ rule: "Uploads.stage-url" })).code, 2);
  assert.equal(record(root, tmp, verdict({ fingerprint: "sha256:rule-v1:0" })).code, 2);
  const weak = record(root, tmp, verdict({ assessment: "weak" }));
  assert.deepEqual(codes(weak.report), ["E_CHANGE_REVIEW_WEAK"]);
  const reviewed = record(root, tmp, verdict({}));
  assert.equal(reviewed.code, 0, JSON.stringify(reviewed.report.diagnostics));
  assert.equal(phase(reviewed.report, "review"), "done");
  // The contract as a whole has no recorded review: `cage check` still says so, as before.
  const check = cage(root, tmp, ["check", "--format", "json"]);
  assert.ok(JSON.parse(check.stdout).diagnostics.some((diagnostic: { code: string; contract?: string }) => diagnostic.code === "W_REVIEW_MISSING" && diagnostic.contract === "Uploads"));
  assert.ok(!fs.existsSync(path.join(root, ".cage/review.json")));
  // The rule's test changes: its verdict is outdated.
  editFile(root, "src/uploads/uploads.test.ts", (text) => text.replace('"/u/a");\n  });\n});', '"/u/a");\n    assert.ok(true);\n  });\n});'));
  assert.deepEqual(codes(change(root, tmp, "status").report), ["E_CHANGE_REVIEW_STALE"]);
});

/** @covers change-short-path */
test("a plain repair takes the short path, with no plan and no JSON", (t) => {
  const tmp = temporary(t);
  const root = project(t);
  const started = change(root, tmp, "start", "Uploads", "--kind", "repair");
  assert.deepEqual(started.report.phases.map((entry: { phase: string; status: string }) => `${entry.phase}:${entry.status}`), ["discovery:done", "clarify:not-required", "design:not-required", "plan:not-required", "implement:ready", "verify:ready", "review:not-required"]);
  editFile(root, "src/uploads/uploads.ts", (text) => text.replace("now > 0 ? 1 : 0", "now >= 0 ? 1 : 0"));
  const verified = change(root, tmp, "verify");
  assert.equal(verified.code, 0, JSON.stringify(verified.report.diagnostics));
  assert.equal(phase(verified.report, "verify"), "done");
  assert.equal(verified.report.next, null);
  // A later edit makes the verification outdated.
  editFile(root, "src/uploads/uploads.ts", (text) => text.replace("now >= 0", "now > -1"));
  assert.equal(phase(change(root, tmp, "status").report, "verify"), "stale");
  // Text output names the next step.
  assert.match(cage(root, tmp, ["change", "status"]).stdout, /verify {4}stale\n {4}- files or designs changed since the last verify\n[\s\S]*next: implement — /);
});

/** @covers change-plan */
test("a migration needs QA before removal, even when the promise stays the same", (t) => {
  const tmp = temporary(t);
  const root = project(t);
  const started = change(root, tmp, "start", "Uploads", "--kind", "migration");
  assert.equal(phase(started.report, "plan"), "ready");
  assert.equal(phase(started.report, "implement"), "blocked");
  const step = (id: string, action: string, after: string[] = [], requires: string[] = []) => ({ id, action, goal: id, after, requires });
  const plan = (steps: object[], questions: object[] = []) => ({ schemaVersion: 1, kind: "plan", questions, steps });
  // Invalid plans: no QA, rollout not after QA, cycles, unknown references, duplicate ids, unknown actions.
  for (const invalid of [
    plan([step("copy", "implement"), step("drop", "rollout", ["copy"])]),
    plan([step("copy", "implement"), step("qa", "verify", ["copy"]), step("drop", "rollout", ["copy"])]),
    plan([step("a", "verify", ["b"]), step("b", "verify", ["a"])]),
    plan([step("a", "verify", ["missing"])]),
    plan([step("a", "verify", [], ["missing"])]),
    plan([step("same", "verify"), step("same", "inspect")]),
    plan([step("a", "unknown")]),
  ]) assert.equal(record(root, tmp, invalid).code, 2, JSON.stringify(invalid));
  const migration = plan([step("drop", "rollout", ["qa"]), step("qa", "verify", ["copy"]), step("copy", "implement", [], ["window"])], [{ id: "window", question: "When may the old column go?", choices: ["now", "next release"] }]);
  const first = record(root, tmp, migration).report;
  assert.deepEqual(first.plan.blocked.map((entry: { id: string }) => entry.id).sort(), ["copy", "drop", "qa"]);
  const [window] = first.questions;
  const answered = record(root, tmp, { schemaVersion: 1, kind: "answer", question: "window", key: window.key, choice: "next release", by: "person", quote: "next release" }).report;
  assert.deepEqual(answered.plan.ready.map((entry: { id: string }) => entry.id), ["copy"]);
  const done = (report: { plan: { ready: { id: string; key: string }[] } }, id: string) => record(root, tmp, { schemaVersion: 1, kind: "step", step: id, key: report.plan.ready.find((entry) => entry.id === id)!.key, evidence: `${id} done` }).report;
  // A step that is not ready, or a stale key, is refused.
  assert.equal(record(root, tmp, { schemaVersion: 1, kind: "step", step: "drop", key: "x", evidence: "done" }).code, 2);
  const copied = done(answered, "copy");
  assert.deepEqual(copied.plan.ready.map((entry: { id: string }) => entry.id), ["qa"]);
  const checked = done(copied, "qa");
  assert.deepEqual(checked.plan.ready.map((entry: { id: string }) => entry.id), ["drop"]);
  // The promise did not change: no design is asked for.
  assert.equal(phase(checked, "design"), "not-required");
  // A changed answer reopens the work that depends on it, and only that.
  const reopened = record(root, tmp, { schemaVersion: 1, kind: "answer", question: "window", key: window.key, choice: "now", by: "person", quote: "now" }).report;
  assert.deepEqual(reopened.plan.completed, []);
  assert.deepEqual(reopened.plan.stale, ["step copy", "step qa"]);
});

/** @covers change-read-only */
test("a read-only change reports writes, and the schema command describes each record", (t) => {
  const tmp = temporary(t);
  const root = project(t);
  const started = change(root, tmp, "start", "Uploads", "--kind", "read-only", "--id", "look");
  assert.equal(started.code, 0);
  assert.deepEqual(started.report.phases.filter((entry: { status: string }) => entry.status !== "not-required").map((entry: { phase: string }) => entry.phase), ["discovery"]);
  assert.equal(record(root, tmp, analysis(), "--id", "look").code, 2);
  assert.equal(stop(root, tmp, "s-read").code, 0);
  editFile(root, "src/uploads/uploads.ts", (text) => `${text}// note\n`);
  const status = change(root, tmp, "status", "--id", "look");
  assert.deepEqual(codes(status.report), ["E_CHANGE_READ_ONLY"]);
  assert.match(stop(root, tmp, "s-read").stderr, /E_CHANGE_READ_ONLY: the read-only change look saw writes: src\/uploads\/uploads\.ts/);
  assert.equal(change(root, tmp, "close", "--id", "look").code, 0);
  assert.ok(!fs.existsSync(path.join(root, ".cage/changes/look.json")));
  for (const kind of ["design", "answer", "plan", "step", "review"]) {
    const schema = JSON.parse(cage(root, tmp, ["change", "schema", kind]).stdout);
    assert.equal(schema.properties.kind.const, kind);
    assert.equal(schema.additionalProperties, false);
  }
  assert.equal(cage(root, tmp, ["change", "schema", "approval"]).code, 2);
  assert.equal(cage(root, tmp, ["change", "status"]).code, 2);
  assert.match(readFile(root, ".cage/config.json"), /"review":"warn"/);
});

/** @covers change-policy */
test("the design policy can warn or be off, and a Golden example is named once per session", (t) => {
  const tmp = temporary(t);
  const root = project(t, { design: "warn", golden: [{ files: ["src/**/*.ts"], example: "docs/golden/service.ts" }] });
  assert.equal(start(root, tmp, "s3").code, 0);
  addRenew(root);
  editFile(root, "src/uploads/uploads.test.ts", () => test_([...TESTS, RENEW_TEST]));
  assert.equal(stop(root, tmp, "s3").code, 0);
  const named = JSON.parse(hook(root, tmp, "PreToolUse", "src/uploads/uploads.ts", "s3").stdout);
  assert.match(named.hookSpecificOutput.additionalContext, /Golden example for src\/uploads\/uploads\.ts: docs\/golden\/service\.ts/);
  assert.equal(hook(root, tmp, "PreToolUse", "src/uploads/uploads.ts", "s3").stdout, "");
  // Started after the edit: the rule was already there, uncommitted, and is still this change's to design.
  const status = change(root, tmp, "start", "Uploads");
  assert.equal(status.code, 0);
  assert.deepEqual(codes(status.report), ["W_CHANGE_DIRTY_START", "W_CHANGE_DESIGN_MISSING"]);
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, review: "warn", coverage: "off", change: { design: "off" } }));
  assert.equal(phase(change(root, tmp, "status").report, "design"), "not-required");
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, change: { design: "maybe" } }));
  assert.equal(cage(root, tmp, ["check"]).code, 2);
});
});
