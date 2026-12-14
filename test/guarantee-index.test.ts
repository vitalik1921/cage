import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { loadConfig } from "../src/config.ts";
import { discoverDesigns, discoverSources } from "../src/discovery.ts";
import { buildGuaranteeIndex, resolveGuarantees, type GuaranteeIndex, type IndexStats } from "../src/guarantee-index.ts";
import { checkImplementationPhase } from "../src/implementation-phase.ts";
import { openGitRevision, workingTreeSource, type ProjectSource } from "../src/project-source.ts";
import { loadTypeScript } from "../src/typescript.ts";
import { contract, copyFixture, designProject, editFile, mdx, readFile, scratchDirectory, VITEST, writeFile } from "./helpers.ts";

const { ts } = loadTypeScript(path.join(import.meta.dirname, ".."));
const FIXTURES = ["vertical", "gherkin", "quota-gherkin"];

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
const commit = (repo: string, message: string) => {
  git(repo, "add", "--all");
  git(repo, "commit", "--quiet", "--message", message);
};
/** Makes `repo` a repository of its own with everything committed on `main`. */
function initRepository(repo: string): void {
  git(repo, "init", "--quiet", "--initial-branch=main");
  // Never let a test's git commands reach the harness's own repository.
  assert.equal(fs.realpathSync(git(repo, "rev-parse", "--show-toplevel").trim()), fs.realpathSync(repo));
  commit(repo, "the project");
}

const revision = (root: string, ref = "main"): ProjectSource => {
  const opened = openGitRevision(root, ref);
  assert.ok("source" in opened, "problem" in opened ? opened.problem : "");
  return opened.source;
};
function indexOf(source: ProjectSource, options?: Parameters<typeof buildGuaranteeIndex>[2]): GuaranteeIndex {
  const index = buildGuaranteeIndex(ts, source, options);
  assert.ok(!("problem" in index), JSON.stringify(index));
  return index;
}
const guaranteeKeys = (index: GuaranteeIndex) => new Set(resolveGuarantees(index).guarantees.map(({ contract, id }) => `${contract}.${id}`));
const linkKeys = (index: GuaranteeIndex) => new Set(resolveGuarantees(index).links.map(({ contract, invariant, file, title }) => `${contract}.${invariant} ${file} ${title.join(" > ")}`));

/** What `check` itself finds: invariants of concrete contracts, and test declarations linked to them. */
function checkFinds(root: string) {
  const { config } = loadConfig(root);
  const result = checkImplementationPhase({
    root, tsconfig: config.tsconfig, designImportableTypes: config.designImportableTypes, designs: discoverDesigns(root, config), designPatterns: config.designs,
    sources: discoverSources(root, config), testAdapter: config.testAdapter, coverage: config.coverage, examples: config.examples, lint: false,
  });
  assert.ok(result.index && result.linking, JSON.stringify(result.diagnostics.slice(0, 3)));
  const families = new Set(result.index.contracts.filter((candidate) => candidate.family).map((candidate) => candidate.name));
  return {
    guarantees: new Set(result.index.invariants.filter((invariant) => !families.has(invariant.contract)).map(({ contract: name, id }) => `${name}.${id}`)),
    links: new Set(result.linking.tests.flatMap((declaration) => declaration.covers.map((id) => `${declaration.contract}.${id} ${declaration.location.file} ${[...declaration.suitePath, declaration.title].join(" > ")}`))),
  };
}

for (const fixture of FIXTURES) {
  test(`the ${fixture} fixture has the same index in its revision and its working tree, and the index agrees with check`, (t) => {
    const root = copyFixture(t, fixture);
    initRepository(root);
    const fromTree = indexOf(workingTreeSource(root));
    assert.deepEqual(indexOf(revision(root)), fromTree);
    assert.ok(fromTree.documents.length > 0 && fromTree.testFiles.some((file) => file.tests.length > 0));
    const found = checkFinds(root);
    assert.deepEqual(guaranteeKeys(fromTree), found.guarantees);
    assert.deepEqual(linkKeys(fromTree), found.links);
    assertDiscoveredAsCheck(root, fromTree);
  });
}

