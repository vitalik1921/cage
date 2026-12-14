import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { CheckReport } from "../src/check.ts";
import { LOCK_FILE } from "../src/locks.ts";
import { cli, cliWithStdin, contract, data, designFile, designProject, editFile, mdx, readFile, writeFile } from "./helpers.ts";

const QUOTA = contract("Quota", "take(account: AccountId): boolean;", "@final", "@invariant empty Порожня квота відмовляє.");
const STORE = contract("Store", "get(key: string): string | null;", "@extendable", "@invariant miss Невідомий ключ дає null.");
const ACCOUNT_ID = data("AccountId").replace(" * @data", " * @data\n * @final");

/**
 * A design project that is its own Git repository, with its locks recorded
 * and committed on `main`; `project` is where the project is in the
 * repository, for a project inside a larger one.
 */
function repository(t: TestContext, project = "."): { repo: string; root: string } {
  const root = designProject(t, { m: mdx(ACCOUNT_ID, QUOTA, STORE) });
  const repo = path.resolve(root, project === "." ? "." : path.join(...project.split("/").map(() => "..")));
  if (project !== ".") {
    // Move the project down into the repository directory that the caller named.
    const moved = path.join(root, "..", `${path.basename(root)}-repo`);
    fs.mkdirSync(path.join(moved, path.dirname(project)), { recursive: true });
    fs.renameSync(root, path.join(moved, project));
    t.after(() => fs.rmSync(moved, { recursive: true, force: true }));
    return setUp(path.join(moved, project), moved);
  }
  return setUp(root, repo);
}

