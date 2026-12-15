import fs from "node:fs";
import type ts from "typescript";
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

/** `fs.readFileSync(file, "utf8")`. */
export const readTextFile = (file: string): string => (active ? active.readFile(file).toString("utf8") : fs.readFileSync(file, "utf8"));
/** `fs.readFileSync(file)`. */
export const readFileBytes = (file: string): Buffer => (active ? active.readFile(file) : fs.readFileSync(file));
/** `fs.existsSync(file)`. */
export const pathExists = (file: string): boolean => (active ? active.stat(file) !== undefined : fs.existsSync(file));
/** `fs.realpathSync(file)`. */
export const realPath = (file: string): string => (active ? active.realpath(file) : fs.realpathSync(file));
/** `fs.realpathSync.native(file)`. */
export const realPathNative = (file: string): string => (active ? active.realpath(file) : fs.realpathSync.native(file));
/** `fs.readdirSync(directory, { withFileTypes: true })`. */
export const readDirectoryEntries = (directory: string): ViewEntry[] => (active ? active.readdir(directory) : fs.readdirSync(directory, { withFileTypes: true }));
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
    readDirectory: (directory, extensions, excludes, includes, depth) =>
      matchFiles(directory, extensions, excludes, includes, ts.sys.useCaseSensitiveFileNames, process.cwd(), depth, (at) => entriesForCompiler(view, at), realpath),
  };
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

// TypeScript's expansion of `include` and `exclude` (its internal `matchFiles`), so that a view lists what the
// compiler would list on a disk holding the view's files: the same patterns, the same order. TypeScript exposes no
// matcher, only `sys.readDirectory` over the disk. Ported from TypeScript 5.9 and 6.0, which agree; file paths only
// (no URLs). `test/file-view.test.ts` compares it with `ts.sys.readDirectory`.

const COMMON_PACKAGE_FOLDERS = ["node_modules", "bower_components", "jspm_packages"];
const IMPLICIT_EXCLUDE = `(?!(?:${COMMON_PACKAGE_FOLDERS.join("|")})(?:/|$))`;
type Usage = "files" | "directories" | "exclude";
const WILDCARDS: Record<Usage, { single: string; double: string }> = {
  files: { single: "(?:[^./]|(?:\\.(?!min\\.js$))?)*", double: `(?:/${IMPLICIT_EXCLUDE}[^/.][^/]*)*?` },
  directories: { single: "[^/]*", double: `(?:/${IMPLICIT_EXCLUDE}[^/.][^/]*)*?` },
  exclude: { single: "[^/]*", double: "(?:/.+?)?" },
};
const RESERVED = /[^\w\s/]/g;

const normalizeSlashes = (file: string) => (file.includes("\\") ? file.replace(/\\/g, "/") : file);
const hasTrailingSeparator = (file: string) => file.length > 0 && (file.endsWith("/") || file.endsWith("\\"));
const ensureTrailingSeparator = (file: string) => (hasTrailingSeparator(file) ? file : `${file}/`);
const removeTrailingSeparator = (file: string) => (hasTrailingSeparator(file) ? file.slice(0, -1) : file);

function rootLength(file: string): number {
  if (!file) return 0;
  const first = file.charCodeAt(0);
  if (first === 47 || first === 92) {
    if (file.charCodeAt(1) !== first) return 1;
    const end = file.indexOf(first === 47 ? "/" : "\\", 2);
    return end < 0 ? file.length : end + 1;
  }
  if (/^[A-Za-z]:/.test(file)) {
    const third = file.charCodeAt(2);
    if (third === 47 || third === 92) return 3;
    if (file.length === 2) return 2;
  }
  return 0;
}

function combinePaths(first: string, ...rest: string[]): string {
  let combined = first ? normalizeSlashes(first) : first;
  for (let relative of rest) {
    if (!relative) continue;
    relative = normalizeSlashes(relative);
    combined = !combined || rootLength(relative) !== 0 ? relative : ensureTrailingSeparator(combined) + relative;
  }
  return combined;
}

function pathComponents(file: string, currentDirectory = ""): string[] {
  const combined = combinePaths(currentDirectory, file);
  const length = rootLength(combined);
  const rest = combined.slice(length).split("/");
  if (rest.length && !rest[rest.length - 1]) rest.pop();
  return [combined.slice(0, length), ...rest];
}

