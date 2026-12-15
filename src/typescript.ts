import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type ts from "typescript";
import { activeFileView, noteRead, noteRealpath, recordingCompilerHost, recordingReads, recordingSystem, viewCompilerHost, viewSystem } from "./file-view.ts";
import { count, note, span } from "./profile.ts";

/** The compiler API. Always the loaded instance, never a static import: see `loadTypeScript`. */
export type TypeScript = typeof ts;

export interface TypeScriptInfo {
  version: string;
  /** "project": the `typescript` package the project resolves; "bundled": the one installed with the harness. */
  source: "project" | "bundled";
  /** Why the project's own TypeScript is not used, when it has one. */
  fallbackReason?: string;
}

/**
 * Loads the compiler the project itself uses, so that its tsconfig means the
 * same here as for the project's `tsc`: defaults such as `strict` and `types`
 * differ between major versions. TypeScript 5 and 6 are supported. Anything
 * else (none installed, one that fails to load, or TypeScript 7, which has no
 * compiler API) falls back to the bundled version.
 *
 * The project's TypeScript is the one in `node_modules` of the project root
 * or of a directory above it. A copy that Node would also find through
 * `NODE_PATH` or a global folder is not the project's.
 */
export function loadTypeScript(root: string): { ts: TypeScript; info: TypeScriptInfo } {
  return span("ts.load", () => {
    const loaded = findTypeScript(root);
    note("typescript", loaded.info);
    return loaded;
  }, root);
}

function findTypeScript(root: string): { ts: TypeScript; info: TypeScriptInfo } {
  const require = createRequire(path.join(root, "package.json"));
  if (recordingReads()) noteCompilerLookup(root, require);
  let fallbackReason: string | undefined;
  if (isInstalledIn(root, require)) {
    try {
      const candidate = require("typescript") as Partial<TypeScript>;
      const version = typeof candidate.version === "string" ? candidate.version : "of an unknown version";
      if (typeof candidate.createProgram === "function" && /^[56]\./.test(version)) {
        return { ts: candidate as TypeScript, info: { version, source: "project" } };
      }
      fallbackReason = `the project's TypeScript ${version} has no usable compiler API`;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message.split("\n")[0] : String(cause);
      fallbackReason = `the project's TypeScript cannot be loaded: ${message}`;
    }
  }
  const bundled = createRequire(import.meta.url)("typescript") as TypeScript;
  return { ts: bundled, info: { version: bundled.version, source: "bundled", ...(fallbackReason === undefined ? {} : { fallbackReason }) } };
}

/**
 * For the gate's record of what a check read: where the compiler was looked for and what was found — every
 * `node_modules/typescript` from the root up (a real path: a link pointed elsewhere, or a package that appears, is a
 * change) and the package Node resolves, its manifest and entry point.
 */
function noteCompilerLookup(root: string, require: NodeJS.Require): void {
  for (let directory = path.resolve(root); ; directory = path.dirname(directory)) {
    noteRealpath(path.join(directory, "node_modules", "typescript"));
    noteRealpath(path.join(directory, "node_modules", "typescript", "package.json"));
    if (directory === path.dirname(directory)) break;
  }
  for (const request of ["typescript/package.json", "typescript"]) {
    try {
      const resolved = require.resolve(request);
      noteRead(resolved);
      noteRealpath(resolved);
    } catch {
      // Nothing to resolve: the lookups above are what would change that.
    }
  }
}

