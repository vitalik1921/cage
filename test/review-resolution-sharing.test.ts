import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import ts from "typescript";
import ts5 from "typescript-5";
import { withFileView, type FileView } from "../src/file-view.ts";
import { collectMaterial, createFileReader, fingerprintOf, partsForReview, type Material } from "../src/review-material.ts";
import { startProfile, writeProfile } from "../src/profile.ts";
import { createOverlay, overlayResolutionSharing } from "../src/typescript.ts";
import { baselineFile } from "../src/gate-session.ts";
import { commit, git } from "./gate-helpers.ts";
import { checkLinking, cli, cliWithStdin, contract, copyFixture, designProject, fixturesDir, mdx, scratchDirectory, writeFile } from "./helpers.ts";

// An overlay shares, within one run, the package scopes it has read and its `resolveFrom` answers. The oracle is the
// overlay without that sharing: every answer worked out afresh, the nearest package.json read again for each question.
// Whole review materials and fingerprints are compared, for every contract and in every order of a small set.

const FORMATS = [undefined, "sha256:code-v1:old", "sha256:old"] as const;

/** Everything of a material that a packet, an index or a fingerprint is made of. */
const observed = (material: Material) => ({
  parts: material.parts,
  dependencies: material.dependencies,
  beyond: material.beyond,
  unreadable: material.unreadable,
  packages: material.packages,
  testFiles: material.testFiles,
  dependencyDesigns: material.dependencyDesigns,
  files: material.files.map(({ path, text, digest }) => ({ path, text, digest })),
  fingerprints: FORMATS.map((format) => fingerprintOf(material.parts, format)),
  review: FORMATS.map((format) => partsForReview(material.parts, format)),
});

/** The materials of `names`, in that order, from one run: one implementation phase, one reader for all of them. */
function materials(root: string, names: readonly string[] | undefined, shared: boolean) {
  overlayResolutionSharing.enabled = shared;
  try {
    const result = checkLinking(root);
    const { read } = createFileReader(root, [], result.linking.sources);
    const order = names ?? result.index!.contracts.filter((candidate) => !candidate.family).map((candidate) => candidate.name);
    return new Map(order.map((name) => [name, observed(collectMaterial(result, name, read))]));
  } finally {
    overlayResolutionSharing.enabled = true;
  }
}

const permutations = <T>(items: readonly T[]): T[][] =>
  items.length <= 1 ? [[...items]] : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));

/**
 * Contracts whose code reaches the same files from directories of different module formats: a CommonJS scope (its own
 * package.json) whose extensionless import resolves only when the importer's format is read right, the same specifier
 * in an ES module where it does not resolve, an `.mts` file, a helper shared by every contract, a missing file, and a
 * conditional `imports` specifier asked from an ES module and from a `.cts` file of the same directory, each of which
 * gets its own target (Zeta's, beside the permuted four).
 */
