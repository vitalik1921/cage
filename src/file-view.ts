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
 * The paths read while `recordReads` runs: every file whose content and every directory whose listing the check read,
 * on disk or through a view. Undefined when nobody records: then a read costs one test of this variable more.
 */
let recording: Set<string> | undefined;

/** Runs `run` noting every file and directory the check reads through this layer and the compiler hosts (`recordingSystem`). */
export function recordReads<T>(run: () => T): { result: T; inputs: string[] } {
  const previous = recording;
  const reads = new Set<string>();
  recording = reads;
  try {
    const result = run();
    return { result, inputs: [...reads].sort() };
  } finally {
    recording = previous;
  }
}

/** Notes a read when reads are recorded. */
export const noteRead = (file: string): void => {
  if (recording !== undefined) recording.add(path.resolve(file));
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
export const pathExists = (file: string): boolean => (active ? active.stat(file) !== undefined : fs.existsSync(file));
/** `fs.realpathSync(file)`. */
export const realPath = (file: string): string => (active ? active.realpath(file) : fs.realpathSync(file));
/** `fs.realpathSync.native(file)`. */
export const realPathNative = (file: string): string => (active ? active.realpath(file) : fs.realpathSync.native(file));
/** `fs.readdirSync(directory, { withFileTypes: true })`. */
export const readDirectoryEntries = (directory: string): ViewEntry[] => {
  noteRead(directory);
  return active ? active.readdir(directory) : fs.readdirSync(directory, { withFileTypes: true });
};
/** `fs.lstatSync(file)`, as far as the kind goes. */
export function lstatKind(file: string): KindOf {
  if (!active) return fs.lstatSync(file);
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
 * TypeScript's reads as `recordReads` notes them, for the system of a config parse and the compiler host, view or
 * not: the text of a file (`readFile`, `getSourceFile` — sources, declaration files wherever they are, the libraries,
 * `package.json` files, tsconfig files and their `extends`) and the listings (`readDirectory`, `getDirectories`).
 * Existence checks and real paths are not reads: a path looked up and not found is not noted.
 */
export function recordingSystem<S extends Pick<ts.System, "readFile" | "readDirectory" | "getDirectories">>(system: S): S {
  const noted: Pick<ts.System, "readFile" | "readDirectory" | "getDirectories"> = {
    readFile: (file, encoding) => {
      noteRead(file);
      return system.readFile(file, encoding);
    },
    readDirectory: (directory, extensions, exclude, include, depth) => {
      noteRead(directory);
      return system.readDirectory(directory, extensions, exclude, include, depth);
    },
    getDirectories: (directory) => {
      noteRead(directory);
      return system.getDirectories(directory);
    },
  };
  return { ...system, ...noted };
}

/** A compiler host whose reads are noted (`recordingSystem`), its source files too. */
export function recordingCompilerHost(base: ts.CompilerHost): ts.CompilerHost {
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
  };
  const { readDirectory, getDirectories } = base;
  if (readDirectory) {
    host.readDirectory = (directory, extensions, exclude, include, depth) => {
      noteRead(directory);
      return readDirectory.call(base, directory, extensions, exclude, include, depth);
    };
  }
  if (getDirectories) {
    host.getDirectories = (directory) => {
      noteRead(directory);
      return getDirectories.call(base, directory);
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
