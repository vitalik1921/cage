import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGit } from "./project-source.ts";

/**
 * The state of a project as the gate compares it has two parts.
 *
 * **What could add inputs** — the snapshot, one digest, taken before anything is checked:
 * - `HEAD`;
 * - every tracked file of the repository with its identity (`identity`: size, mtime and ctime in nanoseconds, inode,
 *   mode — any write, restore, `touch` or `chmod` changes it), whatever Git is told to ignore about it
 *   (skip-worktree, assume-unchanged); a submodule's working tree file by file;
 * - every untracked file Git does not ignore, with its identity; a nested repository file by file;
 * - the install markers of the package managers (`node_modules/.package-lock.json`, `.modules.yaml`,
 *   `.yarn-state.yml`, `.yarn-integrity`) from the project root up to the top of the repository;
 * - under the project root, the names (not the identities) of the ignored files the check can read: TypeScript,
 *   JavaScript, JSON, MDX and `.cageignore`, in every ignored directory but `node_modules` and `.git`, excluded ones
 *   too. A project whose root is itself ignored is walked whole.
 *
 * **The inputs read** — the files and directories a run of the check read (`recordReads` of `file-view.ts`), wherever they are
 * (`node_modules`, sibling packages, outside the repository), with their identities: kept with the baseline and with
 * a cached state, compared by `inputsUnchanged`. Content an ignored or outside file holds is covered there; a new
 * file that would change what the check reads is covered by the names above or by the directory listings it read.
 *
 * Git writes nothing: no index refresh, no optional lock (`GIT_OPTIONAL_LOCKS=0`, the environment of `runGit`).
 */
export interface Snapshot {
  digest: string;
  /** The commit `HEAD` names, or null in a repository without one. */
  head: string | null;
  /** How many entries went into the digest beside `HEAD`: for measurements. */
  paths: number;
}

const INSTALL_MARKERS = [".package-lock.json", ".modules.yaml", ".yarn-state.yml", ".yarn-integrity"];
/** The names of ignored files that matter: what the check can read. */
const READABLE = /(\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json|mdx)|^\.cageignore)$/;

/** What a path holds without reading it: `missing`, or size, times in nanoseconds, inode and mode. `follow` reads through a final link. */
export function identity(file: string, follow = false): string {
  try {
    const stats = follow ? fs.statSync(file, { bigint: true }) : fs.lstatSync(file, { bigint: true });
    return `${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.ino}:${stats.mode}`;
  } catch {
    return "missing";
  }
}

/** The inputs a run read, as `[path, identity]`, files and directories alike, links followed. */
export function inputIdentities(paths: readonly string[]): [string, string][] {
  return paths.map((file) => [file, identity(file, true)]);
}

/** Whether every recorded input is as it was. */
export const inputsUnchanged = (inputs: readonly (readonly [string, string])[]) => inputs.every(([file, known]) => identity(file, true) === known);

/**
 * Whether an input was written or changed at or after `since` (nanoseconds of the file system's clock, `fileClock`):
 * then a run that began then may have read it half-way, or before a change it did not see.
 */
export function inputsChangedSince(inputs: readonly (readonly [string, string])[], since: bigint): boolean {
  return inputs.some(([, known]) => {
    if (known === "missing") return false;
    const [, mtime, ctime] = known.split(":");
    return BigInt(mtime) >= since || BigInt(ctime) >= since;
  });
}

/**
 * The time as the file system stamps a write now (nanoseconds): the mtime of a file just made in `directory`. Taken
 * from a file rather than the system clock because a kernel stamps files from a coarser clock that may lag it.
 */
