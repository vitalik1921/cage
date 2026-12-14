import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { compareIndexes, type BaseFact, type BaseReport } from "../src/base-comparison.ts";
import { buildGuaranteeIndex, type GuaranteeIndex } from "../src/guarantee-index.ts";
import { loadTypeScript } from "../src/typescript.ts";
import { memorySource } from "./memory-source.ts";

const { ts } = loadTypeScript(path.join(import.meta.dirname, ".."));

/** A deterministic generator: mulberry32. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (below: number) => Math.floor(next() * below);
  return { chance: (p: number) => next() < p, int, pick: <T>(items: readonly T[]): T => items[int(items.length)], next };
}
type Random = ReturnType<typeof random>;

/** The generator's own model of a project: what it means is computed below, from this model alone. */
/** `own` are `@invariant`s of the declaration, `rules` Gherkin rules carried by it in its module's rules document. */
interface Contract { name: string; doc: number; family: boolean; own: string[]; rules: string[]; parents: string[] }
interface Test { id: number; file: number; contracts: string[]; covers: string[] }
/** With `shared`, the third document is in the second one's module: names resolve between them without an import. */
interface Model { docs: number; shared: boolean; contracts: Contract[]; tests: Test[] }
/**
 * A file that cannot be read on one side: a design document (its TypeScript broken, or replaced by text naming
 * nothing), a module's rules document (its MDX broken; `index` is the module), a test file, or a notes document of
 * a module that exists on that side only and names `names` in its prose.
 */
interface Break { side: "base" | "branch"; kind: "document" | "names-free" | "rules" | "tests" | "notes"; index: number; names: string[] }

const IDS = ["i0", "i1", "i2", "i3", "i4", "i5"];
const clone = (model: Model): Model => structuredClone(model);
const moduleOf = (model: Model, doc: number) => (model.shared && doc === 2 ? 1 : doc);
const docFile = (model: Model, doc: number) => `src/m${moduleOf(model, doc)}/d${doc}.cage.mdx`;
const rulesFile = (module: number) => `src/m${module}/rules.cage.mdx`;
const testFileOf = (file: number) => `src/m${file}/t.test.ts`;
const notesFile = (module: number) => `src/m${module}/notes.cage.mdx`;

function generate(rng: Random): Model {
  const count = 3 + rng.int(4);
  const docs = 2 + rng.int(2);
  const contracts: Contract[] = [];
  for (let at = 0; at < count; at++) {
    const parents = new Set<string>();
    if (at > 0 && rng.chance(0.65)) parents.add(`C${rng.int(at)}`);
    if (at > 1 && rng.chance(0.3)) parents.add(`C${rng.int(at)}`);
    const own = IDS.filter(() => rng.chance(0.3));
    const rules = IDS.filter((id) => !own.includes(id) && rng.chance(0.1));
    contracts.push({ name: `C${at}`, doc: rng.int(docs), family: rng.chance(0.2), own, rules, parents: [...parents] });
  }
  const tests: Test[] = [];
  for (let id = 0, n = 2 + rng.int(5); id < n; id++) tests.push(randomTest(rng, id, contracts, docs));
  return { docs, shared: docs === 3 && rng.chance(0.5), contracts, tests };
}

function randomTest(rng: Random, id: number, contracts: readonly Contract[], docs: number): Test {
  const named = new Set([rng.pick(contracts).name]);
  if (rng.chance(0.2)) named.add(rng.pick(contracts).name);
  const promised = [...named].flatMap((name) => promisesOf(contracts.map((contract) => ({ ...contract, own: [...contract.own, ...contract.rules] })), new Set(), name).map(([own]) => own));
  const covers = new Set([rng.chance(0.8) && promised.length > 0 ? rng.pick(promised) : rng.pick(IDS)]);
  if (rng.chance(0.3)) covers.add(rng.pick(IDS));
  return { id, file: rng.int(docs), contracts: [...named], covers: [...covers] };
}

