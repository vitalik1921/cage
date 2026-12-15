import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { CheckReport } from "../src/check.ts";
import { openStagedView } from "../src/staged-view.ts";
import { cli, copyFixture, find, readFile, scratchDirectory, writeFile } from "./helpers.ts";

// `check --staged` is right when it prints what `check` prints in a directory that holds exactly the index's content:
// `git checkout-index --all --prefix=<scratch>/`, plus the ignored paths the project needs (copied, links kept). Most
// tests below compare the two runs (`sameAsCheckout`), and add what the state is meant to show, with positions computed
// here from the texts the test wrote.

const STAGED_LINE = "Checked the Git index (what the next commit holds), not the working tree.\n";
/** Git's variables that would point a command of the test at another repository, as a hook would set them. */
const LOCATION = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"];
const gitEnv = () => {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  for (const name of LOCATION) delete env[name];
  return env;
};

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", env: gitEnv() });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** A scratch repository on `main` holding everything under `top`, committed. */
function repository(top: string): void {
  git(top, "init", "--quiet", "--initial-branch=main");
  assert.equal(fs.realpathSync(git(top, "rev-parse", "--show-toplevel").trim()), fs.realpathSync(top));
  git(top, "add", "--all");
  git(top, "commit", "--quiet", "--message", "base");
}

/** Writes a file and stages it. */
function stage(root: string, file: string, text: string): void {
  writeFile(root, file, text);
  git(root, "add", "--", file);
}

const QUOTA_CONFIG = { version: 1, review: "off", coverage: "require", examples: "require" };

/** The quota fixture as its own repository; the configuration does not require reviews unless asked. */
function quota(t: TestContext, config: object = QUOTA_CONFIG): string {
  const root = copyFixture(t, "quota-gherkin");
  writeFile(root, ".cage/config.json", JSON.stringify(config));
  fs.rmSync(path.join(root, "review-findings.json"));
  repository(root);
  return root;
}

/** The project directory of `root` inside a checkout of its repository's index, with the ignored paths copied. */
function checkout(t: TestContext, root: string, ignored: readonly string[] = [], intentToAdd: readonly string[] = []): string {
  const top = git(root, "rev-parse", "--show-toplevel").trim();
  const prefix = git(root, "rev-parse", "--show-prefix").replace(/\n$/, "");
  const scratch = scratchDirectory(t, "staged-checkout");
  git(top, "checkout-index", "--all", `--prefix=${scratch}/`);
  // checkout-index writes an intent-to-add entry as an empty file; the commit has no such file.
  for (const file of intentToAdd) fs.rmSync(path.join(scratch, file));
  for (const file of ignored) fs.cpSync(path.join(top, file), path.join(scratch, file), { recursive: true, verbatimSymlinks: true });
  return path.join(scratch, prefix);
}

/** `check --staged` in `root` and `check` in the checkout of its index: the same exit code, stdout and stderr. */
function sameAsCheckout(t: TestContext, root: string, args: readonly string[] = [], options: { ignored?: readonly string[]; intentToAdd?: readonly string[]; checkoutRoot?: string } = {}) {
  const staged = cli(root, "check", "--staged", ...args);
  const copy = options.checkoutRoot ?? checkout(t, root, options.ignored, options.intentToAdd);
  const plain = cli(copy, "check", ...args);
  const places = (text: string) => [fs.realpathSync(copy), copy].reduce((replaced, at) => replaced.replaceAll(at, root), text);
  const json = args.includes("json");
  let shown = staged.stdout;
  if (json) {
    const report = JSON.parse(staged.stdout) as CheckReport;
    assert.equal(report.scope.staged, true);
    delete report.scope.staged;
    shown = `${JSON.stringify(report, null, 2)}\n`;
  } else {
    assert.equal(staged.stdout.split(STAGED_LINE).length, 2, staged.stdout);
    shown = staged.stdout.replace(STAGED_LINE, "");
  }
  assert.equal(staged.code, plain.code, `exit code\n${staged.stdout}\n---\n${plain.stdout}`);
  assert.equal(staged.stderr, places(plain.stderr));
  assert.equal(shown, places(plain.stdout));
  return { staged, plain: cli(root, "check", ...args) };
}

const reportOf = (run: { stdout: string }) => JSON.parse(run.stdout) as CheckReport;
const codes = (run: { stdout: string }) => reportOf(run).diagnostics.map(({ code }) => code);
const places = (run: { stdout: string }, code: string) => reportOf(run).diagnostics.filter((diagnostic) => diagnostic.code === code).map(({ file, line, column }) => ({ file, line, column }));
const at = (file: string, text: string, needle: string) => ({ file, ...find(text, needle) });

