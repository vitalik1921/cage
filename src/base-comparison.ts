import path from "node:path";
import { normalizeExampleTitle } from "./gherkin.ts";
import type { Config } from "./config.ts";
import { buildGuaranteeIndex, resolveGuarantees, type Guarantee, type GuaranteeIndex, type GuaranteeLink, type IndexedTest, type ResolvedContract } from "./guarantee-index.ts";
import type { LockBase } from "./locks.ts";
import { skipWorktreePaths, workingTreeSource } from "./project-source.ts";
import { span } from "./profile.ts";
import type { TypeScript } from "./typescript.ts";

/** A place in one of the two states: the base revision or the working tree. Lines count from 1. */
export interface FactPlace {
  file: string;
  line: number;
}

/** A test as a fact names it: its title path, a computed title written as `<expression source>`. */
export interface FactTest {
  file: string;
  line: number;
  test: string[];
  /** The guarantees (`Contract.id`) whose link through this test the fact is about, sorted. */
  covers: string[];
}

/**
 * One fact about what changed between the base and the working tree. Not a diagnostic: `base` is a place in the
 * revision, and nothing here is a violation. Fields that do not apply to a kind are null or empty.
 *
 * Every removal fact groups lost guarantees, never adds to them: a guarantee is a pair (contract, id) of a contract
 * that is not a family, its own or inherited, and it is lost when the working tree does not have that pair. `covers`
 * lists the pairs a removal states, `links` the base's tests linked to them.
 *
 * Removed: `guarantee` (its declaration is gone: at the contract that declared it, `inheritedBy` the other contracts
 * that lost it with it), `example` (of a rule still there), `link` (a test that covered a guarantee still there and no
 * longer does), `extends` (the contract no longer extends `before`, the contracts its clause dropped, and lost what came
 * through them, it and `inheritedBy` below it; with `gone`, the contract is gone and `before` is the contract that
 * declares what it carried), `inherits` (the contract no longer carries guarantees `before` still declares although no
 * `extends` clause on the way dropped a contract: a base of it resolves to nothing), `family` with no `through` (a
 * contract that became a family, whose guarantees no contract carries now).
 * Changed: `statement` and `example-steps` (`before`/`after` the text), `test` (a linked test's statement;
 * `before`/`after` its source), `test-rewritten` (a test retitled and changed at once: `before`/`after` its source,
 * `currentTitle` its title path now), `status` (`before`/`after` its status). Moved: `contract` (renamed;
 * `before`/`after` the names), `test-file` (the same test in another file), `test-title` (retitled; `before`/`after`
 * the title paths), `family` with `through` (a contract that became a family: its guarantees remain through those).
 */
export interface BaseFact {
  kind: "guarantee" | "example" | "link" | "extends" | "inherits" | "family" | "statement" | "example-steps" | "test" | "test-rewritten" | "status" | "contract" | "test-file" | "test-title";
  /** The contract and the guarantee id at the base; for a test, the first guarantee it covers. */
  contract: string;
  id: string | null;
  /** For a removal: the lost guarantees it states; for a test fact: the guarantees the test covers. `Contract.id`, sorted. */
  covers: string[];
  /**
   * The test's title path at the base. A title the source computes (a template with substitutions, a call) is written
   * as `<expression source>`, its own or a suite's, here and wherever a fact names a test.
   */
  test: string[] | null;
  /** For `test-rewritten`: the test's title path now. */
  currentTitle: string[] | null;
  example: string | null;
  base: FactPlace;
  current: FactPlace | null;
  before: string | null;
  after: string | null;
  /** For a removal of guarantees: the base's tests linked to what it states, each once. */
  links: FactTest[];
  /** For `guarantee` and `extends`: the other contracts that lost the guarantees with it. */
  inheritedBy: string[];
  /** For `extends`, `inherits` and `family`: the ids concerned. */
  guarantees: string[];
  /** For `family`: the contracts through which its guarantees remain. */
  through: string[];
  /** For `extends`: the contract is gone, not only its extension. */
  gone: boolean;
  /**
   * For `extends`, when the contracts in `before` were reached through a `@data` declaration: that declaration, and what
   * changed there (it is gone, it no longer extends them, or the contract no longer reaches it).
   */
  via: { data: string; change: "gone" | "no-longer-extends" | "no-longer-reached" } | null;
  /**
   * The file that held it at the base is still in the working tree but no longer matches the configured patterns
   * (`designs` for a document, `tests` for a test file): the loss is that nothing checks it any more.
   */
  outOfPatterns: "designs" | "tests" | null;
}

/**
 * A part of either state that could not be compared, and why. `withholds` counts the base's lost guarantees and test
 * links that depend on it and are therefore not stated; for an entry of the base, also what the working tree has
 * there, which nothing was compared with.
 */
export interface NotCompared {
  side: "base" | "branch";
  file: string;
  reason: string;
  withholds: { guarantees: number; links: number };
}

/** The comparison of `check --base`: what the branch lost or changed against the base revision. */
export interface BaseReport {
  ref: string;
  /** The commit the ref named when the run began; null when it could not be resolved (the lock comparison reports why). */
  commit: string | null;
  removed: BaseFact[];
  changed: BaseFact[];
  moved: BaseFact[];
  notCompared: NotCompared[];
  /** Why the comparison could not be made at all; the check's own report is unaffected. */
  failed: string | null;
  /**
   * `withheldGuarantees` and `withheldLinks` count the distinct lost guarantees and test links not stated because a file
   * was not compared; one may depend on several files, so the entries' own `withholds` do not add up to them.
   */
  counts: { removed: number; changed: number; moved: number; notCompared: number; addedGuarantees: number; addedLinks: number; withheldGuarantees: number; withheldLinks: number };
}

type Side = "base" | "branch";
const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
const keyOf = (contract: string, id: string) => `${contract}.${id}`;
const occurrence = (file: string, at: { line: number; column: number }) => `${file}\0${at.line}\0${at.column}`;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const place = (from: { file: string; line: number }): FactPlace => ({ file: from.file, line: from.line });
const NONE = () => ({ guarantees: 0, links: 0 });
const sorted = (values: Iterable<string>) => [...new Set(values)].sort(compare);
/** Why a path git keeps out of the working tree is not compared. */
export const OUTSIDE_WORKING_TREE = "it is marked skip-worktree or is outside the sparse checkout, so its absence is not a deletion";

