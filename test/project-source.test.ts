import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { openGitRevision, workingTreeSource, type Listing, type ProjectSource } from "../src/project-source.ts";
import { scratchDirectory, writeFile } from "./helpers.ts";

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
const commit = (repo: string, message: string) => {
  git(repo, "add", "--all");
  git(repo, "commit", "--quiet", "--message", message);
};

const SPACED = "with space.txt";
const NON_ASCII = "файл.txt";

/**
 * A repository with a project at `project` ("." for the top), holding a file, a directory, a link and names
 * with a space and non-ASCII letters, at the project root and in `src/`; committed on `main`.
 */
function repository(t: TestContext, project: string): { repo: string; root: string } {
  const repo = scratchDirectory(t, "source");
  git(repo, "init", "--quiet", "--initial-branch=main");
  assert.equal(fs.realpathSync(git(repo, "rev-parse", "--show-toplevel").trim()), fs.realpathSync(repo));
  const root = path.join(repo, project);
  writeFile(repo, "outside.txt", "outside the project\n");
  for (const directory of ["", "src/"]) {
    writeFile(root, `${directory}plain.txt`, `plain in ${directory || "root"}\n`);
    writeFile(root, `${directory}${SPACED}`, "spaced\n");
    writeFile(root, `${directory}${NON_ASCII}`, "не ASCII\n");
    writeFile(root, `${directory}nested/inner.txt`, "inner\n");
    fs.symlinkSync("plain.txt", path.join(root, `${directory}link`));
  }
  commit(repo, "files");
  return { repo, root };
}

const opened = (root: string, ref: string) => {
  const result = openGitRevision(root, ref);
  assert.ok("source" in result, "problem" in result ? result.problem : "");
  return result;
};
const kinds = (listing: Listing | { problem: string }) => {
  assert.ok(!("problem" in listing), JSON.stringify(listing));
  assert.deepEqual(listing.unusable, []);
  return listing.entries.map(({ path: file, kind }) => `${kind} ${file}`).sort();
};
const text = (read: ReturnType<ProjectSource["read"]>) => {
  assert.ok(typeof read === "object" && "bytes" in read, JSON.stringify(read));
  return Buffer.from(read.bytes).toString("utf8");
};
const isProblem = (value: unknown) => typeof value === "object" && value !== null && "problem" in value && typeof value.problem === "string";

for (const project of [".", "apps/my app"]) {
  test(`both sources list a project's directories alike, at ${project === "." ? "the top of the repository" : "two levels deep"}`, (t) => {
    const { root } = repository(t, project);
    const { source } = opened(root, "main");
    const expected = (directory: string) => [`directory ${directory}nested`, `file ${directory}${NON_ASCII}`, `file ${directory}${SPACED}`, `file ${directory}plain.txt`, `symlink ${directory}link`].sort();
    for (const tree of [workingTreeSource(root), source]) {
      // The repository's own directory is in the working tree, never in a revision.
      const top = kinds(tree.list("")).filter((entry) => entry !== "directory .git");
      assert.deepEqual(top, [...expected(""), "directory src", ...(project === "." ? ["file outside.txt"] : [])].sort());
      assert.deepEqual(kinds(tree.list("src")), expected("src/"));
      assert.deepEqual(kinds(tree.list("src/nested")), ["file src/nested/inner.txt"]);
      // A directory that is not there has no children; a file outside the project is not reached.
      assert.deepEqual(tree.list("nowhere"), { entries: [], unusable: [] });
      const outside = tree.entry("outside.txt");
      if (project === ".") assert.ok(typeof outside === "object" && "kind" in outside && outside.kind === "file");
      else assert.equal(outside, "missing");
    }
  });
}

test("a revision lists what it holds: a file deleted since is there, one added since is not", (t) => {
  const { root } = repository(t, "apps/api");
  fs.rmSync(path.join(root, "src", "plain.txt"));
  writeFile(root, "src/added.txt", "new\n");
  const { source } = opened(root, "main");
  assert.ok(kinds(source.list("src")).includes("file src/plain.txt"));
  assert.ok(!kinds(source.list("src")).includes("file src/added.txt"));
  assert.equal(text(source.read("src/plain.txt")), "plain in src/\n");
  assert.equal(source.read("src/added.txt"), "missing");

  const tree = workingTreeSource(root);
  assert.ok(!kinds(tree.list("src")).includes("file src/plain.txt"));
  assert.ok(kinds(tree.list("src")).includes("file src/added.txt"));
  assert.equal(tree.read("src/plain.txt"), "missing");
  assert.equal(tree.entry("src/plain.txt"), "missing");
});

