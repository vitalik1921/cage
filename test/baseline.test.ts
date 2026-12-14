import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { assertSameOutput, BASELINE_CLI, runCliProcess } from "./baseline-compare.ts";
import { copyFixture, scratchDirectory, snapshot } from "./helpers.ts";

// A project that uses none of the features added after 1.0.1 gets the output
// of 1.0.1, byte for byte. A later documented field is listed in
// `ignoreJsonPaths` of the command that shows it, never dropped silently.
const COMMANDS: { args: string[]; ignoreJsonPaths: string[] }[] = [
  { args: ["check", "--format", "json", "--max-diagnostics", "all"], ignoreJsonPaths: [] },
  { args: ["check", "--phase", "design", "--format", "json"], ignoreJsonPaths: [] },
  { args: ["check", "--phase", "lint", "--format", "json"], ignoreJsonPaths: [] },
  { args: ["check"], ignoreJsonPaths: [] },
  { args: ["gate"], ignoreJsonPaths: [] },
];

const generator = path.join(import.meta.dirname, "..", "scripts", "generate-project.mjs");

describe("compatibility with the fixed 1.0.1 baseline", () => {
  test("the baseline is the pinned 1.0.1 release", () => {
    const version = spawnSync(process.execPath, [BASELINE_CLI, "--version"], { encoding: "utf8" });
    assert.equal(version.stdout.trim(), "1.0.1");
  });

  const projects: [string, (t: TestContext) => string][] = [
    ["quota-gherkin", t => copyFixture(t, "quota-gherkin")],
    ["vertical", t => copyFixture(t, "vertical")],
    ["gherkin", t => copyFixture(t, "gherkin")],
    ["generated", t => {
      const root = scratchDirectory(t, "generated");
      const run = spawnSync(process.execPath, [generator, "--contracts", "8", "--out", root], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      return root;
    }],
  ];
  for (const [name, setup] of projects) {
    test(`${name}: check, design and lint phases, text and gate match 1.0.1`, t => {
      const root = setup(t);
      const before = snapshot(root);
      for (const { args, ignoreJsonPaths } of COMMANDS) assertSameOutput(root, args, { stdin: "", ignoreJsonPaths });
      // Neither CLI wrote anything, so every command saw the same project.
      assert.deepEqual(snapshot(root), before);
    });
  }

  test("the comparison notices a difference", t => {
    const root = copyFixture(t, "quota-gherkin");
    const json = runCliProcess(BASELINE_CLI, root, ["check", "--format", "json"]);
    assert.throws(() => assertSameOutput(root, ["check", "--format", "json"], {}, BASELINE_CLI, path.join(import.meta.dirname, "..", "node_modules/cage-legacy/dist/cli.js")));
    // Ignoring a path that is in neither output is refused rather than passing.
    assert.throws(() => assertSameOutput(root, ["check", "--format", "json"], { ignoreJsonPaths: ["noSuchField"] }), /matches nothing/);
    // Ignoring a path the baseline has compares the rest.
    assert.ok("counts" in JSON.parse(json.stdout));
    assertSameOutput(root, ["check", "--format", "json"], { ignoreJsonPaths: ["counts"] });
  });
});
