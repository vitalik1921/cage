import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import ts from "typescript";
import ts5 from "typescript-5";
import { createPackageTraversal, packageTraversalSharing, selectPackageDependencies, type PackageSelection, type PackageTraversal } from "../src/package-dependencies.ts";
import { createPackageTypesResolver } from "../src/package-types.ts";
import { createOverlayProgram } from "../src/typescript.ts";
import { defaultConfig } from "../src/config.ts";
import { checkDesignPhase } from "../src/design-phase.ts";
import { discoverDesigns } from "../src/discovery.ts";
import { contract, designProject, mdx, scratchDirectory } from "./helpers.ts";

// Selections of one checker share their walk (`createPackageTraversal`). Each test here compares every selection with
// a walk of its own: the walk without sharing is the oracle, whole results are compared. The oracle runs on the same
// program, and also on a fresh program of its own per selection, so that an answer that depends on the order of
// earlier checker queries cannot hide in both.

const lines = (...parts: string[]) => `${parts.join("\n")}\n`;
const manifest = (name: string) => JSON.stringify({ name, version: "1.0.0", types: "index.d.ts" });
/** Past the file bound of a package closure: one more file than a closure may reach, all named by one declaration. */
const WIDE = 1001;

/**
 * Packages whose graphs overlap (`left` and `right` both reach `base`, `kit` reaches all three), with cycles between
 * declarations and between files, a namespace import, a merged interface and namespace, a module augmentation, a
 * script global, a project global augmentation that names a package type (reached with and without a global
 * contribution), project vocabulary whose type comes from value initializers, an unresolved name, a package route into
 * a project file, and a closure past the file bound beside a small export of the same entry.
 */
const PACKAGES: Record<string, string> = {
  "node_modules/base/package.json": manifest("base"),
  "node_modules/base/index.d.ts": lines('export * from "./a.js";', 'export * from "./b.js";', "export interface Shared { tag: string }"),
  "node_modules/base/a.d.ts": lines('import type { Y } from "./b.js";', "export interface X { y: Y; shared: import(\"./index.js\").Shared }", "export type Pair = [X, Y];"),
  "node_modules/base/b.d.ts": lines('import type { X } from "./a.js";', "export interface Y { x: X; z: Z }", "export interface Z { y: Y; self: Z }", "export declare function makeY(): Y;"),
  "node_modules/left/package.json": manifest("left"),
  "node_modules/left/index.d.ts": lines('import type { X, Shared } from "base";', "export interface Left { x: X; s: Shared }", "export type LeftOnly = { left: true };"),
  "node_modules/right/package.json": manifest("right"),
  "node_modules/right/index.d.ts": lines('import type { Y } from "base";', 'import type { Left } from "left";', "export interface Right { y: Y; left: Left }"),
  "node_modules/kit/package.json": manifest("kit"),
  "node_modules/kit/index.d.ts": lines(
    '/// <reference types="kit-globals" />',
    'import "augment";',
    'import type { Left, LeftOnly } from "left";',
    'import type { Right } from "right";',
    'import type * as Base from "base";',
    "export interface A { left: Left; env: typeof globalThis.kitEnv }",
    "export interface B { right: Right; z: Base.Z; c: C }",
    "export interface C { a: A; b: B }",
    "export interface C { more: LeftOnly }",
    "export declare namespace C { const size: number }",
    'export type D = import("base").Pair | MissingName;',
    "export declare const value: { a: A; make: typeof Base.makeY };",
    "export type E = typeof value;",
    "export type F = Window;",
  ),
  "node_modules/kit-globals/package.json": manifest("kit-globals"),
  "node_modules/kit-globals/index.d.ts": 'declare var kitEnv: { value: string; shared: import("base").Shared };\n',
  "node_modules/augment/package.json": manifest("augment"),
  "node_modules/augment/index.d.ts": lines('import "kit";', 'import type { Z } from "base";', 'declare module "kit" { interface A { extra: Z } }'),
  "node_modules/holes/package.json": manifest("holes"),
  "node_modules/holes/index.d.ts": lines(
    'import type * as Gone from "gone-pkg";',
    'import type { Ghost } from "./broken.js";',
    'export interface H1 { x: import("nowhere-pkg").T; n: Gone.T }',
    "export interface H2 { h: H1 }",
    "export interface G1 { g: Ghost }",
    "export interface G2 { g: Ghost }",
  ),
  "node_modules/holes/broken.d.ts": 'export { Ghost } from "./nowhere.js";\n',
  "node_modules/bad/package.json": manifest("bad"),
  "node_modules/bad/index.d.ts": 'export type { Private as Bad } from "../../src/globals.js";\n',
  "node_modules/huge/package.json": manifest("huge"),
  "node_modules/huge/index.d.ts": lines(`export interface Huge { ${Array.from({ length: WIDE }, (_, i) => `h${i}: import("./h${i}.js").H${i};`).join(" ")} }`, "export interface Small { n: number }"),
  ...Object.fromEntries(Array.from({ length: WIDE }, (_, i) => [`node_modules/huge/h${i}.d.ts`, `export interface H${i} { n: ${i} }\n`])),
  "src/globals.ts": lines('import type { Shared } from "base";', 'import type { State } from "./state.ts";', "export interface Private { id: string }", "declare global { interface Window { kitState: Shared; local: State; secret: Private } }"),
  "src/state.ts": lines('import { seed } from "./seed.ts";', "export type State = typeof seed;"),
  "src/seed.ts": lines("const make = <T>(value: T) => ({ value });", 'export const seed = make({ kind: "text" as const });'),
  "src/vocab.ts": lines('import { schema } from "./schema.ts";', 'import type { Private } from "./globals.ts";', "export type Shape = typeof schema;", 'export interface Plain { left: import("left").Left; secret: Private }'),
  "src/schema.ts": lines('import type { X } from "base";', "const build = <T>(x: T) => ({ x });", "export const schema = build({ ref: null as unknown as X });"),
};
const VOCABULARY = ["src/vocab.ts#Shape", "src/vocab.ts#Plain"];