/** One edit of the branch, described for a failure message. */
function edit(rng: Random, model: Model): string {
  const contracts = model.contracts;
  const some = () => rng.pick(contracts);
  const byName = (name: string) => contracts.find((contract) => contract.name === name);
  switch (rng.int(12)) {
    case 0: {
      const contract = some();
      if (contract.own.length + contract.rules.length === 0) return "nothing";
      const id = rng.pick([...contract.own, ...contract.rules]);
      contract.own = contract.own.filter((own) => own !== id);
      contract.rules = contract.rules.filter((rule) => rule !== id);
      return `delete ${contract.name}.${id}`;
    }
    case 1: {
      const contract = some();
      const id = rng.pick(IDS);
      if (contract.own.includes(id)) return "nothing";
      contract.own.push(id);
      return `add ${contract.name}.${id}`;
    }
    case 2: {
      const contract = some();
      if (contract.own.length === 0 || contract.parents.length === 0) return "nothing";
      const id = rng.pick(contract.own);
      const parent = byName(rng.pick(contract.parents))!;
      contract.own = contract.own.filter((own) => own !== id);
      if (!parent.own.includes(id)) parent.own.push(id);
      return `move ${contract.name}.${id} up to ${parent.name}`;
    }
    case 3: {
      const contract = some();
      const children = contracts.filter((child) => child.parents.includes(contract.name));
      if (contract.own.length === 0 || children.length === 0) return "nothing";
      const id = rng.pick(contract.own);
      const child = rng.pick(children);
      contract.own = contract.own.filter((own) => own !== id);
      if (!child.own.includes(id)) child.own.push(id);
      return `move ${contract.name}.${id} down to ${child.name}`;
    }
    case 4: {
      const contract = some();
      if (contract.parents.length === 0) return "nothing";
      const parent = rng.pick(contract.parents);
      contract.parents = contract.parents.filter((name) => name !== parent);
      return `${contract.name} drops extends ${parent}`;
    }
    case 5: {
      const at = rng.int(contracts.length);
      if (at === 0) return "nothing";
      const parent = contracts[rng.int(at)].name;
      if (contracts[at].parents.includes(parent)) return "nothing";
      contracts[at].parents.push(parent);
      return `${contracts[at].name} extends ${parent} too`;
    }
    case 6: {
      const contract = some();
      contract.family = !contract.family;
      return `${contract.name} ${contract.family ? "becomes a family" : "is a contract again"}`;
    }
    case 7: {
      const contract = some();
      model.contracts = contracts.filter((other) => other !== contract);
      for (const other of model.contracts) other.parents = other.parents.filter((name) => name !== contract.name);
      return `delete ${contract.name}`;
    }
    case 8: {
      if (model.tests.length === 0) return "nothing";
      const gone = rng.pick(model.tests);
      model.tests = model.tests.filter((other) => other !== gone);
      return `delete test t${gone.id}`;
    }
    case 9: {
      if (model.tests.length === 0) return "nothing";
      const relinked = rng.pick(model.tests);
      relinked.covers = [rng.pick(IDS)];
      return `t${relinked.id} covers ${relinked.covers[0]}`;
    }
    case 10: {
      if (model.tests.length === 0) return "nothing";
      const relinked = rng.pick(model.tests);
      relinked.contracts = [some().name];
      return `t${relinked.id} tests ${relinked.contracts[0]}`;
    }
    default: {
      // The middle of a chain drops its extension: what came through it is lost below it as well.
      const middles = contracts.filter((contract) => contract.parents.length > 0 && contracts.some((child) => child.parents.includes(contract.name)));
      if (middles.length === 0) return "nothing";
      const middle = rng.pick(middles);
      const parent = rng.pick(middle.parents);
      middle.parents = middle.parents.filter((name) => name !== parent);
      return `${middle.name} drops extends ${parent}`;
    }
  }
}

