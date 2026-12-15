import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { kindOf, missingPath, type FileView, type ViewEntry } from "./file-view.ts";
import { count } from "./profile.ts";
import { gitBlobId, gitEnvironment, runGit } from "./project-source.ts";

/** A path the index holds and the next commit will: its mode, its blob and how the working tree stands to it. */
interface Tracked {
  /** The path from the top of the repository, as the index spells it. */
  rel: string;
  mode: string;
  object: string;
  /**
   * `same`: git holds the working file to be the blob, which is read from disk. `changed`: `git diff-files` reports it,
   * or git does not compare it (assume-unchanged): read from the blob, unless the bytes on disk are the blob's.
   * `deleted`: no working file; read from the blob.
   */
  state: "same" | "changed" | "deleted";
}

type Kind = "file" | "symlink" | "directory";

/** A directory that holds entries of the index: its spelling there and its children's names and kinds. */
interface IndexDirectory {
  rel: string;
  children: Map<string, { name: string; kind: Kind }>;
}

/** What a path is in the index's view: a file or directory read from disk, a path of the index, a directory of the index. */
type Found =
  | { where: "disk"; path: string; kind: "file" | "directory" }
  | { where: "index"; path: string; entry: Tracked }
  | { where: "directory"; path: string; directory: IndexDirectory };

const MAX_LINKS = 40;
/** At most this many reported files are fetched in the one batch; the rest one by one, as they are read. */
const MAX_PREFETCH = 5000;
/**
 * The location variables git resolves against the directory it runs in. A hook runs with its directory at the top of the
 * work tree and may change it; cage runs git in the project's directory and at the top. `GIT_INDEX_FILE` (a pre-commit
 * hook sets `.git/index`, or the temporary index of `commit -a` and `commit <paths>`) is resolved by git against the top
 * of the work tree from wherever it runs in it, and is passed on as it is.
 */
const CWD_RELATIVE = ["GIT_DIR", "GIT_WORK_TREE"];

/** `gitEnvironment()` with `GIT_DIR` and `GIT_WORK_TREE` made absolute against the directory cage was started in. */
function stagedEnvironment(): NodeJS.ProcessEnv {
  const env = gitEnvironment();
  for (const name of CWD_RELATIVE) {
    const value = env[name];
    if (value) env[name] = path.resolve(process.cwd(), value);
  }
  return env;
}

/**
 * The top of the work tree when `GIT_DIR` is set without `GIT_WORK_TREE`, as git sets it for a hook in a linked
 * worktree (`<main>/.git/worktrees/<name>`): git would take the directory it runs in for the top, which in the project's
 * directory, or after the hook's `cd`, is not. The top is found as git finds it without `GIT_DIR` — from the project's
 * directory up to the worktree's `.git` — when that names the same repository directory; otherwise it is git's own
 * answer for the directory cage was started in (a hook starts there, at the top).
 */
function workTreeOf(root: string, env: NodeJS.ProcessEnv): string | { problem: string } | undefined {
  const given = env.GIT_DIR!;
  const plain: NodeJS.ProcessEnv = { ...env };
  delete plain.GIT_DIR;
  delete plain.GIT_INDEX_FILE;
  const found = runGit(root, ["rev-parse", "--absolute-git-dir", "--show-toplevel"], "git rev-parse", undefined, plain);
  if (found.ok) {
    const [gitDir, top] = found.stdout.toString("utf8").replace(/\n$/, "").split("\n");
    const same = (a: string, b: string) => {
      try {
        return fs.realpathSync.native(a) === fs.realpathSync.native(b);
      } catch {
        return false;
      }
    };
    if (gitDir && top && same(gitDir, given)) return top;
    // The root is in a work tree of another repository: GIT_DIR's index is not what its next commit holds.
    if (gitDir && top) return { problem: `the project root ${root} is in the work tree ${top} of another repository than the one Git was given (GIT_DIR ${given})` };
  }
  const started = runGit(process.cwd(), ["rev-parse", "--show-toplevel"], "git rev-parse", undefined, env);
  return started.ok ? started.stdout.toString("utf8").replace(/\n$/, "") || undefined : undefined;
}

