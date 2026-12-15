import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { lstatKind, pathExists, readDirectoryEntries, readFileBytes, type KindOf, type ViewEntry } from "./file-view.ts";

/** What a path of a project is: a link is never followed when it is listed. */
export type EntryKind = "file" | "symlink" | "directory" | "submodule";

/**
 * A path of a project, project-relative and POSIX, as diagnostics name it. `id` identifies the content:
 * `git:<object id>` in a revision; in the working tree it is known only once the file is read.
 */
export interface SourceEntry {
  path: string;
  kind: EntryKind;
  id?: string;
}

/** A file's stored bytes with their identity (`git:<object id>`, or `sha256:<hex>` of the bytes in the working tree). */
export type SourceRead = { bytes: Uint8Array; id: string } | "missing" | { problem: string };

/**
 * What a listing found. `unusable` holds the paths whose names no project path can spell (a backslash, a line
 * break or NUL in a name): they are reported apart, never dropped in silence and never offered as entries that
 * `entry` and `read` would then refuse.
 */
export interface Listing {
  entries: SourceEntry[];
  unusable: string[];
}

/**
 * The files of a project as one state has them: the working tree, or a Git revision. A path that is not
 * there is `"missing"`, a value; a state that cannot be read is a `problem`, never mistaken for an absence.
 */
export interface ProjectSource {
  /** "working tree", or `<ref> (<short commit>)`. */
  readonly label: string;
  entry(file: string): SourceEntry | "missing" | { problem: string };
  /** The direct children of a directory, `""` being the project root; none when the directory is not there. */
  list(directory: string): Listing | { problem: string };
  /**
   * Every entry below the project root that is not a directory (files, links, submodules), sorted by path.
   * A directory is entered only when `enter` takes its path; a link to a directory is an entry, never entered.
   */
  files(enter: (directory: string) => boolean): Listing | { problem: string };
  read(file: string): SourceRead;
  /**
   * `read` that follows symbolic links, as the working tree does when a file is opened. In a revision a link is
   * resolved inside the same commit, from the top of the repository: it may leave the project's directory, not the
   * repository; at most `MAX_LINK_HOPS` links; anything else is a problem naming the link and its target.
   */
  readFollowing(file: string): SourceRead;
  /** `read` for many paths at once, in one pass where the source allows it. */
  readMany(files: readonly string[]): Map<string, SourceRead>;
}

/** Why a project path is refused, or undefined for one in the form diagnostics use. */
function refused(file: string, root = false): string | undefined {
  if (root && file === "") return undefined;
  if (/[\\\0\n\r]/.test(file)) return `"${JSON.stringify(file).slice(1, -1)}" is not a project path: it has a backslash, NUL or line break`;
  if (file.startsWith("/") || file.split("/").some((segment) => segment === "" || segment === "." || segment === ".."))
    return `"${file}" is not a project path: expected a relative POSIX path without "." or ".." segments`;
  return undefined;
}

/** Whether a name can be part of a project path, that is, `refused` would not reject a path holding it. */
const usableName = (name: string) => !/[\\\0\n\r]/.test(name);

/** How many links `readFollowing` follows in a revision before it gives up. */
export const MAX_LINK_HOPS = 8;

