import path from "node:path";
import type { Config } from "./config.ts";
import { count } from "./profile.ts";
import { CAGE_DIRECTORY, VIRTUAL_FILE_NAME } from "./extraction.ts";
import { readDirectoryEntries } from "./file-view.ts";

/** A module: the directory that holds its design documents. */
export interface DesignSource {
  /** Project-relative POSIX path of the module root; "." for the project root. */
  moduleId: string;
  /** Absolute paths of the module's `*.cage.mdx` documents, sorted by name. */
  sourceFiles: string[];
  /** Absolute path of the module's virtual design file, `.cage/design.ts`; it never exists on disk. */
  virtualFile: string;
}

/** The suffix that makes a file a design document. */
export const DESIGN_SUFFIX = ".cage.mdx";

/**
 * Finds the design documents of the scope and groups them by directory: the
 * documents of one directory are one module's design. Only files named
 * `*.cage.mdx` count; anything else a pattern matches is not a design.
 */
export function discoverDesigns(root: string, config: Pick<Config, "designs" | "exclude">): DesignSource[] {
  const byModule = new Map<string, string[]>();
  for (const file of findFiles(root, config.designs, config.exclude)) {
    if (!isDesignName(file)) continue;
    const moduleId = path.posix.dirname(file);
    byModule.set(moduleId, [...(byModule.get(moduleId) ?? []), path.join(root, file)]);
  }
  return [...byModule]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([moduleId, sourceFiles]) => ({ moduleId, sourceFiles, virtualFile: path.join(root, moduleId, CAGE_DIRECTORY, VIRTUAL_FILE_NAME) }));
}

/**
 * Whether `discoverDesigns` would take a design document at this
 * project-relative POSIX path, whether or not it exists: its name, the
 * `designs` patterns, and `exclude`, also on the directories above it.
 */
export function isDesignInScope(file: string, config: Pick<Config, "designs" | "exclude">): boolean {
  return isDesignName(file) && inScope(file, config.designs, config.exclude);
}

const isDesignName = (file: string) => file.endsWith(DESIGN_SUFFIX) && path.posix.basename(file) !== DESIGN_SUFFIX;
const isSourceName = (file: string) => file.endsWith(".ts") && !file.endsWith(".d.ts");

/** Patterns as files are matched: by their path from the root, which has no leading "./". */
const fromRoot = (patterns: readonly string[]) => patterns.map((pattern) => pattern.replace(/^(\.\/)+/, ""));
const matchesAny = (patterns: readonly string[], file: string) => patterns.some((pattern) => path.posix.matchesGlob(file, pattern));

/** Whether the walk of `findFiles` enters a directory (a project-relative POSIX path) for these patterns. */
export function mayEnter(directory: string, patterns: readonly string[], exclude: readonly string[]): boolean {
  const excludedDirectories = fromRoot(exclude).filter((pattern) => pattern.endsWith("/**")).map((pattern) => pattern.slice(0, -"/**".length));
  return fromRoot(patterns).some((pattern) => mayMatchBelow(directory, pattern)) && !matchesAny(excludedDirectories, directory);
}

/**
 * Whether `findFiles` finds a regular file at this project-relative POSIX path, whether or not it exists: it matches
 * a pattern and no exclude pattern, and the walk enters every directory above it.
 */
export function inScope(file: string, patterns: readonly string[], exclude: readonly string[]): boolean {
  const directories = file.split("/").slice(0, -1).map((_, index, names) => names.slice(0, index + 1).join("/"));
  return matchesAny(fromRoot(patterns), file) && !matchesAny(fromRoot(exclude), file) && directories.every((directory) => mayEnter(directory, patterns, exclude));
}

/** What `discoverDesigns` and `discoverSources` find, from the paths of the regular files of a project however listed. */
export function discoverInFiles(files: readonly string[], config: Pick<Config, "designs" | "implementations" | "tests" | "exclude">): { designs: string[]; tests: string[] } {
  const sorted = [...files].sort();
  return {
    designs: sorted.filter((file) => isDesignInScope(file, config)),
    tests: sorted.filter((file) => isSourceName(file) && inScope(file, config.tests, config.exclude)),
  };
}

/** The designs with one more document, an absolute path, in its module: a module is made for it when it has none. */
export function withDesignDocument(root: string, designs: readonly DesignSource[], document: string): DesignSource[] {
  const moduleId = path.posix.dirname(path.relative(root, document).split(path.sep).join("/"));
  const sorted = (items: string[]) => items.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const existing = designs.find((design) => design.moduleId === moduleId);
  if (existing) return designs.map((design) => (design === existing && !design.sourceFiles.includes(document) ? { ...design, sourceFiles: sorted([...design.sourceFiles, document]) } : design));
  const added = { moduleId, sourceFiles: [document], virtualFile: path.join(root, moduleId, CAGE_DIRECTORY, VIRTUAL_FILE_NAME) };
  return [...designs, added].sort((a, b) => (a.moduleId < b.moduleId ? -1 : a.moduleId > b.moduleId ? 1 : 0));
}

export interface SourceFiles {
  /** Files that may hold `@implements`; project-relative POSIX paths. */
  implementations: string[];
  /** Files that may hold `@tests` and `@covers`. */
  tests: string[];
}

/**
 * The ordinary source files of the scope: `.ts` files only, whatever else
 * the patterns match. A test file is not an implementation; declaration
 * files are neither.
 */
export function discoverSources(root: string, config: Pick<Config, "implementations" | "tests" | "exclude">): SourceFiles {
  const tests = findFiles(root, config.tests, config.exclude).filter(isSourceName);
  const isTest = new Set(tests);
  const implementations = findFiles(root, config.implementations, config.exclude).filter((file) => isSourceName(file) && !isTest.has(file));
  return { implementations, tests };
}

/**
 * Project-relative POSIX paths of the regular files that match a pattern and
 * no exclude pattern, sorted. Symbolic links are never followed, so every
 * file is found once, under its own path, and nothing outside the root is read.
 */
export function findFiles(root: string, patterns: readonly string[], exclude: readonly string[]): string[] {
  const files = fromRoot(patterns);
  const excluded = fromRoot(exclude);
  const found: string[] = [];
  const walk = (directory: string) => {
    count("discovery.read-directory", directory);
    for (const entry of readDirectoryEntries(path.join(root, directory))) {
      const file = directory === "" ? entry.name : `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        if (mayEnter(file, patterns, exclude)) walk(file);
      } else if (entry.isFile() && matchesAny(files, file) && !matchesAny(excluded, file)) {
        count("discovery.matched-file", file);
        found.push(file);
      }
    }
  };
  walk("");
  return found.sort();
}

/** Whether a file below `directory` can match `pattern`, comparing them one path segment at a time. */
function mayMatchBelow(directory: string, pattern: string): boolean {
  // A `/` inside braces: such a pattern cannot be split into segments.
  if (/\{[^}]*\//.test(pattern)) return true;
  const segments = pattern.split("/");
  const names = directory.split("/");
  for (let depth = 0; depth < names.length; depth++) {
    if (segments[depth]?.includes("**")) return true;
    // The last segment names the file: the pattern has no directory this deep.
    if (depth >= segments.length - 1) return false;
    if (!path.posix.matchesGlob(names[depth], segments[depth])) return false;
  }
  return true;
}