const NAMES = ["Alpha", "Beta", "Gamma", "Delta"];
function formatsProject(t: TestContext): string {
  return designProject(t, { work: mdx(...[...NAMES, "Zeta"].map((name) => contract(name, "(value: number): number;", "@invariant value Returns the scaled value."))) }, {
    "package.json": JSON.stringify({ private: true, type: "module", imports: { "#internal": { import: "./src/work/internal/esm.js", require: "./src/work/internal/cjs.js" } } }),
    "src/work/internal/esm.ts": "export const internal = (n: number): number => n + 10;\n",
    "src/work/internal/cjs.ts": "export const internal = (n: number): number => n + 20;\n",
    "src/work/zeta-core.cts": 'import { internal } from "#internal";\nexport const core = (n: number): number => internal(n);\n',
    "src/work/zeta.ts": 'import { core } from "./zeta-core.cts";\n/** @implements Zeta */\nexport const zeta = (value: number): number => core(value);\n',
    "src/work/shared/helper.ts": "export function helper(n: number): number { return n + 1; }\nexport const unused = 2;\n",
    "src/work/legacy/package.json": JSON.stringify({ type: "commonjs" }),
    "src/work/legacy/base.ts": "export function base(n: number): number { return n * 3; }\n",
    "src/work/legacy/old.ts": 'import { base } from "./base";\nimport { helper } from "../shared/helper";\nexport function old(n: number): number { return base(helper(n)); }\n',
    "src/work/esm/tool.mts": 'import { helper } from "../shared/helper.ts";\nexport const tool = (n: number): number => helper(n) * 2;\n',
    // The same specifier as in the CommonJS scope: under the module format of this file it does not resolve at all.
    "src/work/base.ts": "export function base(n: number): number { return n; }\n",
    "src/work/alpha.ts": 'import { helper } from "./shared/helper.ts";\nimport { base } from "./base";\nimport { internal } from "#internal";\n/** @implements Alpha */\nexport const alpha = (value: number): number => internal(helper(base(value)));\n',
    "src/work/beta.ts": 'import { old } from "./legacy/old.ts";\n/** @implements Beta */\nexport const beta = (value: number): number => old(value);\n',
    "src/work/gamma.ts": 'import { tool } from "./esm/tool.mts";\nimport { old } from "./legacy/old.ts";\n/** @implements Gamma */\nexport const gamma = (value: number): number => tool(value) + old(value);\n',
    "src/work/delta.ts": 'import { gone } from "./missing.ts";\nimport { helper } from "./shared/helper.ts";\n/** @implements Delta */\nexport const delta = (value: number): number => gone(helper(value));\n',
    ...Object.fromEntries([...NAMES, "Zeta"].map((name) => [`src/work/${name.toLowerCase()}.test.ts`, [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      `import { ${name.toLowerCase()} } from "./${name.toLowerCase()}.ts";`,
      `/** @tests ${name}\n * @covers value */\ntest("${name} scales", () => { assert.ok(${name.toLowerCase()}(1) > 0); });`,
      "",
    ].join("\n")])),
  });
}

/** @tests Cli
 * @covers review-packet review-stale review-dependency-relevant */
test("shared package scopes and resolutions give every contract of the fixtures the material and fingerprints of an unshared run", () => {
  for (const fixture of ["vertical", "quota-gherkin", "gherkin"]) {
    const root = path.join(fixturesDir, fixture);
    const unshared = materials(root, undefined, false);
    const shared = materials(root, undefined, true);
    assert.ok(unshared.size > 0, fixture);
    assert.deepEqual([...shared.keys()], [...unshared.keys()], fixture);
    for (const [name, expected] of unshared) assert.deepEqual(shared.get(name), expected, `${fixture}: ${name}`);
  }
});

/** @tests Cli
 * @covers review-packet review-stale review-dependency-relevant */
test("across module formats and in every order of review, a contract's material does not depend on what was resolved before it", (t) => {
  const root = formatsProject(t);
  // The switch really turns the sharing off: without it a file's module format is worked out again for every question.
  const formatLookups = (shared: boolean) => {
    const file = path.join(scratchDirectory(t, "sharing-profile"), "profile.json");
    startProfile(file);
    try {
      materials(root, NAMES, shared);
    } finally {
      writeProfile([]);
    }
    return (JSON.parse(fs.readFileSync(file, "utf8")) as { counters: Record<string, Counter> }).counters["ts.implied-node-format"];
  };
  const on = formatLookups(true);
  const off = formatLookups(false);
  assert.equal(off.distinct, on.distinct);
  assert.ok(off.calls > on.calls && off.maxPerKey > on.maxPerKey, `module format lookups: ${JSON.stringify({ on, off })}`);
  // The oracle: each contract alone, in a run of its own, nothing shared.
  const oracle = new Map(NAMES.map((name) => [name, materials(root, [name], false).get(name)!]));
  // The extensionless import of the CommonJS scope resolves only through that scope's package.json.
  assert.deepEqual(oracle.get("Alpha")!.dependencies, ["src/work/internal/esm.ts", "src/work/shared/helper.ts"]);
  assert.deepEqual(oracle.get("Beta")!.dependencies, ["src/work/legacy/old.ts", "src/work/legacy/base.ts", "src/work/shared/helper.ts"]);
  assert.deepEqual(oracle.get("Gamma")!.dependencies, ["src/work/esm/tool.mts", "src/work/legacy/old.ts", "src/work/shared/helper.ts", "src/work/legacy/base.ts"]);
  for (const order of permutations(NAMES)) {
    const shared = materials(root, order, true);
    for (const name of order) assert.deepEqual(shared.get(name), oracle.get(name), `${order.join(" ")}: ${name}`);
  }
  // The same conditional specifier from a `.cts` file of Alpha's directory takes the require target: an answer kept
  // for the directory instead of the file would give Zeta Alpha's target, in either order.
  const zeta = materials(root, ["Zeta"], false).get("Zeta")!;
  assert.deepEqual(zeta.dependencies, ["src/work/zeta-core.cts", "src/work/internal/cjs.ts"]);
  for (const order of [["Alpha", "Zeta"], ["Zeta", "Alpha"]]) {
    const shared = materials(root, order, true);
    assert.deepEqual(shared.get("Alpha"), oracle.get("Alpha"), `${order.join(" ")}: Alpha`);
    assert.deepEqual(shared.get("Zeta"), zeta, `${order.join(" ")}: Zeta`);
    assert.deepEqual(shared.get("Zeta")!.fingerprints, zeta.fingerprints, `${order.join(" ")}: Zeta's fingerprints`);
  }
  // One run for every order in turn: answers kept from all the earlier contracts change nothing either.
  overlayResolutionSharing.enabled = true;
  const result = checkLinking(root);
  const { read } = createFileReader(root, [], result.linking.sources);
  for (const order of permutations(NAMES)) for (const name of order) assert.deepEqual(observed(collectMaterial(result, name, read)), oracle.get(name), `one run, ${order.join(" ")}: ${name}`);
});

