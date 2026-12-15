import fs from "node:fs";
import path from "node:path";
import { kindOf, missingPath, type FileView, type ViewEntry } from "./file-view.ts";
import { count } from "./profile.ts";
import { gitBlobId, gitEnvironment, runGit } from "./project-source.ts";

/** An entry of the index that the working tree does not hold as it is: its mode and its blob. */
interface IndexEntry {
  mode: string;
  object: string;
  /** Whether the working tree has no file there (`git diff-files` status D). */
  deleted: boolean;
}

/** What a path is in the index's view: a file or directory read from disk, a blob of the index, a directory only the index has. */
type Found =
  | { where: "disk"; path: string; kind: "file" | "directory" }
  | { where: "index"; path: string; rel: string; entry: IndexEntry }
  | { where: "index-directory"; path: string };

const MAX_LINKS = 40;
/** At most this many reported files are fetched in the one batch; the rest one by one, as they are read. */
const MAX_PREFETCH = 5000;
/** Git's environment variables that name the repository, the work tree or the index: a hook sets them relative to its own directory. */
const LOCATION_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"];

/**
 * `gitEnvironment()` with the location variables made absolute against the directory cage was started in. A
 * pre-commit hook runs with `GIT_INDEX_FILE=.git/index` (or the temporary index of `commit -a` and `commit <paths>`):
 * that index is what the commit will hold, and it stays the one read when git runs in the project's directory.
 */
function stagedEnvironment(): NodeJS.ProcessEnv {
  const env = gitEnvironment();
  for (const name of LOCATION_VARIABLES) {
    const value = env[name];
    if (value) env[name] = path.resolve(process.cwd(), value);
  }
  return env;
}

/** NUL-separated records of git's `-z` output. */
const records = (output: Buffer) => output.toString("utf8").split("\0");

/**
 * The project's files as the Git index has them: what the next commit would hold, read without writing anything —
 * not the index, not a lock, not a working file. The working tree stands for the index wherever git says it holds
 * the same: a tracked file `git diff-files` does not report is read from disk; a reported one from its blob, through
 * the checkout's filters (`cat-file --filters`), unless its bytes on disk are the blob's (only its stat data differs).
 * A file the working tree deleted is still there; one staged for deletion, an untracked one and one added with
 * `--intent-to-add` are not; an ignored file (`node_modules`, build output) and anything outside the repository's
 * work tree are read from disk as they are. A submodule is read from its own working tree. An index with unmerged
 * paths is refused.
 *
 * Git commands: `rev-parse --is-inside-work-tree --show-toplevel`, `diff-files -z --raw --ignore-submodules=all`,
 * `ls-files -z --others --exclude-standard`, and once a file is read from the index `cat-file --batch --filters` for
 * the reported files (`cat-file --filters` for one it did not give; a link's target: `cat-file blob`). None of them
 * writes: `diff-files` compares stat data without refreshing the index, and every command runs with optional locks off.
 */