/** The documents and test files of an index are what check's own discovery finds on the disk. */
function assertDiscoveredAsCheck(root: string, index: GuaranteeIndex): void {
  const { config } = loadConfig(root);
  assert.deepEqual(index.documents.map((document) => document.file), discoverDesigns(root, config).flatMap((design) => design.sourceFiles.map((file) => path.relative(root, file).split(path.sep).join("/"))).sort());
  assert.deepEqual(index.testFiles.map((file) => file.file), discoverSources(root, config).tests);
}

test("the working tree is discovered as check discovers it: excluded directories, links and declaration files", (t) => {
  const root = designProject(t, { a: mdx(contract("Alpha", "run(): void;", "@invariant one Runs.")), "a/deep/er": mdx(contract("Deeper", "run(): void;", "@invariant two Runs.")) }, {
    "src/a/a.test.ts": "export {};\n",
    "src/a/types.d.test.ts": "export {};\n",
    "src/a/types.d.ts": "export {};\n",
    "src/node_modules/x/x.cage.mdx": mdx(contract("Hidden", "run(): void;")),
    "src/dist/y.test.ts": "export {};\n",
    "tests/z.test.ts": "export {};\n",
    "src/b/.cage.mdx": "# not a design\n",
    ".cage/config.json": JSON.stringify({ version: 1, exclude: ["**/node_modules/**", "./src/dist/**", "src/a/deep/**"] }),
  });
  fs.symlinkSync(path.join(root, "src", "a"), path.join(root, "src", "linked"));
  fs.symlinkSync(path.join(root, "src", "a", "a.test.ts"), path.join(root, "src", "link.test.ts"));
  const index = indexOf(workingTreeSource(root));
  assertDiscoveredAsCheck(root, index);
  assert.deepEqual(index.documents.map((document) => document.file), ["src/a/a.cage.mdx"]);
  assert.deepEqual(index.testFiles.map((file) => file.file), ["src/a/a.test.ts", "src/a/types.d.test.ts", "tests/z.test.ts"]);
});

test("a revision's index does not move with the working tree, which the working tree's index follows", (t) => {
  const root = copyFixture(t, "gherkin");
  initRepository(root);
  const before = indexOf(revision(root));
  const guaranteesBefore = guaranteeKeys(before);
  const linksBefore = linkKeys(before);
  const design = "src/removal.cage.mdx";
  const tests = "src/removal.test.ts";

  // A rule and its test deleted, and the deletion of the rule staged.
  editFile(root, design, (text) => text.replace(/  @EntryPicker\n  Rule: title-tie-refused[\s\S]*?Then no entry is selected\n\n/, ""));
  git(root, "add", "--", design);
  editFile(root, tests, (text) => text.replace(/  \/\*\* @covers title-tie-refused \*\/\n.*\n/, ""));
  // A test body edited.
  editFile(root, tests, (text) => text.replace('it("the list cannot be read", () => { assert.equal(pick(null, "marker 9971"), null); });', 'it("the list cannot be read", () => { assert.equal(pick(null, "marker 1234"), null); });'));
  // A design added, untracked, and a test for it under a pattern the configuration now adds.
  writeFile(root, "src/extra/extra.cage.mdx", mdx(contract("Extra", "run(): void;", "@invariant first Runs once.")));
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, tests: ["src/**/*.test.ts", "spec/**/*.ts"] }));
  writeFile(root, "spec/extra.ts", ['import { describe, it } from "node:test";', "/** @tests Extra */", 'describe("extra", () => {', "  /** @covers first */", '  it("runs once", () => {});', "});", ""].join("\n"));
  // A file deleted that the index does not read: an implementation.
  fs.rmSync(path.join(root, "src/removal.ts"));

  const after = indexOf(revision(root));
  assert.deepEqual(after, before);

  const now = indexOf(workingTreeSource(root));
  assert.deepEqual(guaranteeKeys(now), new Set([...guaranteesBefore].filter((key) => key !== "EntryPicker.title-tie-refused").concat("Extra.first")));
  assert.deepEqual(linkKeys(now), new Set([...linksBefore].filter((key) => !key.startsWith("EntryPicker.title-tie-refused ")).concat("Extra.first spec/extra.ts extra > runs once")));
  assert.deepEqual(now.config, { file: ".cage/config.json", designs: ["src/**/*.cage.mdx"], tests: ["src/**/*.test.ts", "spec/**/*.ts"], exclude: DEFAULTS.exclude, testAdapter: "node:test" });
  assert.deepEqual(now.documents.map((document) => document.file), ["src/extra/extra.cage.mdx", design]);
  assert.deepEqual(now.testFiles.map((file) => file.file), ["spec/extra.ts", tests]);
  const edited = (index: GuaranteeIndex) => index.testFiles.find((file) => file.file === tests)!.tests.find((declaration) => declaration.title.at(-1) === "the list cannot be read")!.source;
  assert.equal(edited(now), 'it("the list cannot be read", () => { assert.equal(pick(null, "marker 1234"), null); });');
  assert.equal(edited(before), 'it("the list cannot be read", () => { assert.equal(pick(null, "marker 9971"), null); });');
  // The Examples of a rule are indexed by title.
  const rule = now.documents[1].rules.find((candidate) => candidate.id === "editor-proves-identity")!;
  assert.deepEqual(rule.examples.map((example) => example.title), ["the editor proves the selected mode"]);
  // The rules of the family reach its children, as check counts them.
  assert.ok(guaranteeKeys(now).has("RemoveCourses.match-required") && !guaranteeKeys(now).has("RemoveSection.match-required"));
});