/** The project's files, with a file of one side made unreadable. */
function render(model: Model, broken: Break | null): Record<string, string> {
  const files: Record<string, string> = {};
  for (let doc = 0; doc < model.docs; doc++) {
    const mine = model.contracts.filter((contract) => contract.doc === doc);
    const module = moduleOf(model, doc);
    const imports = [...new Set(mine.flatMap((contract) => contract.parents.map((name) => model.contracts.find((other) => other.name === name)!).filter((parent) => moduleOf(model, parent.doc) !== module)))]
      .map((parent) => `import type { ${parent.name} } from "../m${moduleOf(model, parent.doc)}/d${parent.doc}.cage.mdx";`);
    const declarations = mine.map((contract) => [
      "/**", ` * @${contract.family ? "family" : "contract"}`, ` * @description ${contract.name}.`, ...contract.own.map((id) => ` * @invariant ${id} ${id} holds for ${contract.name}.`), " */",
      `export interface ${contract.name}${contract.parents.length > 0 ? ` extends ${contract.parents.join(", ")}` : ""} {`, "  run(): void;", "}",
    ].join("\n"));
    const block = mine.length > 0 ? ["```ts design", ...(broken?.kind === "document" && broken.index === doc ? ["export interface {{{ broken"] : []), ...imports, ...declarations, "```", ""] : [];
    files[docFile(model, doc)] = broken?.kind === "names-free" && broken.index === doc ? "# Gone\n\n<div>\n" : [`# Module m${doc}`, "", "What the module is for.", "", ...block].join("\n");
  }
  for (const module of new Set(model.contracts.map((contract) => moduleOf(model, contract.doc)))) {
    const carried = model.contracts.filter((contract) => moduleOf(model, contract.doc) === module && contract.rules.length > 0);
    if (carried.length === 0) continue;
    files[rulesFile(module)] = [`# Rules of m${module}`, "", ...(broken?.kind === "rules" && broken.index === module ? ["<div>", ""] : []), "What the rules say.", "", "```gherkin design", `Feature: Rules of m${module}`,
      ...carried.flatMap((contract) => contract.rules.flatMap((id) => ["", `  @${contract.name}`, `  Rule: ${id} — ${id} is a rule of ${contract.name}.`])), "```", ""].join("\n");
  }
  if (broken?.kind === "notes") files[notesFile(broken.index)] = ["# Notes", "", `About ${broken.names.join(", ")}.`, "", "<div>", ""].join("\n");
  for (let file = 0; file < model.docs; file++) {
    const mine = model.tests.filter((one) => one.file === file);
    if (mine.length === 0) continue;
    files[testFileOf(file)] = ['import { describe, it } from "node:test";', ...mine.flatMap((one) => [
      `/** @tests ${one.contracts.join(" ")} */`, `describe("s${one.id}", () => {`, `  /** @covers ${one.covers.join(" ")} */`, `  it("t${one.id}", () => { void ${one.id}; });`, "});",
    ]), ...(broken?.kind === "tests" && broken.index === file ? ["const broken = ((( ;"] : []), ""].join("\n");
  }
  return files;
}

/**
 * The oracle: what `check` counts as guarantees and links, computed directly from the model as one side reads it. A
 * contract whose document cannot be read is unknown; a base its clause names that is unknown resolves to nothing: the
 * contract then inherits nothing, and an unknown base of a contract above it is skipped. Promises are own first, then
 * the contracts above, breadth first in the order the clauses name them, the first of an id counting.
 */
function promisesOf(contracts: readonly Contract[], unknown: ReadonlySet<string>, name: string): [string, string][] {
  return resolveSide({ docs: 0, shared: false, contracts: contracts.map((contract) => ({ ...contract, rules: [] })), tests: [] }, null, new Set(unknown)).promises(name);
}