export function openStagedView(root: string): { view: FileView } | { problem: string } {
  const env = stagedEnvironment();
  const located = runGit(root, ["rev-parse", "--is-inside-work-tree", "--show-toplevel"], "git rev-parse", undefined, env);
  if (!located.ok) return { problem: located.problem.split("\n")[0] };
  const [inside, top] = located.stdout.toString("utf8").replace(/\n$/, "").split("\n");
  if (inside !== "true" || !top) return { problem: "the project root is not inside the work tree of a Git repository" };
  const realTop = fs.realpathSync.native(top);

  const changed = runGit(top, ["diff-files", "-z", "--raw", "--ignore-submodules=all"], "git diff-files", undefined, env);
  if (!changed.ok) return { problem: changed.problem.split("\n")[0] };
  const entries = new Map<string, IndexEntry>();
  /** Untracked files and links, and paths added with --intent-to-add: not in the next commit. */
  const absent = new Set<string>();
  /** Untracked directories git lists as one (another repository inside this one). */
  const absentDirectories = new Set<string>();
  const output = records(changed.stdout);
  for (let at = 0; at + 1 < output.length; at += 2) {
    const [header, file] = [output[at], output[at + 1]];
    if (header === "") break;
    // :<index mode> <worktree mode> <index object> <worktree object> <status>
    const [mode, , object, , status] = header.slice(1).split(" ");
    if (status === "U") return { problem: `the index has unmerged paths, such as ${file}; resolve the merge first` };
    if (status === "A" || mode === "000000") absent.add(file);
    else if (mode !== "160000") entries.set(file, { mode, object, deleted: status === "D" });
  }
  const others = runGit(top, ["ls-files", "-z", "--others", "--exclude-standard"], "git ls-files", undefined, env);
  if (!others.ok) return { problem: others.problem.split("\n")[0] };
  for (const file of records(others.stdout)) {
    if (file === "") continue;
    if (file.endsWith("/")) absentDirectories.add(file.slice(0, -1));
    else absent.add(file);
  }

  // The directories that hold an entry of the index, with the entries' names and kinds: a file deleted from the
  // working tree, or a directory left with nothing but such files, is still listed.
  const children = new Map<string, Map<string, "file" | "symlink" | "directory">>();
  const indexDirectories = new Set<string>();
  for (const [file, entry] of entries) {
    let child = file;
    let kind: "file" | "symlink" | "directory" = entry.mode === "120000" ? "symlink" : "file";
    for (;;) {
      const slash = child.lastIndexOf("/");
      const parent = slash === -1 ? "" : child.slice(0, slash);
      const named = children.get(parent) ?? new Map<string, "file" | "symlink" | "directory">();
      children.set(parent, named);
      named.set(child.slice(slash + 1), kind);
      if (parent === "" || indexDirectories.has(parent)) break;
      indexDirectories.add(parent);
      child = parent;
      kind = "directory";
    }
  }

  /** A path from the top of the repository, POSIX; undefined outside the work tree and inside `.git`. */
  const relativeTo = (top: string, file: string): string | undefined => {
    const relative = path.relative(top, file);
    if (relative === "") return "";
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
    const rel = relative.split(path.sep).join("/");
    return rel === ".git" || rel.startsWith(".git/") ? undefined : rel;
  };
  /** Whether the path or a directory above it is untracked (or added with --intent-to-add). */
  const isAbsent = (rel: string): boolean => {
    if (absent.has(rel) || absentDirectories.has(rel)) return true;
    for (let slash = rel.indexOf("/"); slash !== -1; slash = rel.indexOf("/", slash + 1)) {
      const above = rel.slice(0, slash);
      if (absent.has(above) || absentDirectories.has(above)) return true;
    }
    return false;
  };
  const realDirectories = new Map<string, string>();
  /** The real path of a directory, resolved on disk as far as it exists there. */
  const realDirectory = (directory: string): string => {
    const known = realDirectories.get(directory);
    if (known !== undefined) return known;
    let real: string;
    try {
      real = fs.realpathSync.native(directory);
    } catch {
      const parent = path.dirname(directory);
      real = parent === directory ? directory : path.join(realDirectory(parent), path.basename(directory));
    }
    realDirectories.set(directory, real);
    return real;
  };
  const blobs = new Map<string, Buffer | { problem: string }>();
  let prefetched = false;
  /**
   * The first time a file is read from the index, every reported file is fetched in one `cat-file --batch --filters`
   * (`<object> <path>` per line, so that the filters of each path apply): a commit touches a few files, and one process
   * costs what one file costs. Git (2.39 at least) states the size of the unfiltered blob in that batch's headers while it
   * prints the filtered content: an answer is taken only when every header names the object asked for, every content
   * ends where its header says and nothing is left over; otherwise the batch is dropped, and each file is fetched alone.
   */
  const prefetch = () => {
    prefetched = true;
    const wanted = [...entries].filter(([rel, entry]) => entry.mode !== "120000" && !rel.includes("\n")).slice(0, MAX_PREFETCH);
    if (wanted.length < 2) return;
    count("staged.batch", "cat-file --batch --filters", wanted.length);
    const batch = runGit(top, ["cat-file", "--batch", "--filters"], "git cat-file", wanted.map(([rel, entry]) => `${entry.object} ${rel}\n`).join(""), env);
    if (!batch.ok) return;
    const output = batch.stdout;
    const found = new Map<string, Buffer>();
    let at = 0;
    for (const [rel, entry] of wanted) {
      // "<object> blob <size>\n<content>\n" each, or "<object> missing\n".
      const lineEnd = output.indexOf(10, at);
      if (lineEnd === -1) return;
      const [named, type, size] = output.subarray(at, lineEnd).toString("utf8").split(" ");
      if (named !== entry.object) return;
      if (type !== "blob" || size === undefined) {
        at = lineEnd + 1;
        continue;
      }
      const end = lineEnd + 1 + Number(size);
      if (output[end] !== 10) return;
      found.set(`true\0${rel}`, output.subarray(lineEnd + 1, end));
      at = end + 1;
    }
    if (at !== output.length) return;
    for (const [key, bytes] of found) blobs.set(key, bytes);
  };
  /** A blob of the index as a checkout writes it (`filters`), or as stored (a link's target). */
  const blob = (rel: string, entry: IndexEntry, filters: boolean): Buffer => {
    const key = `${filters}\0${rel}`;
    if (filters && !prefetched && !blobs.has(key)) prefetch();
    let found = blobs.get(key);
    count("staged.blob", rel);
    if (!found) {
      count("staged.blob-alone", rel);
      const shown = runGit(top, filters ? ["cat-file", "--filters", `--path=${rel}`, entry.object] : ["cat-file", "blob", entry.object], "git cat-file", undefined, env);
      found = shown.ok ? shown.stdout : { problem: shown.problem };
      blobs.set(key, found);
    }
    if ("problem" in found) throw new Error(`cannot read ${rel} from the index: ${found.problem}`);
    return found;
  };
  const resolved = new Map<string, Found | undefined>();
  const resolvedLast = new Map<string, Found | "link" | undefined>();
  /**
   * What a path is in the view. Directories on the way are resolved on disk; the path itself is looked up in the
   * index's changes, then among untracked paths, then on disk. A link is followed (the index's target for a link the
   * index changed), unless `followLast` is false and the path itself is one: then "link".
   */
  const resolve = (file: string, followLast: boolean, hops = 0): Found | "link" | undefined => {
    const given = path.resolve(file);
    const cache = followLast ? resolved : resolvedLast;
    if (hops === 0 && cache.has(given)) return cache.get(given);
    const parent = path.dirname(given);
    const absolute = parent === given ? given : path.join(realDirectory(parent), path.basename(given));
    const rel = relativeTo(realTop, absolute);
    // An untracked link to a directory on the way: what lies below it is not in the index either.
    const spelled = relativeTo(top, given);
    let found: Found | "link" | undefined;
    if (rel !== undefined && rel !== "" && ((spelled !== undefined && spelled !== rel && isAbsent(spelled)) || (!entries.has(rel) && isAbsent(rel)))) found = undefined;
    else if (rel !== undefined && entries.has(rel)) {
      const entry = entries.get(rel)!;
      if (entry.mode !== "120000") found = { where: "index", path: absolute, rel, entry };
      else if (!followLast) found = "link";
      else found = hops >= MAX_LINKS ? undefined : resolve(path.resolve(path.dirname(absolute), blob(rel, entry, false).toString("utf8")), true, hops + 1);
    } else {
      const stats = fs.lstatSync(absolute, { throwIfNoEntry: false });
      if (!stats) found = rel !== undefined && indexDirectories.has(rel) ? { where: "index-directory", path: absolute } : undefined;
      else if (stats.isSymbolicLink()) found = !followLast ? "link" : hops >= MAX_LINKS ? undefined : resolve(path.resolve(path.dirname(absolute), fs.readlinkSync(absolute)), true, hops + 1);
      else if (stats.isDirectory()) found = { where: "disk", path: absolute, kind: "directory" };
      else if (stats.isFile()) found = { where: "disk", path: absolute, kind: "file" };
    }
    if (hops === 0) cache.set(given, found);
    return found;
  };
  const target = (file: string): Found | undefined => {
    const found = resolve(file, true);
    return found === "link" ? undefined : found;
  };

  const readFile = (file: string): Buffer => {
    const found = target(file);
    if (!found) throw missingPath("open", file);
    if (found.where !== "index") {
      if (found.where === "disk" && found.kind === "file") return fs.readFileSync(found.path);
      throw Object.assign(new Error("EISDIR: illegal operation on a directory, read"), { errno: -21, code: "EISDIR", syscall: "read" });
    }
    if (!found.entry.deleted) {
      // Reported for its stat data alone: the bytes on disk are the blob's.
      let bytes: Buffer | undefined;
      try {
        bytes = fs.readFileSync(found.path);
      } catch {
        bytes = undefined;
      }
      if (bytes && gitBlobId(bytes) === found.entry.object) return bytes;
    }
    return blob(found.rel, found.entry, true);
  };
  const readdir = (directory: string): ViewEntry[] => {
    const found = target(directory);
    if (!found) throw missingPath("scandir", directory);
    if (found.where === "index" || (found.where === "disk" && found.kind === "file")) {
      throw Object.assign(new Error(`ENOTDIR: not a directory, scandir '${directory}'`), { errno: -20, code: "ENOTDIR", syscall: "scandir", path: directory });
    }
    const rel = relativeTo(realTop, found.path);
    const listed = new Map<string, "file" | "symlink" | "directory">();
    if (found.where === "disk") {
      for (const child of fs.readdirSync(found.path, { withFileTypes: true })) {
        const childRel = rel === undefined ? undefined : rel === "" ? child.name : `${rel}/${child.name}`;
        const entry = childRel === undefined ? undefined : entries.get(childRel);
        if (entry) listed.set(child.name, entry.mode === "120000" ? "symlink" : "file");
        else if (childRel !== undefined && isAbsent(childRel)) continue;
        else if (child.isSymbolicLink()) listed.set(child.name, "symlink");
        else if (child.isDirectory()) listed.set(child.name, "directory");
        else if (child.isFile()) listed.set(child.name, "file");
      }
    }
    for (const [name, kind] of (rel === undefined ? undefined : children.get(rel)) ?? []) if (!listed.has(name)) listed.set(name, kind);
    return [...listed].map(([name, kind]) => ({ name, ...kindOf(kind) }));
  };
  const view: FileView = {
    readFile,
    stat: (file) => {
      const found = target(file);
      return !found ? undefined : found.where === "index" ? "file" : found.where === "index-directory" ? "directory" : found.kind;
    },
    lstat: (file) => {
      const found = resolve(file, false);
      return found === "link" ? "symlink" : !found ? undefined : found.where === "index" ? "file" : found.where === "index-directory" ? "directory" : found.kind;
    },
    readdir,
    realpath: (file) => {
      const found = target(file);
      if (!found) throw missingPath("realpath", file);
      return found.path;
    },
  };
  return { view };
}