function setUp(root: string, repo: string): { repo: string; root: string } {
  git(repo, "init", "--quiet", "--initial-branch=main");
  // Never let a test's git commands reach the harness's own repository.
  assert.equal(fs.realpathSync(git(repo, "rev-parse", "--show-toplevel").trim()), fs.realpathSync(repo));
  assert.equal(cli(root, "lock").code, 0);
  commit(repo, "designs and locks");
  return { repo, root };
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
const commit = (repo: string, message: string) => {
  git(repo, "add", "--all");
  git(repo, "commit", "--quiet", "--message", message);
};

function check(root: string, ...args: string[]): { code: number; report: CheckReport } {
  const { code, stdout, stderr } = cli(root, "check", "--phase", "design", "--format", "json", ...args);
  assert.equal(stderr, "");
  return { code, report: JSON.parse(stdout) };
}
const problems = (root: string, ...args: string[]) => check(root, ...args).report.diagnostics.map(({ code, message, file }) => ({ code, message, file }));
const change = (root: string, from: string, to: string) => editFile(root, designFile("m"), (s) => s.replace(from, to));
/** Takes the entry of a declaration out of the lock file, the way a lock is lifted by hand. */
const unlock = (root: string, name: string) => {
  const file = JSON.parse(readFile(root, LOCK_FILE));
  writeFile(root, LOCK_FILE, JSON.stringify({ ...file, locks: file.locks.filter((entry: { name: string }) => entry.name !== name) }));
};

test("--base compares the lock file with the one at a revision, and says so in the report", (t) => {
  const { root } = repository(t);
  const { code, report } = check(root, "--base", "main");
  assert.equal(code, 0);
  assert.equal(report.scope.lockBase, "main");
  assert.deepEqual(report.diagnostics, []);
  assert.equal(check(root).report.scope.lockBase, null);
  assert.ok(cli(root, "check", "--phase", "design", "--base", "HEAD").stdout.endsWith("(project). Locks compared with HEAD.\n"));
});

/** @tests Cli
 * @covers locks */
test("a lock lifted by editing the lock file passes locally and fails against the base", (t) => {
  const { root } = repository(t);
  change(root, "take(account: AccountId): boolean;", "take(account: AccountId): number;");
  unlock(root, "Quota");
  assert.equal(cli(root, "lock").code, 0);
  assert.equal(check(root).code, 0);

  const against = check(root, "--base", "main");
  assert.equal(against.code, 1);
  assert.deepEqual(against.report.diagnostics.map(({ code, message, file, contract }) => ({ code, message, file, contract })), [
    {
      code: "E_LOCK_BASE",
      message: 'Contract "Quota" of src/m is `@final` on main\n`take` changed; it was: take(account: AccountId): boolean;',
      file: LOCK_FILE,
      contract: "Quota",
    },
  ]);

  // Gone altogether: tag and entry removed.
  change(root, " * @final\n * @invariant empty", " * @invariant empty");
  unlock(root, "Quota");
  assert.equal(check(root).code, 0);
  assert.deepEqual(problems(root, "--base", "main"), [
    { code: "E_LOCK_BASE", message: `Contract "Quota" of src/m is \`@final\` on main, gone from ${LOCK_FILE}`, file: LOCK_FILE },
  ]);
});

test("against the base an @extendable lock may grow and get stricter, not looser", (t) => {
  const { root } = repository(t);
  change(root, "  get(key: string): string | null;", "  get(key: string): string | null;\n  put(key: string, value: string): void;");
  change(root, " * @invariant miss Невідомий ключ дає null.", " * @invariant miss Невідомий ключ дає null.\n * @invariant trim Ключ порівнюється як є.");
  assert.equal(cli(root, "lock").code, 0);
  assert.deepEqual(problems(root, "--base", "main"), []);
  commit(root, "Store grew");

  // Stricter: an extendable declaration becomes final, keeping what was locked.
  change(root, " * @extendable", " * @final");
  unlock(root, "Store");
  assert.equal(cli(root, "lock").code, 0);
  assert.deepEqual(problems(root, "--base", "main"), []);
  commit(root, "Store is final");

  // Looser: final back to extendable, or a recorded member changed.
  change(root, " * @final\n * @invariant miss", " * @extendable\n * @invariant miss");
  unlock(root, "Store");
  assert.equal(cli(root, "lock").code, 0);
  assert.deepEqual(problems(root, "--base", "main"), [
    { code: "E_LOCK_BASE", message: 'Contract "Store" of src/m is `@final` on main\nit is `@final` there and `@extendable` here', file: LOCK_FILE },
  ]);
  change(root, "put(key: string, value: string): void;", "put(key: string, value: string): boolean;");
  unlock(root, "Store");
  assert.equal(cli(root, "lock").code, 0);
  assert.deepEqual(problems(root, "--base", "HEAD~1").map(({ code, message }) => ({ code, message })), [
    {
      code: "E_LOCK_BASE",
      message: 'Contract "Store" of src/m is `@extendable` on HEAD~1\n`put` changed; it was: put(key: string, value: string): void;',
    },
  ]);
});

test("a base without a lock file requires nothing; an unknown revision is an environment error", (t) => {
  const { root } = repository(t);
  fs.rmSync(path.join(root, LOCK_FILE));
  commit(root, "no lock file");
  change(root, " * @final\n * @invariant empty", " * @invariant empty");
  change(root, " * @extendable", "");
  change(root, " * @data\n * @final", " * @data");
  assert.equal(check(root, "--base", "HEAD").code, 0);

  const unknown = check(root, "--base", "origin/nowhere");
  assert.equal(unknown.code, 2);
  assert.deepEqual(unknown.report.diagnostics.map(({ code, message, file }) => ({ code, message, file })), [
    {
      code: "E_ENVIRONMENT",
      message: 'Cannot compare the locks with "origin/nowhere": it is not a commit of this repository; in CI the branch may need to be fetched first.',
      file: LOCK_FILE,
    },
  ]);
  assert.equal(unknown.report.scope.lockBase, "origin/nowhere");
});

test("a project inside a larger repository is compared by its own path", (t) => {
  const { root, repo } = repository(t, "apps/api");
  assert.notEqual(root, repo);
  assert.deepEqual(problems(root, "--base", "main"), []);
  change(root, "take(account: AccountId): boolean;", "take(account: AccountId): number;");
  unlock(root, "Quota");
  assert.equal(cli(root, "lock").code, 0);
  assert.deepEqual(problems(root, "--base", "main").map(({ code }) => code), ["E_LOCK_BASE"]);
});

test("--base is an option of check, with a revision", (t) => {
  const { root } = repository(t);
  const lock = cli(root, "lock", "--base", "main");
  assert.equal(lock.code, 2);
  assert.match(lock.stderr, /--base is an option of the check and gate commands/);
  const empty = cli(root, "check", "--base", "");
  assert.equal(empty.code, 2);
  assert.match(empty.stderr, /--base needs a Git revision/);
});

/** What `JSON.parse` says about a text, as the harness reports it after the lock file's name. */
const jsonError = (text: string) => {
  try {
    JSON.parse(text);
  } catch (cause) {
    return (cause as Error).message;
  }
  assert.fail(`${text} parsed`);
};
const removeLockFile = (root: string) => fs.rmSync(path.join(root, LOCK_FILE), { recursive: true });

/** @tests Cli
 * @covers locks */
test("a lock file at the base that cannot be parsed is a configuration error", (t) => {
  const { root } = repository(t);
  const recorded = readFile(root, LOCK_FILE);
  for (const broken of ["{ not json", JSON.stringify({ version: 2, locks: [] })]) {
    writeFile(root, LOCK_FILE, broken);
    commit(root, "broken lock file");
    writeFile(root, LOCK_FILE, recorded);
    const { code, report } = check(root, "--base", "HEAD");
    assert.equal(code, 2);
    const reason = broken.startsWith("{ not") ? jsonError(broken) : 'expected { "version": 1, "locks": [...] } as written by `cage lock`.';
    assert.deepEqual(report.diagnostics.map(({ code, message, file }) => ({ code, message, file })), [
      { code: "E_CONFIG", message: `The lock file of "HEAD" is not usable: ${reason}`, file: LOCK_FILE },
    ]);
  }
});

/** @tests Cli
 * @covers locks */
test("a root outside any Git repository cannot be compared with a revision", (t) => {
  const root = designProject(t, { m: mdx(ACCOUNT_ID, QUOTA, STORE) });
  assert.equal(cli(root, "lock").code, 0);
  // The scratch directory is inside the harness's own repository: git must not look above the project.
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(root);
  t.after(() => (ceiling === undefined ? delete process.env.GIT_CEILING_DIRECTORIES : (process.env.GIT_CEILING_DIRECTORIES = ceiling)));
  const { code, report } = check(root, "--base", "HEAD");
  assert.equal(code, 2);
  assert.deepEqual(report.diagnostics.map(({ code, file }) => ({ code, file })), [{ code: "E_ENVIRONMENT", file: LOCK_FILE }]);
  assert.ok(report.diagnostics[0].message.startsWith('Cannot compare the locks with "HEAD": '), report.diagnostics[0].message);
  assert.match(report.diagnostics[0].message, /not a git repository/);
});

/** @tests Cli
 * @covers locks */
test("a revision that names a tree, not a commit, is an environment error", (t) => {
  const { root } = repository(t);
  const { code, report } = check(root, "--base", "HEAD^{tree}");
  assert.equal(code, 2);
  assert.deepEqual(report.diagnostics.map(({ code, message, file }) => ({ code, message, file })), [
    {
      code: "E_ENVIRONMENT",
      message: 'Cannot compare the locks with "HEAD^{tree}": error: HEAD^{tree}^{commit}: expected commit type, but the object dereferences to tree type.',
      file: LOCK_FILE,
    },
  ]);
  assert.equal(report.scope.lockBase, "HEAD^{tree}");
});

/** @tests Cli
 * @covers locks */
test("a project in a subdirectory whose base has the directory but no lock file requires nothing", (t) => {
  const { root } = repository(t, "apps/api");
  removeLockFile(root);
  commit(root, "no lock file");
  // The lock file of the working tree, not committed, with a lock lifted: nothing at the base holds it.
  assert.equal(cli(root, "lock").code, 0);
  change(root, " * @final\n * @invariant empty", " * @invariant empty");
  unlock(root, "Quota");
  const { code, report } = check(root, "--base", "HEAD");
  assert.equal(code, 0);
  assert.deepEqual(report.diagnostics, []);
});

/** @tests Cli
 * @covers locks */
test("a project in a directory with a space and non-ASCII letters in its name is compared by its own path", (t) => {
  const { root, repo } = repository(t, "apps/мій проєкт");
  assert.equal(path.basename(root), "мій проєкт");
  assert.notEqual(root, repo);
  assert.deepEqual(problems(root, "--base", "main"), []);
  change(root, "take(account: AccountId): boolean;", "take(account: AccountId): number;");
  unlock(root, "Quota");
  assert.equal(cli(root, "lock").code, 0);
  assert.deepEqual(problems(root, "--base", "main"), [
    {
      code: "E_LOCK_BASE",
      message: 'Contract "Quota" of src/m is `@final` on main\n`take` changed; it was: take(account: AccountId): boolean;',
      file: LOCK_FILE,
    },
  ]);
});

/** @tests Cli
 * @covers locks */
test("a lock file deleted from the working tree loses every lock the base has", (t) => {
  const { root } = repository(t);
  removeLockFile(root);
  const found = problems(root, "--base", "main");
  assert.deepEqual(found.filter(({ code }) => code === "E_LOCK_BASE"), [
    { code: "E_LOCK_BASE", message: `Contract "Quota" of src/m is \`@final\` on main, gone from ${LOCK_FILE}`, file: LOCK_FILE },
    { code: "E_LOCK_BASE", message: `Contract "Store" of src/m is \`@extendable\` on main, gone from ${LOCK_FILE}`, file: LOCK_FILE },
    { code: "E_LOCK_BASE", message: `Data type "AccountId" of src/m is \`@final\` on main, gone from ${LOCK_FILE}`, file: LOCK_FILE },
  ]);
  assert.deepEqual(found.map(({ code }) => code).sort(), ["E_LOCK_BASE", "E_LOCK_BASE", "E_LOCK_BASE", "E_LOCK_MISSING", "E_LOCK_MISSING", "E_LOCK_MISSING"]);
  // Without a base only the declarations not recorded are reported.
  assert.deepEqual(problems(root).map(({ code }) => code), ["E_LOCK_MISSING", "E_LOCK_MISSING", "E_LOCK_MISSING"]);
});

/** @tests Cli
 * @covers locks */
test("the base is read from the commit, never from the working tree or the index", (t) => {
  // The base has no lock file; the index has one with every lock, the working tree one with Quota lifted.
  const { root } = repository(t);
  removeLockFile(root);
  commit(root, "no lock file");
  assert.equal(cli(root, "lock").code, 0);
  git(root, "add", "--", LOCK_FILE);
  change(root, " * @final\n * @invariant empty", " * @invariant empty");
  unlock(root, "Quota");
  assert.deepEqual(problems(root, "--base", "HEAD"), []);

  // The base has every lock; a staged edit that lifts Quota is not the base.
  const other = repository(t).root;
  change(other, " * @final\n * @invariant empty", " * @invariant empty");
  unlock(other, "Quota");
  git(other, "add", "--", LOCK_FILE);
  assert.deepEqual(problems(other, "--base", "HEAD"), [
    { code: "E_LOCK_BASE", message: `Contract "Quota" of src/m is \`@final\` on HEAD, gone from ${LOCK_FILE}`, file: LOCK_FILE },
  ]);
});

/** @tests Cli
 * @covers locks */
test("the base is compared even when a design has errors", (t) => {
  const { root } = repository(t);
  change(root, " * @invariant empty", " * @bogus x\n * @invariant empty");
  unlock(root, "Quota");
  const { code, report } = check(root, "--base", "main");
  assert.equal(code, 1);
  assert.deepEqual(report.diagnostics.map(({ code, message, file }) => ({ code, message, file })), [
    { code: "E_LOCK_BASE", message: `Contract "Quota" of src/m is \`@final\` on main, gone from ${LOCK_FILE}`, file: LOCK_FILE },
    { code: "E_UNKNOWN_TAG", message: "`@bogus`", file: designFile("m") },
  ]);
  assert.deepEqual(problems(root).map(({ code }) => code), ["E_UNKNOWN_TAG"]);
});

/** @tests Cli
 * @covers locks */
test("gate --base blocks on a lock the base has", (t) => {
  const { root } = repository(t);
  change(root, " * @final\n * @invariant empty", " * @invariant empty");
  unlock(root, "Quota");
  const line = `E_LOCK_BASE: Contract "Quota" of src/m is \`@final\` on main, gone from ${LOCK_FILE} (${LOCK_FILE})`;
  // The gate counts blocks per session and project in the system's temporary directory; the test's counters go with it.
  const sessions = [`lock-base-${process.pid}`, `lock-base-none-${process.pid}`];
  const project = crypto.createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 12);
  t.after(() => { for (const session of sessions) fs.rmSync(path.join(os.tmpdir(), `cage-gate-${session.replace(/[^A-Za-z0-9_-]/g, "")}-${project}`), { force: true }); });
  const blocked = cliWithStdin(root, JSON.stringify({ session_id: sessions[0] }), "gate", "--base", "main");
  assert.equal(blocked.code, 2);
  assert.ok(blocked.stderr.includes(`${line}\n`), blocked.stderr);
  const without = cliWithStdin(root, JSON.stringify({ session_id: sessions[1] }), "gate");
  assert.ok(!without.stderr.includes("E_LOCK_BASE"), without.stderr);
});