function reduceComponents(components: readonly string[]): string[] {
  if (components.length === 0) return [];
  const reduced = [components[0]];
  for (const component of components.slice(1)) {
    if (!component || component === ".") continue;
    if (component === "..") {
      if (reduced.length > 1) {
        if (reduced[reduced.length - 1] !== "..") {
          reduced.pop();
          continue;
        }
      } else if (reduced[0]) continue;
    }
    reduced.push(component);
  }
  return reduced;
}

const fromComponents = (components: readonly string[]) => (components.length === 0 ? "" : (components[0] && ensureTrailingSeparator(components[0])) + components.slice(1).join("/"));

const RELATIVE_SEGMENT = /\/\/|(?:^|\/)\.\.?(?:$|\/)/;
function normalizePath(file: string): string {
  let normalized = normalizeSlashes(file);
  if (!RELATIVE_SEGMENT.test(normalized)) return normalized;
  let simplified = normalized.replace(/\/\.\//g, "/");
  if (simplified.startsWith("./")) simplified = simplified.slice(2);
  if (simplified !== normalized) {
    normalized = simplified;
    if (!RELATIVE_SEGMENT.test(normalized)) return normalized;
  }
  const reduced = fromComponents(reduceComponents(pathComponents(normalized)));
  return reduced && hasTrailingSeparator(normalized) ? ensureTrailingSeparator(reduced) : reduced;
}

function directoryOf(file: string): string {
  const normalized = normalizeSlashes(file);
  const length = rootLength(normalized);
  if (length === normalized.length) return normalized;
  const trimmed = removeTrailingSeparator(normalized);
  return trimmed.slice(0, Math.max(length, trimmed.lastIndexOf("/")));
}

function baseNameOf(file: string): string {
  const normalized = normalizeSlashes(file);
  const length = rootLength(normalized);
  if (length === normalized.length) return "";
  const trimmed = removeTrailingSeparator(normalized);
  return trimmed.slice(Math.max(length, trimmed.lastIndexOf("/") + 1));
}

const compareOrdinal = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);
const compareIgnoringCase = (a: string, b: string) => compareOrdinal(a.toUpperCase(), b.toUpperCase());

function containsPath(parent: string, child: string, currentDirectory: string, ignoreCase: boolean): boolean {
  const outer = combinePaths(currentDirectory, parent);
  const inner = combinePaths(currentDirectory, child);
  if (outer === inner) return true;
  const outerComponents = reduceComponents(pathComponents(outer));
  const innerComponents = reduceComponents(pathComponents(inner));
  if (innerComponents.length < outerComponents.length) return false;
  return outerComponents.every((component, index) =>
    index === 0 || ignoreCase ? component.toUpperCase() === innerComponents[index].toUpperCase() : component === innerComponents[index]);
}

const isImplicitGlob = (lastComponent: string) => !/[.*?]/.test(lastComponent);

function subPatternOf(spec: string, basePath: string, usage: Usage): string | undefined {
  const { single, double } = WILDCARDS[usage];
  let subpattern = "";
  let written = false;
  const components = reduceComponents(pathComponents(spec, basePath));
  const last = components[components.length - 1];
  if (usage !== "exclude" && last === "**") return undefined;
  components[0] = removeTrailingSeparator(components[0]);
  if (isImplicitGlob(last)) components.push("**", "*");
  let optional = 0;
  const replace = (match: string) => (match === "*" ? single : match === "?" ? "[^/]" : `\\${match}`);
  for (let component of components) {
    if (component === "**") {
      subpattern += double;
      written = true;
      continue;
    }
    if (usage === "directories") {
      subpattern += "(?:";
      optional++;
    }
    if (written) subpattern += "/";
    if (usage !== "exclude") {
      let componentPattern = "";
      if (component.charCodeAt(0) === 42) {
        componentPattern += `(?:[^./]${single})?`;
        component = component.slice(1);
      } else if (component.charCodeAt(0) === 63) {
        componentPattern += "[^./]";
        component = component.slice(1);
      }
      componentPattern += component.replace(RESERVED, replace);
      if (componentPattern !== component) subpattern += IMPLICIT_EXCLUDE;
      subpattern += componentPattern;
    } else {
      subpattern += component.replace(RESERVED, replace);
    }
    written = true;
  }
  while (optional-- > 0) subpattern += ")?";
  return subpattern;
}