/** Each import a selection is asked for, in an order that revisits shared declarations from different starts. */
const IMPORTS: [specifier: string, names: string[]][] = [
  ["kit", ["A"]],
  ["kit", ["B"]],
  ["kit", ["A", "B"]],
  ["kit", ["B", "A"]],
  ["kit", ["C"]],
  ["left", ["Left"]],
  ["right", ["Right"]],
  ["base", ["Z", "X"]],
  ["base", ["Pair"]],
  ["kit", ["E", "F"]],
  ["kit", ["D"]],
  ["kit", ["value"]],
  ["kit", ["A", "C", "D", "E"]],
  ["./vocab.js", ["Shape"]],
  ["./vocab.js", ["Plain", "Shape"]],
  ["bad", ["Bad"]],
  ["huge", ["Huge"]],
  ["huge", ["Small"]],
  ["left", ["LeftOnly", "Left"]],
  ["kit", ["Nope"]],
  ["holes", ["H1"]],
  ["holes", ["H2"]],
  ["holes", ["G1"]],
  ["holes", ["G2"]],
  ["holes", ["G2", "G1", "H2"]],
];
const ENTRY = lines(
  'import type { A, B, C, D, E, F, value } from "kit";',
  'import type { Left, LeftOnly } from "left";',
  'import type { Right } from "right";',
  'import type { Pair, X, Z } from "base";',
  'import type { Bad } from "bad";',
  'import type { Huge, Small } from "huge";',
  'import type { Plain, Shape } from "./vocab.js";',
  'import type { G1, G2, H1, H2 } from "holes";',
);

/**
 * Constructs that take other branches of the walk: `export =` reached through `import x = require()`, `typeof
 * import("pkg")` (a module followed for its value exports), `export type *`, `export * as ns`, a re-export of a name
 * its target module does not have that is reached again through a local import, an unresolved namespace import, a
 * type that reaches `lib.dom` (`Window`, `typeof globalThis`) where a project global augmentation adds to it (with a
 * project file it names, a global dependency), and
 * project vocabulary with destructured exports whose types come from value initializers.
 */