test("each state is discovered with its own configuration", (t) => {
  const root = designProject(t, { a: mdx(contract("Alpha", "run(): void;", "@invariant one Runs.")) }, {
    "designs/b.cage.mdx": mdx(contract("Beta", "run(): void;", "@invariant two Runs.")),
    "src/a/a.test.ts": ['import { it } from "node:test";', "/** @tests Alpha\n * @covers one */", 'it("alpha", () => { void 0; });', ""].join("\n"),
    "checks/b.test.ts": ['import { it } from "node:test";', "/** @tests Beta\n * @covers two */", 'it("beta", () => { void 0; });', ""].join("\n"),
  });
  // The base: designs and tests under the other patterns.
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, designs: ["designs/**/*.cage.mdx"], tests: ["checks/**/*.test.ts"] }));
  initRepository(root);
  // The working tree: no configuration, so the defaults.
  fs.rmSync(path.join(root, ".cage/config.json"));
  const base = indexOf(revision(root));
  const tree = indexOf(workingTreeSource(root));
  assert.deepEqual([...guaranteeKeys(base)], ["Beta.two"]);
  assert.deepEqual([...linkKeys(base)], ["Beta.two checks/b.test.ts beta"]);
  assert.equal(base.config.file, ".cage/config.json");
  assert.deepEqual([...guaranteeKeys(tree)], ["Alpha.one"]);
  assert.deepEqual([...linkKeys(tree)], ["Alpha.one src/a/a.test.ts alpha"]);
  assert.equal(tree.config.file, null);

  // A base whose configuration cannot be used is a problem of the whole index, with the message check gives.
  writeFile(root, ".cage/config.json", "{ not json");
  commit(root, "a broken configuration");
  const broken = buildGuaranteeIndex(ts, revision(root));
  assert.deepEqual(broken, { problem: loadConfig(root).diagnostics.map((diagnostic) => diagnostic.message).join("; "), file: ".cage/config.json" });
  assert.match((broken as { problem: string }).problem, /^invalid JSON: /);
});

