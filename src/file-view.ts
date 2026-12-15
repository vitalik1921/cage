import fs from "node:fs";
import path from "node:path";
import type ts from "typescript";
import { basePathsOf, combinePaths, matchFiles, normalizePath } from "./tsconfig-matcher.ts";
import type { TypeScript } from "./typescript.ts";

/**
 * What the check reads when it does not read the disk: a state of the project's files with the same questions `fs`
 * answers. Paths are absolute, as the check's readers pass them; a path the view does not hold fails as `fs` fails
 * for a missing file (an `ENOENT` error), so that every reader reports it as it reports a missing file on disk.
 */
export interface FileView {
  /** The bytes of a file, links followed. */
  readFile(file: string): Buffer;
  /** What is at a path with links followed; undefined when the view holds nothing there. */
  stat(file: string): "file" | "directory" | undefined;
  /** What is at a path without following a last link. */
  lstat(file: string): "file" | "directory" | "symlink" | undefined;
  /** The children of a directory, links not followed, in no particular order. */
  readdir(directory: string): ViewEntry[];
  /** The path with every link on the way resolved. */
  realpath(file: string): string;
  /**
   * Whether the view holds below a directory exactly what the disk holds there, as far as the files go: then the
   * compiler's own listing of the disk stands for the view's.
   */
  sameAsDisk?(directory: string): boolean;
}