const CONSTRUCTS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(PACKAGES).filter(([file]) => file.startsWith("node_modules/base/"))),
  "node_modules/base/index.d.ts": lines('export * from "./a.js";', 'export * from "./b.js";', "export interface Shared { tag: string }", "export declare class K { k: Shared }"),
  "node_modules/eq/package.json": manifest("eq"),
  "node_modules/eq/index.d.ts": lines('import type { X } from "base";', "declare namespace Eq { interface I { x: X } }", 'declare const Eq: { make(): Eq.I; k: typeof import("base").K };', "export = Eq;"),
  "node_modules/mod/package.json": manifest("mod"),
  "node_modules/mod/index.d.ts": lines(
    'export type M = typeof import("base");',
    'export type * from "./t.js";',
    'export * as Ns from "./t.js";',
    'export * from "./other.js";',
    'export { Ghost2 } from "./nowhere.js";',
    'import Eq = require("eq");',
    "export type EqT = typeof Eq;",
    "export type EqI = Eq.I;",
    'export type W = Window["document"];',
    "export type G = typeof globalThis;",
  ),
  "node_modules/mod/t.d.ts": lines('export declare class TC { y: import("base").Y }', 'export interface TI { z: import("base").Z }'),
  "node_modules/mod/other.d.ts": lines(
    'import type { Ghost2 } from "./index.js";',
    'import type * as B from "base";',
    'import type * as Lost from "lost-pkg";',
    "export interface UG { g: Ghost2 }",
    "export type UB = typeof B;",
    "export type UZ = B.Z;",
    "export interface UL { l: Lost.T; z: UZ }",
  ),
  "src/destr.ts": lines('import type { X } from "base";', "const obj = { p: null as unknown as X, q: 1 };", "export const { p, q } = obj;", "export type P = typeof p;", "export type Q = typeof q;"),
  "src/globals.ts": lines('import type { Shared } from "base";', 'declare global { interface Window { kitState: Shared; local: import("./local.js").Local } }', "export {};"),
  "src/local.ts": "export interface Local { n: number }\n",
};
const CONSTRUCT_IMPORTS: [specifier: string, names: string[]][] = [
  ["eq", ["make"]],
  ["eq", ["I"]],
  ["mod", ["M"]],
  ["mod", ["TC"]],
  ["mod", ["TI"]],
  ["mod", ["Ns"]],
  ["mod", ["Ghost2"]],
  ["mod", ["UG"]],
  ["mod", ["EqT"]],
  ["mod", ["EqI"]],
  ["mod", ["W"]],
  ["mod", ["G"]],
  ["mod", ["UB"]],
  ["mod", ["UZ"]],
  ["mod", ["UL"]],
  ["mod", ["UG", "Ghost2"]],
  ["mod", ["UL", "Ns", "UG"]],
  ["base", ["K"]],
  ["base", ["X", "Z"]],
  ["./destr.js", ["P"]],
  ["./destr.js", ["Q", "P"]],
  ["./destr.js", ["p"]],
  ["mod", ["M", "UB", "EqT"]],
];
const CONSTRUCT_ENTRY = lines('import type {} from "base";', 'import type {} from "eq";', 'import type {} from "mod";', 'import type {} from "./destr.js";', 'import "./globals.js";');

/** The files of a project, the imports selected from it, and the text of the file they are selected from. */
interface Corpus { files: Record<string, string>; imports: [specifier: string, names: string[]][]; entry: string }
const CORPORA: [name: string, corpus: Corpus][] = [
  ["packages", { files: PACKAGES, imports: IMPORTS, entry: ENTRY }],
  ["constructs", { files: CONSTRUCTS, imports: CONSTRUCT_IMPORTS, entry: CONSTRUCT_ENTRY }],
];

const COMPILERS = [["typescript", ts], ["typescript-5", ts5 as unknown as typeof ts]] as const;

/** A selection as data: every field, in the order the walk produced it. */
function described(root: string, selection: PackageSelection) {
  const relative = (fileName: string) => path.relative(root, fileName);
  return {
    declarations: [...selection.declarations].map(([fileName, nodes]) => [relative(fileName), nodes.map((node) => [node.kind, node.getStart(), node.getEnd()])]),
    dependencies: selection.dependencies.map(relative),
    globalDependencies: [...selection.globalDependencies].map(relative),
    routing: [...selection.routing].map(([fileName, routes]) => [relative(fileName), routes]),
    unresolved: selection.unresolved.map(({ file, start, end, message }) => [relative(file.fileName), start, end, message]),
  };
}