test("a project in a subdirectory, a base without it, a broken document, CRLF and names with spaces and non-ASCII letters", (t) => {
  const repo = scratchDirectory(t, "guarantees");
  writeFile(repo, "README.md", "outside\n");
  initRepository(repo);
  const project = path.join(repo, "apps", "мій app");
  const design = "src/мій модуль/quota.cage.mdx";
  const suite = "src/мій модуль/quota check.test.ts";
  writeFile(project, design, mdx(contract("Quota", "take(): boolean;", "@invariant empty Порожня квота відмовляє.", "@invariant other Інша.")));
  writeFile(project, suite, ['import { describe, it } from "node:test";', "/** @tests Quota */", 'describe("квота", () => {', "  /** @covers empty */", '  it("відмовляє", () => { void 0; });', "});", ""].join("\n"));
  writeFile(project, "src/broken/broken.cage.mdx", "# Broken\n\n<div>\n\n```ts design\nexport interface X {}\n```\n");
  // The base lacks the project directory altogether: an empty index, not a problem.
  const empty = indexOf(revision(project));
  assert.deepEqual(empty, { version: 1, config: { file: null, ...DEFAULTS }, documents: [], testFiles: [], unusable: [], submodules: [] });

  commit(repo, "the project");
  const base = indexOf(revision(project));
  assert.deepEqual(base.documents.map((document) => document.file), ["src/broken/broken.cage.mdx", design]);
  const [broken, quota] = base.documents;
  assert.equal(broken.contracts.length, 0);
  assert.equal(broken.problems.length, 1);
  assert.match(broken.problems[0], /^the MDX does not parse: /);
  assert.deepEqual(quota.contracts.map((declared) => declared.invariants.map((invariant) => invariant.id)), [["empty", "other"]]);
  assert.equal(quota.module, "src/мій модуль");
  assert.deepEqual([...linkKeys(base)], [`Quota.empty ${suite} квота > відмовляє`]);
  assert.deepEqual(indexOf(workingTreeSource(project)), base);

  // A CRLF checkout of LF blobs: other keys, the same index otherwise.
  for (const file of [design, suite]) fs.writeFileSync(path.join(project, file), readFile(project, file).replaceAll("\n", "\r\n"));
  const crlf = indexOf(workingTreeSource(project));
  const withoutKeys = (index: GuaranteeIndex) => ({ ...index, documents: index.documents.map((document) => ({ ...document, key: null })), testFiles: index.testFiles.map((file) => ({ ...file, key: null })) });
  assert.notEqual(crlf.documents[1].key, base.documents[1].key);
  assert.deepEqual(withoutKeys(crlf), withoutKeys(base));
});

/** The documented defaults (docs/reference.md, configuration), written out rather than taken from the code under test. */
const DEFAULTS = { designs: ["src/**/*.cage.mdx"], tests: ["src/**/*.test.ts", "tests/**/*.test.ts"], exclude: ["**/node_modules/**", "**/dist/**", "**/build/**", "**/coverage/**"], testAdapter: "node:test" as const };

test("an index built with the other side's entries parses only what differs, and is the index built without them", (t) => {
  const root = copyFixture(t, "vertical");
  initRepository(root);
  const tree = indexOf(workingTreeSource(root));
  const files = tree.documents.length + tree.testFiles.length;

  // Nothing differs: the revision reads and parses nothing.
  const unchanged: IndexStats = { read: 0, parsed: 0, reused: 0 };
  assert.deepEqual(indexOf(revision(root), { reuse: tree, stats: unchanged }), tree);
  assert.deepEqual(unchanged, { read: 0, parsed: 0, reused: files });

  // One test file differs: the revision reads and parses that file only.
  const changed = "src/modules/quota/quota.test.ts";
  editFile(root, changed, (text) => text.replace("зберігає незалежний залишок акаунтів", "зберігає залишок"));
  const edited = indexOf(workingTreeSource(root));
  const stats: IndexStats = { read: 0, parsed: 0, reused: 0 };
  const base = indexOf(revision(root), { reuse: edited, stats });
  assert.deepEqual(base, indexOf(revision(root)));
  assert.deepEqual(stats, { read: 1, parsed: 1, reused: files - 1 });

  // The working tree reads every file to know its key, and parses only what differs.
  const again: IndexStats = { read: 0, parsed: 0, reused: 0 };
  assert.deepEqual(indexOf(workingTreeSource(root), { reuse: base, stats: again }), edited);
  assert.deepEqual(again, { read: files, parsed: 1, reused: files - 1 });
});