export function fileClock(directory: string): bigint {
  const probe = path.join(directory, `cage-clock-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  fs.writeFileSync(probe, "", { flag: "wx", mode: 0o600 });
  try {
    return fs.lstatSync(probe, { bigint: true }).mtimeNs;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

const inNodeModules = (file: string) => file.split("/").includes("node_modules");
const byName = (a: fs.Dirent, b: fs.Dirent) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** The project's state, or a problem when it is not in a Git repository or Git cannot tell. */
export function takeSnapshot(root: string): Snapshot | { problem: string } {
  let located = runGit(root, ["rev-parse", "--show-toplevel", "--show-prefix", "HEAD"], "git rev-parse");
  // A repository without a commit has no HEAD to name.
  if (!located.ok) located = runGit(root, ["rev-parse", "--show-toplevel", "--show-prefix"], "git rev-parse");
  if (!located.ok) return { problem: located.problem.split("\n")[0] };
  const [top, prefix = "", head = ""] = located.stdout.toString("utf8").split("\n");
  const tracked = runGit(top, ["ls-files", "-z", "--stage"], "git ls-files");
  if (!tracked.ok) return { problem: tracked.problem.split("\n")[0] };
  const untracked = runGit(top, ["ls-files", "-z", "--others", "--exclude-standard"], "git ls-files");
  if (!untracked.ok) return { problem: untracked.problem.split("\n")[0] };
  const ignored = runGit(top, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], "git ls-files");
  if (!ignored.ok) return { problem: ignored.problem.split("\n")[0] };
  const records: string[] = [];

  /** Every file of a working tree Git does not list file by file (a submodule, a nested repository), with its identity. */
  const walkIdentities = (relative: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(top, relative), { withFileTypes: true });
    } catch {
      records.push(`tree ${relative} unreadable`);
      return;
    }
    for (const entry of entries.sort(byName)) {
      const child = `${relative}/${entry.name}`;
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      if (entry.isDirectory()) walkIdentities(child);
      else records.push(`tree ${child} ${identity(path.join(top, child))}`);
    }
  };
  /** The names of the readable files below an ignored directory: their content is the inputs' to compare. */
  const walkNames = (relative: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(top, relative), { withFileTypes: true });
    } catch {
      records.push(`ignored ${relative} unreadable`);
      return;
    }
    for (const entry of entries.sort(byName)) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) walkNames(child);
      else if (READABLE.test(entry.name)) records.push(`ignored ${child}`);
    }
  };

  for (const record of tracked.stdout.toString("utf8").split("\0")) {
    if (record === "") continue;
    // <mode> SP <object> SP <stage> TAB <path>
    const tab = record.indexOf("\t");
    const [mode] = record.slice(0, tab).split(" ");
    const file = record.slice(tab + 1);
    if (mode === "160000") walkIdentities(file);
    else records.push(`tracked ${file} ${identity(path.join(top, file))}`);
  }
  for (const file of untracked.stdout.toString("utf8").split("\0")) {
    if (file === "" || inNodeModules(file)) continue;
    // A directory here is a repository of its own: what is in it is walked, not taken from the directory's own entry.
    if (file.endsWith("/")) walkIdentities(file.slice(0, -1));
    else records.push(`untracked ${file} ${identity(path.join(top, file))}`);
  }
  const under = prefix.replace(/\/$/, "");
  for (const entry of ignored.stdout.toString("utf8").split("\0")) {
    if (entry === "" || inNodeModules(entry)) continue;
    const file = entry.replace(/\/$/, "");
    // The project inside an ignored directory, or the root ignored itself: all of it.
    if (under !== "" && (under === file || under.startsWith(`${file}/`))) walkNames(under);
    else if (under !== "" && !file.startsWith(`${under}/`)) continue;
    else if (entry.endsWith("/")) walkNames(file);
    else if (READABLE.test(path.posix.basename(file))) records.push(`ignored ${file}`);
  }

  // The install markers from the project up to the top of the repository.
  const depth = under === "" ? 0 : under.split("/").length;
  for (let level = 0, directory = path.resolve(root); level <= depth; level++, directory = path.dirname(directory)) {
    for (const marker of INSTALL_MARKERS) records.push(`install ${level} ${marker} ${identity(path.join(directory, "node_modules", marker))}`);
  }

  const hash = crypto.createHash("sha256").update(`cage-snapshot 2\0${head || "(initial)"}\0${prefix}\0`);
  for (const record of records.sort()) hash.update(record).update("\0");
  return { digest: hash.digest("hex"), head: head || null, paths: records.length };
}
