import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { cli, contract, copyFixture, designProject, editFile, mdx, scratchDirectory, snapshot, writeFile } from "./helpers.ts";

const CLI = path.join(import.meta.dirname, "..", "src", "cli.ts");

const COMMANDS = [
  ["check", "--format", "json"],
  ["check"],
  ["check", "--phase", "design", "--format", "json"],
  ["check", "--phase", "lint", "--format", "json"],
  ["gate"],
];

/** The CLI in its own process; `profile` names the profile file, or leaves the variable out. */
function run(root: string, args: readonly string[], stdin: string, profile?: string) {
  const env = { ...process.env };
  delete env.CAGE_PROFILE;
  if (profile !== undefined) env.CAGE_PROFILE = profile;
  const result = spawnSync(process.execPath, [CLI, ...args, "--root", root], { input: stdin, env, encoding: "utf8" });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** A new gate session of the test's own for each run, its block counters removed afterwards. */
function hookInput(t: TestContext): string {
  const id = `profile-test-${crypto.randomBytes(6).toString("hex")}`;
  t.after(() => {
    for (const name of fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(`cage-gate-${id}-`))) fs.rmSync(path.join(os.tmpdir(), name), { force: true });
  });
  return JSON.stringify({ session_id: id, stop_hook_active: false });
}

/** Runs every command with and without the profile and asserts the same result and an untouched project. */
function assertNeutral(t: TestContext, root: string): Map<string, Record<string, unknown>> {
  const profiles = scratchDirectory(t, "profiles");
  const documents = new Map<string, Record<string, unknown>>();
  COMMANDS.forEach((args, order) => {
    // Each gate run has a session of its own: the profiled one does not start from the plain one's block counter.
    const stdin = () => (args[0] === "gate" ? hookInput(t) : "");
    const before = snapshot(root);
    const plain = run(root, args, stdin());
    const file = path.join(profiles, `${order}.json`);
    const profiled = run(root, args, stdin(), file);
    assert.deepEqual(profiled, plain, args.join(" "));
    // The measurements go to the named file only.
    assert.deepEqual(snapshot(root), before, args.join(" "));
    documents.set(args.join(" "), JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>);
  });
  return documents;
}

/** A small package with declarations, installed in the project: a design imports its type. */
const PACKAGE: Record<string, string> = {
  "node_modules/brand-kit/package.json": JSON.stringify({ name: "brand-kit", version: "0.1.0", types: "index.d.ts" }),
  "node_modules/brand-kit/index.d.ts": "export interface Brand {\n  readonly tag: string;\n}\n",
};

/**
 * A project that reaches the package and review code: its design imports a package type, its contract is locked
 * (`@final`), reviews are required, and a review recorded with the plain CLI went stale when the linked test changed.
 */
function reviewedProject(t: TestContext): string {
  const root = designProject(t, { labels: mdx(`import type { Brand } from "brand-kit";\n\n${contract("Labeler", "label(brand: Brand): string;", "@invariant tag Returns the tag of the brand.", "@final")}`) }, {
    ...PACKAGE,
    ".cage/config.json": JSON.stringify({ version: 1, review: "require" }),
    "src/labels/labeler.ts": ['import type { Brand } from "brand-kit";', "", "/** @implements Labeler */", "export const labeler = { label: (brand: Brand): string => brand.tag };", ""].join("\n"),
    "src/labels/labeler.test.ts": ['import assert from "node:assert/strict";', 'import { describe, it } from "node:test";', 'import { labeler } from "./labeler.ts";', "", "/** @tests Labeler */", 'describe("Labeler", () => {', "  /** @covers tag */", '  it("returns the tag", () => {', '    assert.equal(labeler.label({ tag: "a" }), "a");', "  });", "});", ""].join("\n"),
  });
  writeFile(root, "verdicts.json", verdicts(root));
  assert.equal(cli(root, "review", "--record", path.join(root, "verdicts.json")).code, 0);
  editFile(root, "src/labels/labeler.test.ts", (text) => text.replace('"a");', '"a");\n    assert.equal(labeler.label({ tag: "b" }), "b");'));
  return root;
}

/** A verdict for Labeler's material as it is now, written with the plain CLI's template. */
function verdicts(root: string): string {
  const packet = JSON.parse(cli(root, "review", "Labeler", "--format", "json").stdout) as { contracts: { contract: string; fingerprint: string }[] };
  const [{ contract: name, fingerprint }] = packet.contracts;
  return JSON.stringify({ version: 1, verdicts: [{ contract: name, fingerprint, findings: [{ invariant: "tag", assessment: "adequate", reason: "The test asserts the tag for two brands.", evidence: "src/labels/labeler.test.ts:8", suggestedChange: null }] }] });
}

/** Program creations the profile counted. */
const programs = (document: Record<string, unknown>) => (document.counters as Record<string, { calls: number }>)["ts.program-roots"]?.calls ?? 0;