/** One side as read: its contracts, their ancestors and promises, its guarantee pairs and links. */
function resolveSide(model: Model, broken: Break | null, unknownGiven?: Set<string>) {
  const unknown = unknownGiven ?? new Set(model.contracts.filter((contract) => (broken?.kind === "document" || broken?.kind === "names-free") && broken.index === contract.doc).map((contract) => contract.name));
  // A rule binds to its carrier when its document is read; an id the declaration has already is not a second promise.
  const rulesRead = (contract: Contract) => !(broken?.kind === "rules" && broken.index === moduleOf(model, contract.doc));
  const known = new Map(model.contracts.filter((contract) => !unknown.has(contract.name)).map((contract) => [contract.name, { ...contract, own: [...new Set([...contract.own, ...(rulesRead(contract) ? contract.rules : [])])] }]));
  const parents = (name: string) => known.get(name)!.parents.filter((parent) => known.has(parent));
  const ownClauseResolves = (name: string) => known.get(name)!.parents.every((parent) => known.has(parent));
  const ancestors = (name: string): string[] => {
    if (!ownClauseResolves(name)) return [];
    const found: string[] = [];
    const seen = new Set([name]);
    for (const queue = [name]; queue.length > 0;) for (const parent of parents(queue.shift()!)) if (!seen.has(parent)) { seen.add(parent); found.push(parent); queue.push(parent); }
    return found;
  };
  const unresolvedNames = (name: string) => {
    const own = known.get(name)!.parents.filter((parent) => !known.has(parent));
    if (own.length > 0) return own;
    return ancestors(name).flatMap((ancestor) => known.get(ancestor)!.parents.filter((parent) => !known.has(parent)));
  };
  const promises = (name: string): [string, string][] => {
    if (!known.has(name)) return [];
    const found: [string, string][] = [];
    for (const from of [name, ...ancestors(name)]) for (const id of known.get(from)!.own) if (!found.some(([have]) => have === id)) found.push([id, from]);
    return found;
  };
  const source = (name: string, id: string) => promises(name).find(([have]) => have === id)?.[1];
  const pairs = new Map<string, { contract: string; id: string; source: string }>();
  for (const contract of known.values()) if (!contract.family) for (const [id, from] of promises(contract.name)) pairs.set(`${contract.name}.${id}`, { contract: contract.name, id, source: from });
  const tests = new Map(model.tests.filter((one) => !(broken?.kind === "tests" && broken.index === one.file)).map((one) => [one.id, one]));
  const links = new Set<string>();
  for (const one of tests.values()) {
    if (one.contracts.some((name) => !known.has(name) || known.get(name)!.family)) continue;
    for (const id of new Set(one.covers)) {
      const owners = one.contracts.filter((name) => promises(name).some(([have]) => have === id));
      if (owners.length === 1) links.add(`t${one.id} ${owners[0]}.${id}`);
    }
  }
  const fileOf = (name: string) => docFile(model, known.get(name)!.doc);
  const moduleDir = (name: string) => `src/m${moduleOf(model, known.get(name)!.doc)}`;
  /** The document that declares an id of a contract: its rules document when it is a rule there, else its own. */
  const declaredIn = (name: string, id: string) => (model.contracts.find((contract) => contract.name === name)!.own.includes(id) ? fileOf(name) : rulesFile(moduleOf(model, known.get(name)!.doc)));
  return { known, unknown, parents, ancestors, unresolvedNames, promises, source, pairs, tests, links, fileOf, moduleDir, declaredIn };
}
type SideView = ReturnType<typeof resolveSide>;

/** The unread file of a case as the documented rule sees it: where it is, what it could hold, the words of its bytes. */
interface Unread { side: "base" | "branch"; path: string; holds: "document" | "tests"; words: Set<string> }
const wordsIn = (text: string) => new Set(text.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []);

/**
 * Which unread files a lost pair or link depends on, by the documented rule alone: on each side, the documents of its
 * contract and of the contracts above it, a document of their modules whose bytes name them, the document that
 * declares it, and for a name a side cannot resolve every unread document whose bytes name it; for a link also the
 * test files and the contracts its `@tests` names, and, for a test not found in the working tree, an unread test file
 * there that names one of them.
 */
function dependence(unread: Unread | null, sides: { base: SideView; branch: SideView }, branchModel: Model, baseModel: Model) {
  const touch = (path: string) => unread !== null && unread.path === path;
  const onSide = (side: "base" | "branch", holds: "document" | "tests") => unread !== null && unread.side === side && unread.holds === holds;
  const contractOn = (side: "base" | "branch", name: string): boolean => {
    const view = sides[side];
    if (!view.known.has(name)) return onSide(side, "document") && unread!.words.has(name);
    for (const reached of [name, ...view.ancestors(name)]) {
      if (touch(view.fileOf(reached))) return true;
      if (onSide(side, "document") && unread!.path.startsWith(`${view.moduleDir(reached)}/`) && !unread!.path.slice(view.moduleDir(reached).length + 1).includes("/") && unread!.words.has(reached)) return true;
    }
    return view.unresolvedNames(name).some((missing) => onSide(side, "document") && unread!.words.has(missing));
  };
  const pair = (contract: string, id: string) => contractOn("base", contract) || contractOn("branch", contract) || touch(sides.base.declaredIn(sides.base.pairs.get(`${contract}.${id}`)!.source, id));
  const link = (testId: number, contract: string, id: string, pairLost: boolean) => {
    const test = sides.base.tests.get(testId)!;
    if (touch(testFileOf(test.file)) || test.contracts.some((name) => contractOn("base", name))) return true;
    if (pairLost) return pair(contract, id);
    const now = sides.branch.tests.get(testId);
    if (now) return touch(testFileOf(now.file)) || test.contracts.some((name) => contractOn("branch", name)) || now.contracts.some((name) => contractOn("branch", name));
    return onSide("branch", "tests") && test.contracts.some((name) => unread!.words.has(name));
  };
  void branchModel; void baseModel;
  return { pair, link };
}