test("an unchanged file has the same bytes from both sources, and its Git id is the object's", (t) => {
  const { root } = repository(t, "apps/api");
  const { source, sha } = opened(root, "main");
  assert.equal(sha, git(root, "rev-parse", "main").trim());
  assert.match(source.label, /^main \([0-9a-f]+\)$/);
  assert.equal(workingTreeSource(root).label, "working tree");
  for (const file of ["plain.txt", `src/${NON_ASCII}`, `src/${SPACED}`]) {
    const fromGit = source.read(file);
    const fromDisk = workingTreeSource(root).read(file);
    assert.equal(text(fromGit), text(fromDisk));
    assert.ok(typeof fromGit === "object" && "id" in fromGit && typeof fromDisk === "object" && "id" in fromDisk);
    const bytes = fs.readFileSync(path.join(root, file));
    assert.equal(fromGit.id, `git:${spawnSync("git", ["hash-object", "--no-filters", "--", file], { cwd: root, encoding: "utf8" }).stdout.trim()}`);
    assert.equal(fromDisk.id, `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`);
    const entry = source.entry(file);
    assert.ok(typeof entry === "object" && "kind" in entry);
    assert.deepEqual(entry, { path: file, kind: "file", id: fromGit.id });
  }
  // A link in a revision is its stored target; in the working tree it is followed when read.
  assert.equal(text(source.read("link")), "plain.txt");
  assert.equal(text(workingTreeSource(root).read("link")), "plain in root\n");
  assert.deepEqual(workingTreeSource(root).entry("link"), { path: "link", kind: "symlink" });
});

test("a revision opened once keeps reading the commit it named when the branch moves", (t) => {
  const { repo, root } = repository(t, ".");
  const { source, sha } = opened(root, "main");
  writeFile(root, "plain.txt", "moved on\n");
  writeFile(root, "later.txt", "later\n");
  commit(repo, "the branch moves");
  assert.notEqual(git(root, "rev-parse", "main").trim(), sha);
  assert.equal(text(source.read("plain.txt")), "plain in root\n");
  assert.equal(source.read("later.txt"), "missing");
  assert.ok(!kinds(source.list("")).includes("file later.txt"));
});

test("a missing path is a value; a source that cannot be read is a problem", (t) => {
  const { root } = repository(t, "apps/api");
  const { source } = opened(root, "main");
  const tree = workingTreeSource(root);
  for (const each of [source, tree]) {
    assert.equal(each.entry("nowhere.txt"), "missing");
    assert.equal(each.read("nowhere.txt"), "missing");
    assert.equal(each.read("nested/nowhere.txt"), "missing");
    const directory = each.entry("nested");
    assert.ok(typeof directory === "object" && "kind" in directory && directory.kind === "directory" && directory.path === "nested");
    // A directory is not content.
    assert.ok(isProblem(each.read("nested")), JSON.stringify(each.read("nested")));
  }
  // In the working tree: a path through a file cannot be read.
  assert.ok(isProblem(tree.read("plain.txt/inner")));
  assert.ok(isProblem(tree.list("plain.txt")));

  // In a revision: an object gone from the store.
  const object = git(root, "rev-parse", "main:apps/api/plain.txt").trim();
  fs.rmSync(path.join(root, "..", "..", ".git", "objects", object.slice(0, 2), object.slice(2)));
  assert.ok(isProblem(opened(root, "main").source.read("plain.txt")));
  const tree2 = git(root, "rev-parse", "main:apps/api/src").trim();
  fs.rmSync(path.join(root, "..", "..", ".git", "objects", tree2.slice(0, 2), tree2.slice(2)));
  assert.ok(isProblem(opened(root, "main").source.list("src")));
});

test("only project paths in the form of diagnostics are accepted", (t) => {
  const { root } = repository(t, "apps/api");
  const { source } = opened(root, "main");
  for (const each of [source, workingTreeSource(root)]) {
    for (const file of ["../outside.txt", "src/../plain.txt", "/etc/hosts", "src\\plain.txt", "plain.txt\0", "plain\n.txt", "./plain.txt", "src//plain.txt", "src/", ""]) {
      assert.ok(isProblem(each.read(file)), `read ${JSON.stringify(file)}`);
      assert.ok(isProblem(each.entry(file)), `entry ${JSON.stringify(file)}`);
    }
    for (const directory of ["..", "../..", "/", "src/..", "src\\nested"]) assert.ok(isProblem(each.list(directory)), `list ${JSON.stringify(directory)}`);
  }
});