/** Whether a `typescript` package sits in `node_modules` of `root` or of one of its ancestors. */
function isInstalledIn(root: string, require: NodeJS.Require): boolean {
  let manifest: string;
  try {
    manifest = require.resolve("typescript/package.json");
  } catch (cause) {
    // Not found at all; any other failure means a package is there, and loading it will say what is wrong.
    if ((cause as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return false;
    return true;
  }
  // Compare the actual package reached through each local installation. The node_modules directory or the
  // package itself may be a link into another checkout or a package-manager store.
  for (let directory = fs.realpathSync(root); ; directory = path.dirname(directory)) {
    try {
      if (fs.realpathSync(path.join(directory, "node_modules", "typescript", "package.json")) === fs.realpathSync(manifest)) return true;
    } catch { /* No local installation here; do not count NODE_PATH or a global installation. */ }
    if (directory === path.dirname(directory)) return false;
  }
}

export interface CompilerSetup {
  options: ts.CompilerOptions;
  /** The files of the project: what its tsconfig includes. */
  fileNames: string[];
  errors: readonly ts.Diagnostic[];
}

/**
 * Reads the project tsconfig (with `extends`). Emit is switched off, and with
 * it `rootDir`, which only lays out emitted files but rejects any design that
 * lives outside it. `noCheck`, meant for fast emit, would switch the type
 * check off, so it is dropped. TypeScript 6 also accepts the options it
 * deprecates but still honours (`baseUrl`, `moduleResolution: node10`, ...):
 * that matters when the bundled compiler checks a project written for
 * TypeScript 5.
 */
export function readCompilerOptions(ts: TypeScript, tsconfigFile: string): CompilerSetup {
  return span("ts.read-tsconfig", () => parseCompilerOptions(ts, tsconfigFile), tsconfigFile);
}

function parseCompilerOptions(ts: TypeScript, tsconfigFile: string): CompilerSetup {
  const unrecoverable: ts.Diagnostic[] = [];
  // Under `check --staged` the tsconfig, its `extends` and the expansion of `include` are the index's.
  const view = activeFileView();
  const system = view ? viewSystem(ts, view) : ts.sys;
  // While the gate records what its check read, the tsconfig files and listings are noted too.
  const parsed = ts.getParsedCommandLineOfConfigFile(tsconfigFile, undefined, {
    ...(recordingReads() ? recordingSystem(system, ts.sys.useCaseSensitiveFileNames) : system),
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => unrecoverable.push(diagnostic),
  });
  if (!parsed) return { options: {}, fileNames: [], errors: unrecoverable };
  // TS18003 "No inputs were found": program roots are passed explicitly, not taken from `include`.
  const errors = parsed.errors.filter((diagnostic) => diagnostic.code !== 18003);
  const options: ts.CompilerOptions = { ...parsed.options, noEmit: true, rootDir: undefined, noCheck: undefined };
  if (ts.versionMajorMinor.startsWith("6.")) options.ignoreDeprecations = "6.0";
  return { options, fileNames: parsed.fileNames, errors };
}

/** The three options that decide how much a comparison of types is worth. */
export interface StrictOptions {
  strictNullChecks: boolean;
  strictFunctionTypes: boolean;
  noImplicitAny: boolean;
}

/** The effective values: given explicitly, or through `strict`, which TypeScript 6 turns on by default. */
export function readStrictOptions(ts: TypeScript, options: ts.CompilerOptions): StrictOptions {
  const on = (value: boolean | undefined) => value ?? options.strict ?? !ts.versionMajorMinor.startsWith("5.");
  return { strictNullChecks: on(options.strictNullChecks), strictFunctionTypes: on(options.strictFunctionTypes), noImplicitAny: on(options.noImplicitAny) };
}

/** Parses files on their own: no library, no module resolution, no type information. */
export const syntaxOnlyOptions: ts.CompilerOptions = { noLib: true, noResolve: true, noEmit: true, types: [] };

export interface Overlay {
  /** Adds in-memory files; they take part in programs created afterwards. */
  add(files: ReadonlyMap<string, string>): void;
  /** A program with the given roots; nothing is emitted. Files parsed for an earlier program of this overlay are reused. */
  createProgram(rootNames: readonly string[], alternative?: { options: ts.CompilerOptions; oldProgram?: ts.Program }): ts.Program;
  /** Resolves a module specifier the way the program does; undefined when it does not resolve. */
  resolveModule(specifier: ts.StringLiteralLike, from: ts.SourceFile): string | undefined;
  /** Resolves a specifier as if written in `fromFile`, which need not exist or be parsed. */
  resolveFrom(specifier: string, fromFile: string): string | undefined;
  /** The full resolution of a specifier written in `fromFile` with the given mode: the file, its extension, whether it is a library's. */
  resolveModuleFull(specifier: string, fromFile: string, mode: ts.ResolutionMode): ts.ResolvedModuleFull | undefined;
  /** Resolves a `/// <reference types>` directive of `fromFile` the way the program does. */
  resolveTypeReference(name: string, fromFile: string, mode: ts.ResolutionMode): ts.ResolvedTypeReferenceDirective | undefined;
  /** Whether two paths name the same file for the compiler. */
  sameFile(a: string, b: string): boolean;
}

/**
 * Whether an overlay shares, between the questions of one run, the package scopes it has read and the answers of
 * `resolveFrom`. Internal: the tests turn it off to compare every answer with one worked out afresh; neither a CLI
 * option nor configuration reaches it.
 */
export const overlayResolutionSharing = { enabled: true };

/**
 * A compiler host that serves in-memory texts in place of the disk: the
 * files need not exist, and a stale file on disk is never read instead of
 * them. File existence, reads and module resolution all go through it.
 */
export function createOverlay(ts: TypeScript, options: ts.CompilerOptions, initial: ReadonlyMap<string, string>): Overlay {
  const created = ts.createCompilerHost(options, true);
  // Under `check --staged` every read of the compiler — sources, existence, listings, real paths — is the index's.
  const view = activeFileView();
  const viewed = view ? viewCompilerHost(ts, created, view) : created;
  // While the gate records what its check read, every file and listing the compiler reads is noted too.
  const base = recordingReads() ? recordingCompilerHost(viewed, ts.sys.useCaseSensitiveFileNames) : viewed;
  const key = (fileName: string) => base.getCanonicalFileName(path.resolve(fileName));
  const moduleResolutions = ts.createModuleResolutionCache(base.getCurrentDirectory(), base.getCanonicalFileName, options);
  const typeResolutions = ts.createTypeReferenceDirectiveResolutionCache(base.getCurrentDirectory(), base.getCanonicalFileName, options);
  const sharing = overlayResolutionSharing.enabled;
  // The module format of a file comes from the nearest package.json: read through the package scopes module resolution
  // already keeps, not again for every question. `resolveFrom` answers depend only on the specifier and the file as
  // written (its directory, its format); both caches belong to this overlay generation, like the resolution caches.
  const packageScopes = sharing ? moduleResolutions.getPackageJsonInfoCache() : undefined;
  const resolvedFrom = new Map<string, string | undefined>();
  const files = new Map<string, string>();
  // The directories of in-memory files, and their parents: module resolution asks before it looks for a file.
  const directories = new Set<string>();
  // The library and the project's files are the same for every program of one run: parse them once.
  const parsed = new Map<string, ts.SourceFile>();
  const overlayText = (fileName: string) => files.get(key(fileName));
  const add = (added: ReadonlyMap<string, string>) => {
    // New virtual files can satisfy a previously missing import, or change its
    // preferred target. A cache belongs only to this overlay generation.
    moduleResolutions.clear();
    typeResolutions.clear();
    resolvedFrom.clear();
    for (const [fileName, text] of added) {
      files.set(key(fileName), text);
      parsed.delete(key(fileName));
      for (let directory = path.dirname(path.resolve(fileName)); !directories.has(key(directory)); directory = path.dirname(directory)) {
        directories.add(key(directory));
        if (path.dirname(directory) === directory) break;
      }
    }
  };
  add(initial);

  const host: ts.CompilerHost = {
    ...base,
    fileExists: (fileName) => {
      count("ts.host.file-exists", fileName);
      return overlayText(fileName) !== undefined || base.fileExists(fileName);
    },
    directoryExists: (directory) => {
      count("ts.host.directory-exists", directory);
      return directories.has(key(directory)) || (base.directoryExists?.(directory) ?? false);
    },
    readFile: (fileName) => {
      count("ts.host.read-file", fileName);
      return overlayText(fileName) ?? base.readFile(fileName);
    },
    realpath: (fileName) => (overlayText(fileName) !== undefined ? fileName : (base.realpath?.(fileName) ?? fileName)),
    getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
      count("ts.host.source-file-request", fileName);
      const cached = parsed.get(key(fileName));
      if (cached) return cached;
      const text = overlayText(fileName);
      const sourceFile = span("ts.parse-source-file", () =>
        text === undefined ? base.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) : ts.createSourceFile(fileName, text, languageVersion, true), fileName);
      // A file that could not be read is not remembered: the next program asks again and gets the reason.
      if (sourceFile) parsed.set(key(fileName), sourceFile);
      return sourceFile;
    },
  };
  const resolveModuleFull = (specifier: string, fromFile: string, mode: ts.ResolutionMode) => {
    return span("ts.resolve-module", () => ts.resolveModuleName(specifier, fromFile, options, host, moduleResolutions, undefined, mode).resolvedModule, () => `${specifier}\0${path.dirname(fromFile)}\0${mode}`);
  };
  const resolve = (specifier: string, fromFile: string, mode: ts.ResolutionMode) => resolveModuleFull(specifier, fromFile, mode)?.resolvedFileName;
  return {
    add,
    createProgram: (rootNames, alternative) => {
      count("ts.program-roots", () => programKey(rootNames, alternative?.options ?? options), rootNames.length);
      return span("ts.create-program", () => ts.createProgram({ rootNames, options: alternative?.options ?? options, host, oldProgram: alternative?.oldProgram }), () => programKey(rootNames, alternative?.options ?? options));
    },
    resolveModule: (specifier, from) => resolve(specifier.text, from.fileName, ts.getModeForUsageLocation(from, specifier, options)),
    resolveFrom: (specifier, fromFile) => {
      const known = `${fromFile}\0${specifier}`;
      if (sharing && resolvedFrom.has(known)) return resolvedFrom.get(known);
      const resolved = resolve(specifier, fromFile, span("ts.implied-node-format", () => ts.getImpliedNodeFormatForFile(fromFile, packageScopes, host, options), fromFile));
      if (sharing) resolvedFrom.set(known, resolved);
      return resolved;
    },
    resolveModuleFull,
    resolveTypeReference: (name, fromFile, mode) => {
      return span("ts.resolve-type-reference", () => ts.resolveTypeReferenceDirective(name, fromFile, options, host, undefined, typeResolutions, mode).resolvedTypeReferenceDirective, () => `${name}\0${path.dirname(fromFile)}\0${mode}`);
    },
    sameFile: (a, b) => key(a) === key(b),
  };
}

/** The identity of a program's inputs for the profile: its sorted roots and its options. */
function programKey(rootNames: readonly string[], options: ts.CompilerOptions): string {
  return `${rootNames.length} roots ${crypto.createHash("sha256").update(JSON.stringify([[...rootNames].sort(), options])).digest("hex").slice(0, 16)}`;
}

/** A program whose roots are the given in-memory texts. */
export function createOverlayProgram(ts: TypeScript, options: ts.CompilerOptions, files: ReadonlyMap<string, string>): Overlay & { program: ts.Program } {
  const overlay = createOverlay(ts, options, files);
  return { ...overlay, program: overlay.createProgram([...files.keys()]) };
}

export function requireSourceFile(program: ts.Program, fileName: string): ts.SourceFile {
  const sourceFile = program.getSourceFile(fileName);
  if (!sourceFile) throw new Error(`${fileName} is missing from the TypeScript program.`);
  return sourceFile;
}