/** A child of a directory, as `fs.Dirent` answers for it. */
export interface ViewEntry {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** The kind of a path in the shape of `fs.Stats` and `fs.Dirent`: what `kindOf`-style readers ask. */
export interface KindOf {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export const kindOf = (kind: "file" | "directory" | "symlink"): KindOf => ({
  isFile: () => kind === "file",
  isDirectory: () => kind === "directory",
  isSymbolicLink: () => kind === "symlink",
});

/** An error as `fs` throws it for a path that is not there: the same code and the same message. */
export function missingPath(syscall: string, file: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(`ENOENT: no such file or directory, ${syscall} '${file}'`);
  error.errno = -2;
  error.code = "ENOENT";
  error.syscall = syscall;
  error.path = file;
  return error;
}

/**
 * The view the check reads through, or none: then every function below is the `fs` call it stands for. Set for one
 * command by `withFileView` (`check --staged`); the working tree's route never has one.
 */
let active: FileView | undefined;

/** Runs `run` with every read of the check going through `view` (none: the disk), and restores what was before. */
export function withFileView<T>(view: FileView | undefined, run: () => T): T {
  const previous = active;
  active = view;
  try {
    return run();
  } finally {
    active = previous;
  }
}

export const activeFileView = (): FileView | undefined => active;

/**
 * The inputs noted while `recordReads` runs, each with what it was when first noted (`inputIdentity`): every file whose
 * content and every directory whose listing the check read, the kind of every path it looked up (found or not), and
 * every real path it asked for. Undefined when nobody records: then a read costs one test of this variable more.
 */
let recording: Map<string, string> | undefined;
/** Why the recorded inputs cannot stand for the run: set when what was noted may miss something the run saw. */
let distrust: string | undefined;

/** The key of a real-path input: the path asked for, with this prefix; its identity is the answer. */
export const REALPATH = "realpath:";
/** The key of a lookup's input: the path looked up, with this prefix; its identity is its kind, links followed (`stat`). */
export const KIND = "kind:";
/** The same without following a last link (`lstat`). */
export const LINK_KIND = "lkind:";

const kindName = (stats: fs.Stats | fs.BigIntStats) =>
  stats.isFile() ? "file" : stats.isDirectory() ? "directory" : stats.isSymbolicLink() ? "symlink" : "other";

/**
 * What an input is now: for a real-path input `realpath:<answer>`; for a lookup's input the kind of what is there
 * (`file`, `directory`, `symlink` without following, `other`); for a path, size, modification and change times in
 * nanoseconds, inode and mode, links followed; `missing` where nothing is (or nothing can be read).
 */
export function inputIdentity(key: string): string {
  try {
    if (key.startsWith(REALPATH)) return `${REALPATH}${fs.realpathSync(key.slice(REALPATH.length))}`;
    if (key.startsWith(KIND)) return kindName(fs.statSync(key.slice(KIND.length)));
    if (key.startsWith(LINK_KIND)) return kindName(fs.lstatSync(key.slice(LINK_KIND.length)));
    const stats = fs.statSync(key, { bigint: true });
    return `${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.ino}:${stats.mode}`;
  } catch {
    return "missing";
  }
}

const TIMED = /^\d+:\d+:\d+:\d+:\d+$/;
/** Whether an identity is a path's full one (with times and content behind it), not a kind, a real path or `missing`. */
export const fullIdentity = (identity: string): boolean => TIMED.test(identity);
/** The path an input key names. */
export const inputPath = (key: string): string =>
  key.startsWith(REALPATH) ? key.slice(REALPATH.length) : key.startsWith(KIND) ? key.slice(KIND.length) : key.startsWith(LINK_KIND) ? key.slice(LINK_KIND.length) : key;
/** Whether `[key, identity]` is an input `inputIdentity` can have given: the shape a stored record must have. */
export function isInput(key: string, identity: string): boolean {
  if (!path.isAbsolute(inputPath(key))) return false;
  if (identity === "missing") return true;
  if (key.startsWith(REALPATH)) return identity.startsWith(REALPATH) && path.isAbsolute(identity.slice(REALPATH.length));
  if (key.startsWith(KIND)) return identity === "file" || identity === "directory" || identity === "other";
  if (key.startsWith(LINK_KIND)) return identity === "file" || identity === "directory" || identity === "symlink" || identity === "other";
  return TIMED.test(identity);
}

/** What `recordReads` gives beside the result: the inputs as `[key, identity when first noted]`, sorted, and why not to trust them. */
export interface RecordedReads<T> {
  result: T;
  inputs: [string, string][];
  distrust?: string;
}

/**
 * Runs `run` noting every input the check reads through this layer and the compiler hosts (`recordingSystem`). A
 * lookup's kind is left out where the path was read too: the full identity of a path holds its kind (the mode).
 */
export function recordReads<T>(run: () => T): RecordedReads<T> {
  const previous = [recording, distrust] as const;
  const reads = new Map<string, string>();
  recording = reads;
  distrust = undefined;
  try {
    const result = run();
    const inputs = [...reads].filter(([key]) => !key.startsWith(KIND) || !reads.has(key.slice(KIND.length))).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return { result, inputs, ...(distrust === undefined ? {} : { distrust }) };
  } finally {
    [recording, distrust] = previous;
  }
}

const note = (key: string) => {
  if (recording !== undefined && !recording.has(key)) recording.set(key, inputIdentity(key));
};

/** Notes a read of a file's content or a directory's listing, when reads are recorded. */
export const noteRead = (file: string): void => {
  if (recording !== undefined) note(path.resolve(file));
};

/**
 * Notes a lookup — whether a path is there and what it is, links followed (`follow`) or not — when reads are
 * recorded, whatever it found: the answer depends on the kind of what is there and nothing more.
 */
export const noteLookup = (file: string, follow = true): void => {
  if (recording !== undefined) note(`${follow ? KIND : LINK_KIND}${path.resolve(file)}`);
};

/** Notes that the real path of `file` was asked for: a link pointed elsewhere later is a change. */
export const noteRealpath = (file: string): void => {
  if (recording !== undefined) note(`${REALPATH}${path.resolve(file)}`);
};

/**
 * Notes the links among the entries of a directory whose listing a reader takes with links followed: the listing's
 * own identity holds which names it has and what each is, not what a link leads to.
 */
const noteLinksIn = (directory: string): void => {
  if (recording === undefined) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory || ".", { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) if (entry.isSymbolicLink()) noteLookup(path.join(directory || ".", entry.name));
};

/** Marks the recorded inputs as not to be trusted, with why; the first reason stays. */
export const distrustReads = (why: string): void => {
  if (recording !== undefined && distrust === undefined) distrust = why;
};

/** Whether reads are being recorded: the compiler's hosts then note theirs too. */
export const recordingReads = (): boolean => recording !== undefined;

/** `fs.readFileSync(file, "utf8")`. */
export const readTextFile = (file: string): string => {
  noteRead(file);
  return active ? active.readFile(file).toString("utf8") : fs.readFileSync(file, "utf8");
};
/** `fs.readFileSync(file)`. */
export const readFileBytes = (file: string): Buffer => {
  noteRead(file);
  return active ? active.readFile(file) : fs.readFileSync(file);
};
/** `fs.existsSync(file)`. */
export const pathExists = (file: string): boolean => {
  noteLookup(file);
  return active ? active.stat(file) !== undefined : fs.existsSync(file);
};
/** `fs.realpathSync(file)`. */
export const realPath = (file: string): string => {
  noteRealpath(file);
  return active ? active.realpath(file) : fs.realpathSync(file);
};
/** `fs.realpathSync.native(file)`. */
export const realPathNative = (file: string): string => {
  noteRealpath(file);
  return active ? active.realpath(file) : fs.realpathSync.native(file);
};
/** `fs.readdirSync(directory, { withFileTypes: true })`. */
export const readDirectoryEntries = (directory: string): ViewEntry[] => {
  noteRead(directory);
  return active ? active.readdir(directory) : fs.readdirSync(directory, { withFileTypes: true });
};
/** `fs.lstatSync(file)`, as far as the kind goes. */
export function lstatKind(file: string): KindOf {
  noteLookup(file, false);
  if (!active) {
    const stats = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stats === undefined) throw missingPath("lstat", file);
    return stats;
  }
  const kind = active.lstat(file);
  if (kind === undefined) throw missingPath("lstat", file);
  return kindOf(kind);
}

/**
 * A file's text as TypeScript's `sys.readFile` decodes it: a UTF-16 byte order mark (either order) gives UTF-16, a
 * UTF-8 one is dropped, anything else is UTF-8. Undefined for a file that cannot be read, as `sys.readFile` gives.
 */
function readForCompiler(view: FileView, fileName: string): string | undefined {
  let bytes: Buffer;
  try {
    bytes = view.readFile(fileName);
  } catch {
    return undefined;
  }
  const length = bytes.length;
  if (length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.from(bytes.subarray(0, length & ~1));
    swapped.swap16();
    return swapped.toString("utf16le", 2);
  }
  if (length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString("utf16le", 2);
  if (length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.toString("utf8", 3);
  return bytes.toString("utf8");
}

/** The files and directories of a directory as TypeScript's `sys` lists them: links followed, each list sorted. */
function entriesForCompiler(view: FileView, directory: string): { files: string[]; directories: string[] } {
  let entries: ViewEntry[];
  try {
    entries = view.readdir(directory || ".");
  } catch {
    return { files: [], directories: [] };
  }
  const files: string[] = [];
  const directories: string[] = [];
  for (const entry of entries) {
    const kind = entry.isSymbolicLink() ? view.stat(combinePaths(directory, entry.name)) : entry.isFile() ? "file" : entry.isDirectory() ? "directory" : undefined;
    if (kind === "file") files.push(entry.name);
    else if (kind === "directory") directories.push(entry.name);
  }
  files.sort();
  directories.sort();
  return { files, directories };
}

const LINK_MET = new Error("a link on disk");

/** Whether the expansion of the patterns over the disk enters or lists a link: the same walk as the compiler's. */
function meetsLink(directory: string, extensions: readonly string[] | undefined, excludes: readonly string[] | undefined, includes: readonly string[] | undefined, caseSensitive: boolean, depth: number | undefined): boolean {
  const entries = (at: string) => {
    const files: string[] = [];
    const directories: string[] = [];
    let listed: fs.Dirent[];
    try {
      listed = fs.readdirSync(at || ".", { withFileTypes: true });
    } catch {
      return { files, directories };
    }
    for (const entry of listed) {
      if (entry.isSymbolicLink()) throw LINK_MET;
      if (entry.isFile()) files.push(entry.name);
      else if (entry.isDirectory()) directories.push(entry.name);
    }
    return { files, directories };
  };
  try {
    matchFiles(directory, extensions, excludes, includes, caseSensitive, process.cwd(), depth, entries, (file) => file);
    return false;
  } catch (error) {
    if (error === LINK_MET) return true;
    throw error;
  }
}

/** The part of TypeScript's `System` that reads, answered by a view. */
export function viewSystem(ts: TypeScript, view: FileView): ts.System {
  const realpath = (file: string) => {
    try {
      return view.realpath(file);
    } catch {
      return file;
    }
  };
  return {
    ...ts.sys,
    readFile: (file) => readForCompiler(view, file),
    fileExists: (file) => view.stat(file) === "file",
    directoryExists: (directory) => view.stat(directory) === "directory",
    getDirectories: (directory) => entriesForCompiler(view, directory).directories.slice(),
    realpath,
    // The compiler's own expansion wherever the view cannot differ from the disk below the directories it starts
    // from and the expansion meets no link on disk (a link may lead where the view differs); the port of it
    // (`tsconfig-matcher.ts`) over the view's listings elsewhere.
    readDirectory: (directory, extensions, excludes, includes, depth) => {
      const current = normalizePath(process.cwd());
      const starts = basePathsOf(normalizePath(directory), includes, ts.sys.useCaseSensitiveFileNames).map((start) => combinePaths(current, start));
      if (view.sameAsDisk && starts.every((start) => view.sameAsDisk!(start)) && !meetsLink(directory, extensions, excludes, includes, ts.sys.useCaseSensitiveFileNames, depth)) {
        return ts.sys.readDirectory(directory, extensions, excludes, includes, depth);
      }
      return matchFiles(directory, extensions, excludes, includes, ts.sys.useCaseSensitiveFileNames, process.cwd(), depth, (at) => entriesForCompiler(view, at), realpath);
    },
  };
}

/**
 * A recursive listing as `recordReads` notes it: every directory the expansion of `include` visits, learnt by running
 * the port of the compiler's expansion (`tsconfig-matcher.ts`) over the disk with a recorder. The run still uses the
 * compiler's own result; when the port lists other files than the compiler did, the recorded inputs are not trusted.
 * A relative `directory` is resolved against `process.cwd()`, as the compiler's: `ts.sys.readDirectory` passes
 * `process.cwd()` to its `matchFiles`, the default compiler host's `readDirectory` is the system's, and `viewSystem`
 * passes `process.cwd()` too — so the port and the listing it checks cannot start from different directories.
 */
function noteListing(caseSensitive: boolean, listed: readonly string[], directory: string, extensions: readonly string[] | undefined, excludes: readonly string[] | undefined, includes: readonly string[] | undefined, depth: number | undefined): void {
  const realpath = (file: string) => {
    try {
      return fs.realpathSync(file);
    } catch {
      return file;
    }
  };
  const ported = matchFiles(directory, extensions, excludes, includes, caseSensitive, process.cwd(), depth, (at) => diskEntries(at), realpath);
  const sorted = (files: readonly string[]) => [...files].sort();
  if (JSON.stringify(sorted(ported)) !== JSON.stringify(sorted(listed))) distrustReads(`the listing of ${directory} could not be followed directory by directory`);
}

/** The files and directories of a directory on disk as TypeScript's `sys` lists them, the directory noted: links followed, each list sorted. */
function diskEntries(directory: string): { files: string[]; directories: string[] } {
  noteRead(directory || ".");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory || ".", { withFileTypes: true });
  } catch {
    return { files: [], directories: [] };
  }
  const files: string[] = [];
  const directories: string[] = [];
  for (const entry of entries) {
    let kind: "file" | "directory" | undefined;
    if (entry.isSymbolicLink()) {
      noteLookup(combinePaths(directory || ".", entry.name));
      try {
        const stats = fs.statSync(combinePaths(directory, entry.name));
        kind = stats.isFile() ? "file" : stats.isDirectory() ? "directory" : undefined;
      } catch {
        kind = undefined;
      }
    } else kind = entry.isFile() ? "file" : entry.isDirectory() ? "directory" : undefined;
    if (kind === "file") files.push(entry.name);
    else if (kind === "directory") directories.push(entry.name);
  }
  files.sort();
  directories.sort();
  return { files, directories };
}

type Reading = Pick<ts.System, "readFile" | "readDirectory" | "getDirectories" | "fileExists" | "directoryExists" | "realpath">;

/**
 * TypeScript's reads as `recordReads` notes them, for the system of a config parse and the compiler host, view or
 * not: the text of a file (`readFile`, `getSourceFile` — sources, declaration files wherever they are, the libraries,
 * `package.json` files, tsconfig files and their `extends`), the listings (`readDirectory` with every directory its
 * expansion visits, `getDirectories`, each with the kind its links lead to), the kind of every path looked up, found or
 * not (`fileExists`, `directoryExists`), and every real path asked for (`realpath`). `caseSensitive` is the compiler's `useCaseSensitiveFileNames`.
 */
export function recordingSystem<S extends Pick<ts.System, "readFile" | "readDirectory" | "getDirectories" | "fileExists" | "directoryExists">>(system: S, caseSensitive: boolean): S {
  const { realpath } = system as Partial<Reading>;
  const noted: Partial<Reading> = {
    readFile: (file, encoding) => {
      noteRead(file);
      return system.readFile(file, encoding);
    },
    readDirectory: (directory, extensions, exclude, include, depth) => {
      const listed = system.readDirectory(directory, extensions, exclude, include, depth);
      noteListing(caseSensitive, listed, directory, extensions, exclude, include, depth);
      return listed;
    },
    getDirectories: (directory) => {
      noteRead(directory);
      noteLinksIn(directory);
      return system.getDirectories(directory);
    },
    fileExists: (file) => {
      noteLookup(file);
      return system.fileExists(file);
    },
    directoryExists: (directory) => {
      noteLookup(directory);
      return system.directoryExists(directory);
    },
    ...(realpath === undefined ? {} : {
      realpath: (file: string) => {
        noteRealpath(file);
        return realpath.call(system, file);
      },
    }),
  };
  // What reads the disk without being recorded is not offered: the times, the sizes and the watchers of a file.
  const offered: Partial<Record<string, unknown>> = { ...system };
  for (const name of UNRECORDED) delete offered[name];
  return { ...(offered as S), ...noted };
}

/** The members of TypeScript's `System` that read the disk and that the recorded system does not offer. */
export const UNRECORDED = ["getModifiedTime", "getFileSize", "watchFile", "watchDirectory"] as const;

/** A compiler host whose reads are noted (`recordingSystem`), its source files too. */
export function recordingCompilerHost(base: ts.CompilerHost, caseSensitive: boolean): ts.CompilerHost {
  const host: ts.CompilerHost = {
    ...base,
    readFile: (file) => {
      noteRead(file);
      return base.readFile(file);
    },
    getSourceFile: (fileName, languageVersionOrOptions, onError, shouldCreate) => {
      noteRead(fileName);
      return base.getSourceFile(fileName, languageVersionOrOptions, onError, shouldCreate);
    },
    fileExists: (file) => {
      noteLookup(file);
      return base.fileExists(file);
    },
  };
  const { readDirectory, getDirectories, directoryExists, realpath } = base;
  if (readDirectory) {
    host.readDirectory = (directory, extensions, exclude, include, depth) => {
      const listed = readDirectory.call(base, directory, extensions, exclude, include, depth);
      noteListing(caseSensitive, listed, directory, extensions, exclude, include, depth);
      return listed;
    };
  }
  if (getDirectories) {
    host.getDirectories = (directory) => {
      noteRead(directory);
      noteLinksIn(directory);
      return getDirectories.call(base, directory);
    };
  }
  if (directoryExists) {
    host.directoryExists = (directory) => {
      noteLookup(directory);
      return directoryExists.call(base, directory);
    };
  }
  if (realpath) {
    host.realpath = (file) => {
      noteRealpath(file);
      return realpath.call(base, file);
    };
  }
  return host;
}

/** A compiler host whose every read — existence, text, listings, real paths — is answered by the view. */
export function viewCompilerHost(ts: TypeScript, base: ts.CompilerHost, view: FileView): ts.CompilerHost {
  const system = viewSystem(ts, view);
  return {
    ...base,
    fileExists: system.fileExists,
    directoryExists: system.directoryExists,
    readFile: system.readFile,
    realpath: system.realpath,
    getDirectories: system.getDirectories,
    readDirectory: system.readDirectory,
    // As `createCompilerHost(options, true)` makes a source file: parents set, nothing for a file that is not there.
    getSourceFile: (fileName, languageVersionOrOptions, onError) => {
      let text: string | undefined;
      try {
        text = system.readFile(fileName);
      } catch (cause) {
        onError?.((cause as Error).message);
        text = "";
      }
      return text !== undefined ? ts.createSourceFile(fileName, text, languageVersionOrOptions, true) : undefined;
    },
  };
}