/** @tests Cli
 * @covers locks */
test("a lock file that is a symbolic link or a directory at the base is not usable", (t) => {
  const { root } = repository(t);
  const recorded = readFile(root, LOCK_FILE);
  // A link is stored as the text of its target, and that text is what is parsed.
  writeFile(root, ".cage/real.json", recorded);
  removeLockFile(root);
  fs.symlinkSync("real.json", path.join(root, LOCK_FILE));
  commit(root, "lock file as a link");
  removeLockFile(root);
  writeFile(root, LOCK_FILE, recorded);
  const linked = check(root, "--base", "HEAD");
  assert.equal(linked.code, 2);
  assert.deepEqual(linked.report.diagnostics.map(({ code, message, file }) => ({ code, message, file })), [
    { code: "E_CONFIG", message: `The lock file of "HEAD" is not usable: ${jsonError("real.json")}`, file: LOCK_FILE },
  ]);

  // A directory: not a file to parse.
  removeLockFile(root);
  writeFile(root, `${LOCK_FILE}/inner.json`, recorded);
  commit(root, "lock file as a directory");
  removeLockFile(root);
  writeFile(root, LOCK_FILE, recorded);
  const short = git(root, "rev-parse", "HEAD").trim().slice(0, 12);
  const directory = check(root, "--base", "HEAD");
  assert.equal(directory.code, 2);
  assert.deepEqual(directory.report.diagnostics.map(({ code, message, file }) => ({ code, message, file })), [
    { code: "E_CONFIG", message: `The lock file of "HEAD" is not usable: it is a directory in HEAD (${short})`, file: LOCK_FILE },
  ]);
});