type Overlay = ReturnType<typeof createOverlayProgram>;

/** A project with the files of a corpus, and selections from it on any program of that project. */
function project(t: TestContext, compiler: typeof ts, corpus: Corpus, skipLibCheck = false) {
  const root = designProject(t, {}, corpus.files);
  const options = { module: compiler.ModuleKind.NodeNext, moduleResolution: compiler.ModuleResolutionKind.NodeNext, types: [], skipLibCheck, strict: true };
  const from = path.join(root, "src/entry.mts");
  const mode = compiler.ModuleKind.ESNext as ts.ResolutionMode;
  /** A program of its own: its own source files and checker, untouched by any other selection. */
  const fresh = (): Overlay => createOverlayProgram(compiler, options, new Map([[from, corpus.entry]]));
  const isProjectFile = (fileName: string) => fileName.startsWith(`${root}${path.sep}`) && !fileName.includes(`${path.sep}node_modules${path.sep}`);
  const select = (overlay: Overlay, [specifier, names]: readonly [string, readonly string[]], traversal?: PackageTraversal) => {
    const entry = overlay.program.getSourceFile(overlay.resolveModuleFull(specifier, from, mode)!.resolvedFileName)!;
    return described(root, selectPackageDependencies(
      compiler, overlay.program.getTypeChecker(), overlay.program, entry, names,
      (module, fromFile, usage) => overlay.resolveModuleFull(module, fromFile, usage)?.resolvedFileName,
      (types, fromFile, usage) => overlay.resolveTypeReference(types, fromFile, usage)?.resolvedFileName,
      specifier.startsWith("."), isProjectFile, traversal,
    ));
  };
  return { root, options, from, mode, fresh, overlay: fresh(), select };
}

type Step = PackageTraversal["follows"][0] extends Map<ts.Symbol, (infer S)[]> ? S : never;
const kindOf = (step: Step) => step.kind !== "follow" ? step.kind : `follow ${step.anchor === "inherit" ? "inherited anchor" : step.anchor ? "explicit anchor" : "no anchor"}`;
/** Every kind of step a recorded expansion holds; a follow by where its anchor comes from. */
const STEP_KINDS = ["dependency", "follow explicit anchor", "follow inherited anchor", "follow no anchor", "missing", "route", "select"];

/**
 * A shared traversal that notes the kinds of steps later selections replay. The walk replays every list it gets back
 * from the traversal's maps and nothing else, so the steps of those lists are the replayed ones.
 */
function watched(checker: ts.TypeChecker) {
  const replayed = new Set<string>();
  class Watched<K> extends Map<K, Step[]> {
    override get(key: K) {
      const steps = super.get(key);
      for (const step of steps ?? []) replayed.add(kindOf(step));
      return steps;
    }
  }
  const traversal: PackageTraversal = {
    ...createPackageTraversal(checker),
    follows: [new Watched(), new Watched()],
    visits: [new Watched(), new Watched(), new Watched(), new Watched()],
  };
  return { traversal, replayed };
}

/** What each corpus's selections must reach between them, so that the comparisons cover those branches. */
const REACHED: Record<string, string[]> = {
  // A global contribution, a value initializer, an unresolved name, the chain past the bound.
  packages: ["src/globals.ts", "src/seed.ts", "src/schema.ts", "MissingName", "h1000.d.ts", "node_modules/augment/index.d.ts", "node_modules/kit-globals/index.d.ts", "nowhere-pkg", "gone-pkg", "resolves to nothing", "Ghost names nothing"],
  // The project augmentation of Window, destructured vocabulary, `export =` behind `import = require()`, `export type *`
  // and `export * as`, the unresolved namespace import and the re-export of a name its target does not have.
  constructs: ["src/globals.ts", "src/local.ts", "src/destr.ts", "node_modules/eq/index.d.ts", "ImportEqualsDeclaration", "node_modules/mod/t.d.ts", "node_modules/mod/other.d.ts", "lost-pkg", "nowhere.js", "Ghost2"],
};

/** @tests Cli
 * @covers package-types */
