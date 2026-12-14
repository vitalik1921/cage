import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import ts from "typescript";
import ts5 from "typescript-5";
import { createPackageTraversal, packageTraversalSharing, selectPackageDependencies, type PackageSelection } from "../src/package-dependencies.ts";
import { createPackageTypesResolver } from "../src/package-types.ts";
import { createOverlayProgram } from "../src/typescript.ts";
import { defaultConfig } from "../src/config.ts";
import { checkDesignPhase } from "../src/design-phase.ts";
import { discoverDesigns } from "../src/discovery.ts";
import { contract, designProject, mdx, scratchDirectory } from "./helpers.ts";

// Selections of one checker share their walk (`createPackageTraversal`). Each test here compares every selection with
// a walk of its own on the same program: the walk without sharing is the oracle, whole results are compared.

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

function program(t: TestContext, compiler: typeof ts, skipLibCheck: boolean) {
  const root = designProject(t, {}, PACKAGES);
  const options = { module: compiler.ModuleKind.NodeNext, moduleResolution: compiler.ModuleResolutionKind.NodeNext, types: [], skipLibCheck, strict: true };
  const from = path.join(root, "src/entry.mts");
  const overlay = createOverlayProgram(compiler, options, new Map([[from, ENTRY]]));
  return { root, options, from, overlay, mode: compiler.ModuleKind.ESNext as ts.ResolutionMode };
}

/** @tests Cli
 * @covers package-types */
test("every selection that shares the walk with others gets the declarations, files, order, routes and unresolved names of a walk of its own", (t) => {
  for (const [name, compiler] of COMPILERS) {
    const { root, from, overlay, mode } = program(t, compiler, false);
    const checker = overlay.program.getTypeChecker();
    const isProjectFile = (fileName: string) => fileName.startsWith(`${root}${path.sep}`) && !fileName.includes(`${path.sep}node_modules${path.sep}`);
    const select = (specifier: string, names: readonly string[], traversal?: ReturnType<typeof createPackageTraversal>) => {
      const entry = overlay.program.getSourceFile(overlay.resolveModuleFull(specifier, from, mode)!.resolvedFileName)!;
      return described(root, selectPackageDependencies(
        compiler, checker, overlay.program, entry, names,
        (module, fromFile, usage) => overlay.resolveModuleFull(module, fromFile, usage)?.resolvedFileName,
        (types, fromFile, usage) => overlay.resolveTypeReference(types, fromFile, usage)?.resolvedFileName,
        specifier.startsWith("."), isProjectFile, traversal,
      ));
    };
    const oracle = IMPORTS.map(([specifier, names]) => select(specifier, names));
    // The cases are reached: a global contribution, a value initializer, an unresolved name, the chain past the bound.
    const all = JSON.stringify(oracle);
    for (const reached of ["src/globals.ts", "src/seed.ts", "src/schema.ts", "MissingName", "h1000.d.ts", "node_modules/augment/index.d.ts", "node_modules/kit-globals/index.d.ts", "nowhere-pkg", "gone-pkg", "resolves to nothing", "Ghost names nothing"]) assert.ok(all.includes(reached), `${name}: ${reached}`);
    for (const order of [IMPORTS.keys(), [...IMPORTS.keys()].reverse(), [...IMPORTS.keys(), ...IMPORTS.keys()]]) {
      const traversal = createPackageTraversal(checker);
      for (const at of order) assert.deepEqual(select(IMPORTS[at][0], IMPORTS[at][1], traversal), oracle[at], `${name}: ${IMPORTS[at].join(" ")}`);
      assert.ok(traversal.follows[0].size > 0 && traversal.visits.some((visits) => visits.size > 0), name);
    }
    // A traversal of another checker is not used.
    const other = createPackageTraversal(createOverlayProgram(compiler, overlay.program.getCompilerOptions(), new Map([[from, ENTRY]])).program.getTypeChecker());
    assert.deepEqual(select("kit", ["A"], other), oracle[0]);
    assert.equal(other.follows[0].size, 0);
  }
});

/** @tests Cli
 * @covers package-types */
test("a resolver that shares the walk resolves every import to the same files, digests, routes and rejections as one that does not", (t) => {
  for (const [name, compiler] of COMPILERS) for (const skipLibCheck of [false, true]) {
    const { root, options, from, overlay, mode } = program(t, compiler, skipLibCheck);
    const resolver = (shared: boolean) => {
      packageTraversalSharing.enabled = shared;
      try {
        return createPackageTypesResolver(compiler, root, overlay, overlay.program, options, VOCABULARY);
      } finally {
        packageTraversalSharing.enabled = true;
      }
    };
    const oracle = resolver(false);
    const expected = IMPORTS.map(([specifier, names]) => JSON.stringify(oracle.select(specifier, from, mode, names)));
    const outcomes = expected.map((result) => (JSON.parse(result) as { problem?: string }).problem ?? "ok").join("\n");
    assert.match(outcomes, /more than 1000 declaration files/, name);
    assert.match(outcomes, /not inside an installed package/, name);
    if (!skipLibCheck) assert.match(outcomes, /MissingName/, name);
    assert.ok(expected.filter((result) => result.includes('"files"')).length >= 10, `${name}: ${outcomes}`);
    for (const order of [IMPORTS.keys(), [...IMPORTS.keys()].reverse()]) {
      const shared = resolver(true);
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