/** @tests Cli
 * @covers review-packet staged */
test("an overlay's package scopes are its own view's: the disk and the index each decide a file's module format on TS5/6", (t) => {
  for (const compiler of [ts, ts5 as unknown as typeof ts]) {
    const root = designProject(t, {}, {
      "node_modules/dual/package.json": JSON.stringify({ name: "dual", version: "1.0.0", exports: { ".": { import: "./import.d.mts", require: "./require.d.cts" } } }),
      "node_modules/dual/import.d.mts": 'export type Kind = "import";',
      "node_modules/dual/require.d.cts": 'export type Kind = "require";',
      "src/entry.ts": 'import type { Kind } from "dual";\n',
    });
    const manifest = path.join(root, "package.json");
    // The index holds the manifest as CommonJS; the disk says module.
    const indexed: FileView = {
      readFile: (file) => (file === manifest ? Buffer.from(JSON.stringify({ private: true, type: "commonjs" })) : fs.readFileSync(file)),
      stat: (file) => {
        const stats = fs.statSync(file, { throwIfNoEntry: false });
        return stats?.isFile() ? "file" : stats?.isDirectory() ? "directory" : undefined;
      },
      lstat: (file) => {
        const stats = fs.lstatSync(file, { throwIfNoEntry: false });
        return stats?.isSymbolicLink() ? "symlink" : stats?.isFile() ? "file" : stats?.isDirectory() ? "directory" : undefined;
      },
      readdir: (directory) => fs.readdirSync(directory, { withFileTypes: true }),
      realpath: (file) => fs.realpathSync.native(file),
    };
    const options = { module: compiler.ModuleKind.NodeNext, moduleResolution: compiler.ModuleResolutionKind.NodeNext, types: [] };
    const from = path.join(root, "src/entry.ts");
    const esm = path.join(root, "node_modules/dual/import.d.mts");
    const cjs = path.join(root, "node_modules/dual/require.d.cts");
    const disk = createOverlay(compiler, options, new Map());
    const staged = withFileView(indexed, () => createOverlay(compiler, options, new Map()));
    for (let round = 0; round < 3; round++) {
      assert.equal(disk.resolveFrom("dual", from), esm);
      assert.equal(staged.resolveFrom("dual", from), cjs);
      assert.equal(createOverlay(compiler, options, new Map()).resolveFrom("dual", from), esm);
    }
    // A package.json added to an overlay is a new scope for the questions after it.
    disk.add(new Map([[path.join(root, "src/package.json"), JSON.stringify({ type: "commonjs" })]]));
    assert.equal(disk.resolveFrom("dual", from), cjs);
  }
});

const CLI = path.join(import.meta.dirname, "..", "src", "cli.ts");
const generator = path.join(import.meta.dirname, "..", "scripts", "generate-project.mjs");

interface Counter { calls: number; distinct: number; maxPerKey: number }