test("an unknown revision, one that is not a commit, and a directory outside any repository are problems", (t) => {
  const { root } = repository(t, ".");
  for (const ref of ["nowhere", "main^{tree}", `main:plain.txt`, "--output=x"]) {
    const result = openGitRevision(root, ref);
    assert.ok(isProblem(result), `${ref}: ${JSON.stringify(result)}`);
  }
  assert.ok(!fs.existsSync(path.join(root, "x")));

  const outside = scratchDirectory(t, "no-repository");
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(outside);
  t.after(() => (ceiling === undefined ? delete process.env.GIT_CEILING_DIRECTORIES : (process.env.GIT_CEILING_DIRECTORIES = ceiling)));
  const result = openGitRevision(outside, "HEAD");
  assert.ok(isProblem(result));
  assert.match((result as { problem: string }).problem, /not a git repository/);
});

test("reading a revision writes nothing to the repository", (t) => {
  const { repo, root } = repository(t, "apps/api");
  writeFile(root, "plain.txt", "staged\n");
  git(repo, "add", "--", "apps/api/plain.txt");
  writeFile(root, "plain.txt", "unstaged\n");
  writeFile(root, "untracked.txt", "untracked\n");
  const state = () => {
    const index = fs.readFileSync(path.join(repo, ".git", "index")).toString("base64");
    const read = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).stdout;
    return { index, status: read("status", "--porcelain=v1", "-z"), stash: read("stash", "list"), head: read("rev-parse", "HEAD"), branch: read("symbolic-ref", "HEAD") };
  };
  const before = state();
  const { source } = opened(root, "main");
  source.list("");
  source.list("src");
  source.entry("link");
  assert.equal(text(source.read("plain.txt")), "plain in root\n");
  assert.equal(source.read("untracked.txt"), "missing");
  assert.deepEqual(state(), before);
});

/** Every non-directory entry below `directory`, by `list` calls only, entering what `enter` takes. */
function walk(source: ProjectSource, enter: (directory: string) => boolean, directory = ""): string[] {
  const listed = source.list(directory);
  assert.ok(!("problem" in listed), JSON.stringify(listed));
  return listed.entries.flatMap((entry) => (entry.kind === "directory" ? (enter(entry.path) ? walk(source, enter, entry.path) : []) : [`${entry.kind} ${entry.path}`]));
}

test("the recursive listing is the union of the direct listings, entering only what it is told to", (t) => {
  const { root } = repository(t, "apps/my app");
  const { source } = opened(root, "main");
  for (const enter of [() => true, (directory: string) => directory !== "src/nested", (directory: string) => !directory.startsWith("src")]) {
    for (const each of [source, workingTreeSource(root)]) {
      const listed = each.files(enter);
      assert.ok(!("problem" in listed));
      const paths = listed.entries.map((entry) => entry.path);
      // Sorted by path, the same on every call.
      assert.deepEqual(paths, [...paths].sort());
      assert.deepEqual(each.files(enter), listed);
      assert.deepEqual(listed.entries.map((entry) => `${entry.kind} ${entry.path}`).sort(), walk(each, enter).sort());
    }
    // Both sources find the same paths and kinds; the revision gives the ids too.
    const fromGit = source.files(enter);
    const fromDisk = workingTreeSource(root).files(enter);
    assert.ok(!("problem" in fromGit) && !("problem" in fromDisk));
    assert.deepEqual(fromGit.entries.map(({ path: file, kind }) => ({ path: file, kind })), fromDisk.entries);
  }
});