test("the index agrees with check on inheritance across modules, aliases, families, several contracts and vitest globals", (t) => {
  const base = [
    "/**", " * @family", " * @description A base.", " * @invariant shared Shared by all.", " */", "export interface Base {}",
  ].join("\n");
  const root = designProject(t, {
    a: mdx(base, contract("Alpha", "run(): void;", "@invariant own Its own.").replace("export interface Alpha {", "export interface Alpha extends Base {")),
    b: ["# B", "", "Prose.", "", "```ts design", 'import type { Alpha as First } from "../a/a.cage.mdx";', contract("Beta", "run(): void;", "@invariant mine Mine.").replace("export interface Beta {", "export interface Beta extends First {"), "```", ""].join("\n"),
  }, {
    ...VITEST,
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true, allowImportingTsExtensions: true, types: ["vitest/globals"] } }),
    ".cage/config.json": JSON.stringify({ version: 1, testAdapter: "vitest" }),
    "src/a/a.test.ts": [
      "/** @tests Alpha Beta */",
      'describe("both", () => {',
      "  /** @covers own mine shared */",
      '  it("covers", () => { expect(1).toBe(1); });',
      "  /** @covers shared */",
      '  it.each([1, 2])("case %s", () => { expect(1).toBe(1); });',
      "});",
      "/** @tests Beta */",
      'describe("beta", () => {',
      "  /** @covers own shared */",
      '  it.skip("inherited", () => { expect(1).toBe(1); });',
      "});",
      "",
    ].join("\n"),
  });
  const index = indexOf(workingTreeSource(root));
  const found = checkFinds(root);
  assert.deepEqual(guaranteeKeys(index), found.guarantees);
  assert.deepEqual(linkKeys(index), found.links);
  assert.deepEqual(found.guarantees, new Set(["Alpha.own", "Alpha.shared", "Beta.mine", "Beta.own", "Beta.shared"]));
  assert.equal(resolveGuarantees(index).links.find((link) => link.title.at(-1) === "inherited")?.status, "skipped");
});

const designDoc = (title: string, ...lines: string[]) => [`# ${title}`, "", "Prose.", "", "```ts design", ...lines, "```", ""].join("\n");
const family = (name: string, invariant: string) => ["/**", " * @family", ` * @description ${name}.`, ` * @invariant ${invariant}`, " */", `export interface ${name} {}`].join("\n");

test("a family named by @tests links nothing, and a test that names one with a contract is not read, as in check", (t) => {
  const root = designProject(t, {
    a: mdx(family("Base", "shared Shared."), contract("Alpha", "run(): void;", "@invariant own Its own.").replace("export interface Alpha {", "export interface Alpha extends Base {")),
  }, {
    "src/a/a.test.ts": [
      'import { describe, it } from "node:test";',
      "/** @tests Base */",
      'describe("family", () => {', "  /** @covers shared */", '  it("family alone", () => { void 0; });', "});",
      "/** @tests Alpha Base */",
      'describe("with the family", () => {', "  /** @covers own */", '  it("both", () => { void 0; });', "});",
      "/** @tests Alpha */",
      'describe("alpha", () => {', "  /** @covers own shared */", '  it("alpha alone", () => { void 0; });', "});",
      "",
    ].join("\n"),
  });
  const index = indexOf(workingTreeSource(root));
  const found = checkFinds(root);
  assert.deepEqual(linkKeys(index), found.links);
  assert.deepEqual(found.links, new Set(["Alpha.own src/a/a.test.ts alpha > alpha alone", "Alpha.shared src/a/a.test.ts alpha > alpha alone"]));
});