/** A test's statement with its own title taken out by its place in the statement, so a retitled test keeps its body. */
const body = (test: IndexedTest) => (test.titleSpan ? `${test.source.slice(0, test.titleSpan.start)}\u0000${test.source.slice(test.titleSpan.end)}` : test.source);
/**
 * What a test's statement says after its title: the callee and its modifiers (`it.skip`) are its status, and the
 * title its name, each stated as such, not as a change of what it does.
 */
const call = (test: IndexedTest) => (test.titleSpan ? `\u0000${test.source.slice(test.titleSpan.end)}` : test.source);
const titleExpression = (test: IndexedTest) => (test.titleSpan && !test.titleLiteral ? test.source.slice(test.titleSpan.start, test.titleSpan.end) : null);
/** A test's title path as facts name it: a computed title, its own or a suite's, by its source. */
const shownTitle = (test: IndexedTest) => {
  const path = [...test.title];
  (test.suiteExpressions ?? []).forEach((expression, at) => { if (expression !== null && at < path.length - 1) path[at] = `<expression ${expression}>`; });
  const own = titleExpression(test);
  if (own !== null && path.length > 0) path[path.length - 1] = `<expression ${own}>`;
  return path;
};
/** A test's identity in its file: its title path, and the source of every title that is computed (two computed titles may read alike). */
const testKey = (file: string, test: IndexedTest) => [file, ...test.title, titleExpression(test) ?? "", ...(test.suiteExpressions ?? []).map((expression) => expression ?? "")].join("\0");

/** An empty report: nothing compared yet. */
export const emptyBaseReport = (ref: string, commit: string | null, notCompared: Omit<NotCompared, "withholds">[] = [], failed: string | null = null): BaseReport =>
  withCounts({ ref, commit, removed: [], changed: [], moved: [], notCompared: notCompared.map((entry) => ({ ...entry, withholds: NONE() })), failed }, { addedGuarantees: 0, addedLinks: 0, withheldGuarantees: 0, withheldLinks: 0 });

function withCounts(report: Omit<BaseReport, "counts">, more: Pick<BaseReport["counts"], "addedGuarantees" | "addedLinks" | "withheldGuarantees" | "withheldLinks">): BaseReport {
  return { ...report, counts: { removed: report.removed.length, changed: report.changed.length, moved: report.moved.length, notCompared: report.notCompared.length, ...more } };
}

const fact = (kind: BaseFact["kind"], contract: string, id: string | null, base: FactPlace, rest: Partial<BaseFact> = {}): BaseFact => ({
  kind, contract, id, covers: [], test: null, currentTitle: null, via: null, example: null, base, current: null, before: null, after: null, links: [], inheritedBy: [], guarantees: [], through: [], gone: false, outOfPatterns: null, ...rest,
});

/** What the comparison knows of the working tree beyond the two indexes. */
export interface ComparisonContext {
  /** Paths git keeps out of the working tree (sparse checkout, skip-worktree). */
  outsideWorkingTree?: ReadonlySet<string>;
  /** Whether a regular file is in the working tree, matched by the patterns or not. */
  onDisk?: (file: string) => boolean;
}

/** A file one side could not read: what it holds is unknown there. */
interface Unread {
  side: Side;
  file: string;
  reason: string;
  /** What it could hold: a design document, a test file, or anything (a directory: a submodule, an unusable name). */
  holds: "document" | "tests" | "any";
  /** The words its bytes hold; null when they are not known, and then it could name anything. */
  words: ReadonlySet<string> | null;
  withholds: { guarantees: number; links: number };
}

/**
 * Compares the guarantee index of the base with that of the working tree.
 *
 * The model: a guarantee is a pair (contract, id) of a contract that is not a family, its own promise or an inherited
 * one, exactly as `check` counts invariants; a link is a test occurrence linked to such a pair. On each side the pairs
 * and the links per pair are computed once. A pair is lost when the base has it and the working tree does not (after a
 * contract rename is paired); a link is lost when its test, paired with the working tree's, no longer links that same
 * pair. Added is the reverse. Every fact is derived from these differences; the removal facts only group the lost
 * pairs (where the declaration went, which `extends` was dropped, which contract became a family) and never add to or
 * drop from them.
 *
 * Renames are paired, never guessed: a pair is made only when exactly one candidate fits on both sides; otherwise what
 * went is removed and what came is added.
 * - A contract gone and one new in the same module with the same promises (ids and statements) is a rename.
 * - Tests are paired as occurrences: by file and title path (computed titles by their source; one with the same
 *   statement first, then in order), else, for a linked test, by its statement with its own title taken out when
 *   exactly one test on each side has it (in another file it moved, in the same file it was retitled), else by file
 *   and the guarantees it links when exactly one unpaired test on each side has them (retitled and changed).
 * A design document moved to another file changes nothing: guarantees are compared by contract and id.
 *
 * Withholding is per lost pair and per lost link: one is stated only when every file that determines it on each side
 * was read. For a pair on a side: the document of its contract and of each contract above it, a document of their
 * modules that could hold a rule for them, and the document of the rule; a contract unknown on a side, or a base that
 * resolves to nothing there, depends on every unread document whose bytes hold that name as a word (or are unknown).
 * For a link, also the test files on both sides, the documents of the contracts its `@tests` names, and, for a test
 * not found in the working tree, an unread test file there that holds one of those names.
 */