/** Every file of the checkout of the index is what the view reads at that path, byte for byte, and the view lists no other. */
function sameBytesAsCheckout(t: TestContext, root: string, skip: readonly string[] = []): void {
  const top = git(root, "rev-parse", "--show-toplevel").trim();
  const copy = checkout(t, top);
  const opened = openStagedView(root);
  assert.ok("view" in opened, JSON.stringify(opened));
  const { view } = opened;
  const listed: string[] = [];
  const walk = (directory: string) => {
    for (const entry of view.readdir(path.join(top, directory))) {
      const file = directory === "" ? entry.name : `${directory}/${entry.name}`;
      if (file === ".git" || skip.includes(file)) continue;
      if (entry.isDirectory()) walk(file);
      else listed.push(file);
    }
  };
  walk("");
  const expected: string[] = [];
  for (const entry of fs.readdirSync(copy, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = path.relative(copy, path.join(entry.parentPath, entry.name)).split(path.sep).join("/");
    expected.push(file);
    if (entry.isSymbolicLink()) {
      assert.equal(view.lstat(path.join(top, file)), "symlink", file);
      if (fs.existsSync(path.join(copy, file))) assert.deepEqual(view.readFile(path.join(top, file)), fs.readFileSync(path.join(copy, file)), file);
    } else assert.deepEqual(view.readFile(path.join(top, file)), fs.readFileSync(path.join(copy, file)), file);
  }
  assert.deepEqual(listed.sort(), expected.sort());
}

const MEMORY_QUOTA = "src/memory-quota.ts";
/** The fixture's implementation with its result and key types as aliases at the top and the bottom of the file. */
const implementation = (result: string, key: string, returns = "Promise<Result>") => [
  `type Result = ${result};`,
  "",
  "/** @implements Quota */",
  "export class MemoryQuota {",
  "  private readonly remaining: Map<string, number>;",
  "",
  "  constructor(initial: Record<string, number>) {",
  "    this.remaining = new Map(Object.entries(initial));",
  "  }",
  "",
  `  async take(accountId: Key): ${returns} {`,
  "    const left = this.remaining.get(accountId) ?? 0;",
  "    if (left <= 0) return false as never;",
  "    this.remaining.set(accountId, left - 1);",
  "    return true as never;",
  "  }",
  "}",
  "",
  `type Key = ${key};`,
  "",
].join("\n");

/** @tests Cli
 * @covers staged */
test("a partly staged implementation is judged by its staged part, both ways", (t) => {
  // The staged hunk breaks the contract, the unstaged one repairs it.
  const root = quota(t);
  stage(root, MEMORY_QUOTA, implementation("boolean", "string"));
  git(root, "commit", "--quiet", "--message", "aliases");
  const staged = implementation("number", "string");
  stage(root, MEMORY_QUOTA, staged);
  writeFile(root, MEMORY_QUOTA, implementation("number", "string", "Promise<boolean>"));
  const broken = sameAsCheckout(t, root, ["--format", "json"]);
  assert.deepEqual(places(broken.staged, "E_TYPE_MISMATCH"), [at(MEMORY_QUOTA, staged, "MemoryQuota {")]);
  assert.equal(broken.staged.code, 1);
  assert.deepEqual([broken.plain.code, codes(broken.plain)], [0, []]);

  // The reverse: the committed file is broken, the staged hunk repairs it, an unstaged one breaks it again.
  const reverse = quota(t);
  stage(reverse, MEMORY_QUOTA, implementation("number", "string"));
  git(reverse, "commit", "--quiet", "--message", "broken");
  stage(reverse, MEMORY_QUOTA, implementation("boolean", "string"));
  const unstaged = implementation("boolean", "number");
  writeFile(reverse, MEMORY_QUOTA, unstaged);
  const repaired = sameAsCheckout(t, reverse, ["--format", "json"]);
  assert.deepEqual([repaired.staged.code, codes(repaired.staged)], [0, []]);
  assert.equal(repaired.plain.code, 1);
  assert.deepEqual(places(repaired.plain, "E_TYPE_MISMATCH"), [at(MEMORY_QUOTA, unstaged, "MemoryQuota {")]);
});

const DESIGN = "src/quota.cage.mdx";
const TESTS = "src/quota.test.ts";

/** @tests Cli
 * @covers staged */
test("a rule staged in a design and a link staged in a test are read from the index", (t) => {
  // A rule added in the index only; the working copy has another, unstaged edit and not the rule.
  const root = quota(t);
  const design = readFile(root, DESIGN);
  const rule = ["", "  @Quota.take", "  Rule: refund — a refused request consumes nothing", "    Example: a refused request leaves the quota as it was", "      Given account \"a\" has zero sends", "      When a send is requested for \"a\"", "      Then account \"a\" still has zero sends"].join("\n");
  const withRule = design.replace("\n```\n\n## Glossary", `${rule}\n\`\`\`\n\n## Glossary`);
  assert.notEqual(withRule, design);
  stage(root, DESIGN, withRule);
  writeFile(root, DESIGN, design.replace("- **Send** — one unit", "- **Send** — exactly one unit"));
  const ruled = sameAsCheckout(t, root, ["--format", "json"]);
  assert.deepEqual(places(ruled.staged, "E_TEST_MISSING"), [at(DESIGN, withRule, "Rule: refund")]);
  assert.deepEqual(codes(ruled.plain), []);

  // A @covers link staged with an empty test; the test's body is written in the working copy only.
  const linked = quota(t);
  const tests = readFile(linked, TESTS);
  const empty = tests.replace("  /** @covers consume */\n", "").replace(/(it\("takes exactly one send", async \(\) => \{)[\s\S]*?\n  \}\);/, "$1});");
  stage(linked, TESTS, empty);
  git(linked, "commit", "--quiet", "--message", "an empty test without its link");
  const link = empty.replace('  it("takes exactly one send"', '  /** @covers consume */\n  it("takes exactly one send"');
  stage(linked, TESTS, link);
  writeFile(linked, TESTS, tests);
  const covered = sameAsCheckout(t, linked, ["--format", "json"]);
  assert.deepEqual(places(covered.staged, "E_TEST_INACTIVE").map(({ file }) => file), [DESIGN]);
  assert.equal(reportOf(covered.staged).counts.activeTestDeclarations, 1);
  assert.deepEqual([covered.plain.code, codes(covered.plain), reportOf(covered.plain).counts.activeTestDeclarations], [0, [], 2]);
});

/** @tests Cli
 * @covers staged */
test("untracked files are invisible, a staged file is visible, a staged deletion is gone and an unstaged one is not", (t) => {
  const root = quota(t);
  const tests = readFile(root, TESTS);
  // Untracked: a design of another module, an implementation of Quota and a test file.
  writeFile(root, "src/extra/extra.cage.mdx", ["# Extra", "", "```ts design", "/**", " * @contract", " * @description Extra.", " * @invariant runs It runs.", " */", "export interface Extra {", "  run(): void;", "}", "```", ""].join("\n"));
  writeFile(root, "src/other-quota.ts", '/** @implements Quota */\nexport class OtherQuota {\n  async take(accountId: string): Promise<boolean> {\n    return accountId === "";\n  }\n}\n');
  writeFile(root, "src/untracked.test.ts", tests.replace('describe("MemoryQuota"', 'describe("Untracked"'));
  // Staged: a new test file. Staged for deletion and still on disk: the fixture's tests. Deleted on disk only: the implementation.
  stage(root, "src/staged.test.ts", tests.replace('describe("MemoryQuota"', 'describe("Staged"'));
  git(root, "rm", "--cached", "--quiet", "--", TESTS);
  assert.ok(fs.existsSync(path.join(root, TESTS)));
  fs.rmSync(path.join(root, MEMORY_QUOTA));

  const { staged, plain } = sameAsCheckout(t, root, ["--format", "json"]);
  const report = reportOf(staged);
  assert.deepEqual(report.scope.designFiles, [DESIGN]);
  assert.deepEqual(report.index?.contracts.map(({ name, implementations }) => [name, implementations?.map(({ name: implemented, location }) => [implemented, location.file])]), [["Quota", [["MemoryQuota", MEMORY_QUOTA]]]]);
  assert.equal(report.counts.testDeclarations, 2);
  assert.deepEqual([staged.code, codes(staged)], [0, []]);
  // The working tree has all of them, and not the implementation.
  const working = reportOf(plain);
  assert.deepEqual(working.scope.designFiles, [DESIGN, "src/extra/extra.cage.mdx"]);
  assert.ok(codes(plain).includes("E_IMPLEMENTATION_MISSING"), plain.stdout);
  assert.equal(working.counts.testDeclarations, 6);
  sameBytesAsCheckout(t, root);
});

const LOCK = ".cage/lock.json";

/** @tests Cli
 * @covers staged */
test("the configuration, the review and lock files, .cageignore and tsconfig with its extends are read from the index", (t) => {
  // .cage/config.json: the index does not require reviews, the working copy does.
  const configured = quota(t, { ...QUOTA_CONFIG, review: "require" });
  stage(configured, ".cage/config.json", JSON.stringify(QUOTA_CONFIG));
  writeFile(configured, ".cage/config.json", JSON.stringify({ ...QUOTA_CONFIG, review: "require" }));
  const config = sameAsCheckout(t, configured, ["--format", "json"]);
  assert.deepEqual([config.staged.code, codes(config.staged)], [0, []]);
  assert.deepEqual(codes(config.plain), ["E_REVIEW_MISSING"]);

  // .cage/review.json: a review recorded in the working tree and not staged does not count; one staged and then
  // removed from the working tree does.
  const reviewed = quota(t, { ...QUOTA_CONFIG, review: "require" });
  const packet = cli(reviewed, "review", "Quota", "--format", "json");
  const { fingerprint } = (JSON.parse(packet.stdout) as { contracts: { fingerprint: string }[] }).contracts[0];
  const findings = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures/quota-gherkin/review-findings.json"), "utf8"));
  const verdicts = path.join(scratchDirectory(t, "staged-verdicts"), "verdicts.json");
  fs.writeFileSync(verdicts, JSON.stringify({ version: 1, verdicts: [{ contract: "Quota", fingerprint, findings }] }));
  assert.equal(cli(reviewed, "review", "--record", verdicts).code, 0);
  const unstagedReview = sameAsCheckout(t, reviewed, ["--format", "json"]);
  assert.deepEqual(codes(unstagedReview.staged), ["E_REVIEW_MISSING"]);
  assert.deepEqual(codes(unstagedReview.plain), []);
  git(reviewed, "add", "--", ".cage/review.json");
  fs.rmSync(path.join(reviewed, ".cage/review.json"));
  const stagedReview = sameAsCheckout(t, reviewed, ["--format", "json"]);
  assert.deepEqual([stagedReview.staged.code, codes(stagedReview.staged)], [0, []]);
  assert.deepEqual(codes(stagedReview.plain), ["E_REVIEW_MISSING"]);

  // .cage/lock.json: a staged lock file that is not JSON; the working tree has none.
  const locked = quota(t);
  stage(locked, LOCK, "{");
  fs.rmSync(path.join(locked, LOCK));
  const lock = sameAsCheckout(t, locked, ["--format", "json"]);
  assert.deepEqual(reportOf(lock.staged).diagnostics.map(({ code, file }) => [code, file]), [["E_CONFIG", LOCK]]);
  assert.deepEqual(codes(lock.plain), []);

  // .cageignore: an undesigned export that the index's ignore file lists and the working copy's does not.
  const ignoring = quota(t);
  stage(ignoring, "src/helper.ts", "export function helper(): number {\n  return 1;\n}\n");
  stage(ignoring, "src/.cageignore", "helper.ts\n");
  writeFile(ignoring, "src/.cageignore", "# nothing\n");
  const ignore = sameAsCheckout(t, ignoring, ["--format", "json"]);
  assert.deepEqual([ignore.staged.code, codes(ignore.staged)], [0, []]);
  assert.deepEqual(places(ignore.plain, "E_NOT_DESIGNED").map(({ file }) => file), ["src/helper.ts"]);

  // tsconfig.json: `include` narrowed in the index leaves out a global declaration the implementation uses.
  const included = quota(t);
  stage(included, "src/globals.d.ts", "declare global {\n  type Taken = Promise<boolean>;\n}\nexport {};\n");
  const taken = readFile(included, MEMORY_QUOTA).replace("async take(accountId: string): Promise<boolean>", "async take(accountId: string): Taken");
  stage(included, MEMORY_QUOTA, taken);
  git(included, "commit", "--quiet", "--message", "a global type");
  const tsconfig = readFile(included, "tsconfig.json");
  stage(included, "tsconfig.json", tsconfig.replace('"include": ["src/**/*.ts"]', '"include": ["src/*.test.ts"]'));
  writeFile(included, "tsconfig.json", tsconfig);
  const narrowed = sameAsCheckout(t, included, ["--format", "json"]);
  assert.deepEqual(places(narrowed.staged, "E_TYPESCRIPT"), [at(MEMORY_QUOTA, taken, "Taken {")]);
  assert.deepEqual(codes(narrowed.plain), []);

  // tsconfig.json `extends`: the base it names is changed in the index only.
  const extended = quota(t);
  const options = JSON.parse(readFile(extended, "tsconfig.json")) as { compilerOptions: object };
  stage(extended, "tsconfig.base.json", JSON.stringify({ compilerOptions: options.compilerOptions }, null, 2));
  stage(extended, "tsconfig.json", JSON.stringify({ extends: "./tsconfig.base.json", include: ["src/**/*.ts"] }, null, 2));
  git(extended, "commit", "--quiet", "--message", "extends");
  const base = readFile(extended, "tsconfig.base.json");
  stage(extended, "tsconfig.base.json", base.replace('"node"', '"no-such-types"'));
  writeFile(extended, "tsconfig.base.json", base);
  const extendsBase = sameAsCheckout(t, extended, ["--format", "json"]);
  assert.deepEqual(reportOf(extendsBase.staged).diagnostics.map(({ code, tsCode }) => [code, tsCode]), [["E_ENVIRONMENT", 2688]]);
  assert.equal(extendsBase.staged.code, 2);
  assert.deepEqual(codes(extendsBase.plain), []);
});

/** A workspace: a shared package linked into node_modules, with an ignored generated declaration, and an app with the quota design. */
function monorepo(t: TestContext): { top: string; app: string } {
  const top = scratchDirectory(t, "staged-monorepo");
  const fixture = path.join(import.meta.dirname, "fixtures/quota-gherkin");
  writeFile(top, "package.json", JSON.stringify({ private: true, workspaces: ["packages/*", "apps/*"] }));
  writeFile(top, ".gitignore", "node_modules/\ndist/\n");
  writeFile(top, "packages/shared/package.json", JSON.stringify({ name: "@demo/shared", version: "1.0.0", type: "module", exports: { ".": "./src/index.ts", "./generated": { types: "./dist/generated.d.ts" } } }));
  writeFile(top, "packages/shared/src/index.ts", "export type Granted = boolean;\n");
  writeFile(top, "packages/shared/dist/generated.d.ts", "export type AccountKey = string;\n");
  fs.mkdirSync(path.join(top, "node_modules/@demo"), { recursive: true });
  fs.symlinkSync("../../packages/shared", path.join(top, "node_modules/@demo/shared"));
  const app = path.join(top, "apps/app");
  fs.cpSync(fixture, app, { recursive: true });
  fs.rmSync(path.join(app, "review-findings.json"));
  writeFile(app, ".cage/config.json", JSON.stringify(QUOTA_CONFIG));
  writeFile(app, "package.json", JSON.stringify({ name: "app", private: true, type: "module", dependencies: { "@demo/shared": "1.0.0" } }));
  const source = readFile(app, MEMORY_QUOTA)
    .replace("/** @implements Quota */", 'import type { Granted } from "@demo/shared";\nimport type { AccountKey } from "@demo/shared/generated";\n\n/** @implements Quota */')
    .replace("async take(accountId: string): Promise<boolean>", "async take(accountId: AccountKey): Promise<Granted>");
  writeFile(app, MEMORY_QUOTA, source);
  repository(top);
  return { top, app };
}

/** @tests Cli
 * @covers staged */
test("in a monorepo a sibling package's staged change reaches the app, and ignored build output is read from disk", (t) => {
  const { top, app } = monorepo(t);
  assert.equal(git(top, "ls-files", "--", "node_modules", "packages/shared/dist"), "");
  assert.deepEqual([cli(app, "check").code, cli(app, "check", "--staged").code], [0, 0]);
  stage(top, "packages/shared/src/index.ts", "export type Granted = number;\n");
  writeFile(top, "packages/shared/src/index.ts", "export type Granted = boolean;\n");
  const { staged, plain } = sameAsCheckout(t, app, ["--format", "json"], { ignored: ["node_modules", "packages/shared/dist"] });
  assert.deepEqual(places(staged, "E_TYPE_MISMATCH"), [at(MEMORY_QUOTA, readFile(app, MEMORY_QUOTA), "MemoryQuota {")]);
  assert.deepEqual([plain.code, codes(plain)], [0, []]);
  // The generated declaration is never in the index: without it on disk the app's import breaks, staged or not.
  fs.rmSync(path.join(top, "packages/shared/dist"), { recursive: true });
  assert.ok(codes(cli(app, "check", "--staged", "--format", "json")).includes("E_TYPESCRIPT"));
});

/** @tests Cli
 * @covers staged */
test("renames, mode changes, links, unusual names, line-ending conversion and submodules read as a checkout of the index", (t) => {
  // A rename staged with git mv, then an unstaged edit of the renamed file that drops a test link.
  const renamed = quota(t);
  const moved = "src/quota-renamed.test.ts";
  git(renamed, "mv", TESTS, moved);
  sameAsCheckout(t, renamed);
  writeFile(renamed, moved, readFile(renamed, moved).replace("  /** @covers consume */\n", ""));
  const rename = sameAsCheckout(t, renamed, ["--format", "json"]);
  assert.deepEqual([rename.staged.code, codes(rename.staged), reportOf(rename.staged).counts.linkedInvariants], [0, [], 2]);
  assert.deepEqual(codes(rename.plain), ["E_TEST_MISSING", "E_EXAMPLE_UNLINKED"]);
  sameBytesAsCheckout(t, renamed);

  // A mode-only change, unstaged; and a link whose target the index changed.
  const linked = quota(t);
  stage(linked, "src/types/granted.ts", "export type Granted = boolean;\n");
  stage(linked, "src/types/counted.ts", "export type Granted = number;\n");
  fs.symlinkSync("types/granted.ts", path.join(linked, "src/granted.ts"));
  const source = readFile(linked, MEMORY_QUOTA).replace("/** @implements Quota */", 'import type { Granted } from "./granted.ts";\n\n/** @implements Quota */').replace("Promise<boolean>", "Promise<Granted>");
  stage(linked, MEMORY_QUOTA, source);
  git(linked, "add", "--", "src/granted.ts");
  git(linked, "commit", "--quiet", "--message", "a link");
  fs.chmodSync(path.join(linked, MEMORY_QUOTA), 0o755);
  fs.rmSync(path.join(linked, "src/granted.ts"));
  fs.symlinkSync("types/counted.ts", path.join(linked, "src/granted.ts"));
  git(linked, "add", "--", "src/granted.ts");
  fs.rmSync(path.join(linked, "src/granted.ts"));
  fs.symlinkSync("types/granted.ts", path.join(linked, "src/granted.ts"));
  const link = sameAsCheckout(t, linked, ["--format", "json"]);
  assert.deepEqual(places(link.staged, "E_TYPE_MISMATCH"), [at(MEMORY_QUOTA, source, "MemoryQuota {")]);
  assert.deepEqual(codes(link.plain), []);
  sameBytesAsCheckout(t, linked);

  // A directory and a file with spaces and non-ASCII letters, changed in the index only.
  const named = quota(t);
  const unusual = "src/naïve dir/köln types.ts";
  stage(named, unusual, "export type Granted = boolean;\n");
  const imported = readFile(named, MEMORY_QUOTA).replace("/** @implements Quota */", 'import type { Granted } from "./naïve dir/köln types.ts";\n\n/** @implements Quota */').replace("Promise<boolean>", "Promise<Granted>");
  stage(named, MEMORY_QUOTA, imported);
  git(named, "commit", "--quiet", "--message", "unusual names");
  stage(named, unusual, "export type Granted = number;\n");
  writeFile(named, unusual, "export type Granted = boolean;\n");
  // A second file read from the index, so that both come in one batch.
  const namedTests = readFile(named, TESTS);
  stage(named, TESTS, namedTests.replace('describe("MemoryQuota"', 'describe("Memory quota"'));
  writeFile(named, TESTS, namedTests);
  const unusualNames = sameAsCheckout(t, named, ["--format", "json"]);
  assert.deepEqual(places(unusualNames.staged, "E_TYPE_MISMATCH"), [at(MEMORY_QUOTA, imported, "MemoryQuota {")]);
  sameBytesAsCheckout(t, named);

  // Line endings: core.autocrlf and a text eol=crlf rule; the working files are what a checkout wrote.
  const crlf = quota(t);
  git(crlf, "config", "core.autocrlf", "true");
  stage(crlf, ".gitattributes", "*.ts text eol=crlf\n*.mdx text eol=crlf\n");
  git(crlf, "add", "--renormalize", ".");
  git(crlf, "commit", "--quiet", "--message", "line endings");
  for (const file of git(crlf, "ls-files", "-z").split("\0").filter(Boolean)) fs.rmSync(path.join(crlf, file));
  git(crlf, "checkout", "--", ".");
  assert.ok(readFile(crlf, MEMORY_QUOTA).includes("\r\n"));
  stage(crlf, MEMORY_QUOTA, readFile(crlf, MEMORY_QUOTA).replace("Promise<boolean>", "Promise<number>"));
  writeFile(crlf, MEMORY_QUOTA, readFile(crlf, MEMORY_QUOTA).replace("Promise<number>", "Promise<boolean>"));
  const crlfDesign = readFile(crlf, DESIGN);
  stage(crlf, DESIGN, crlfDesign.replace("- **Send** — one unit", "- **Send** — exactly one unit"));
  writeFile(crlf, DESIGN, crlfDesign);
  const lineEndings = sameAsCheckout(t, crlf, ["--format", "json"]);
  assert.deepEqual(places(lineEndings.staged, "E_TYPE_MISMATCH"), [at(MEMORY_QUOTA, readFile(crlf, MEMORY_QUOTA), "MemoryQuota {")]);
  sameBytesAsCheckout(t, crlf);
  const opened = openStagedView(crlf);
  assert.ok("view" in opened);
  assert.ok(opened.view.readFile(path.join(crlf, MEMORY_QUOTA)).toString("utf8").includes("Promise<number> {\r\n"));

  // A submodule: the index records only its commit; its files are read from its own working tree, staged or not.
  const outer = quota(t);
  const inner = path.join(outer, "src/vendor");
  writeFile(inner, "granted.ts", "export type Granted = boolean;\n");
  git(inner, "init", "--quiet", "--initial-branch=main");
  git(inner, "add", "--all");
  git(inner, "commit", "--quiet", "--message", "vendor");
  git(outer, "add", "src/vendor");
  assert.match(git(outer, "ls-files", "--stage", "--", "src/vendor"), /^160000 /);
  const vendored = readFile(outer, MEMORY_QUOTA).replace("/** @implements Quota */", 'import type { Granted } from "./vendor/granted.ts";\n\n/** @implements Quota */').replace("Promise<boolean>", "Promise<Granted>");
  stage(outer, MEMORY_QUOTA, vendored);
  git(outer, "commit", "--quiet", "--message", "a submodule");
  writeFile(inner, "granted.ts", "export type Granted = number;\n");
  const staged = cli(outer, "check", "--staged", "--format", "json");
  const plain = cli(outer, "check", "--format", "json");
  assert.deepEqual(places(staged, "E_TYPE_MISMATCH"), [at(MEMORY_QUOTA, vendored, "MemoryQuota {")]);
  const withoutStaged = reportOf(staged);
  delete withoutStaged.scope.staged;
  assert.equal(`${JSON.stringify(withoutStaged, null, 2)}\n`, plain.stdout);
});

/** @tests Cli
 * @covers staged */
test("an unmerged index and a root outside a Git work tree are refused, and an intent-to-add file is not in the index", (t) => {
  // Unmerged: E_ENVIRONMENT, exit 2, the path named.
  const merging = quota(t);
  git(merging, "checkout", "--quiet", "-b", "other");
  stage(merging, MEMORY_QUOTA, readFile(merging, MEMORY_QUOTA).replace("left <= 0", "left < 1"));
  git(merging, "commit", "--quiet", "--message", "other");
  git(merging, "checkout", "--quiet", "main");
  stage(merging, MEMORY_QUOTA, readFile(merging, MEMORY_QUOTA).replace("left <= 0", "left === 0"));
  git(merging, "commit", "--quiet", "--message", "main");
  const merge = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "merge", "other"], { cwd: merging, encoding: "utf8", env: gitEnv() });
  assert.notEqual(merge.status, 0);
  const unmerged = cli(merging, "check", "--staged", "--format", "json");
  assert.equal(unmerged.code, 2);
  assert.deepEqual(reportOf(unmerged).diagnostics.map(({ code, message }) => [code, message]), [["E_ENVIRONMENT", `cannot check the Git index: the index has unmerged paths, such as ${MEMORY_QUOTA}; resolve the merge first`]]);
  const text = cli(merging, "check", "--staged");
  assert.equal(text.code, 2);
  assert.ok(text.stdout.startsWith(`E_ENVIRONMENT: cannot check the Git index: the index has unmerged paths, such as ${MEMORY_QUOTA}; resolve the merge first\n`), text.stdout);

  // Not a repository: git may not look above the scratch directory.
  const outside = scratchDirectory(t, "staged-no-repository");
  fs.cpSync(path.join(import.meta.dirname, "fixtures/quota-gherkin"), outside, { recursive: true });
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(outside);
  try {
    const none = cli(outside, "check", "--staged", "--format", "json");
    assert.equal(none.code, 2);
    const [diagnostic] = reportOf(none).diagnostics;
    assert.equal(diagnostic.code, "E_ENVIRONMENT");
    assert.match(diagnostic.message, /^cannot check the Git index: fatal: not a git repository/);
  } finally {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
  }
  // A project root inside the repository's .git directory is outside the work tree.
  const repo = quota(t);
  const inGit = cli(path.join(repo, ".git"), "check", "--staged", "--format", "json");
  assert.equal(inGit.code, 2);
  assert.match(reportOf(inGit).diagnostics[0].message, /^cannot check the Git index: /);

  // Intent to add: the file is on disk and has an index entry, and the next commit does not have it.
  const intending = quota(t);
  writeFile(intending, "src/other-quota.ts", '/** @implements Quota */\nexport class OtherQuota {\n  async take(accountId: string): Promise<boolean> {\n    return accountId === "";\n  }\n}\n');
  git(intending, "add", "--intent-to-add", "--", "src/other-quota.ts");
  const intent = sameAsCheckout(t, intending, ["--format", "json"], { intentToAdd: ["src/other-quota.ts"] });
  assert.deepEqual([intent.staged.code, codes(intent.staged)], [0, []]);
  assert.ok(codes(intent.plain).includes("E_IMPLEMENTATION_DUPLICATE"));

  // Usage: only check takes it.
  const gate = cli(repo, "gate", "--staged");
  assert.equal(gate.code, 2);
  assert.match(gate.stderr, /^cage: gate has no --staged/);
  assert.deepEqual([cli(repo, "review", "--staged").code, cli(repo, "lock", "--staged").code], [2, 2]);
});