test("inheritance goes through @data interfaces and the imports of every document of a module, never through a package", (t) => {
  const helper = contract("Helper", "help(): void;", "@invariant helps It helps.");
  const root = designProject(t, {
    // Through data: Gamma extends Shape, a @data interface that extends the contract Base.
    a: mdx(contract("Base", "run(): void;", "@invariant b Base."), ["/**", " * @data", " * @description A shape.", " */", "export interface Shape extends Base {}"].join("\n"), contract("Gamma", "go(): void;", "@invariant g Gamma.").replace("export interface Gamma {", "export interface Gamma extends Shape {")),
    // The alias is imported in one document of the module, used in the other.
    b: designDoc("B", 'import type { Base as First } from "../a/a.cage.mdx";', "/**", " * @data", " * @description Unused.", " */", "export type Unused = string;"),
    // A package's type with the name of a design contract: not that contract.
    c: designDoc("C", 'import type { Helper as H } from "lib";', contract("Delta", "act(): void;", "@invariant d Delta.").replace("export interface Delta {", "export interface Delta extends H {")),
    h: mdx(helper),
  }, {
    "src/b/b2.cage.mdx": designDoc("B2", contract("Beta", "jump(): void;", "@invariant beta Beta.").replace("export interface Beta {", "export interface Beta extends First {")),
    "node_modules/lib/package.json": JSON.stringify({ name: "lib", version: "1.0.0", types: "index.d.ts" }),
    "node_modules/lib/index.d.ts": "export interface Helper { assist(): void; }\n",
  });
  const index = indexOf(workingTreeSource(root));
  const found = checkFinds(root);
  assert.deepEqual(guaranteeKeys(index), found.guarantees);
  for (const expected of ["Gamma.b", "Beta.b"]) assert.ok(found.guarantees.has(expected), expected);
  assert.ok(!found.guarantees.has("Delta.helps"));
});

test("a rule bound to a contract of another module, or to two carriers, is no guarantee, and a test naming an unknown contract links nothing", (t) => {
  const root = designProject(t, {
    a: mdx(contract("Alpha", "run(): void;", "@invariant own Its own.")),
    b: ["# B", "", "Prose.", "", "```gherkin design", "Feature: B", "", "  @Alpha", "  Rule: elsewhere — bound across modules", "", "```", "", "```ts design", contract("Beta", "run(): void;", "@invariant mine Mine."), "```", ""].join("\n"),
  }, {
    "src/a/a.test.ts": ['import { describe, it } from "node:test";', "/** @tests Alpha Missing */", 'describe("x", () => {', "  /** @covers own */", '  it("unknown named", () => { void 0; });', "});", ""].join("\n"),
  });
  const index = indexOf(workingTreeSource(root));
  assert.deepEqual(guaranteeKeys(index), new Set(["Alpha.own", "Beta.mine"]));
  assert.deepEqual(linkKeys(index), new Set());

  editFile(root, "src/b/b.cage.mdx", (text) => text.replace("  @Alpha\n", "  @Alpha @Beta\n"));
  const twice = indexOf(workingTreeSource(root)).documents.find((document) => document.file === "src/b/b.cage.mdx")!;
  assert.match(twice.problems.join("\n"), /^a Gherkin rule is not bound to exactly one carrier: /m);
});

test("what a test file links does not depend on which other files are read with it", (t) => {
  const root = designProject(t, { a: mdx(contract("Alpha", "run(): void;", "@invariant own Its own.")) }, {
    ...VITEST,
    ".cage/config.json": JSON.stringify({ version: 1, testAdapter: "vitest" }),
    "src/a/g.test.ts": ["/** @tests Alpha */", 'describe("g", () => {', "  /** @covers own */", '  it("global it", () => { expect(1).toBe(1); });', "});", ""].join("\n"),
    // A script that declares its own `it`: it must not bind in g's file.
    "src/a/h.test.ts": ["/** @tests Alpha */", "function it(title: string, run: () => void) { void title; void run; }", 'it("h", () => {});', ""].join("\n"),
  });
  initRepository(root);
  editFile(root, "src/a/g.test.ts", (text) => text.replace("global it", "global it, edited"));
  const full = indexOf(workingTreeSource(root));
  const reused = indexOf(workingTreeSource(root), { reuse: indexOf(revision(root)) });
  assert.deepEqual(reused, full);
  assert.ok([...linkKeys(full)].includes("Alpha.own src/a/g.test.ts g > global it, edited"));
});