const sha256 = (bytes: Uint8Array) => `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;

/** The Git blob id of bytes in the SHA-1 object format: the same for a working file and a blob with these bytes. */
export const gitBlobId = (bytes: Uint8Array) => crypto.createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

const byPath = (a: SourceEntry, b: SourceEntry) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const sortListing = (listing: Listing): Listing => ({ entries: listing.entries.sort(byPath), unusable: listing.unusable.sort() });

/**
 * The working tree under `root`, read with `fs` as it is now; a link is followed when read, not when listed. Under
 * `check --staged` the reads go through the index's view (`withFileView`), so this is the project as the check sees it.
 */
export function workingTreeSource(root: string): ProjectSource {
  const kindOf = (entry: KindOf): EntryKind | undefined =>
    entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory" : entry.isFile() ? "file" : undefined;
  const list = (directory: string): Listing | { problem: string } => {
    const problem = refused(directory, true);
    if (problem) return { problem };
    let children: ViewEntry[];
    try {
      children = readDirectoryEntries(path.join(root, directory));
    } catch (cause) {
      return (cause as NodeJS.ErrnoException).code === "ENOENT" ? { entries: [], unusable: [] } : { problem: (cause as Error).message };
    }
    const listing: Listing = { entries: [], unusable: [] };
    for (const child of children) {
      const kind = kindOf(child);
      if (!kind) continue;
      const file = directory === "" ? child.name : `${directory}/${child.name}`;
      // A directory with its own `.git` is another repository checked out here: a revision has a submodule there,
      // never its files, so the working tree lists it as one too.
      const nested = kind === "directory" && pathExists(path.join(root, file, ".git"));
      if (usableName(child.name)) listing.entries.push({ path: file, kind: nested ? "submodule" : kind });
      else listing.unusable.push(file);
    }
    return listing;
  };
  const read = (file: string): SourceRead => {
    const problem = refused(file);
    if (problem) return { problem };
    let bytes: Buffer;
    try {
      // The path is joined as it always was: an error message names the file the same way.
      bytes = readFileBytes(path.join(root, file));
    } catch (cause) {
      return (cause as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : { problem: (cause as Error).message };
    }
    return { bytes, id: sha256(bytes) };
  };
  return {
    label: "working tree",
    entry(file) {
      const problem = refused(file);
      if (problem) return { problem };
      let stats: KindOf;
      try {
        stats = lstatKind(path.join(root, file));
      } catch (cause) {
        return (cause as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : { problem: (cause as Error).message };
      }
      const kind = kindOf(stats);
      return kind ? { path: file, kind } : { problem: `${file} is neither a file, a directory nor a link` };
    },
    list,
    readFollowing: read,
    files(enter) {
      // The walk of discovery: a link is an entry, never followed; a directory is entered only when `enter` takes it.
      const found: Listing = { entries: [], unusable: [] };
      const walk = (directory: string): { problem: string } | undefined => {
        const listed = list(directory);
        if ("problem" in listed) return listed;
        found.unusable.push(...listed.unusable);
        for (const child of listed.entries) {
          if (child.kind !== "directory") found.entries.push(child);
          else if (enter(child.path)) {
            const failed = walk(child.path);
            if (failed) return failed;
          }
        }
        return undefined;
      };
      return walk("") ?? sortListing(found);
    },
    read,
    readMany: (files) => new Map(files.map((file) => [file, read(file)])),
  };
}

/** Large enough for any file a project keeps in Git; the default of 1 MiB is not. */
const MAX_OUTPUT = 1024 * 1024 * 1024;
/**
 * No optional lock or index refresh, paths taken literally, git's messages in English. A partial clone keeps git's
 * own behaviour: an object it lacks is fetched, as `git show` did before.
 */
const GIT_ENV = { GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1", LC_ALL: "C" };
/** Pathspec settings that contradict literal pathspecs: git refuses to run with both. */
const CONFLICTING = ["GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"];

/**
 * The environment of every git command: the person's, so that the repository and its configuration are the ones
 * they work with, without what would make the output depend on the machine or make a path a pattern. Nothing here
 * keeps git off the network: in a partial clone an object that is not local is fetched, as git itself would.
 */
export function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_ENV };
  for (const name of CONFLICTING) delete env[name];
  return env;
}

export type GitResult = { ok: true; stdout: Buffer } | { ok: false; problem: string };

/** One git command in `root`; `env` replaces `gitEnvironment()`. */
export function runGit(root: string, args: string[], what: string, input?: string, env: NodeJS.ProcessEnv = gitEnvironment()): GitResult {
  const result = spawnSync("git", args, { cwd: root, env, maxBuffer: MAX_OUTPUT, windowsHide: true, ...(input === undefined ? {} : { input }) });
  if (result.error && result.status === null && (result.error as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, problem: `git could not be run (${result.error.message})` };
  if (result.status !== 0) {
    const stderr = result.stderr?.toString("utf8").trim() ?? "";
    return { ok: false, problem: stderr || (result.error ? `${what} failed (${result.error.message})` : `${what} failed`) };
  }
  return { ok: true, stdout: result.stdout };
}

const KINDS: Readonly<Record<string, EntryKind>> = { "040000": "directory", "120000": "symlink", "160000": "submodule" };

/**
 * A commit of the repository that holds `root`. The revision is resolved once, to a commit: every read
 * names that commit, so a branch that moves afterwards changes nothing. Objects are addressed by their path
 * from the top of the repository, never through the working directory, and read as stored: no filter, no
 * textconv. Nothing is written: no checkout, no index refresh, no lock.
 *
 * The `problem` of a revision that is not a commit is git's first line of complaint, or a sentence when git
 * says nothing.
 */
export function openGitRevision(root: string, ref: string): { source: ProjectSource; sha: string } | { problem: string } {
  const resolve = spawnSync("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], { cwd: root, encoding: "utf8", env: gitEnvironment(), windowsHide: true });
  if (resolve.error) return { problem: `git could not be run (${resolve.error.message})` };
  if (resolve.status !== 0) return { problem: resolve.stderr.trim().split("\n")[0] || "it is not a commit of this repository; in CI the branch may need to be fetched first" };
  const sha = resolve.stdout.trim();
  const located = runGit(root, ["rev-parse", "--show-prefix"], "git rev-parse");
  if (!located.ok) return { problem: located.problem };
  // The prefix ends with "/" (or is empty at the top): only the line break is cut, a name may end in a space.
  const prefix = located.stdout.toString("utf8").replace(/\r?\n$/, "");

  /** The records of `ls-tree -z` output as project paths; a path no project path can spell is set apart. */
  const parse = (output: Buffer): Listing => {
    const listing: Listing = { entries: [], unusable: [] };
    for (const record of output.toString("utf8").split("\0")) {
      if (record === "") continue;
      // <mode> SP <type> SP <object> TAB <path>; with -z the path is never quoted.
      const tab = record.indexOf("\t");
      const [mode, , object] = record.slice(0, tab).split(" ");
      const full = record.slice(tab + 1);
      if (!full.startsWith(prefix)) continue;
      const file = full.slice(prefix.length);
      const names = file.split("/");
      const bad = names.findIndex((name) => !usableName(name));
      if (bad === -1) listing.entries.push({ path: file, kind: KINDS[mode] ?? "file", id: `git:${object}` });
      // As the working tree's walk sees it: the first name no path can spell, never what lies below it.
      else listing.unusable.push(names.slice(0, bad + 1).join("/"));
    }
    listing.unusable = [...new Set(listing.unusable)];
    return listing;
  };
  // A revision does not change: what ls-tree said about a path holds for the rest of the run.
  const listings = new Map<string, Listing | { problem: string }>();
  /** The entries `ls-tree` gives for a path from the top of the repository, as project paths. */
  const lsTree = (args: readonly string[], target: string): Listing | { problem: string } => {
    const key = `${args.join(" ")}\0${target}`;
    const known = listings.get(key);
    if (known) return known;
    const listed = runGit(root, ["ls-tree", ...args, "-z", "--full-tree", sha, ...(target === "" ? [] : ["--", target])], "git ls-tree");
    const found = listed.ok ? sortListing(parse(listed.stdout)) : { problem: listed.problem };
    listings.set(key, found);
    return found;
  };
  const entry = (file: string): SourceEntry | "missing" | { problem: string } => {
    const problem = refused(file);
    if (problem) return { problem };
    const listed = lsTree([], `${prefix}${file}`);
    return "problem" in listed ? listed : (listed.entries.find((candidate) => candidate.path === file) ?? "missing");
  };
  /** A directory or a submodule is not content: reading it is a problem. A link is a blob, read as its stored target. */
  const notContent = (file: string, found: SourceEntry) =>
    found.kind === "directory" || found.kind === "submodule" ? { problem: `${file} is a ${found.kind} in ${source.label}` } : undefined;
  /** Every entry of the project, directories included (`-t`), from one recursive listing. */
  const everything = () => lsTree(["-r", "-t"], prefix);
  const files = (enter: (directory: string) => boolean): Listing | { problem: string } => {
    // One recursive listing; a path counts when every directory above it would have been entered.
    const all = everything();
    if ("problem" in all) return all;
    const entered = (file: string) => file.split("/").slice(0, -1).every((_, index, names) => enter(names.slice(0, index + 1).join("/")));
    return { entries: all.entries.filter((found) => found.kind !== "directory" && entered(found.path)), unusable: all.unusable.filter(entered) };
  };

  const source: ProjectSource = {
    label: `${ref} (${sha.slice(0, 12)})`,
    entry,
    list(directory) {
      const problem = refused(directory, true);
      if (problem) return { problem };
      const target = `${prefix}${directory}`;
      return lsTree([], target === "" ? "" : `${target.replace(/\/$/, "")}/`);
    },
    files,
    readFollowing(file) {
      const problem = refused(file);
      if (problem) return { problem };
      let at = `${prefix}${file}`;
      for (let hop = 0; ; hop++) {
        const listed = runGit(root, ["ls-tree", "-z", "--full-tree", sha, "--", at], "git ls-tree");
        if (!listed.ok) return { problem: listed.problem };
        const record = listed.stdout.toString("utf8").split("\0").find((line) => line.slice(line.indexOf("\t") + 1) === at);
        if (!record) return hop === 0 ? "missing" : { problem: `${file} is a link to ${at}, which is not in ${source.label}` };
        const [mode, , object] = record.slice(0, record.indexOf("\t")).split(" ");
        if (KINDS[mode] === "directory" || KINDS[mode] === "submodule") return { problem: `${hop === 0 ? file : at} is a ${KINDS[mode]} in ${source.label}` };
        const blob = runGit(root, ["cat-file", "blob", object], "git cat-file");
        if (!blob.ok) return { problem: blob.problem };
        if (KINDS[mode] !== "symlink") return { bytes: blob.stdout, id: `git:${object}` };
        const target = blob.stdout.toString("utf8");
        if (hop + 1 > MAX_LINK_HOPS) return { problem: `${file}: more than ${MAX_LINK_HOPS} links in a row in ${source.label}` };
        const next = path.posix.normalize(path.posix.join(path.posix.dirname(at), target));
        if (target.startsWith("/") || next === ".." || next.startsWith("../")) return { problem: `${file} is a link to ${target}, which leaves the repository` };
        at = next;
      }
    },
    read(file) {
      const found = entry(file);
      if (found === "missing" || "problem" in found) return found;
      const refusal = notContent(file, found);
      if (refusal) return refusal;
      const id = found.id ?? "";
      const shown = runGit(root, ["cat-file", "blob", id.slice("git:".length)], "git cat-file");
      return shown.ok ? { bytes: shown.stdout, id } : { problem: shown.problem };
    },
    readMany(wanted) {
      // In the order asked: each path has its place before any answer is known.
      const results = new Map<string, SourceRead>(wanted.map((file) => [file, "missing"]));
      const blobs: { file: string; object: string }[] = [];
      // Many paths are looked up in the one recursive listing of the project rather than one ls-tree each.
      const all = wanted.length > 1 ? everything() : undefined;
      const known = new Map(all && !("problem" in all) ? all.entries.map((found) => [found.path, found]) : []);
      for (const file of wanted) {
        const problem = refused(file);
        const found = problem ? { problem } : all && !("problem" in all) ? (known.get(file) ?? "missing") : entry(file);
        if (found === "missing" || "problem" in found) {
          results.set(file, found);
          continue;
        }
        const refusal = notContent(file, found);
        if (refusal) results.set(file, refusal);
        else blobs.push({ file, object: (found.id ?? "").slice("git:".length) });
      }
      if (blobs.length === 0) return results;
      // One `cat-file --batch` for every blob: "<object> <type> <size>\n<content>\n" each, or "<object> missing\n".
      const batch = runGit(root, ["cat-file", "--batch"], "git cat-file", blobs.map(({ object }) => `${object}\n`).join(""));
      if (!batch.ok) {
        for (const { file } of blobs) results.set(file, { problem: batch.problem });
        return results;
      }
      const output = batch.stdout;
      let at = 0;
      for (const { file, object } of blobs) {
        const lineEnd = output.indexOf(10, at);
        const header = output.subarray(at, lineEnd === -1 ? output.length : lineEnd).toString("utf8");
        const [named, type, size] = header.split(" ");
        if (lineEnd === -1 || named !== object || type !== "blob" || size === undefined) {
          results.set(file, { problem: `git cat-file --batch: ${header.trim() || "no answer"} for ${object}` });
          at = lineEnd === -1 ? output.length : lineEnd + 1;
          continue;
        }
        const start = lineEnd + 1;
        results.set(file, { bytes: output.subarray(start, start + Number(size)), id: `git:${object}` });
        at = start + Number(size) + 1;
      }
      return results;
    },
  };
  return { source, sha };
}

/**
 * The project's paths that Git keeps out of the working tree (skip-worktree: a sparse checkout, or set by hand):
 * the working tree has no say about them. Empty outside a repository.
 */
export function skipWorktreePaths(root: string): Set<string> | { problem: string } {
  // Only the project's paths (pathspec "." from `root`), relative to it.
  const listed = runGit(root, ["ls-files", "-v", "-z", "--", "."], "git ls-files");
  if (!listed.ok) return { problem: listed.problem };
  // "<tag> <path>": "S" marks skip-worktree, "s" skip-worktree on a path also marked assume-unchanged.
  return new Set(listed.stdout.toString("utf8").split("\0").filter((record) => /^[Ss] /.test(record)).map((record) => record.slice(2)));
}
