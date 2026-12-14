import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGit } from "./project-source.ts";

/**
 * The state of a project as the gate compares it, in one digest: what `check` reads inside the repository.
 *
 * - `HEAD`, from Git.
 * - Every path `git status` reports anywhere in the repository — tracked files that differ from `HEAD` (in the
 *   index or the working tree) and untracked files — with the identity of what is in the working tree: size,
 *   modification and change time in nanoseconds, inode and mode (`lstat`). A tracked file Git does not report
 *   has the content `HEAD` has, so `HEAD` stands for it.
 * - Under the project root, the files Git ignores (generated sources are often ignored), found by walking what
 *   `git status --ignored=matching` names, with the same identity.
 * - The install markers of the package managers (`node_modules/.package-lock.json`, `.modules.yaml`,
 *   `.yarn-state.yml`, `.yarn-integrity`) from the project root up to the top of the repository: an install or an
 *   upgrade is a change.
 *
 * Not in it: the rest of `node_modules`, ignored files outside the project root, files under directories the
 * project's `exclude` names with `dir/**`, files outside the repository, files Git is told not to look at
 * (skip-worktree, assume-unchanged), and nested repositories. Git writes nothing: no index refresh, no optional
 * lock (`GIT_OPTIONAL_LOCKS=0`, the environment of `runGit`).
 */
export interface Snapshot {
  digest: string;
  /** The commit `HEAD` names, or null in a repository without one. */
  head: string | null;
  /** How many paths went into the digest beside `HEAD`: for measurements. */
  paths: number;
}

const INSTALL_MARKERS = [".package-lock.json", ".modules.yaml", ".yarn-state.yml", ".yarn-integrity"];

/** What a path holds, without reading it: `missing`, or size, times in nanoseconds, inode and mode. */
function identity(file: string): string {
  try {
    const stats = fs.lstatSync(file, { bigint: true });
    return `${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.ino}:${stats.mode}`;
  } catch {
    return "missing";
  }
}

const inNodeModules = (file: string) => file.split("/").includes("node_modules");

/**
 * The project's state, or a problem when it is not in a Git repository or Git cannot tell. `exclude` is the
 * project's `exclude`: an ignored directory it names with `dir/**` is not walked.
 */
export function takeSnapshot(root: string, exclude: readonly string[]): Snapshot | { problem: string } {
  const located = runGit(root, ["rev-parse", "--show-toplevel", "--show-prefix"], "git rev-parse");
  if (!located.ok) return { problem: located.problem.split("\n")[0] };
  const [top, prefix = ""] = located.stdout.toString("utf8").split("\n");
  const status = runGit(root, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--ignored=matching", "--no-renames"], "git status");
  if (!status.ok) return { problem: status.problem.split("\n")[0] };
  const excluded = exclude.map((pattern) => pattern.replace(/^(\.\/)+/, "")).filter((pattern) => pattern.endsWith("/**")).map((pattern) => pattern.slice(0, -"/**".length));
  const isExcluded = (relative: string) => excluded.some((pattern) => path.posix.matchesGlob(relative, pattern));
  const records: string[] = [];
  let head: string | null = null;

  /** An ignored directory under the root: every file below it, but no `node_modules`, `.git`, nested repository or excluded directory. */
  const walk = (relative: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, relative), { withFileTypes: true });
    } catch {
      records.push(`ignored ${relative} unreadable`);
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git" || isExcluded(child) || fs.existsSync(path.join(root, child, ".git"))) continue;
        walk(child);
      } else records.push(`ignored ${child} ${identity(path.join(root, child))}`);
    }
  };

  for (const record of status.stdout.toString("utf8").split("\0")) {
    if (record === "") continue;
    if (record.startsWith("# ")) {
      const oid = /^# branch\.oid (.+)$/.exec(record)?.[1];
      if (oid !== undefined) head = oid === "(initial)" ? null : oid;
      continue;
    }
    // Ordinary (1), unmerged (u), untracked (?) and ignored (!) entries; the path is the last field and may hold spaces.
    const fields = record[0] === "1" ? 8 : record[0] === "u" ? 10 : record[0] === "?" || record[0] === "!" ? 1 : -1;
    if (fields < 0) {
      records.push(`other ${record}`);
      continue;
    }
    let at = 0;
    for (let field = 0; field < fields; field++) at = record.indexOf(" ", at) + 1;
    const file = record.slice(at);
    if (inNodeModules(file)) continue;
    if (record[0] !== "!") {
      records.push(`${record[0]} ${file} ${identity(path.join(top, file))}`);
      continue;
    }
    // Ignored: only under the project root, and only what is not excluded. A project inside an ignored directory is walked whole.
    if (file.endsWith("/") && prefix.startsWith(file) && prefix !== file) {
      walk("");
      continue;
    }
    if (!file.startsWith(prefix)) continue;
    const relative = file.slice(prefix.length).replace(/\/$/, "");
    if (relative === "" || isExcluded(relative)) continue;
    if (file.endsWith("/")) walk(relative);
    else records.push(`ignored ${relative} ${identity(path.join(root, relative))}`);
  }

  // The install markers from the project up to the top of the repository.
  // The prefix says how many directories the root is below the top, whatever links its path goes through.
  const depth = prefix === "" ? 0 : prefix.replace(/\/$/, "").split("/").length;
  for (let level = 0, directory = path.resolve(root); level <= depth; level++, directory = path.dirname(directory)) {
    for (const marker of INSTALL_MARKERS) records.push(`install ${level} ${marker} ${identity(path.join(directory, "node_modules", marker))}`);
  }

  const hash = crypto.createHash("sha256").update(`cage-snapshot 1\0${head ?? "(initial)"}\0${prefix}\0`);
  for (const record of records.sort()) hash.update(record).update("\0");
  return { digest: hash.digest("hex"), head, paths: records.length };
}