test("an entry is reused only for the same test adapter, and never one whose bytes could not be read", (t) => {
  const root = designProject(t, { a: mdx(contract("Alpha", "run(): void;", "@invariant own Its own.")) }, {
    ...VITEST,
    ".cage/config.json": JSON.stringify({ version: 1, testAdapter: "vitest" }),
    "src/a/a.test.ts": ["/** @tests Alpha */", 'describe("a", () => {', "  /** @covers own */", '  it("linked", () => { expect(1).toBe(1); });', "});", ""].join("\n"),
  });
  initRepository(root);
  // The working tree reads the same test with node:test: the vitest entry is not its entry.
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, testAdapter: "node:test" }));
  const vitest = indexOf(revision(root));
  assert.equal(linkKeys(vitest).size, 1);
  assert.deepEqual(indexOf(workingTreeSource(root), { reuse: vitest }), indexOf(workingTreeSource(root)));
  assert.equal(linkKeys(indexOf(workingTreeSource(root))).size, 0);

  // The test's blob is gone from the object store: the revision's entry has the key and a problem, and the working
  // tree, with the same bytes, still reads and parses its own.
  writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, testAdapter: "vitest" }));
  const object = git(root, "rev-parse", "HEAD:src/a/a.test.ts").trim();
  fs.rmSync(path.join(root, ".git", "objects", object.slice(0, 2), object.slice(2)));
  const broken = indexOf(revision(root));
  const entry = broken.testFiles.find((file) => file.file === "src/a/a.test.ts")!;
  assert.equal(entry.key, object);
  assert.match(entry.problems[0], /^cannot read the source file: /);
  const stats: IndexStats = { read: 0, parsed: 0, reused: 0 };
  assert.deepEqual(indexOf(workingTreeSource(root), { reuse: broken, stats }), indexOf(workingTreeSource(root)));
  assert.equal(linkKeys(indexOf(workingTreeSource(root), { reuse: broken })).size, 1);
});

test("a directory whose name no path can spell is one unusable entry on both sides", (t) => {
  const root = designProject(t, { a: mdx(contract("Alpha", "run(): void;", "@invariant own Its own.")) }, {
    "src/back\\slash/x/x.cage.mdx": mdx(contract("Hidden", "run(): void;", "@invariant h Hidden.")),
    "src/back\\slash/x/y.test.ts": "/** @tests Hidden */\n",
  });
  initRepository(root);
  const working = indexOf(workingTreeSource(root));
  assert.deepEqual(working.unusable, ["src/back\\slash"]);
  assert.deepEqual(indexOf(revision(root)), working);
});

test("a configuration that is a link is followed in a revision inside the commit, and a link out of it is a problem", (t) => {
  const repo = scratchDirectory(t, "guarantees");
  const project = path.join(repo, "apps", "p");
  writeFile(repo, "shared/cage.json", JSON.stringify({ version: 1, tests: ["src/**/*.spec.ts"] }));
  writeFile(project, "src/a/a.cage.mdx", mdx(contract("Alpha", "run(): void;", "@invariant own Its own.")));
  writeFile(project, "src/a/a.spec.ts", ['import { describe, it } from "node:test";', "/** @tests Alpha */", 'describe("a", () => {', "  /** @covers own */", '  it("linked", () => { void 0; });', "});", ""].join("\n"));
  fs.mkdirSync(path.join(project, ".cage"));
  fs.symlinkSync("../../../shared/cage.json", path.join(project, ".cage/config.json"));
  initRepository(repo);
  const base = indexOf(revision(project));
  assert.deepEqual(base.config.tests, ["src/**/*.spec.ts"]);
  assert.deepEqual(base, indexOf(workingTreeSource(project)));
  assert.equal(linkKeys(base).size, 1);

  // Out of the repository, and in a circle: a problem that names the link and its target.
  fs.rmSync(path.join(project, ".cage/config.json"));
  fs.symlinkSync("../../../../outside.json", path.join(project, ".cage/config.json"));
  commit(repo, "a link out");
  assert.deepEqual(buildGuaranteeIndex(ts, revision(project)), { problem: "cannot read the configuration: .cage/config.json is a link to ../../../../outside.json, which leaves the repository", file: ".cage/config.json" });
  fs.rmSync(path.join(project, ".cage/config.json"));
  fs.symlinkSync("config.json", path.join(project, ".cage/config.json"));
  commit(repo, "a link to itself");
  const circle = buildGuaranteeIndex(ts, revision(project));
  assert.ok("problem" in circle && circle.problem.includes(".cage/config.json: more than 8 links in a row"), JSON.stringify(circle));
});