/** @tests Cli
 * @covers locks */
test("a revision without the lock file requires nothing, and one that cannot be read is an environment error", (t) => {
  const { root } = repository(t);
  // The revision's lock file object is gone from the object store: the revision exists, its file cannot be read.
  const object = git(root, "rev-parse", `HEAD:${LOCK_FILE}`).trim();
  fs.rmSync(path.join(root, ".git", "objects", object.slice(0, 2), object.slice(2)));
  const unreadable = check(root, "--base", "HEAD");
  assert.equal(unreadable.code, 2);
  assert.deepEqual(unreadable.report.diagnostics.map(({ code, file }) => ({ code, file })), [{ code: "E_ENVIRONMENT", file: LOCK_FILE }]);
  assert.ok(unreadable.report.diagnostics[0].message.startsWith('Cannot compare the locks with "HEAD": '), unreadable.report.diagnostics[0].message);

  // The same lock file deleted in a later commit: nothing is required.
  removeLockFile(root);
  commit(root, "no lock file");
  assert.equal(cli(root, "lock").code, 0);
  const { code, report } = check(root, "--base", "HEAD");
  assert.equal(code, 0);
  assert.deepEqual(report.diagnostics, []);
});

/** The state of a repository that a reading command must leave as it was. */
function repositoryState(repo: string) {
  // The index is read before `git status`, which could refresh it; that one does not, with optional locks off.
  const index = fs.readFileSync(path.join(repo, ".git", "index")).toString("base64");
  const read = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { index, status: read("status", "--porcelain=v1", "-z"), stash: read("stash", "list"), head: read("rev-parse", "HEAD"), branch: read("symbolic-ref", "HEAD") };
}

