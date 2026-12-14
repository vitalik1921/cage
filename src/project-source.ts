import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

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
 * The files of a project as one state has them: the working tree, or a Git revision. A path that is not
 * there is `"missing"`, a value; a state that cannot be read is a `problem`, never mistaken for an absence.
 */
export interface ProjectSource {
  /** "working tree", or `<ref> (<short commit>)`. */
  readonly label: string;
  entry(file: string): SourceEntry | "missing" | { problem: string };
  /** The direct children of a directory, `""` being the project root; none when the directory is not there. */
  list(directory: string): SourceEntry[] | { problem: string };
  read(file: string): SourceRead;
}

/** Why a project path is refused, or undefined for one in the form diagnostics use. */
function refused(file: string, root = false): string | undefined {
  if (root && file === "") return undefined;
  if (/[\\\0\n\r]/.test(file)) return `"${JSON.stringify(file).slice(1, -1)}" is not a project path: it has a backslash, NUL or line break`;
  if (file.startsWith("/") || file.split("/").some((segment) => segment === "" || segment === "." || segment === ".."))
    return `"${file}" is not a project path: expected a relative POSIX path without "." or ".." segments`;
  return undefined;
}

const sha256 = (bytes: Uint8Array) => `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;

/** The working tree under `root`, read with `fs` as it is now; a link is followed when read, not when listed. */
export function workingTreeSource(root: string): ProjectSource {
  const kindOf = (entry: fs.Stats | fs.Dirent): EntryKind | undefined =>
    entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory" : entry.isFile() ? "file" : undefined;
  return {
    label: "working tree",
    entry(file) {
      const problem = refused(file);
      if (problem) return { problem };
      let stats: fs.Stats;
      try {
        stats = fs.lstatSync(path.join(root, file));
      } catch (cause) {
        return (cause as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : { problem: (cause as Error).message };
      }
      const kind = kindOf(stats);
      return kind ? { path: file, kind } : { problem: `${file} is neither a file, a directory nor a link` };
    },
    list(directory) {
      const problem = refused(directory, true);
      if (problem) return { problem };
      let children: fs.Dirent[];
      try {
        children = fs.readdirSync(path.join(root, directory), { withFileTypes: true });
      } catch (cause) {
        return (cause as NodeJS.ErrnoException).code === "ENOENT" ? [] : { problem: (cause as Error).message };
      }
      return children.flatMap((child) => {
        const kind = kindOf(child);
        return kind ? [{ path: directory === "" ? child.name : `${directory}/${child.name}`, kind }] : [];
      });
    },
    read(file) {
      const problem = refused(file);
      if (problem) return { problem };
      let bytes: Buffer;
      try {
        // The path is joined as it always was: an error message names the file the same way.
        bytes = fs.readFileSync(path.join(root, file));
      } catch (cause) {
        return (cause as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : { problem: (cause as Error).message };
      }
      return { bytes, id: sha256(bytes) };
    },
  };
}

/** Large enough for any file a project keeps in Git; the default of 1 MiB is not. */
const MAX_OUTPUT = 1024 * 1024 * 1024;
/** No optional lock or index refresh, and a path is a literal path, never a glob. */
const GIT_ENV = { GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1" };

type GitResult = { ok: true; stdout: Buffer } | { ok: false; problem: string };

function runGit(root: string, args: string[], what: string): GitResult {
  const result = spawnSync("git", args, { cwd: root, env: { ...process.env, ...GIT_ENV }, maxBuffer: MAX_OUTPUT, windowsHide: true });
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
  const resolve = spawnSync("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], { cwd: root, encoding: "utf8", env: { ...process.env, ...GIT_ENV }, windowsHide: true });
  if (resolve.error) return { problem: `git could not be run (${resolve.error.message})` };
  if (resolve.status !== 0) return { problem: resolve.stderr.trim().split("\n")[0] || "it is not a commit of this repository; in CI the branch may need to be fetched first" };
  const sha = resolve.stdout.trim();
  const located = runGit(root, ["rev-parse", "--show-prefix"], "git rev-parse");
  if (!located.ok) return { problem: located.problem };
  // The prefix ends with "/" (or is empty at the top): only the line break is cut, a name may end in a space.
  const prefix = located.stdout.toString("utf8").replace(/\r?\n$/, "");

  // A revision does not change: what ls-tree said about a path holds for the rest of the run.
  const listings = new Map<string, SourceEntry[] | { problem: string }>();
  /** The entries `ls-tree` gives for a path from the top of the repository, as project paths. */
  const lsTree = (target: string): SourceEntry[] | { problem: string } => {
    const known = listings.get(target);
    if (known) return known;
    const listed = runGit(root, ["ls-tree", "-z", "--full-tree", sha, ...(target === "" ? [] : ["--", target])], "git ls-tree");
    const entries = !listed.ok
      ? { problem: listed.problem }
      : listed.stdout
          .toString("utf8")
          .split("\0")
          .filter((record) => record !== "")
          .flatMap((record) => {
            // <mode> SP <type> SP <object> TAB <path>; with -z the path is never quoted.
            const tab = record.indexOf("\t");
            const [mode, , object] = record.slice(0, tab).split(" ");
            const full = record.slice(tab + 1);
            return full.startsWith(prefix) ? [{ path: full.slice(prefix.length), kind: KINDS[mode] ?? "file", id: `git:${object}` }] : [];
          });
    listings.set(target, entries);
    return entries;
  };
  const entry = (file: string): SourceEntry | "missing" | { problem: string } => {
    const problem = refused(file);
    if (problem) return { problem };
    const entries = lsTree(`${prefix}${file}`);
    return "problem" in entries ? entries : (entries.find((candidate) => candidate.path === file) ?? "missing");
  };

  const source: ProjectSource = {
    label: `${ref} (${sha.slice(0, 12)})`,
    entry,
    list(directory) {
      const problem = refused(directory, true);
      if (problem) return { problem };
      const target = `${prefix}${directory}`;
      return lsTree(target === "" ? "" : `${target.replace(/\/$/, "")}/`);
    },
    read(file) {
      const found = entry(file);
      if (found === "missing" || "problem" in found) return found;
      // A link is a blob too: its bytes are the target's path, as Git stores them.
      if (found.kind === "directory" || found.kind === "submodule") return { problem: `${file} is a ${found.kind === "directory" ? "directory" : "submodule"} in ${source.label}` };
      const id = found.id ?? "";
      const shown = runGit(root, ["cat-file", "blob", id.slice("git:".length)], "git cat-file");
      return shown.ok ? { bytes: shown.stdout, id } : { problem: shown.problem };
    },
  };
  return { source, sha };
}