/** The counters of a profiled `review --all --format json` over a generated project of `contracts` contracts. */
function profiledReview(t: TestContext, contracts: number): Record<string, Counter> {
  const directory = scratchDirectory(t, `resolution-sharing-${contracts}`);
  const root = path.join(directory, "project");
  const generated = spawnSync(process.execPath, [generator, "--contracts", String(contracts), "--out", root], { encoding: "utf8" });
  assert.equal(generated.status, 0, generated.stderr);
  const profile = path.join(directory, "profile.json");
  const run = spawnSync(process.execPath, [CLI, "review", "--all", "--format", "json", "--root", root], { encoding: "utf8", env: { ...process.env, CAGE_PROFILE: profile } });
  assert.equal(run.status, 0, run.stderr);
  const index = JSON.parse(run.stdout) as { contracts: { fingerprint: string }[] };
  assert.equal(index.contracts.length, contracts);
  return (JSON.parse(fs.readFileSync(profile, "utf8")) as { counters: Record<string, Counter> }).counters;
}

// No rule states a bound on reads: this test pins a performance property, and links only the material it collects.
/** @tests Cli
 * @covers review-packet */
test("collecting review material reads each compiler input a bounded number of times, whatever the number of contracts", (t) => {
  const small = profiledReview(t, 8);
  const large = profiledReview(t, 32);
  // Without the shared package scopes the project's package.json was read again for every resolution of every contract
  // (107 times for 8 contracts, 419 for 32); now once per compiler program, whatever the number of contracts.
  for (const name of ["ts.host.read-file", "ts.implied-node-format"]) {
    assert.equal(large[name].maxPerKey, small[name].maxPerKey, name);
    assert.ok(large[name].maxPerKey <= 4, `${name}: ${large[name].maxPerKey} for one input`);
  }
  assert.equal(large["ts.host.read-file"].calls, small["ts.host.read-file"].calls, "four times the contracts read no file more often");
  assert.ok(large["ts.resolve-module"].calls <= 2 * large["ts.resolve-module"].distinct, `resolutions: ${large["ts.resolve-module"].calls} for ${large["ts.resolve-module"].distinct}`);
});

/**
 * Gives every contract a review record that does not match, so that the check collects every contract's review
 * material (where `resolveFrom` is asked most), and commits the project in a repository of its own, as a gate needs.
 */
function recordedRepository(root: string, top = root): void {
  const index = cli(root, "review", "--all", "--format", "json");
  const contracts = (JSON.parse(index.stdout) as { contracts: { contract: string; module: string }[] }).contracts;
  assert.ok(contracts.length > 0, index.stderr);
  const reviews = contracts.map(({ contract, module }) => ({ module, contract, fingerprint: `sha256:code-v2:${"0".repeat(64)}`, material: {}, findings: [] }));
  writeFile(root, ".cage/review.json", `${JSON.stringify({ version: 1, reviews }, null, 2)}\n`);
  git(top, "init", "--quiet", "--initial-branch=main");
  commit(top, "start");
}