/** NUL-separated records of git's `-z` output. */
const records = (output: Buffer) => output.toString("utf8").split("\0");

const parentOf = (rel: string) => {
  const slash = rel.lastIndexOf("/");
  return slash === -1 ? "" : rel.slice(0, slash);
};

/**
 * The project's files as the Git index has them: what the next commit would hold, read without writing anything —
 * not the index, not a lock, not a working file. The working tree stands for the index wherever git says it holds
 * the same: a tracked file `git diff-files` does not report is read from disk; a reported one, and one git does not
 * compare (assume-unchanged, skip-worktree), from its blob through the checkout's filters (`cat-file --filters`),
 * unless its bytes on disk are the blob's — a skip-worktree one also when the disk has no file there (outside a sparse
 * checkout's cone). A file the working tree deleted is still there; one staged for deletion, an untracked one and one
 * added with `--intent-to-add` are not; an ignored file (`node_modules`, build output) and anything outside the
 * repository's work tree are read from disk as they are. A directory is there when the index holds something below
 * it, or when an ignored file or link is below it on disk. A submodule is read from its own working tree. A link the
 * index changed is followed to the index's target, also for the paths below it. With `core.ignoreCase` a path is
 * looked up regardless of case and of Unicode normalisation and named as the index spells it; of two entries only
 * that tells apart, the first. An index with unmerged paths is refused.
 *
 * Git commands: `rev-parse --is-inside-work-tree --show-toplevel` (before it, with `GIT_DIR` set alone, the work
 * tree's top: `workTreeOf`), `config --bool core.ignoreCase`,
 * `ls-files -z --stage -v --others --exclude-standard`, `diff-files -z --raw --ignore-submodules=all`, and once a file
 * is read from the index `cat-file --batch --filters` for the files it may read (`cat-file --filters` for one it did not
 * give; a link's target: `cat-file blob`). None of them writes: `diff-files` compares stat data without refreshing the
 * index, and every command runs with optional locks off.
 */