/** The group the model puts a stated lost pair in: the kind and contract of its fact, by the documented order. */
function groupOf(sides: { base: SideView; branch: SideView }, contract: string, id: string) {
  const { base, branch } = sides;
  const declarer = base.pairs.get(`${contract}.${id}`)!.source;
  if (!branch.known.has(declarer) || !branch.known.get(declarer)!.own.includes(id)) return { key: `guarantee ${declarer} ${id}`, kind: "guarantee", contract: declarer, through: [] as string[] };
  if (!branch.known.has(contract)) return { key: `gone ${contract} ${declarer}`, kind: "extends-gone", contract, through: [] };
  if (branch.known.get(contract)!.family) {
    const through = [...branch.pairs.values()].filter((other) => other.id === id && other.source === declarer && branch.ancestors(other.contract).includes(contract)).map((other) => other.contract).sort();
    return { key: `family ${contract} ${through.join(",")}`, kind: "family", contract, through };
  }
  for (const candidate of [contract, ...base.ancestors(contract)]) {
    if (candidate === declarer || base.source(candidate, id) !== declarer || !branch.known.has(candidate)) continue;
    const kept = new Set(branch.parents(candidate));
    if (base.parents(candidate).some((parent) => !kept.has(parent) && (parent === declarer || base.source(parent, id) === declarer))) return { key: `extends ${candidate}`, kind: "extends", contract: candidate, through: [] };
  }
  return { key: `inherits ${contract} ${declarer}`, kind: "inherits", contract, through: [] };
}

const REMOVALS = new Set<BaseFact["kind"]>(["guarantee", "extends", "inherits", "family"]);
const minus = <T>(a: ReadonlySet<T>, b: ReadonlySet<T>) => new Set([...a].filter((item) => !b.has(item)));
const same = (a: Iterable<string>, b: Iterable<string>) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const index = (files: Record<string, string>, reuse?: GuaranteeIndex) => {
  const built = buildGuaranteeIndex(ts, memorySource(files), reuse ? { reuse } : {});
  assert.ok(!("problem" in built), JSON.stringify(built));
  return built;
};