/** TypeScript's `flatMap` over the specs: a spec or a pattern that is empty or undefined is left out. */
function subPatternsOf(specs: readonly string[] | undefined, basePath: string, usage: Usage): string[] | undefined {
  if (specs === undefined || specs.length === 0) return undefined;
  return specs.flatMap((spec) => {
    const pattern = spec ? subPatternOf(spec, basePath, usage) : undefined;
    return pattern ? [pattern] : [];
  });
}

function patternOf(specs: readonly string[] | undefined, basePath: string, usage: Usage): string | undefined {
  const patterns = subPatternsOf(specs, basePath, usage);
  if (!patterns || patterns.length === 0) return undefined;
  return `^(?:${patterns.map((pattern) => `(?:${pattern})`).join("|")})${usage === "exclude" ? "(?:$|/)" : "$"}`;
}

function includeBasePath(absolute: string): string {
  const wildcard = absolute.search(/[*?]/);
  if (wildcard < 0) return !baseNameOf(absolute).includes(".") ? absolute : removeTrailingSeparator(directoryOf(absolute));
  return absolute.substring(0, absolute.lastIndexOf("/", wildcard));
}

function basePathsOf(directory: string, includes: readonly string[] | undefined, caseSensitive: boolean): string[] {
  const basePaths = [directory];
  if (!includes) return basePaths;
  const included = includes.map((include) => includeBasePath(rootLength(include) > 0 ? include : normalizePath(combinePaths(directory, include))));
  included.sort(caseSensitive ? compareOrdinal : compareIgnoringCase);
  for (const candidate of included) {
    if (basePaths.every((basePath) => !containsPath(basePath, candidate, directory, !caseSensitive))) basePaths.push(candidate);
  }
  return basePaths;
}

/** `matchFiles` of TypeScript: the files under `directory` that the patterns take, in TypeScript's order. */
export function matchFiles(
  directory: string,
  extensions: readonly string[] | undefined,
  excludes: readonly string[] | undefined,
  includes: readonly string[] | undefined,
  caseSensitive: boolean,
  currentDirectory: string,
  depth: number | undefined,
  entries: (directory: string) => { files: readonly string[]; directories: readonly string[] },
  realpath: (file: string) => string,
): string[] {
  const start = normalizePath(directory);
  const current = normalizePath(currentDirectory);
  const absoluteStart = combinePaths(current, start);
  const flags = caseSensitive ? "" : "i";
  const fileRegexes = subPatternsOf(includes, absoluteStart, "files")?.map((pattern) => new RegExp(`^${pattern}$`, flags));
  const directoryPattern = patternOf(includes, absoluteStart, "directories");
  const directoryRegex = directoryPattern === undefined ? undefined : new RegExp(directoryPattern, flags);
  const excludePattern = patternOf(excludes, absoluteStart, "exclude");
  const excludeRegex = excludePattern === undefined ? undefined : new RegExp(excludePattern, flags);
  const results: string[][] = fileRegexes ? fileRegexes.map(() => []) : [[]];
  const visited = new Set<string>();
  const canonical = (file: string) => (caseSensitive ? file : file.toLowerCase());
  const visit = (at: string, absolute: string, left: number | undefined) => {
    const key = canonical(realpath(absolute));
    if (visited.has(key)) return;
    visited.add(key);
    const { files, directories } = entries(at);
    for (const name of [...files].sort(compareOrdinal)) {
      const file = combinePaths(at, name);
      const absoluteFile = combinePaths(absolute, name);
      if (extensions && !extensions.some((extension) => file.length > extension.length && file.endsWith(extension))) continue;
      if (excludeRegex?.test(absoluteFile)) continue;
      if (!fileRegexes) results[0].push(file);
      else {
        const index = fileRegexes.findIndex((regex) => regex.test(absoluteFile));
        if (index !== -1) results[index].push(file);
      }
    }
    if (left !== undefined) {
      left--;
      if (left === 0) return;
    }
    for (const name of [...directories].sort(compareOrdinal)) {
      const child = combinePaths(at, name);
      const absoluteChild = combinePaths(absolute, name);
      if ((!directoryRegex || directoryRegex.test(absoluteChild)) && !excludeRegex?.test(absoluteChild)) visit(child, absoluteChild, left);
    }
  };
  for (const basePath of basePathsOf(start, includes, caseSensitive)) visit(basePath, combinePaths(current, basePath), depth);
  return results.flat();
}