/** The inputs a session start's baseline recorded, from an in-process gate with the synchronous worker and a temporary directory of its own. */
function baselineInputs(t: TestContext, root: string, shared: boolean): [string, string][] {
  const tmp = scratchDirectory(t, "sharing-gate-tmp");
  const saved = { TMPDIR: process.env.TMPDIR, CAGE_GATE_SYNC_WORKER: process.env.CAGE_GATE_SYNC_WORKER };
  process.env.TMPDIR = tmp;
  process.env.CAGE_GATE_SYNC_WORKER = "1";
  overlayResolutionSharing.enabled = shared;
  try {
    const session = `sharing-${shared}`;
    assert.equal(cliWithStdin(root, JSON.stringify({ session_id: session, hook_event_name: "SessionStart", source: "startup", cwd: root }), "gate", "--session-start").code, 0);
    const baseline = JSON.parse(fs.readFileSync(baselineFile(session, root), "utf8")) as { status: string; inputs: [string, string][] };
    assert.equal(baseline.status, "complete", root);
    return baseline.inputs;
  } finally {
    overlayResolutionSharing.enabled = true;
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** A monorepo shape: an app that imports a sibling package through a link in node_modules (with `exports` and a built `dist`) and extends a tsconfig from a package. */
function monorepoApp(t: TestContext): { top: string; app: string } {
  const top = scratchDirectory(t, "sharing-monorepo");
  const app = path.join(top, "apps/app");
  writeFile(top, ".gitignore", "node_modules/\n");
  writeFile(top, "packages/config/package.json", JSON.stringify({ name: "@shape/config", version: "1.0.0" }));
  writeFile(top, "packages/config/base.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true, allowImportingTsExtensions: true } }));
  writeFile(top, "packages/lib/package.json", JSON.stringify({ name: "@shape/lib", version: "1.0.0", type: "module", exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" }, "./extra": { types: "./dist/extra.d.ts", default: "./dist/extra.js" } } }));
  writeFile(top, "packages/lib/src/index.ts", "export const twice = (n: number): number => n * 2;\n");
  writeFile(top, "packages/lib/dist/index.d.ts", "export declare const twice: (n: number) => number;\n");
  writeFile(top, "packages/lib/dist/index.js", "export const twice = (n) => n * 2;\n");
  writeFile(top, "packages/lib/dist/extra.d.ts", "export declare const extra: number;\n");
  writeFile(top, "packages/lib/dist/extra.js", "export const extra = 1;\n");
  writeFile(app, "package.json", JSON.stringify({ name: "app", private: true, type: "module" }));
  writeFile(app, "tsconfig.json", JSON.stringify({ extends: "@shape/config/base.json", include: ["src/**/*.ts"] }));
  writeFile(app, "src/work/work.cage.mdx", mdx(contract("Scale", "(value: number): number;", "@invariant twice Doubles the value.")));
  writeFile(app, "src/work/helper.ts", 'import { extra } from "@shape/lib/extra";\nexport const offset = (n: number): number => n + extra - 1;\n');
  writeFile(app, "src/work/scale.ts", 'import { twice } from "@shape/lib";\nimport { offset } from "./helper.ts";\n/** @implements Scale */\nexport const scale = (value: number): number => offset(twice(value));\n');
  writeFile(app, "src/work/scale.test.ts", 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { scale } from "./scale.ts";\n/** @tests Scale\n * @covers twice */\ntest("Scale doubles", () => { assert.equal(scale(2), 4); });\n');
  fs.mkdirSync(path.join(app, "node_modules/@shape"), { recursive: true });
  fs.symlinkSync(path.join(top, "packages/lib"), path.join(app, "node_modules/@shape/lib"));
  fs.symlinkSync(path.join(top, "packages/config"), path.join(app, "node_modules/@shape/config"));
  return { top, app };
}

/** @tests Cli
 * @covers gate-unchanged */
test("the shared package scopes and resolutions leave out only repeated lookups: a session start records the same inputs with and without them", (t) => {
  const projects: [string, string][] = [];
  for (const fixture of ["vertical", "quota-gherkin", "gherkin"]) {
    const root = copyFixture(t, fixture);
    recordedRepository(root);
    projects.push([fixture, root]);
  }
  const generated = path.join(scratchDirectory(t, "sharing-generated"), "project");
  const run = spawnSync(process.execPath, [generator, "--contracts", "8", "--out", generated], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  recordedRepository(generated);
  projects.push(["generated", generated]);
  const formats = formatsProject(t);
  recordedRepository(formats);
  projects.push(["module formats", formats]);
  const { top, app } = monorepoApp(t);
  recordedRepository(app, top);
  projects.push(["monorepo", app]);
  for (const [name, root] of projects) {
    // Shared first, then not, then shared again in the same process: an earlier run's caches hide nothing from a later recorder.
    const first = baselineInputs(t, root, true);
    const unshared = baselineInputs(t, root, false);
    const again = baselineInputs(t, root, true);
    assert.ok(first.length > 0, name);
    assert.deepEqual(first, unshared, name);
    assert.deepEqual(again, unshared, name);
    t.diagnostic(`${name}: ${first.length} inputs`);
  }
  // The monorepo's lookups through the links, the sibling's manifest and the extended tsconfig are among them.
  const monorepoInputs = new Set(baselineInputs(t, app, true).map(([key]) => key));
  for (const file of ["packages/lib/package.json", "packages/lib/dist/index.d.ts", "packages/config/base.json"]) {
    assert.ok([...monorepoInputs].some((key) => key === path.join(fs.realpathSync(top), file) || key === path.join(top, file) || key.endsWith(`/node_modules/@shape/${file.split("/").slice(1).join("/")}`)), file);
  }
});