/** One case: a base, an edit script for the branch, at most one unreadable file; returns what failed, or null. */
export function runCase(seed: number): { description: string; failure: string | null; lost?: { pairs: number; links: number; stated: number; withheld: number } } {
  const rng = random(seed);
  const base = generate(rng);
  const branch = clone(base);
  const edits = Array.from({ length: 1 + rng.int(3) }, () => edit(rng, branch));
  const roll = rng.next();
  const kinds: Break["kind"][] = ["document", "document", "names-free", "rules", "tests", "tests", "notes", "notes"];
  const side = roll < 0.85 ? "branch" as const : "base" as const;
  let kind = rng.pick(kinds);
  // A base document replaced by text naming nothing would make its contracts new on the branch: no rename is generated.
  if (side === "base" && kind === "names-free") kind = "document";
  const names = base.contracts.map((contract) => contract.name).filter(() => rng.chance(0.5));
  const broken: Break | null = roll < 0.5 ? null : { side, kind, index: rng.int(base.docs), names };
  // A file that is not there cannot be unreadable: no break then.
  const there = (model: Model, broken: Break) => broken.kind === "tests" ? model.tests.some((one) => one.file === broken.index)
    : broken.kind === "rules" ? model.contracts.some((contract) => moduleOf(model, contract.doc) === broken.index && contract.rules.length > 0)
    : broken.kind === "notes" ? true
    : model.contracts.some((contract) => contract.doc === broken.index);
  const effective = broken && there(broken.side === "base" ? base : branch, broken) ? broken : null;
  const describe = () => [
    `seed ${seed}`,
    ...base.contracts.map((contract) => `  ${contract.family ? "family" : "contract"} ${contract.name} in d${contract.doc} own [${contract.own.join(" ")}] rules [${contract.rules.join(" ")}] extends [${contract.parents.join(" ")}]`),
    ...base.tests.map((one) => `  test t${one.id} in m${one.file} @tests ${one.contracts.join(" ")} @covers ${one.covers.join(" ")}`),
    `  edits: ${edits.join("; ")}`,
    `  broken: ${effective ? `${effective.side} ${effective.kind} ${effective.index}${effective.kind === "notes" ? ` naming ${effective.names.join(" ")}` : ""}` : "none"}${base.shared ? "; d2 is in m1" : ""}`,
  ].join("\n");

  const renderedBranch = render(branch, effective?.side === "branch" ? effective : null);
  const renderedBase = render(base, effective?.side === "base" ? effective : null);
  const branchIndex = index(renderedBranch);
  const baseIndex = index(renderedBase, branchIndex);
  const report = compareIndexes("main", "0".repeat(40), baseIndex, branchIndex);
  const fail = (what: string) => ({ description: describe(), failure: `${what}\n${JSON.stringify({ removed: report.removed, moved: report.moved, notCompared: report.notCompared, counts: report.counts }, null, 1)}` });

  // What the report states: each pair once, each link once.
  const statedPairs = new Set<string>();
  const statedLinks = new Set<string>();
  const facts = [...report.removed, ...report.moved].filter((fact) => REMOVALS.has(fact.kind));
  for (const fact of facts) {
    for (const pair of fact.covers) {
      if (statedPairs.has(pair)) return fail(`pair stated twice: ${pair}`);
      statedPairs.add(pair);
    }
    for (const link of fact.links) {
      if (!link.covers.every((pair) => fact.covers.includes(pair))) return fail(`a test listed for a pair its fact does not state: ${link.test.join(" > ")}`);
      for (const pair of link.covers) {
        const key = `${link.test.at(-1)} ${pair}`;
        if (statedLinks.has(key)) return fail(`link stated twice: ${key}`);
        statedLinks.add(key);
      }
    }
  }
  for (const fact of report.removed.filter((candidate) => candidate.kind === "link")) {
    const key = `${fact.test!.at(-1)} ${fact.covers[0]}`;
    if (statedLinks.has(key)) return fail(`link stated twice: ${key}`);
    statedLinks.add(key);
  }

  // Against the files as they were meant to be: no stated loss may be false whatever an unreadable file holds that
  // still names what it held. (A file replaced by text naming none of it holds none of it: as read is all there is.)
  const meant = { base: resolveSide(base, null), branch: resolveSide(branch, null) };
  if (effective?.kind !== "names-free") {
    for (const pair of statedPairs) if (meant.branch.pairs.has(pair) || !meant.base.pairs.has(pair)) return fail(`stated a loss that did not happen: ${pair}`);
    for (const link of statedLinks) if (meant.branch.links.has(link) || !meant.base.links.has(link)) return fail(`stated a lost link that did not happen: ${link}`);
  }

  // Against the files as read: the lost sets, and which of them the unread file decides.
  const read = { base: resolveSide(base, effective?.side === "base" ? effective : null), branch: resolveSide(branch, effective?.side === "branch" ? effective : null) };
  const lostPairs = minus(new Set(read.base.pairs.keys()), new Set(read.branch.pairs.keys()));
  const lostLinks = minus(read.base.links, read.branch.links);
  const unreadPath = !effective ? null : effective.kind === "tests" ? testFileOf(effective.index) : effective.kind === "rules" ? rulesFile(effective.index) : effective.kind === "notes" ? notesFile(effective.index) : docFile(effective.side === "base" ? base : branch, effective.index);
  const unread: Unread | null = effective && unreadPath ? { side: effective.side, path: unreadPath, holds: effective.kind === "tests" ? "tests" : "document", words: wordsIn((effective.side === "base" ? renderedBase : renderedBranch)[unreadPath]) } : null;
  const depends = dependence(unread, read, branch, base);
  const withheldPairs = new Set([...lostPairs].filter((key) => depends.pair(read.base.pairs.get(key)!.contract, read.base.pairs.get(key)!.id)));
  const withheldLinks = new Set([...lostLinks].filter((key) => {
    const [test, pair] = key.split(" ");
    const [contract, id] = pair.split(".");
    return depends.link(Number(test.slice(1)), contract, id, lostPairs.has(pair));
  }));
  const expectedPairs = minus(lostPairs, withheldPairs);
  const expectedLinks = minus(lostLinks, withheldLinks);
  if (!same(statedPairs, expectedPairs)) return fail(`stated pairs [${[...statedPairs].sort()}], expected [${[...expectedPairs].sort()}] (withheld [${[...withheldPairs].sort()}])`);
  if (!same(statedLinks, expectedLinks)) return fail(`stated links [${[...statedLinks].sort()}], expected [${[...expectedLinks].sort()}] (withheld [${[...withheldLinks].sort()}])`);
  if (report.counts.withheldGuarantees !== withheldPairs.size || report.counts.withheldLinks !== withheldLinks.size) return fail(`withheld ${report.counts.withheldGuarantees}/${report.counts.withheldLinks}, expected ${withheldPairs.size}/${withheldLinks.size}`);
  if (!effective && report.notCompared.length > 0) return fail("nothing is broken, and something is not compared");
  if (effective?.side === "branch") {
    const entry = report.notCompared.find((candidate) => candidate.file === unreadPath);
    if (!entry || entry.withholds.guarantees !== withheldPairs.size || entry.withholds.links !== withheldLinks.size) return fail(`the unread file's own count is not what depends on it`);
  }

  // The grouping the model defines: each fact is one group, with its kind, its contract and the others that lost with it.
  const groups = new Map<string, { kind: string; contract: string; through: string[]; pairs: string[] }>();
  for (const key of expectedPairs) {
    const { contract, id } = read.base.pairs.get(key)!;
    const group = groupOf(read, contract, id);
    groups.set(group.key, { ...group, pairs: [...(groups.get(group.key)?.pairs ?? []), key] });
  }
  if (facts.length !== groups.size) return fail(`${facts.length} removal facts, expected ${groups.size}: ${[...groups.keys()].join("; ")}`);
  for (const fact of facts) {
    const group = [...groups.values()].find((candidate) => same(candidate.pairs, fact.covers));
    const kind = fact.kind === "extends" && fact.gone ? "extends-gone" : fact.kind;
    if (!group || group.kind !== kind || group.contract !== fact.contract) return fail(`fact ${kind} ${fact.contract} [${fact.covers}] is not the model's group ${group ? `${group.kind} ${group.contract}` : "(none)"}`);
    const others = [...new Set(group.pairs.map((pair) => pair.split(".")[0]).filter((name) => name !== group.contract))];
    if ((kind === "guarantee" || kind === "extends") && !same(fact.inheritedBy, others)) return fail(`fact ${kind} ${fact.contract}: inherited by [${fact.inheritedBy}], expected [${others}]`);
    if (kind === "family" && !same(fact.through, group.through)) return fail(`family ${fact.contract}: through [${fact.through}], expected [${group.through}]`);
    // What a contract below still carries is moved, not lost; what none carries is a removal.
    if (kind === "family" && report.moved.includes(fact) !== group.through.length > 0) return fail(`family ${fact.contract} through [${group.through}] is listed as ${report.moved.includes(fact) ? "moved" : "removed"}`);
  }
  // Added is the reverse: what the branch has and the base had not, when everything was read.
  if (!effective) {
    const added = { pairs: minus(new Set(read.branch.pairs.keys()), new Set(read.base.pairs.keys())).size, links: minus(read.branch.links, read.base.links).size };
    if (report.counts.addedGuarantees !== added.pairs || report.counts.addedLinks !== added.links) return fail(`added ${report.counts.addedGuarantees}/${report.counts.addedLinks}, expected ${added.pairs}/${added.links}`);
  }
  return { description: describe(), failure: null, lost: { pairs: lostPairs.size, links: lostLinks.size, stated: statedPairs.size + statedLinks.size, withheld: withheldPairs.size + withheldLinks.size } };
}

/** How many seeds the suite runs; `CAGE_PROPERTY_SEEDS` runs more while developing. */
const SEEDS = Number(process.env.CAGE_PROPERTY_SEEDS ?? 1000);
/** Seeds beyond those that once found a mismatch: a lost pair's link stated though an unread base file decided it. */
const PINNED = [2986, 12754, 12920];

/** @tests Cli
 * @covers base-losses */
test("on random projects and edits, the stated losses and what is withheld are exactly the guarantees and test links lost", () => {
  const failures: string[] = [];
  for (const seed of [...PINNED, ...Array.from({ length: SEEDS }, (_, at) => at + 1)]) {
    if (failures.length >= 3) break;
    const { description, failure } = runCase(seed);
    if (failure) failures.push(`${description}\n  ${failure}`);
  }
  assert.deepEqual(failures, [], failures.join("\n\n"));
});
