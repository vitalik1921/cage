import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { startProfile, writeProfile } from "../src/profile.ts";
import { checkLinking, contract, designProject, mdx, scratchDirectory, writeFile } from "./helpers.ts";

const compilers = ["typescript-5", "typescript"] as const;

/** Members of an inline object type, each of the given type. */
const members = (prefix: string, count: number, type: string) => Array.from({ length: count }, (_, i) => `${prefix}${i}: ${type}`).join("; ");

/**
 * The implementation phase of a project whose designs import the package `lib`, under a profile: the result and the
 * type syntax the exact comparison had the compiler spell (`shape.emit-*`: emissions and their nodes).
 */
function profiled(t: TestContext, compiler: string, library: string, design: string, implementation: string) {
  const root = designProject(t, { m: mdx(design) }, { "src/m/impl.ts": implementation });
  writeFile(root, "node_modules/lib/package.json", JSON.stringify({ name: "lib", version: "1.0.0", types: "./index.d.ts" }));
  writeFile(root, "node_modules/lib/index.d.ts", library);
  fs.symlinkSync(path.resolve("node_modules", compiler), path.join(root, "node_modules/typescript"), "dir");
  const file = path.join(scratchDirectory(t, "profile"), "profile.json");
  startProfile(file);
  let result: ReturnType<typeof checkLinking>;
  try {
    result = checkLinking(root);
  } finally {
    writeProfile([]);
  }
  const counters = (JSON.parse(fs.readFileSync(file, "utf8")) as { counters: Record<string, { calls: number; value?: number }> }).counters;
  const emission = (name: string) => ({ calls: counters[name]?.calls ?? 0, nodes: counters[name]?.value ?? 0 });
  const truncated = emission("shape.emit-truncated"), full = emission("shape.emit-full");
  const label = `${JSON.stringify(result.errors.map(d => d.code + " " + d.message.split("\n")[0]))} emitted ${JSON.stringify({ truncated, full })}`;
  return { result, truncated, full, label };
}

/**
 * A mapped type over `keyof T` whose instances carry no alias (behind `Id`) and whose template is large when spelled:
 * a conditional over `T[K]` with two inline objects of many members, each nesting another object. Instantiated with
 * a method's type parameter it stays generic, and the compiler spells a generic mapped type with its whole template.
 */
const GENERIC = [
  "type Id<T> = T;",
  `export type Wide<T> = Id<{ [K in keyof T]: T[K] extends string ? { ${members("s", 60, `{ ${members("x", 10, "T[K]")} }`)} } : { ${members("n", 60, `{ ${members("y", 10, "T[K]")} }`)} } }>;`,
  "export declare class Box<C> { put(c: C): void; get<U>(u: U): Wide<U>; }",
  "export declare class Crate<C> { put(c: C): void; get<U>(u: U): Wide<U>; }",
  "export declare function make<T>(): T;",
  "",
].join("\n");

/** @tests Cli
 * @covers exact-signatures */
test("generic instances of a library mapped type are compared without spelling their template, on TS5/TS6", (t) => {
  const design = 'import type { Box } from "lib";\n/**\n * @contract\n * @description Store.\n */\nexport interface Store extends Box<{ a: string }> {}';
  const implementation = (type: string) => `import { make, type Box, type Crate } from "lib";\n/** @implements Store */\nexport const store = make<${type}>();\n`;
  // [implementation type, equal]: another class of the same members, or the same class over another argument;
  // either way `get` is compared member by member, and its result, Wide<U>, as two generic instances of `Wide`.
  const cases: Record<string, [string, boolean]> = {
    "same members": ["Crate<{ a: string }>", true],
    "different argument": ["Box<{ a: number }>", false],
  };
  for (const compiler of compilers) for (const [name, [type, equal]] of Object.entries(cases)) {
    const { result, truncated, full, label } = profiled(t, compiler, GENERIC, design, implementation(type));
    assert.equal(result.linking.implementations[0]?.compatible, equal, `${compiler} ${name}: ${label}`);
    // The template binds no argument (it is no indexed access), so whether the instances are generic is never
    // asked and neither is spelled: a generic mapped type is spelled with its whole template, truncated or not.
    assert.equal(truncated.calls + full.calls, 0, `${compiler} ${name}: ${label}`);
  }
});

/** @tests Cli
 * @covers exact-signatures */
test("a resolved mapped instance's readonly members are read from its truncated spelling, spelled in full only when cut, on TS5/TS6", (t) => {
  // Each further member's type is long, so with them a truncated spelling cuts the member list.
  const long = (count: number) => members("m", count, `{ ${members("z", 10, "string")} }`);
  const library = (count: number) => ["type Id<T> = T;", "export type Frozen<T> = Id<{ [K in keyof T]: T[K] }>;", `export interface Source { readonly a: string; b: string; ${long(count)} }`, ""].join("\n");
  const design = `import type { Frozen, Source } from "lib";\n${contract("Store", "get(): Frozen<Source>;")}`;
  for (const compiler of compilers) for (const count of [0, 12]) for (const [written, equal] of [["readonly a: string", true], ["a: string", false]] as const) {
    const implementation = `/** @implements Store */\nexport class Store { get(): { ${written}; b: string; ${long(count)} } { return null as never; } }\n`;
    const { result, truncated, full, label } = profiled(t, compiler, library(count), design, implementation);
    assert.equal(result.linking.implementations[0]?.compatible, equal, `${compiler} ${count} ${written}: ${label}`);
    assert.equal(truncated.calls, 1, `${compiler} ${count} ${written}: ${label}`);
    assert.equal(full.calls, count ? 1 : 0, `${compiler} ${count} ${written}: ${label}`);
  }
});