/** @tests Cli
 * @covers locks */
test("check --base writes nothing to the repository", (t) => {
  const { root } = repository(t);
  // A staged edit, an unstaged one and an untracked file, so that a write to any of them would show.
  change(root, " * @final\n * @invariant empty", " * @invariant empty");
  git(root, "add", "--", designFile("m"));
  unlock(root, "Quota");
  writeFile(root, "notes.txt", "untracked\n");
  const before = repositoryState(root);
  assert.equal(check(root, "--base", "main").code, 1);
  assert.equal(check(root, "--base", "nowhere").code, 2);
  assert.deepEqual(repositoryState(root), before);
});

/** @tests Cli
 * @covers locks */
test("a lock file over 1 MiB at the base is read whole", (t) => {
  const { root } = repository(t);
  // Whitespace keeps the JSON as it was; the file is larger than the 1 MiB that once cut git's output short.
  writeFile(root, LOCK_FILE, `${readFile(root, LOCK_FILE)}${" ".repeat(1024 * 1024)}\n`);
  assert.ok(fs.statSync(path.join(root, LOCK_FILE)).size > 1024 * 1024);
  commit(root, "a large lock file");
  const { code, report } = check(root, "--base", "HEAD");
  assert.equal(code, 0);
  assert.deepEqual(report.diagnostics, []);
  change(root, " * @final\n * @invariant empty", " * @invariant empty");
  unlock(root, "Quota");
  assert.deepEqual(problems(root, "--base", "HEAD"), [
    { code: "E_LOCK_BASE", message: `Contract "Quota" of src/m is \`@final\` on HEAD, gone from ${LOCK_FILE}`, file: LOCK_FILE },
  ]);
});