test("every selection that shares the walk with others gets the declarations, files, order, routes and unresolved names of a walk of its own", (t) => {
  for (const [name, compiler] of COMPILERS) for (const [corpusName, corpus] of CORPORA) {
    const label = `${name} ${corpusName}`;
    const { overlay, fresh, select } = project(t, compiler, corpus);
    const checker = overlay.program.getTypeChecker();
    const oracle = corpus.imports.map((selection) => select(overlay, selection));
    const all = JSON.stringify(oracle);
    for (const reached of REACHED[corpusName]) assert.ok(all.includes(reached), `${label}: ${reached}`);
    const replayed = new Set<string>();
    for (const order of [corpus.imports.keys(), [...corpus.imports.keys()].reverse(), [...corpus.imports.keys(), ...corpus.imports.keys()]]) {
      const { traversal, replayed: kinds } = watched(checker);
      for (const at of order) assert.deepEqual(select(overlay, corpus.imports[at], traversal), oracle[at], `${label}: ${corpus.imports[at].join(" ")}`);
      assert.ok(traversal.follows[0].size > 0 && traversal.visits.some((visits) => visits.size > 0), label);
      for (const kind of kinds) replayed.add(kind);
    }
    // Later selections replayed steps of every kind, so each kind was compared.
    assert.deepEqual([...replayed].sort(), STEP_KINDS, label);
    // A traversal of another checker is not used.
    const other = createPackageTraversal(fresh().program.getTypeChecker());
    assert.deepEqual(select(overlay, corpus.imports[0], other), oracle[0], label);
    assert.equal(other.follows[0].size, 0, label);
  }
});

/** @tests Cli
 * @covers package-types */
test("each selection, after any other one on a shared walk, gets what a walk of its own on a fresh program gets", (t) => {
  for (const [name, compiler] of COMPILERS) for (const [corpusName, corpus] of CORPORA) {
    const label = `${name} ${corpusName}`;
    const { overlay, fresh, select } = project(t, compiler, corpus);
    // The oracle never shares a program or checker with the shared walks, nor with another selection.
    const oracle = corpus.imports.map((selection) => select(fresh(), selection));
    // Every ordered pair: the first selection fills a new traversal, the second replays from it. A list is stored
    // once its expansion is complete and never changes after, so a copy of the maps is the traversal the first
    // selection left, and each second selection gets one of its own.
    const checker = overlay.program.getTypeChecker();
    for (const first of corpus.imports.keys()) {
      const after = createPackageTraversal(checker);
      select(overlay, corpus.imports[first], after);
      for (const second of corpus.imports.keys()) {
        const traversal: PackageTraversal = {
          checker,
          follows: [new Map(after.follows[0]), new Map(after.follows[1])],
          visits: [new Map(after.visits[0]), new Map(after.visits[1]), new Map(after.visits[2]), new Map(after.visits[3])],
          targets: new Map(after.targets),
          libraries: new Map(after.libraries),
        };
        assert.deepEqual(select(overlay, corpus.imports[second], traversal), oracle[second], `${label}: ${corpus.imports[first].join(" ")} then ${corpus.imports[second].join(" ")}`);
      }
    }
    // The whole sequence on a program of its own, whose checker answers each query of the shared walk first.
    const own = fresh();
    const traversal = createPackageTraversal(own.program.getTypeChecker());
    for (const [at, selection] of corpus.imports.entries()) assert.deepEqual(select(own, selection, traversal), oracle[at], `${label}: ${selection.join(" ")}`);
  }
});

/** @tests Cli
 * @covers package-types */