test("a batch read gives what single reads give", (t) => {
  const { root } = repository(t, "apps/api");
  const { source } = opened(root, "main");
  const files = ["plain.txt", `src/${SPACED}`, `src/${NON_ASCII}`, "link", "nowhere.txt", "nested", "../outside.txt", "src/nested/inner.txt"];
  for (const each of [source, workingTreeSource(root)]) {
    const batch = each.readMany(files);
    assert.deepEqual([...batch.keys()], files);
    for (const file of files) assert.deepEqual(batch.get(file), each.read(file), file);
  }
  // Large and binary content survives the batch whole.
  const bytes = Buffer.from(Array.from({ length: 3 * 1024 * 1024 }, (_, index) => (index * 7) % 256));
  fs.writeFileSync(path.join(root, "binary.bin"), bytes);
  git(path.join(root, "..", ".."), "add", "--all");
  git(path.join(root, "..", ".."), "commit", "--quiet", "--message", "binary");
  const read = opened(root, "main").source.readMany(["binary.bin", "plain.txt"]).get("binary.bin");
  assert.ok(typeof read === "object" && "bytes" in read);
  assert.ok(Buffer.from(read.bytes).equals(bytes));
});

test("a name no project path can spell is listed apart, never as an entry", (t) => {
  const { repo, root } = repository(t, "apps/api");
  writeFile(root, "src/back\\slash.txt", "odd\n");
  writeFile(root, "src/line\nbreak.txt", "odd\n");
  commit(repo, "odd names");
  for (const each of [opened(root, "main").source, workingTreeSource(root)]) {
    const listed = each.list("src");
    assert.ok(!("problem" in listed));
    assert.deepEqual(listed.unusable.sort(), ["src/back\\slash.txt", "src/line\nbreak.txt"]);
    assert.ok(listed.entries.every((entry) => !/[\\\n]/.test(entry.path)));
    const all = each.files(() => true);
    assert.ok(!("problem" in all));
    assert.deepEqual(all.unusable, ["src/back\\slash.txt", "src/line\nbreak.txt"]);
    assert.ok(isProblem(each.read("src/back\\slash.txt")));
  }
});

test("git runs the same whatever pathspec settings and language the environment has", (t) => {
  const { root } = repository(t, "apps/api");
  const saved = { ...process.env };
  t.after(() => {
    for (const name of ["GIT_GLOB_PATHSPECS", "GIT_ICASE_PATHSPECS", "LC_ALL", "LANG"]) delete process.env[name];
    Object.assign(process.env, saved);
  });
  // Git refuses glob and literal pathspecs together; the reader takes the glob setting out of its commands' environment.
  process.env.GIT_GLOB_PATHSPECS = "1";
  process.env.GIT_ICASE_PATHSPECS = "1";
  process.env.LC_ALL = "uk_UA.UTF-8";
  const { source } = opened(root, "main");
  assert.equal(text(source.read("plain.txt")), "plain in root\n");
  assert.ok(!kinds(source.list("src")).includes("file src/PLAIN.TXT"));
  const unknown = openGitRevision(root, "nowhere^{tree}");
  assert.ok(isProblem(unknown));
});

test("listing and batch reading a revision write nothing", (t) => {
  const { repo, root } = repository(t, "apps/api");
  writeFile(root, "plain.txt", "staged\n");
  git(repo, "add", "--", "apps/api/plain.txt");
  writeFile(root, "untracked.txt", "untracked\n");
  const state = () => {
    const index = fs.readFileSync(path.join(repo, ".git", "index")).toString("base64");
    const read = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).stdout;
    return { index, status: read("status", "--porcelain=v1", "-z"), stash: read("stash", "list"), head: read("rev-parse", "HEAD") };
  };
  const before = state();
  const { source } = opened(root, "main");
  source.files(() => true);
  source.readMany(["plain.txt", "src/plain.txt", "untracked.txt"]);
  assert.deepEqual(state(), before);
});

test("git is run with its messages in English and without turning off what a partial clone fetches", (t) => {
  // The git here may have no translations, so a git that reports its own environment stands in for it.
  const bin = scratchDirectory(t, "fake-git");
  fs.writeFileSync(path.join(bin, "git"), '#!/bin/sh\necho "LC_ALL=$LC_ALL GIT_NO_LAZY_FETCH=${GIT_NO_LAZY_FETCH-unset}" >&2\nexit 1\n', { mode: 0o755 });
  const saved = { PATH: process.env.PATH, LC_ALL: process.env.LC_ALL, GIT_NO_LAZY_FETCH: process.env.GIT_NO_LAZY_FETCH };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.LC_ALL = "uk_UA.UTF-8";
  delete process.env.GIT_NO_LAZY_FETCH;
  assert.deepEqual(openGitRevision(bin, "main"), { problem: "LC_ALL=C GIT_NO_LAZY_FETCH=unset" });
});