/** @tests Cli
 * @covers staged */
test("--staged combines with --base, --phase design, --phase lint, --format json and --max-diagnostics", (t) => {
  const root = quota(t);
  const design = readFile(root, DESIGN);
  // The index lost the rule `consume` and its test link; the working tree still has both.
  const without = design.replace(/\n {2}@Quota\.take\n {2}Rule: consume[\s\S]*?(?=\n```)/, "");
  assert.notEqual(without, design);
  stage(root, DESIGN, without);
  writeFile(root, DESIGN, design);
  for (const args of [["--phase", "design"], ["--phase", "design", "--format", "json"], ["--phase", "lint"], ["--max-diagnostics", "0"], ["--format", "json", "--max-diagnostics", "1"]]) sameAsCheckout(t, root, args);

  // --base: the oracle is a clone whose working tree is the index's content, so that the same base commit exists.
  const clone = scratchDirectory(t, "staged-clone");
  git(path.dirname(clone), "clone", "--quiet", root, clone);
  for (const entry of fs.readdirSync(clone)) if (entry !== ".git") fs.rmSync(path.join(clone, entry), { recursive: true });
  git(root, "checkout-index", "--all", `--prefix=${clone}/`);
  for (const args of [["--base", "main"], ["--base", "main", "--format", "json"]]) {
    const { staged, plain } = sameAsCheckout(t, root, args, { checkoutRoot: clone });
    if (args.includes("json")) {
      assert.deepEqual(reportOf(staged).base?.removed.map(({ kind, contract, id }) => [kind, contract, id]), [["guarantee", "Quota", "consume"]]);
      assert.deepEqual(reportOf(plain).base?.removed, []);
    } else assert.ok(staged.stdout.endsWith(`${STAGED_LINE}check: ${staged.stdout.split("\ncheck: ")[1]}`), staged.stdout);
  }
});

/** What a run could have written: the index (bytes and time), every working file, git's view of the status, every file in .git. */
function repositoryState(top: string): string {
  const hash = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");
  const lines: string[] = [];
  const index = path.join(top, ".git/index");
  lines.push(`index ${hash(fs.readFileSync(index))} ${fs.statSync(index).mtimeMs}`);
  for (const entry of fs.readdirSync(top, { recursive: true, withFileTypes: true })) {
    const file = path.relative(top, path.join(entry.parentPath, entry.name)).split(path.sep).join("/");
    const stats = fs.lstatSync(path.join(top, file));
    const content = entry.isSymbolicLink() ? fs.readlinkSync(path.join(top, file)) : entry.isFile() ? hash(fs.readFileSync(path.join(top, file))) : "";
    lines.push(`${file.startsWith(".git/") ? "git" : "file"} ${file} ${stats.mode} ${stats.mtimeMs} ${content}`);
  }
  lines.push(git(top, "status", "--porcelain=v2", "--untracked-files=all", "--ignored"));
  lines.push(git(top, "count-objects", "-v"));
  return lines.sort().join("\n");
}

/** @tests Cli
 * @covers staged */
test("check --staged writes nothing: not the index, not the working files, not .git", (t) => {
  const root = quota(t);
  stage(root, MEMORY_QUOTA, readFile(root, MEMORY_QUOTA).replace("Promise<boolean>", "Promise<number>"));
  writeFile(root, MEMORY_QUOTA, readFile(root, MEMORY_QUOTA).replace("left <= 0", "left < 1"));
  writeFile(root, "src/untracked.ts", "export const untracked = 1;\n");
  stage(root, "src/added.ts", "export const added = 1;\n");
  fs.rmSync(path.join(root, TESTS));
  git(root, "rm", "--cached", "--quiet", "--", "package.json");
  // Stat-dirty: touched without a change of content, so diff-files reports them and a refresh would rewrite the index.
  const later = new Date(Date.now() + 60_000);
  for (const file of [DESIGN, "tsconfig.json", ".cage/config.json"]) fs.utimesSync(path.join(root, file), later, later);
  assert.match(git(root, "diff-files", "--name-only"), new RegExp(DESIGN.replace(".", "\\.")));
  const before = repositoryState(root);
  for (const args of [[], ["--format", "json"], ["--base", "main"], ["--phase", "design"], ["--phase", "lint"]]) {
    const run = cli(root, "check", "--staged", ...args);
    assert.notEqual(run.code, 2, run.stdout + run.stderr);
    assert.equal(repositoryState(root), before, `check --staged ${args.join(" ")}`);
  }
  assert.match(git(root, "diff-files", "--name-only"), new RegExp(DESIGN.replace(".", "\\.")));
});