test("a straight chain of 150 declarations across two files is selected the same with and without a shared walk", (t) => {
  const LINKS = 150;
  const link = (i: number) => i + 1 < LINKS ? `export interface L${i} { next: L${i + 1} }` : `export interface L${i} { end: true }`;
  const file = (parity: number) => lines(
    `import type { ${Array.from({ length: LINKS }, (_, i) => i).filter((i) => i % 2 !== parity).map((i) => `L${i}`).join(", ")} } from "./${parity ? "even" : "odd"}.js";`,
    ...Array.from({ length: LINKS }, (_, i) => i).filter((i) => i % 2 === parity).map(link),
  );
  const corpus: Corpus = {
    files: {
      "node_modules/chain/package.json": manifest("chain"),
      "node_modules/chain/index.d.ts": lines('export * from "./even.js";', 'export * from "./odd.js";'),
      "node_modules/chain/even.d.ts": file(0),
      "node_modules/chain/odd.d.ts": file(1),
    },
    imports: [["chain", ["L0"]], ["chain", [`L${LINKS / 2}`]], ["chain", [`L${LINKS - 1}`, "L1"]]],
    entry: 'import type {} from "chain";\n',
  };
  for (const [name, compiler] of COMPILERS) {
    const { overlay, fresh, select } = project(t, compiler, corpus);
    const oracle = corpus.imports.map((selection) => select(fresh(), selection));
    const interfaces = oracle[0].declarations.flatMap(([, nodes]) => nodes as [number, number, number][]).filter(([kind]) => kind === compiler.SyntaxKind.InterfaceDeclaration);
    assert.equal(interfaces.length, LINKS, name);
    for (const order of [[...corpus.imports.keys()], [...corpus.imports.keys()].reverse()]) {
      const traversal = createPackageTraversal(overlay.program.getTypeChecker());
      for (const at of order) assert.deepEqual(select(overlay, corpus.imports[at], traversal), oracle[at], `${name}: ${corpus.imports[at].join(" ")}`);
    }
  }
});

/** @tests Cli
 * @covers package-types */
test("a resolver that shares the walk resolves every import to the same files, digests, routes and rejections as one that does not", (t) => {
  for (const [name, compiler] of COMPILERS) for (const skipLibCheck of [false, true]) {
    const { root, options, from, overlay, fresh, mode } = project(t, compiler, CORPORA[0][1], skipLibCheck);
    const resolver = (on: Overlay, shared: boolean) => {
      packageTraversalSharing.enabled = shared;
      try {
        return createPackageTypesResolver(compiler, root, on, on.program, options, VOCABULARY);
      } finally {
        packageTraversalSharing.enabled = true;
      }
    };
    // The oracle resolves on a program the shared resolvers never touch.
    const oracle = resolver(fresh(), false);
    const expected = IMPORTS.map(([specifier, names]) => JSON.stringify(oracle.select(specifier, from, mode, names)));
    const outcomes = expected.map((result) => (JSON.parse(result) as { problem?: string }).problem ?? "ok").join("\n");
    assert.match(outcomes, /more than 1000 declaration files/, name);
    assert.match(outcomes, /not inside an installed package/, name);
    if (!skipLibCheck) assert.match(outcomes, /MissingName/, name);
    assert.ok(expected.filter((result) => result.includes('"files"')).length >= 10, `${name}: ${outcomes}`);
    for (const order of [IMPORTS.keys(), [...IMPORTS.keys()].reverse()]) {
      const shared = resolver(overlay, true);
      for (const at of order) assert.equal(JSON.stringify(shared.select(IMPORTS[at][0], from, mode, IMPORTS[at][1])), expected[at], `${name} skipLibCheck=${skipLibCheck}: ${IMPORTS[at].join(" ")}`);
    }
  }
});

/** Designs that import overlapping names from the packages, some locked so that their package digests are written. */
const DESIGNS: Record<string, string> = {
  one: mdx('import type { A } from "kit";', contract("One", "a: A;", "@final")),
  two: mdx('import type { B, C } from "kit";', contract("Two", "b: B; c: C;")),
  three: mdx('import type { C } from "kit";\nimport type { Right } from "right";', contract("Three", "c: C; right: Right;", "@final")),
  four: mdx('import type { Left, LeftOnly } from "left";\nimport type { X, Z } from "base";', contract("Four", "left: Left; only: LeftOnly; x: X; z: Z;", "@final")),
  five: mdx('import type { E, F } from "kit";', contract("Five", "e: E; f: F;")),
  six: mdx('import type { Shape, Plain } from "../vocab.ts";', contract("Six", "shape: Shape; plain: Plain;", "@final")),
  seven: mdx('import type * as Base from "base";', contract("Seven", "pair: Base.Pair;")),
  eight: mdx('import type { D } from "kit";', contract("Eight", "d: D;")),
  nine: mdx('import type { Bad } from "bad";', contract("Nine", "bad: Bad;")),
  ten: mdx('import type { Huge } from "huge";', contract("Ten", "huge: Huge;")),
  eleven: mdx('import type { Small } from "huge";\nimport type { A, C } from "kit";', contract("Eleven", "small: Small; a: A; c: C;", "@final")),
};