export function openStagedView(root: string): { view: FileView } | { problem: string } {
  const env = stagedEnvironment();
  if (env.GIT_DIR && !env.GIT_WORK_TREE) {
    const workTree = workTreeOf(root, env);
    if (typeof workTree === "object") return workTree;
    if (workTree) env.GIT_WORK_TREE = workTree;
  }
  const located = runGit(root, ["rev-parse", "--is-inside-work-tree", "--show-toplevel"], "git rev-parse", undefined, env);
  if (!located.ok) return { problem: located.problem.split("\n")[0] };
  const [inside, top] = located.stdout.toString("utf8").replace(/\n$/, "").split("\n");
  if (inside !== "true" || !top) return { problem: "the project root is not inside the work tree of a Git repository" };
  const realTop = fs.realpathSync.native(top);

  const ignoreCaseSetting = runGit(top, ["config", "--bool", "core.ignoreCase"], "git config", undefined, env);
  const ignoreCase = ignoreCaseSetting.ok && ignoreCaseSetting.stdout.toString("utf8").trim() === "true";
  /**
   * The key a path is looked up by: itself, or where git ignores case, folded to lower case and to Unicode's composed
   * form (NFC), as a case-insensitive volume (APFS, NTFS) also ignores the normalisation of a name.
   */
  const fold = ignoreCase ? (rel: string) => rel.normalize("NFC").toLowerCase() : (rel: string) => rel;

  const listed = runGit(top, ["ls-files", "-z", "--stage", "-v", "--others", "--exclude-standard"], "git ls-files", undefined, env);
  if (!listed.ok) return { problem: listed.problem.split("\n")[0] };
  const index = new Map<string, Tracked>();
  /** Untracked files and links, and paths added with --intent-to-add: not in the next commit. */
  const absent = new Set<string>();
  /** Untracked directories git lists as one (another repository inside this one). */
  const absentDirectories = new Set<string>();
  /** Paths whose content git does not compare (assume-unchanged, skip-worktree): read from the index unless the disk holds its blob. */
  const uncompared = new Set<string>();
  for (const record of records(listed.stdout)) {
    if (record === "") continue;
    // "<tag> <mode> <object> <stage>\t<path>" for the index, "? <path>" for an untracked path.
    const tag = record[0];
    if (tag === "?") {
      const file = record.slice(2);
      if (file.endsWith("/")) absentDirectories.add(fold(file.slice(0, -1)));
      else absent.add(fold(file));
      continue;
    }
    const tab = record.indexOf("\t");
    const [mode, object, stage] = record.slice(2, tab).split(" ");
    const file = record.slice(tab + 1);
    if (stage !== "0") return { problem: `the index has unmerged paths, such as ${file}; resolve the merge first` };
    // Two entries that only a folded name tells apart (an index made on a case-sensitive system): a checkout writes
    // the first and cannot write the second, so the view holds the first.
    if (index.has(fold(file))) continue;
    index.set(fold(file), { rel: file, mode, object, state: "same" });
    if (tag === "S" || tag === "s" || tag !== tag.toUpperCase()) uncompared.add(fold(file));
  }
  for (const key of uncompared) index.get(key)!.state = "changed";

  const changed = runGit(top, ["diff-files", "-z", "--raw", "--ignore-submodules=all"], "git diff-files", undefined, env);
  if (!changed.ok) return { problem: changed.problem.split("\n")[0] };
  const output = records(changed.stdout);
  for (let at = 0; at + 1 < output.length; at += 2) {
    const [header, file] = [output[at], output[at + 1]];
    if (header === "") break;
    // :<index mode> <worktree mode> <index object> <worktree object> <status>
    const status = header.slice(1).split(" ")[4];
    const key = fold(file);
    const found = index.get(key);
    const entry = found && found.rel === file ? found : undefined;
    if (status === "U") return { problem: `the index has unmerged paths, such as ${file}; resolve the merge first` };
    if (status === "A") {
      if (entry) {
        absent.add(key);
        index.delete(key);
      }
    } else if (entry && entry.mode !== "160000") entry.state = status === "D" ? "deleted" : "changed";
  }

  // The directories that hold an entry of the index, with the entries' names and kinds: a file deleted from the
  // working tree, or a directory left with nothing but such files, is still listed.
  const directories = new Map<string, IndexDirectory>([["", { rel: "", children: new Map() }]]);
  for (const entry of index.values()) {
    let child = entry.rel;
    let kind: Kind = entry.mode === "120000" ? "symlink" : entry.mode === "160000" ? "directory" : "file";
    for (;;) {
      const parent = parentOf(child);
      const key = fold(parent);
      const known = directories.get(key);
      const directory = known ?? { rel: parent, children: new Map() };
      if (!known) directories.set(key, directory);
      const name = child.slice(parent === "" ? 0 : parent.length + 1);
      if (!directory.children.has(fold(name))) directory.children.set(fold(name), { name, kind });
      if (known) break;
      child = parent;
      kind = "directory";
    }
  }
  /** The links whose target the index holds differently from the disk, or that git does not compare: their paths below are followed through the view. */
  const linkOverrides = [...index.values()].some((entry) => entry.mode === "120000" && entry.state !== "same");
  /** The paths where the view may differ from the disk, and the directories above them. */
  const touched = new Set<string>([...absent, ...absentDirectories]);
  for (const [key, entry] of index) if (entry.state !== "same" || entry.mode === "120000") touched.add(key);
  const touchedAbove = new Set<string>();
  for (const key of touched) for (let above = parentOf(key); ; above = parentOf(above)) {
    if (touchedAbove.has(above)) break;
    touchedAbove.add(above);
    if (above === "") break;
  }

  /** A path from the top of the repository, POSIX; undefined outside the work tree and inside `.git`. */
  const relativeTo = (from: string, file: string): string | undefined => {
    const relative = path.relative(from, file);
    if (relative === "") return "";
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
    const rel = relative.split(path.sep).join("/");
    const key = fold(rel);
    return key === ".git" || key.startsWith(".git/") ? undefined : rel;
  };
  /** Whether the path (a key) or a directory above it is not in a checkout of the index. */
  const isAbsent = (key: string): boolean => {
    if (absent.has(key) || absentDirectories.has(key)) return true;
    for (let slash = key.indexOf("/"); slash !== -1; slash = key.indexOf("/", slash + 1)) {
      const above = key.slice(0, slash);
      if (absent.has(above) || absentDirectories.has(above)) return true;
    }
    return false;
  };
  const contents = new Map<string, boolean>();
  /**
   * Whether a directory the index holds nothing below has something a checkout would hold: an ignored file or link
   * below it. One with only untracked files, or only empty directories, is not there.
   */
  const holdsSomething = (directory: string, key: string): boolean => {
    const known = contents.get(key);
    if (known !== undefined) return known;
    let found = false;
    let children: fs.Dirent[] = [];
    try {
      children = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      children = [];
    }
    const below: fs.Dirent[] = [];
    for (const child of children) {
      const childKey = key === "" ? fold(child.name) : `${key}/${fold(child.name)}`;
      if (absent.has(childKey) || absentDirectories.has(childKey)) continue;
      if (child.isDirectory()) below.push(child);
      else {
        found = true;
        break;
      }
    }
    if (!found) found = below.some((child) => holdsSomething(path.join(directory, child.name), key === "" ? fold(child.name) : `${key}/${fold(child.name)}`));
    contents.set(key, found);
    return found;
  };

  const blobs = new Map<string, Buffer | { problem: string }>();
  let prefetched = false;
  /**
   * The first time a file is read from the index, every file it may read so is fetched in one `cat-file --batch
   * --filters` (`<object> <path>` per line, so that the filters of each path apply): a commit touches a few files, and
   * one process costs what one file costs. Git (2.39 at least) states the size of the unfiltered blob in that batch's
   * headers while it prints the filtered content, so a content is not delimited by its size: each request is followed by
   * one for an object named by a random token, which git answers with `<token> missing`, and a content ends where that
   * answer begins. The batch is taken only when every answer has that shape; otherwise each file is fetched alone.
   */
  const prefetch = () => {
    prefetched = true;
    const wanted = [...index.values()].filter((entry) => entry.state !== "same" && entry.mode !== "120000" && entry.mode !== "160000" && !entry.rel.includes("\n")).slice(0, MAX_PREFETCH);
    if (wanted.length < 2) return;
    count("staged.batch", "cat-file --batch --filters", wanted.length);
    const token = `cage-${crypto.randomBytes(16).toString("hex")}`;
    const batch = runGit(top, ["cat-file", "--batch", "--filters"], "git cat-file", wanted.map((entry) => `${entry.object} ${entry.rel}\n${token} -\n`).join(""), env);
    if (!batch.ok) return;
    const output = batch.stdout;
    const end = Buffer.from(`\n${token} missing\n`);
    const found = new Map<string, Buffer>();
    let at = 0;
    for (const entry of wanted) {
      // "<object> blob <size>\n<content>\n<token> missing\n", or "<object> missing\n<token> missing\n".
      const lineEnd = output.indexOf(10, at);
      if (lineEnd === -1) return;
      const [named, type] = output.subarray(at, lineEnd).toString("utf8").split(" ");
      if (named !== entry.object) return;
      if (type === "blob") {
        const close = output.indexOf(end, lineEnd + 1);
        if (close === -1) return;
        found.set(`true\0${entry.rel}`, output.subarray(lineEnd + 1, close));
        at = close + end.length;
      } else {
        const close = lineEnd + end.length;
        if (!output.subarray(lineEnd, close).equals(end)) return;
        at = close;
      }
    }
    if (at !== output.length) return;
    for (const [key, bytes] of found) blobs.set(key, bytes);
  };
  /** A blob of the index as a checkout writes it (`filters`), or as stored (a link's target). */
  const blob = (entry: Tracked, filters: boolean): Buffer => {
    const key = `${filters}\0${entry.rel}`;
    if (filters && !prefetched && !blobs.has(key)) prefetch();
    let found = blobs.get(key);
    count("staged.blob", entry.rel);
    if (!found) {
      count("staged.blob-alone", entry.rel);
      const shown = runGit(top, filters ? ["cat-file", "--filters", `--path=${entry.rel}`, entry.object] : ["cat-file", "blob", entry.object], "git cat-file", undefined, env);
      found = shown.ok ? shown.stdout : { problem: shown.problem };
      blobs.set(key, found);
    }
    if ("problem" in found) throw new Error(`cannot read ${entry.rel} from the index: ${found.problem}`);
    return found;
  };

  const realDirectories = new Map<string, string>();
  /**
   * The real path of a directory: resolved on disk as far as it exists there; through the view when the index changed
   * a link, so that the paths below such a link are the index target's.
   */
  const realDirectory = (directory: string): string => {
    const known = realDirectories.get(directory);
    if (known !== undefined) return known;
    const parent = path.dirname(directory);
    let real: string;
    if (parent === directory) real = directory;
    else if (linkOverrides) {
      const found = resolve(directory, true);
      real = found && found !== "link" ? found.path : path.join(realDirectory(parent), path.basename(directory));
    } else {
      try {
        real = fs.realpathSync.native(directory);
      } catch {
        real = path.join(realDirectory(parent), path.basename(directory));
      }
    }
    realDirectories.set(directory, real);
    return real;
  };
  const resolved = new Map<string, Found | undefined>();
  const resolvedLast = new Map<string, Found | "link" | undefined>();
  /** Where a link points: the index's target for a link the index holds differently, the disk's otherwise. */
  const follow = (from: string, target: string, hops: number): Found | undefined => {
    if (hops >= MAX_LINKS) return undefined;
    const found = resolve(path.resolve(path.dirname(from), target), true, hops + 1);
    return found === "link" ? undefined : found;
  };
  /**
   * What a path is in the view. Directories on the way are resolved first; the path itself is looked up in the index,
   * then among the directories the index holds, then among untracked paths, then on disk. A link is followed, unless
   * `followLast` is false and the path itself is one: then "link".
   */
  const resolve = (file: string, followLast: boolean, hops = 0): Found | "link" | undefined => {
    const given = path.resolve(file);
    const cache = followLast ? resolved : resolvedLast;
    if (hops === 0 && cache.has(given)) return cache.get(given);
    const parent = path.dirname(given);
    const absolute = parent === given ? given : path.join(realDirectory(parent), path.basename(given));
    const rel = relativeTo(realTop, absolute);
    const key = rel === undefined ? undefined : fold(rel);
    // An untracked link to a directory on the way: what lies below it is not in the index either.
    const spelled = linkOverrides ? undefined : relativeTo(top, given);
    const entry = key === undefined ? undefined : index.get(key);
    const directory = key === undefined ? undefined : directories.get(key);
    let found: Found | "link" | undefined;
    if (key !== undefined && key !== "" && spelled !== undefined && fold(spelled) !== key && isAbsent(fold(spelled))) found = undefined;
    else if (entry && entry.mode === "120000") {
      const at = path.join(realTop, entry.rel);
      if (!followLast) found = "link";
      else if (entry.state === "same") {
        let target: string | undefined;
        try {
          target = fs.readlinkSync(at);
        } catch {
          target = undefined;
        }
        found = target === undefined ? undefined : follow(at, target, hops);
      } else found = follow(at, blob(entry, false).toString("utf8"), hops);
    } else if (entry && entry.mode === "160000") found = { where: "disk", path: path.join(realTop, entry.rel), kind: "directory" };
    else if (entry) found = { where: "index", path: path.join(realTop, entry.rel), entry };
    else if (directory) found = { where: "directory", path: path.join(realTop, directory.rel), directory };
    else if (key !== undefined && isAbsent(key)) found = undefined;
    else {
      const stats = fs.lstatSync(absolute, { throwIfNoEntry: false });
      if (!stats) found = undefined;
      else if (stats.isSymbolicLink()) found = !followLast ? "link" : follow(absolute, fs.readlinkSync(absolute), hops);
      else if (stats.isDirectory()) found = key === undefined || holdsSomething(absolute, key) ? { where: "disk", path: absolute, kind: "directory" } : undefined;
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
    if (found.where === "disk" && found.kind === "file") return fs.readFileSync(found.path);
    if (found.where !== "index") throw Object.assign(new Error("EISDIR: illegal operation on a directory, read"), { errno: -21, code: "EISDIR", syscall: "read" });
    const { entry } = found;
    if (entry.state === "same") return fs.readFileSync(found.path);
    if (entry.state === "changed") {
      // Reported for its stat data alone, or not compared by git: the bytes on disk may be the blob's.
      let bytes: Buffer | undefined;
      try {
        bytes = fs.readFileSync(found.path);
      } catch {
        bytes = undefined;
      }
      if (bytes && gitBlobId(bytes) === entry.object) return bytes;
    }
    return blob(entry, true);
  };
  const readdir = (directory: string): ViewEntry[] => {
    const found = target(directory);
    if (!found) throw missingPath("scandir", directory);
    if (found.where === "index" || (found.where === "disk" && found.kind === "file")) {
      throw Object.assign(new Error(`ENOTDIR: not a directory, scandir '${directory}'`), { errno: -20, code: "ENOTDIR", syscall: "scandir", path: directory });
    }
    const rel = relativeTo(realTop, found.path);
    const key = rel === undefined ? undefined : fold(rel);
    const listed = new Map<string, { name: string; kind: Kind }>();
    if (found.where === "directory") for (const [name, child] of found.directory.children) listed.set(name, child);
    let disk: fs.Dirent[] = [];
    try {
      disk = fs.readdirSync(found.path, { withFileTypes: true });
    } catch (error) {
      if (found.where === "disk") throw error;
    }
    for (const child of disk) {
      const name = fold(child.name);
      if (listed.has(name)) continue;
      const childKey = key === undefined ? undefined : key === "" ? name : `${key}/${name}`;
      if (childKey !== undefined && (index.has(childKey) || directories.has(childKey) || isAbsent(childKey))) continue;
      if (child.isSymbolicLink()) listed.set(name, { name: child.name, kind: "symlink" });
      else if (child.isDirectory()) {
        if (childKey === undefined || holdsSomething(path.join(found.path, child.name), childKey)) listed.set(name, { name: child.name, kind: "directory" });
      } else if (child.isFile()) listed.set(name, { name: child.name, kind: "file" });
    }
    return [...listed.values()].map(({ name, kind }) => ({ name, ...kindOf(kind) }));
  };
  const kind = (found: Found | undefined): "file" | "directory" | undefined =>
    !found ? undefined : found.where === "index" ? "file" : found.where === "directory" ? "directory" : found.kind;
  const view: FileView = {
    readFile,
    stat: (file) => kind(target(file)),
    lstat: (file) => {
      const found = resolve(file, false);
      return found === "link" ? "symlink" : kind(found);
    },
    readdir,
    realpath: (file) => {
      const found = target(file);
      if (!found) throw missingPath("realpath", file);
      return found.path;
    },
    sameAsDisk: (directory) => {
      const found = target(directory);
      if (!found) return !fs.existsSync(directory);
      if (found.where === "index") return false;
      let real: string;
      try {
        real = fs.realpathSync.native(directory);
      } catch {
        return false;
      }
      if (fold(real) !== fold(found.path)) return false;
      const rel = relativeTo(realTop, real);
      if (rel === undefined) return true;
      const key = fold(rel);
      if (touchedAbove.has(key) || touched.has(key)) return false;
      for (let above = parentOf(key); above !== ""; above = parentOf(above)) if (touched.has(above)) return false;
      return true;
    },
  };
  // A root the index holds nothing under (GIT_DIR naming a repository whose work tree git took to be elsewhere).
  if (view.stat(root) !== "directory") return { problem: `the index of the repository at ${top} holds nothing under the project root ${root}` };
  return { view };
}