export function compareIndexes(ref: string, commit: string, base: GuaranteeIndex, branch: GuaranteeIndex, context: ComparisonContext = {}): BaseReport {
  const outsideWorkingTree = context.outsideWorkingTree ?? new Set<string>();
  const onDisk = context.onDisk ?? (() => false);
  const entry = (side: Side, file: string, reason: string, holds: Unread["holds"], words: readonly string[] | null): Unread => ({ side, file, reason, holds, words: words === null ? null : new Set(words), withholds: NONE() });
  const unreadEntries: Unread[] = [
    // Git keeps these out of the working tree (sparse checkout, skip-worktree): what the base has there is not lost.
    ...base.documents.filter((document) => outsideWorkingTree.has(document.file)).map((document) => entry("branch", document.file, OUTSIDE_WORKING_TREE, "document", null)),
    ...base.testFiles.filter((file) => outsideWorkingTree.has(file.file)).map((file) => entry("branch", file.file, OUTSIDE_WORKING_TREE, "tests", null)),
    ...base.submodules.map((file) => entry("base", file, "it is a submodule", "any", null)),
    ...branch.submodules.map((file) => entry("branch", file, "it is a submodule", "any", null)),
    ...base.documents.filter((document) => document.problems.length > 0).map((document) => entry("base", document.file, document.problems[0], "document", document.words)),
    ...base.testFiles.filter((file) => file.problems.length > 0).map((file) => entry("base", file.file, file.problems[0], "tests", file.words)),
    ...base.unusable.map((file) => entry("base", file, "its name cannot be a project path", "any", null)),
    ...branch.documents.filter((document) => document.problems.length > 0).map((document) => entry("branch", document.file, document.problems[0], "document", document.words)),
    ...branch.testFiles.filter((file) => file.problems.length > 0).map((file) => entry("branch", file.file, file.problems[0], "tests", file.words)),
    ...branch.unusable.map((file) => entry("branch", file, "its name cannot be a project path", "any", null)),
  ].sort((a, b) => compare(a.side, b.side) || compare(a.file, b.file));
  const inside = (file: string, unread: Unread) => file === unread.file || file.startsWith(`${unread.file}/`);
  const mentions = (unread: Unread, name: string) => unread.words === null || unread.words.has(name);
  const unreadOn = (side: Side, holds: "document" | "tests") => unreadEntries.filter((unread) => unread.side === side && (unread.holds === holds || unread.holds === "any"));

  const before = resolveGuarantees(base);
  const after = resolveGuarantees(branch);
  const info = { base: before.contracts, branch: after.contracts };

  // Contract renames: what its promises say, in its module, identifies a contract when its name does not.
  const signature = (contract: ResolvedContract) => contract.own.map((guarantee) => `${guarantee.id}\0${collapse(guarantee.text)}`).sort().join("\n");
  // A contract an unread document of the other side may declare is not known to be gone, or new.
  const gone = [...before.contracts.keys()].filter((name) => !after.contracts.has(name) && !unreadOn("branch", "document").some((unread) => mentions(unread, name)));
  const fresh = [...after.contracts.keys()].filter((name) => !before.contracts.has(name) && !unreadOn("base", "document").some((unread) => mentions(unread, name)));
  const candidates = (from: ResolvedContract, among: readonly string[], to: Map<string, ResolvedContract>) =>
    among.filter((other) => to.get(other)!.module === from.module && signature(to.get(other)!) === signature(from) && from.own.length > 0);
  const renamed = new Map<string, string>();
  for (const name of gone) {
    const forward = candidates(before.contracts.get(name)!, fresh, after.contracts);
    if (forward.length !== 1) continue;
    const backward = candidates(after.contracts.get(forward[0])!, gone, before.contracts);
    if (backward.length === 1 && backward[0] === name) renamed.set(name, forward[0]);
  }
  // A contract without promises of its own is identified by what its clause extends and what it carries.
  const carried = (contract: ResolvedContract, map: (name: string) => string) =>
    [String(contract.family), contract.parents.map(map).sort().join(","), ...contract.promises.map((promise) => `${promise.id}\0${collapse(promise.text)}\0${map(promise.inheritedFrom ?? "")}`).sort()].join("\n");
  const bare = (among: readonly string[], from: ResolvedContract, fromMap: (name: string) => string, to: Map<string, ResolvedContract>, toMap: (name: string) => string) =>
    among.filter((other) => !renamed.has(other) && ![...renamed.values()].includes(other) && to.get(other)!.own.length === 0 && to.get(other)!.module === from.module && carried(to.get(other)!, toMap) === carried(from, fromMap));
  const first = (name: string) => renamed.get(name) ?? name;
  for (const name of gone.filter((candidate) => !renamed.has(candidate) && before.contracts.get(candidate)!.own.length === 0)) {
    const forward = bare(fresh, before.contracts.get(name)!, first, after.contracts, (other) => other);
    if (forward.length !== 1) continue;
    const backward = bare(gone, after.contracts.get(forward[0])!, (other) => other, before.contracts, first);
    if (backward.length === 1 && backward[0] === name) renamed.set(name, forward[0]);
  }
  const target = (name: string) => renamed.get(name) ?? name;
  const nameOn = (side: Side, name: string) => (side === "base" ? name : target(name));

  // What determines a contract's promises on one side, as the unread entries it depends on.
  type Found = Set<Unread>;
  const touch = (found: Found, file: string | undefined) => { if (file !== undefined) for (const unread of unreadEntries) if (inside(file, unread)) found.add(unread); };
  const byWord = (found: Found, side: Side, holds: "document" | "tests", name: string, module?: string) => {
    for (const unread of unreadOn(side, holds)) {
      // A Gherkin rule binds to a contract of its own module only.
      if (module !== undefined && path.posix.dirname(unread.file) !== module && !(unread.holds === "any" && (module === unread.file || module.startsWith(`${unread.file}/`)))) continue;
      if (mentions(unread, name)) found.add(unread);
    }
  };
  const contractOn = (found: Found, side: Side, name: string) => {
    const resolved = info[side].get(name);
    if (!resolved) {
      // Unknown here: an unread document could declare it only if its bytes hold its name.
      byWord(found, side, "document", name);
      return;
    }
    for (const reached of [resolved, ...resolved.ancestors.flatMap((ancestor) => info[side].get(ancestor) ?? [])]) {
      touch(found, reached.file);
      byWord(found, side, "document", reached.name, reached.module);
    }
    for (const unresolved of resolved.unresolvedNames) byWord(found, side, "document", unresolved);
  };
  const pairFound = new Map<string, Found>();
  const pairBlockers = (guarantee: Guarantee) => {
    const key = keyOf(guarantee.contract, guarantee.id);
    const known = pairFound.get(key);
    if (known) return known;
    const found: Found = new Set();
    for (const side of ["base", "branch"] as const) contractOn(found, side, nameOn(side, guarantee.contract));
    // The document that declares it (a rule's own document, or the declaring contract's).
    touch(found, guarantee.file);
    pairFound.set(key, found);
    return found;
  };

  // The tests of each side as occurrences.
  type Occurrence = { file: string; test: IndexedTest };
  const occurrences = (index: GuaranteeIndex) => {
    const all = new Map<string, Occurrence>();
    for (const file of index.testFiles) for (const test of file.tests) all.set(occurrence(file.file, test), { file: file.file, test });
    return all;
  };
  const baseTests = occurrences(base);
  const branchTests = occurrences(branch);
  const linksBy = (links: readonly GuaranteeLink[]) => {
    const by = new Map<string, GuaranteeLink[]>();
    for (const link of links) by.set(occurrence(link.file, link), [...(by.get(occurrence(link.file, link)) ?? []), link]);
    return by;
  };
  const baseLinksOf = linksBy(before.links);
  const branchLinksOf = linksBy(after.links);

  // Pairing: the same file and title path, the same statement first, then in order; then a linked test by its body;
  // then a linked test by its file and the guarantees it links.
  const pairs = new Map<string, { key: string; how: "same" | "test-file" | "test-title" | "rewritten" }>();
  const pairedBranch = new Set<string>();
  const byTitle = (tests: Map<string, Occurrence>) => {
    const groups = new Map<string, string[]>();
    for (const [key, { file, test }] of tests) groups.set(testKey(file, test), [...(groups.get(testKey(file, test)) ?? []), key]);
    return groups;
  };
  const branchByTitle = byTitle(branchTests);
  for (const [title, keys] of byTitle(baseTests)) {
    const theirs = (branchByTitle.get(title) ?? []).filter((key) => !pairedBranch.has(key));
    const take = (mine: string, match: (theirs: Occurrence) => boolean) => {
      const found = theirs.find((key) => !pairedBranch.has(key) && match(branchTests.get(key)!));
      if (!found) return;
      pairs.set(mine, { key: found, how: "same" });
      pairedBranch.add(found);
    };
    for (const mine of keys) take(mine, (other) => other.test.source === baseTests.get(mine)!.test.source);
    for (const mine of keys) if (!pairs.has(mine)) take(mine, () => true);
  }
  const linkedGuarantees = (links: readonly GuaranteeLink[] | undefined, map: (name: string) => string = (name) => name) => new Set((links ?? []).map((link) => keyOf(map(link.contract), link.invariant)));
  const lostBase = [...baseTests.keys()].filter((key) => !pairs.has(key) && baseLinksOf.has(key));
  const lostBranch = [...branchTests.keys()].filter((key) => !pairedBranch.has(key) && branchLinksOf.has(key));
  for (const mine of lostBase) {
    const shape = body(baseTests.get(mine)!.test);
    const shared = linkedGuarantees(baseLinksOf.get(mine), target);
    const forward = lostBranch.filter((key) => !pairedBranch.has(key) && body(branchTests.get(key)!.test) === shape && [...linkedGuarantees(branchLinksOf.get(key))].some((guarantee) => shared.has(guarantee)));
    const backward = lostBase.filter((key) => body(baseTests.get(key)!.test) === shape);
    if (forward.length !== 1 || backward.length !== 1) continue;
    pairs.set(mine, { key: forward[0], how: branchTests.get(forward[0])!.file === baseTests.get(mine)!.file ? "test-title" : "test-file" });
    pairedBranch.add(forward[0]);
  }
  // Retitled and changed at once: in one file, the only unpaired test on each side that links these guarantees.
  const bySignature = (keys: readonly string[], tests: Map<string, Occurrence>, links: Map<string, GuaranteeLink[]>, map?: (name: string) => string) => {
    const groups = new Map<string, string[]>();
    for (const key of keys) {
      const signature = `${tests.get(key)!.file}\0${sorted(linkedGuarantees(links.get(key), map)).join("\0")}`;
      groups.set(signature, [...(groups.get(signature) ?? []), key]);
    }
    return groups;
  };
  const branchSignatures = bySignature(lostBranch.filter((key) => !pairedBranch.has(key)), branchTests, branchLinksOf);
  for (const [signature, mine] of bySignature(lostBase.filter((key) => !pairs.has(key)), baseTests, baseLinksOf, target)) {
    const theirs = branchSignatures.get(signature) ?? [];
    if (mine.length !== 1 || theirs.length !== 1) continue;
    pairs.set(mine[0], { key: theirs[0], how: "rewritten" });
    pairedBranch.add(theirs[0]);
  }

  // The two sets of guarantees and what was lost.
  const branchPairs = new Set(after.guarantees.map((guarantee) => keyOf(guarantee.contract, guarantee.id)));
  const lostPairs = before.guarantees.filter((guarantee) => !branchPairs.has(keyOf(target(guarantee.contract), guarantee.id)));
  const lostPairKeys = new Set(lostPairs.map((guarantee) => keyOf(guarantee.contract, guarantee.id)));
  const withheldPairs = new Set<string>();
  for (const guarantee of lostPairs) {
    const found = pairBlockers(guarantee);
    if (found.size === 0) continue;
    withheldPairs.add(keyOf(guarantee.contract, guarantee.id));
    for (const unread of found) unread.withholds.guarantees++;
  }

  const removed: BaseFact[] = [];
  const changed: BaseFact[] = [];
  const moved: BaseFact[] = [];
  const branchFiles = { designs: new Set(branch.documents.map((document) => document.file)), tests: new Set(branch.testFiles.map((file) => file.file)) };
  const outOfPatterns = (file: string, kind: "designs" | "tests") => (!branchFiles[kind].has(file) && onDisk(file) ? kind : null);
  const factTest = (key: string, covers: Iterable<string>): FactTest => {
    const { file, test } = baseTests.get(key)!;
    return { file, line: test.line, test: shownTitle(test), covers: sorted(covers) };
  };

  // Links: each base link is kept (its test, paired, links the same pair now) or lost.
  const matchedLinks = new Set<GuaranteeLink>();
  let withheldLinks = 0;
  /** The lost links of each lost pair, by test occurrence. */
  const lostLinksOfPair = new Map<string, string[]>();
  const keptLinks = new Map<string, GuaranteeLink[]>();
  for (const link of before.links) {
    const key = occurrence(link.file, link);
    const pair = pairs.get(key);
    const same = pair ? (branchLinksOf.get(pair.key) ?? []).find((candidate) => candidate.contract === target(link.contract) && candidate.invariant === link.invariant) : undefined;
    if (same) {
      matchedLinks.add(same);
      keptLinks.set(key, [...(keptLinks.get(key) ?? []), link]);
      continue;
    }
    const guarantee = keyOf(link.contract, link.invariant);
    const { file, test } = baseTests.get(key)!;
    const found: Found = new Set();
    // That the base had the link: its test file, and the contracts its `@tests` names, which decide its owner.
    touch(found, file);
    for (const name of test.contracts) contractOn(found, "base", name);
    if (lostPairKeys.has(guarantee)) {
      // A pair that went took its links with it: they are stated with it, or withheld with it or for themselves.
      if (withheldPairs.has(guarantee)) for (const unread of pairFound.get(guarantee)!) found.add(unread);
      if (found.size > 0) {
        withheldLinks++;
        for (const unread of found) unread.withholds.links++;
      } else lostLinksOfPair.set(guarantee, [...(lostLinksOfPair.get(guarantee) ?? []), key]);
      continue;
    }
    const other = pair ? branchTests.get(pair.key)! : undefined;
    // A test still there links the pair or not by the working tree's contracts; a test gone took the link with it.
    if (other) {
      touch(found, other.file);
      for (const name of test.contracts) contractOn(found, "branch", nameOn("branch", name));
      for (const name of other.test.contracts) contractOn(found, "branch", name);
    }
    // A test not found in the working tree may be in a test file it could not read.
    if (!other) for (const unread of unreadOn("branch", "tests")) if (test.contracts.some((name) => mentions(unread, target(name)))) found.add(unread);
    if (found.size > 0) {
      withheldLinks++;
      for (const unread of found) unread.withholds.links++;
      continue;
    }
    removed.push(fact("link", link.contract, link.invariant, place(link), {
      test: shownTitle(test), covers: [guarantee],
      current: other ? { file: other.file, line: other.test.line } : null, outOfPatterns: other ? null : outOfPatterns(file, "tests"),
    }));
  }
  const linksOf = (covers: readonly string[]) => {
    const tests = new Map<string, string[]>();
    for (const guarantee of covers) for (const key of lostLinksOfPair.get(guarantee) ?? []) tests.set(key, [...(tests.get(key) ?? []), guarantee]);
    return [...tests].map(([key, guarantees]) => factTest(key, guarantees)).sort((a, b) => compare(a.file, b.file) || a.line - b.line);
  };

  // The stated lost pairs, grouped by what explains them. Each pair is in exactly one group.
  const declaredAt = (side: Side, contract: string, id: string) => info[side].get(contract)?.promises.find((promise) => promise.id === id);
  const sourceAt = (side: Side, contract: string, id: string) => { const promise = declaredAt(side, contract, id); return promise ? (promise.inheritedFrom ?? contract) : undefined; };
  type Group = { kind: "guarantee" | "gone" | "family" | "extends" | "inherits"; contract: string; declarer: string; id: string | null; via?: string | null; pairs: Guarantee[]; dropped: Set<string> };
  const groups = new Map<string, Group>();
  const join = (key: string, group: Omit<Group, "pairs" | "dropped">, pair: Guarantee, dropped: readonly string[] = []) => {
    const known = groups.get(key) ?? { ...group, pairs: [], dropped: new Set<string>() };
    known.pairs.push(pair);
    for (const name of dropped) known.dropped.add(name);
    groups.set(key, known);
  };
  for (const pair of lostPairs) {
    if (withheldPairs.has(keyOf(pair.contract, pair.id))) continue;
    const declarer = pair.inheritedFrom ?? pair.contract;
    const declaration = info.branch.get(target(declarer));
    if (!declaration || !declaration.own.some((own) => own.id === pair.id)) {
      join(`guarantee\0${declarer}\0${pair.id}`, { kind: "guarantee", contract: declarer, declarer, id: pair.id }, pair);
      continue;
    }
    const now = info.branch.get(target(pair.contract));
    if (!now) {
      join(`gone\0${pair.contract}\0${declarer}`, { kind: "gone", contract: pair.contract, declarer, id: null }, pair);
      continue;
    }
    if (now.family) {
      join(`family\0${pair.contract}`, { kind: "family", contract: pair.contract, declarer, id: null }, pair);
      continue;
    }
    // The closest contract on the way whose `extends` clause dropped a contract through which the pair came.
    let culprit: { contract: string; dropped: string[]; via: string | null } | undefined;
    for (const candidate of [pair.contract, ...before.contracts.get(pair.contract)!.ancestors]) {
      if (candidate === declarer || sourceAt("base", candidate, pair.id) !== declarer) continue;
      const then = before.contracts.get(candidate)!;
      const kept = new Set(info.branch.get(target(candidate))?.parents ?? []);
      if (!info.branch.has(target(candidate))) continue;
      const dropped = then.parents.filter((parent) => !kept.has(target(parent)) && (parent === declarer || sourceAt("base", parent, pair.id) === declarer));
      if (dropped.length > 0) {
        // Reached through one `@data` declaration, the change is that declaration's: it is named with the fact.
        const vias = sorted(dropped.map((parent) => then.via[parent] ?? ""));
        culprit = { contract: candidate, dropped, via: vias.length === 1 && vias[0] !== "" ? vias[0] : null };
        break;
      }
    }
    if (culprit) join(`extends\0${culprit.contract}\0${culprit.via ?? ""}`, { kind: "extends", contract: culprit.contract, declarer, id: null, via: culprit.via }, pair, culprit.dropped);
    else join(`inherits\0${pair.contract}\0${declarer}`, { kind: "inherits", contract: pair.contract, declarer, id: null }, pair);
  }
  const branchData = new Set(branch.documents.flatMap((document) => document.data.map((data) => data.name)));
  const declarationOf = (side: Side, name: string): FactPlace | null => { const found = info[side].get(name); return found ? { file: found.file, line: found.line } : null; };
  for (const group of groups.values()) {
    const covers = sorted(group.pairs.map((pair) => keyOf(pair.contract, pair.id)));
    const ids = sorted(group.pairs.map((pair) => pair.id));
    const others = sorted(group.pairs.map((pair) => pair.contract).filter((name) => name !== group.contract));
    const self = declarationOf("base", group.contract);
    switch (group.kind) {
      case "guarantee": {
        const declared = before.contracts.get(group.declarer)!.own.find((own) => own.id === group.id)!;
        removed.push(fact("guarantee", group.contract, group.id, place(declared), { before: declared.text, covers, links: linksOf(covers), inheritedBy: others, outOfPatterns: outOfPatterns(declared.file, "designs") }));
        break;
      }
      case "gone":
        removed.push(fact("extends", group.contract, null, self!, { before: group.declarer, guarantees: ids, covers, links: linksOf(covers), gone: true, outOfPatterns: outOfPatterns(self!.file, "designs") }));
        break;
      case "extends": {
        const via = group.via ? { data: group.via, change: !branchData.has(group.via) ? "gone" as const : info.branch.get(target(group.contract))!.throughData.includes(group.via) ? "no-longer-extends" as const : "no-longer-reached" as const } : null;
        removed.push(fact("extends", group.contract, null, self!, { before: sorted(group.dropped).join(", "), current: declarationOf("branch", target(group.contract)), guarantees: ids, covers, links: linksOf(covers), inheritedBy: others, via }));
        break;
      }
      case "inherits":
        removed.push(fact("inherits", group.contract, null, self!, { before: group.declarer, current: declarationOf("branch", target(group.contract)), guarantees: ids, covers, links: linksOf(covers) }));
        break;
      case "family": {
        // Through which contracts below it each guarantee remains: one fact per set of them.
        const now = info.branch.get(target(group.contract))!;
        const through = new Map<string, Guarantee[]>();
        for (const pair of group.pairs) {
          const declarer = target(pair.inheritedFrom ?? pair.contract);
          const carriers = after.guarantees.filter((promise) => promise.id === pair.id && (promise.inheritedFrom ?? promise.contract) === declarer && info.branch.get(promise.contract)!.ancestors.includes(now.name)).map((promise) => promise.contract);
          const key = sorted(carriers).join("\0");
          through.set(key, [...(through.get(key) ?? []), pair]);
        }
        for (const [key, pairs] of through) {
          const part = sorted(pairs.map((pair) => keyOf(pair.contract, pair.id)));
          const remains = key === "" ? [] : key.split("\0");
          (remains.length > 0 ? moved : removed).push(fact("family", group.contract, null, self!, { current: { file: now.file, line: now.line }, guarantees: sorted(pairs.map((pair) => pair.id)), through: remains, covers: part, links: linksOf(part) }));
        }
        break;
      }
    }
  }

  // Declarations on both sides: their statements and Examples; renamed contracts.
  for (const [name, contract] of before.contracts) {
    const now = after.contracts.get(target(name));
    if (renamed.has(name) && now) moved.push(fact("contract", name, null, { file: contract.file, line: contract.line }, { current: { file: now.file, line: now.line }, before: name, after: target(name) }));
    for (const guarantee of contract.own) {
      const current = now?.own.find((candidate) => candidate.id === guarantee.id);
      if (!current) continue;
      if (collapse(current.text) !== collapse(guarantee.text)) changed.push(fact("statement", name, guarantee.id, place(guarantee), { current: place(current), before: guarantee.text, after: current.text }));
      const theirs = new Map(current.examples.map((example) => [normalizeExampleTitle(example.title), example]));
      for (const example of guarantee.examples) {
        const same = theirs.get(normalizeExampleTitle(example.title));
        if (!same) removed.push(fact("example", name, guarantee.id, { file: guarantee.file, line: example.line }, { example: example.title, current: place(current) }));
        else if (collapse(same.steps) !== collapse(example.steps)) changed.push(fact("example-steps", name, guarantee.id, { file: guarantee.file, line: example.line }, { example: example.title, current: { file: current.file, line: same.line }, before: example.steps, after: same.steps }));
      }
    }
  }

  // Tests still there with links kept: how they moved and what changed in them.
  for (const [key, links] of keptLinks) {
    const { file, test } = baseTests.get(key)!;
    const pair = pairs.get(key)!;
    const other = branchTests.get(pair.key)!;
    const covers = sorted(links.map((link) => keyOf(link.contract, link.invariant)));
    const first = links.find((link) => keyOf(link.contract, link.invariant) === covers[0])!;
    const about = { test: shownTitle(test), covers, current: { file: other.file, line: other.test.line } };
    const at = { file, line: test.line };
    const bodyChanged = call(other.test) !== call(test);
    if (pair.how === "rewritten" && bodyChanged) changed.push(fact("test-rewritten", first.contract, first.invariant, at, { ...about, currentTitle: shownTitle(other.test), before: test.source, after: other.test.source }));
    else if (pair.how === "test-file") moved.push(fact("test-file", first.contract, first.invariant, at, { ...about, before: file, after: other.file }));
    else if (pair.how !== "same") moved.push(fact("test-title", first.contract, first.invariant, at, { ...about, before: shownTitle(test).join(" > "), after: shownTitle(other.test).join(" > ") }));
    if (other.test.status !== test.status) changed.push(fact("status", first.contract, first.invariant, at, { ...about, before: test.status, after: other.test.status }));
    if (bodyChanged && pair.how !== "rewritten") changed.push(fact("test", first.contract, first.invariant, at, { ...about, before: test.source, after: other.test.source }));
  }

  const byFact = (a: BaseFact, b: BaseFact) =>
    compare(a.contract, b.contract) || compare(a.id ?? "", b.id ?? "") || compare(a.kind, b.kind) || compare(a.base.file, b.base.file) || compare((a.test ?? []).join("\0"), (b.test ?? []).join("\0")) || compare(a.example ?? "", b.example ?? "") || a.base.line - b.base.line || compare(a.covers.join("\0"), b.covers.join("\0"));
  const basePairsNow = new Set(before.guarantees.map((guarantee) => keyOf(target(guarantee.contract), guarantee.id)));
  const addedGuarantees = after.guarantees.filter((guarantee) => !basePairsNow.has(keyOf(guarantee.contract, guarantee.id))).length;
  const addedLinks = after.links.filter((link) => !matchedLinks.has(link)).length;
  // What the base could not read cannot be lost there: what the branch has in it went uncompared.
  for (const unread of unreadEntries.filter((candidate) => candidate.side === "base")) {
    unread.withholds.guarantees += [...after.contracts.values()].flatMap((contract) => contract.own).filter((guarantee) => inside(guarantee.file, unread)).length;
    unread.withholds.links += after.links.filter((link) => inside(link.file, unread)).length;
  }
  const notCompared = unreadEntries.map(({ side, file, reason, withholds }) => ({ side, file, reason, withholds }));
  return withCounts({ ref, commit, removed: removed.sort(byFact), changed: changed.sort(byFact), moved: moved.sort(byFact), notCompared, failed: null }, { addedGuarantees, addedLinks, withheldGuarantees: withheldPairs.size, withheldLinks });
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** The text block of `check --base`: facts, never errors, after the diagnostics; at most `max` facts. */
export function formatBaseReport(report: BaseReport, max: number | "all"): string[] {
  comparisonSeam.beforeFormat?.();
  const facts = [...report.removed, ...report.changed, ...report.moved];
  if (facts.length === 0 && report.notCompared.length === 0 && report.failed === null) return [];
  const lines = [header(report)];
  const at = (where: FactPlace) => `${where.file}:${where.line}`;
  const base = (where: FactPlace) => `base ${at(where)}`;
  const now = (where: FactPlace | null) => (where ? `, now ${at(where)}` : "");
  const title = (test: readonly string[] | null) => `"${(test ?? []).join(" > ")}"`;
  const covering = (entry: BaseFact) => entry.covers.join(", ");
  const why = (entry: BaseFact) => (entry.outOfPatterns === null ? "" : `; the file is still there and no longer matches the ${entry.outOfPatterns === "designs" ? "design" : "test"} patterns`);
  const tests = (entry: BaseFact, how: string) => entry.links.map((link) => `    ${how} ${title(link.test)} (${base(link)})`);
  const through = (entry: BaseFact) => {
    const { via } = entry;
    if (via === null) return "";
    return ` through @data ${via.data}, as ${via.change === "gone" ? `${via.data} is gone` : via.change === "no-longer-extends" ? `${via.data} no longer extends it` : `it no longer reaches ${via.data}`}`;
  };
  const these = (entry: BaseFact) => `${plural(entry.guarantees.length, "guarantee")}, ${entry.guarantees.join(", ")}`;
  const shown = max === "all" ? facts : facts.slice(0, max);
  for (const entry of shown) {
    const name = entry.id === null ? entry.contract : keyOf(entry.contract, entry.id);
    const inherited = entry.inheritedBy.length > 0 ? `; inherited by ${entry.inheritedBy.join(", ")}` : "";
    switch (entry.kind) {
      case "guarantee":
        lines.push(`  removed guarantee ${name} (${base(entry.base)}${inherited}${why(entry)})`, ...tests(entry, "with its test"));
        break;
      case "extends":
        lines.push(
          entry.gone
            ? `  removed contract ${entry.contract}, which carried ${plural(entry.guarantees.length, "guarantee")} of ${entry.before}: ${entry.guarantees.join(", ")} (${base(entry.base)}${why(entry)})`
            : `  ${entry.contract} no longer extends ${entry.before}${through(entry)}: ${these(entry)} (${base(entry.base)}${now(entry.current)}${inherited})`,
          ...tests(entry, "with its test"),
        );
        break;
      case "inherits":
        lines.push(`  ${entry.contract} no longer carries ${plural(entry.guarantees.length, "guarantee")} of ${entry.before}: ${entry.guarantees.join(", ")}, though no extends clause dropped a contract: a base resolves to nothing (${base(entry.base)}${now(entry.current)})`, ...tests(entry, "with its test"));
        break;
      case "family":
        lines.push(
          entry.through.length > 0
            ? `  ${entry.contract} is now a family: ${these(entry)}, ${entry.guarantees.length === 1 ? "remains" : "remain"} through ${entry.through.join(", ")} (${base(entry.base)}${now(entry.current)})`
            : `  ${entry.contract} is now a family: ${these(entry)}, no contract carries ${entry.guarantees.length === 1 ? "it" : "them"} now (${base(entry.base)}${now(entry.current)})`,
          ...tests(entry, "its test no longer links:"),
        );
        break;
      case "example":
        lines.push(`  removed Example "${entry.example}" of ${name} (${base(entry.base)}${now(entry.current)})`);
        break;
      case "link":
        lines.push(`  removed test link of ${name}: ${title(entry.test)} (${base(entry.base)}${entry.current ? `; the test is at ${at(entry.current)} without it` : ""}${why(entry)})`);
        break;
      case "statement":
        lines.push(`  changed statement of ${name} (${base(entry.base)}${now(entry.current)})`, ...fragment(entry.before ?? "", entry.after ?? ""));
        break;
      case "example-steps":
        lines.push(`  changed Example "${entry.example}" of ${name} (${base(entry.base)}${now(entry.current)})`, ...fragment(entry.before ?? "", entry.after ?? ""));
        break;
      case "test":
        lines.push(`  changed test ${title(entry.test)} linked to ${covering(entry)} (${base(entry.base)}${now(entry.current)})`, ...fragment(entry.before ?? "", entry.after ?? ""));
        break;
      case "test-rewritten":
        lines.push(`  retitled and changed test ${title(entry.test)} → ${title(entry.currentTitle)} linked to ${covering(entry)} (${base(entry.base)}${now(entry.current)})`, ...fragment(entry.before ?? "", entry.after ?? ""));
        break;
      case "status":
        lines.push(`  status of test ${title(entry.test)} linked to ${covering(entry)}: ${entry.before} → ${entry.after} (${base(entry.base)}${now(entry.current)})`);
        break;
      case "contract":
        lines.push(`  renamed contract ${entry.before} → ${entry.after} (${base(entry.base)}${now(entry.current)})`);
        break;
      case "test-file":
        lines.push(`  moved test ${title(entry.test)} linked to ${covering(entry)} (${base(entry.base)}${now(entry.current)})`);
        break;
      case "test-title":
        lines.push(`  retitled test "${entry.before}" → "${entry.after}" linked to ${covering(entry)} (${base(entry.base)}${now(entry.current)})`);
        break;
    }
  }
  if (shown.length < facts.length) lines.push(`  ${facts.length - shown.length} more not shown; --max-diagnostics all shows every one`);
  // Additions are not listed; with removals, their count keeps a rename with new wording from reading as pure loss.
  if (report.removed.length > 0) lines.push(`  added: ${plural(report.counts.addedGuarantees, "guarantee")}, ${plural(report.counts.addedLinks, "test link")}, not listed`);
  const { withheldGuarantees, withheldLinks } = report.counts;
  // One loss may depend on several files: the total is said once, each file says what depends on it.
  if (withheldGuarantees + withheldLinks > 0) lines.push(`  withheld: ${plural(withheldGuarantees, "lost guarantee")} and ${plural(withheldLinks, "lost test link")}, which depend on files not compared`);
  for (const entry of report.notCompared) {
    const { guarantees, links } = entry.withholds;
    const withheld = guarantees + links > 0 ? `; ${plural(guarantees, "guarantee")} and ${plural(links, "test link")} depend on it` : "";
    lines.push(`  not compared: ${entry.side === "base" ? "base " : ""}${entry.file}: ${entry.reason}${withheld}`);
  }
  if (report.failed !== null) lines.push(`  the comparison failed: ${report.failed}`);
  return lines;
}

const header = (report: BaseReport) => `Compared with ${report.commit === null ? report.ref : `${report.ref} (${report.commit.slice(0, 12)})`}:`;

/**
 * The comparison's block and summary clause for the text report. Printing is part of the comparison: what it throws
 * is stated as a failure of the comparison and never replaces the check's own report.
 */
export function baseSection(report: BaseReport, max: number | "all"): { lines: string[]; summary: string } {
  try {
    return { lines: formatBaseReport(report, max), summary: baseSummary(report) };
  } catch (cause) {
    const failed = cause instanceof Error ? cause.message : String(cause);
    return { lines: [header(report), `  the comparison failed: ${failed}`], summary: ` Against ${report.ref}: the comparison failed.` };
  }
}

/** Lines per side of a before/after fragment, before the rest is counted. */
export const FRAGMENT_LINES = 12;

/** The lines that differ, without the leading and trailing lines both texts share: `-` before, `+` after. */
function fragment(before: string, after: string): string[] {
  const was = before.split("\n");
  const is = after.split("\n");
  let start = 0;
  while (start < was.length && start < is.length && was[start] === is[start]) start++;
  let end = 0;
  while (end < was.length - start && end < is.length - start && was[was.length - 1 - end] === is[is.length - 1 - end]) end++;
  const side = (lines: string[], mark: string) => {
    const differing = lines.slice(start, lines.length - end);
    const shown = differing.slice(0, FRAGMENT_LINES).map((line) => `    ${mark} ${line}`);
    return differing.length > FRAGMENT_LINES ? [...shown, `    … ${differing.length - FRAGMENT_LINES} more lines`] : shown;
  };
  return [...side(was, "-"), ...side(is, "+")];
}

/** The clause the summary line gains when the comparison found something. */
export function baseSummary(report: BaseReport): string {
  const parts: string[] = [];
  const count = (n: number, one: string, many: string) => (n > 0 ? parts.push(`${n} ${n === 1 ? one : many}`) : undefined);
  const removed = (...kinds: BaseFact["kind"][]) => report.removed.filter((entry) => kinds.includes(entry.kind)).length;
  count(removed("guarantee"), "guarantee removed", "guarantees removed");
  count(removed("extends", "inherits"), "extension lost", "extensions lost");
  count(removed("family"), "family without carriers", "families without carriers");
  count(removed("example"), "Example removed", "Examples removed");
  count(removed("link"), "test link removed", "test links removed");
  count(report.changed.filter((entry) => entry.kind === "statement").length, "statement changed", "statements changed");
  count(report.changed.filter((entry) => entry.kind === "example-steps").length, "Example changed", "Examples changed");
  count(report.changed.filter((entry) => entry.kind === "test" || entry.kind === "test-rewritten" || entry.kind === "status").length, "linked test changed", "linked tests changed");
  count(report.moved.length, "moved or renamed", "moved or renamed");
  count(report.notCompared.length, "file not compared", "files not compared");
  if (report.failed !== null) parts.push("the comparison failed");
  return parts.length === 0 ? "" : ` Against ${report.ref}: ${parts.join(", ")}.`;
}

/**
 * A test seam: functions called before the comparison starts and before its block is printed. A test sets one to make
 * the comparison fail and see that the check's own report and exit code stay as they are.
 */
export const comparisonSeam: { beforeCompare: (() => void) | undefined; beforeFormat: (() => void) | undefined } = { beforeCompare: undefined, beforeFormat: undefined };

/**
 * The comparison of `check --base`: the working tree's index first, then the base's with the working tree's entries
 * for the files whose bytes are the same. `config` is the configuration the check uses; the base's is its own.
 * Nothing it throws reaches the check: a failure is stated in the section and changes no exit code.
 */
export function compareGuaranteesWithBase(ts: () => TypeScript, root: string, base: LockBase, config: Config | undefined): BaseReport {
  const { ref, revision } = base;
  // An unreadable revision is the lock comparison's E_ENVIRONMENT; it is not said twice.
  if ("problem" in revision) return emptyBaseReport(ref, null);
  try {
    comparisonSeam.beforeCompare?.();
    const compiler = ts();
    const branch = span("base-compare.branch-index", () => buildGuaranteeIndex(compiler, workingTreeSource(root), config ? { config: { config, file: null } } : {}));
    const outside = span("base-compare.skip-worktree", () => skipWorktreePaths(root));
    if ("problem" in branch) return emptyBaseReport(ref, revision.sha, [{ side: "branch", file: branch.file, reason: `${branch.problem}; nothing was compared` }]);
    const before = span("base-compare.base-index", () => buildGuaranteeIndex(compiler, revision.source, { reuse: branch }));
    if ("problem" in before) return emptyBaseReport(ref, revision.sha, [{ side: "base", file: before.file, reason: `${before.problem}; nothing was compared` }]);
    const working = workingTreeSource(root);
    const onDisk = (file: string) => { const found = working.entry(file); return typeof found === "object" && "kind" in found && found.kind === "file"; };
    return span("base-compare.compare", () => compareIndexes(ref, revision.sha, before, branch, { outsideWorkingTree: "problem" in outside ? new Set() : outside, onDisk }));
  } catch (cause) {
    return emptyBaseReport(ref, revision.sha, [], cause instanceof Error ? cause.message : String(cause));
  }
}