/** @tests Cli
 * @covers package-types */
test("the design phase of a project with overlapping package imports indexes and reports the same with and without a shared walk", (t) => {
  /** The designs whose imports are accepted: with no error the phase goes on to write their package lock digests. */
  const ACCEPTED = Object.fromEntries(Object.entries(DESIGNS).filter(([module]) => !["eight", "nine", "ten"].includes(module)));
  for (const [name] of COMPILERS) for (const designs of [DESIGNS, ACCEPTED]) {
    const root = designProject(t, designs, PACKAGES);
    fs.symlinkSync(path.resolve(import.meta.dirname, "../node_modules", name), path.join(root, "node_modules/typescript"), "dir");
    const phase = (shared: boolean) => {
      packageTraversalSharing.enabled = shared;
      try {
        const result = checkDesignPhase({ root, tsconfig: defaultConfig.tsconfig, designImportableTypes: VOCABULARY, designs: discoverDesigns(root, defaultConfig) });
        return JSON.stringify({ diagnostics: result.diagnostics, packages: result.index?.packages, locked: result.index?.locked });
      } finally {
        packageTraversalSharing.enabled = true;
      }
    };
    const expected = phase(false);
    assert.equal(phase(true), expected, name);
    const parsed = JSON.parse(expected) as { diagnostics: { code: string; message: string }[]; packages: { files: unknown[] }[]; locked: { members: Record<string, string> }[] };
    // The comparison covers accepted imports with their files (project vocabulary among them), locked package digests
    // and each kind of rejection.
    assert.ok(parsed.packages.filter((entry) => entry.files.length > 0).length >= 9, name);
    assert.ok(parsed.packages.some((entry) => JSON.stringify(entry.files).includes("src/schema.ts")), name);
    const rejections = parsed.diagnostics.filter((diagnostic) => diagnostic.code === "E_DESIGN_IMPORT").map((diagnostic) => diagnostic.message).join("\n");
    if (designs === ACCEPTED) {
      assert.equal(rejections, "", name);
      assert.ok(parsed.locked.filter((locked) => Object.keys(locked.members).some((member) => member.startsWith(":package "))).length >= 4, name);
    } else for (const reason of [/more than 1000 declaration files/, /not inside an installed package/, /MissingName/]) assert.match(rejections, reason, name);
  }
});

/** @tests Cli
 * @covers package-types */
test("a design phase with overlapping package imports expands each symbol once per provenance mode", (t) => {
  const root = designProject(t, Object.fromEntries(Object.entries(DESIGNS).filter(([module]) => !["nine", "ten"].includes(module))), {
    ...Object.fromEntries(Object.entries(PACKAGES).filter(([file]) => !file.startsWith("node_modules/huge/h"))),
    "node_modules/huge/index.d.ts": "export interface Small { n: number }\n",
    ".cage/config.json": JSON.stringify({ version: 1, review: "off", coverage: "off", designImportableTypes: VOCABULARY }),
  });
  const profile = path.join(scratchDirectory(t, "profile"), "design.json");
  const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../src/cli.ts"), "check", "--phase", "design", "--format", "json", "--root", root], {
    env: { ...process.env, CAGE_PROFILE: profile },
    encoding: "utf8",
  });
  assert.equal(result.stderr, "");
  type Counter = { calls: number; distinct: number; repeats: number; value?: number };
  const counters = (JSON.parse(fs.readFileSync(profile, "utf8")) as { counters: Record<string, Counter> }).counters;
  // Several different selections ran on one checker, and later ones replayed what earlier ones expanded.
  assert.ok(counters["package-types.selection-request"].distinct >= 8, JSON.stringify(counters["package-types.selection-request"]));
  assert.ok((counters["package-deps.replayed-steps"]?.value ?? 0) > 0);
  const follows = counters["package-deps.follow-symbol"];
  assert.ok(follows.calls > 0);
  assert.equal(follows.repeats, 0);
  assert.equal(follows.calls, follows.distinct);
  assert.equal(counters["package-deps.select-declaration"].calls > 0, true);
});