describe("CAGE_PROFILE", () => {
  /** @tests Cli
   * @covers profile-neutral */
  test("a profiled run prints and exits exactly as an unprofiled one and writes its measurements only to the named file", (t) => {
    const root = copyFixture(t, "vertical");
    const documents = assertNeutral(t, root);
    const full = documents.get("check --format json")!;
    for (const key of ["schemaVersion", "cage", "node", "typescript", "argv", "wallSeconds", "cpuSeconds", "spans", "counters"]) assert.ok(key in full, key);
    assert.deepEqual(full.argv, ["check", "--format", "json", "--root", root]);
    assert.ok(programs(full) >= 1);
    assert.ok(programs(documents.get("gate")!) >= 1);
    assert.equal(programs(documents.get("check --phase lint --format json")!), 0);
    const spans = full.spans as { name: string; children: { name: string }[] };
    assert.equal(spans.name, "process");
    assert.deepEqual(spans.children.map((child) => child.name), ["cli"]);
  });

  /** @tests Cli
   * @covers profile-neutral */
  test("a failing project reports the same errors and exit code with and without the profile", (t) => {
    const root = copyFixture(t, "vertical");
    editFile(root, "src/modules/quota/quota.test.ts", (text) => text.replace("/** @covers empty */", ""));
    const documents = assertNeutral(t, root);
    const report = JSON.parse(run(root, ["check", "--format", "json"], "").stdout) as { ok: boolean; diagnostics: { code: string }[] };
    assert.equal(report.ok, false);
    assert.ok(report.diagnostics.some((diagnostic) => diagnostic.code === "E_TEST_MISSING"));
    // The compared gate runs blocked: their feedback on stderr was compared above.
    const blocked = run(root, ["gate"], hookInput(t));
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /E_TEST_MISSING/);
    assert.ok(programs(documents.get("check --format json")!) >= 1);
  });

  /** @tests Cli
   * @covers profile-neutral */
  test("review, record, lock and a blocking gate write the same files and print the same with and without the profile", (t) => {
    const source = reviewedProject(t);
    const plain = scratchDirectory(t, "plain");
    const profiled = scratchDirectory(t, "profiled");
    fs.cpSync(source, plain, { recursive: true });
    fs.cpSync(source, profiled, { recursive: true });
    const profiles = scratchDirectory(t, "profiles");
    // The verdict for the material as it is now, the same file for both copies.
    const verdict = path.join(profiles, "verdicts.json");
    fs.writeFileSync(verdict, verdicts(source));
    const steps = [
      ["check", "--format", "json"],
      ["check"],
      ["gate"],
      ["review"],
      ["review", "Labeler"],
      ["review", "Labeler", "--format", "json"],
      ["review", "--record", verdict],
      ["lock"],
      ["check", "--format", "json"],
      ["gate"],
    ];
    const exits: (number | null)[] = [];
    steps.forEach((args, order) => {
      const stdin = () => (args[0] === "gate" ? hookInput(t) : "");
      // Paths name each copy's own root; everything else is compared as printed.
      const normal = (result: ReturnType<typeof run>, root: string) => ({ ...result, stdout: result.stdout.replaceAll(root, "<root>"), stderr: result.stderr.replaceAll(root, "<root>") });
      const expected = normal(run(plain, args, stdin()), plain);
      const actual = normal(run(profiled, args, stdin(), path.join(profiles, `${order}.json`)), profiled);
      assert.deepEqual(actual, expected, args.join(" "));
      exits.push(expected.status);
      // Whatever a command writes (.cage/review.json, .cage/lock.json), it writes the same bytes.
      assert.deepEqual(snapshot(profiled), snapshot(plain), args.join(" "));
    });
    // Stale under "review": "require" first, then recorded and locked.
    assert.deepEqual(exits, [1, 1, 2, 0, 0, 0, 0, 0, 0, 0]);
    assert.match(fs.readFileSync(path.join(plain, ".cage/lock.json"), "utf8"), /Labeler/);
    assert.match(fs.readFileSync(path.join(plain, ".cage/review.json"), "utf8"), /Labeler/);
    // The profile of the first full check reached the review and the package code.
    const document = JSON.parse(fs.readFileSync(path.join(profiles, "0.json"), "utf8")) as { counters: Record<string, { calls: number }>; spans: { name: string; children: unknown[] } };
    const names = new Set(Object.keys(document.counters));
    const spanNames = (span: { name: string; children: unknown[] }): string[] => [span.name, ...span.children.flatMap((child) => spanNames(child as typeof span))];
    for (const name of spanNames(document.spans)) names.add(name);
    for (const prefix of ["review.", "package-types.", "package-deps."]) assert.ok([...names].some((name) => name.startsWith(prefix)), prefix);
    for (const name of ["review.collect-material", "package-types.select-dependencies", "package-deps.follow-symbol"]) assert.ok(document.counters[name].calls >= 1, name);
  });

  /** @tests Cli
   * @covers profile-neutral */
  test("init writes the same files and prints the same with and without the profile", (t) => {
    const plain = scratchDirectory(t, "init-plain");
    const profiled = scratchDirectory(t, "init-profiled");
    const file = path.join(scratchDirectory(t, "profiles"), "init.json");
    const expected = run(plain, ["init", "--agent", "none"], "");
    const actual = run(profiled, ["init", "--agent", "none"], "", file);
    assert.equal(expected.status, 0);
    assert.deepEqual({ ...actual, stdout: actual.stdout.replaceAll(profiled, "<root>") }, { ...expected, stdout: expected.stdout.replaceAll(plain, "<root>") });
    assert.ok(Object.keys(snapshot(plain)).length > 0);
    assert.deepEqual(snapshot(profiled), snapshot(plain));
    assert.ok(fs.existsSync(file));
  });

  /** @tests Cli
   * @covers profile-neutral */
  test("a profile file that cannot be written changes nothing and is not mentioned", (t) => {
    const root = copyFixture(t, "quota-gherkin");
    const missing = path.join(scratchDirectory(t, "profiles"), "no-such-directory", "profile.json");
    const plain = run(root, ["check", "--format", "json"], "");
    assert.deepEqual(run(root, ["check", "--format", "json"], "", missing), plain);
    assert.equal(fs.existsSync(path.dirname(missing)), false);
    // An empty variable is no profile at all.
    assert.deepEqual(run(root, ["check"], "", ""), run(root, ["check"], ""));
  });
});
