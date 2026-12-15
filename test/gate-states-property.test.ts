import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { runCheck } from "../src/check.ts";
import { loadConfig } from "../src/config.ts";
import { discoverDesigns, discoverSources } from "../src/discovery.ts";
import { gateTrace, identifiedCheck } from "../src/gate.ts";
import { useCheckedStates } from "../src/gate-session.ts";
import { fileClock } from "../src/gate-snapshot.ts";
import { formatGateReport } from "../src/gate-report.ts";
import { runCli } from "../src/main.ts";
import { contract, mdx, scratchDirectory, writeFile } from "./helpers.ts";

// The oracle of the gate's checked states: whenever a Stop answers without running the check — from a state checked
// before, or because nothing changed since the session started — a full check of the project run right then gives
// exactly the errors (and the report) the answer used, and the gate's exit code and feedback are those of the same
// gate with checked states turned off. Random edits of a small monorepo of two projects that share a package.

const repositoryRoot = path.join(import.meta.dirname, "..");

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
  return { chance: (p: number) => next() < p, int, pick: <T>(items: readonly T[]): T => items[int(items.length)] };
}
type Random = ReturnType<typeof random>;

const APPS = ["a", "b"] as const;
type App = (typeof APPS)[number];

/** What the tests need besides the smallest default library (`lib: ["es5"]`, no `@types`), which keeps a check fast. */
const LIB = 'declare module "node:test" {\n  export function describe(name: string, body: () => void): void;\n  export function it(name: string, body: () => void): void;\n}\n';

const DESIGNS = [
  mdx(contract("Runner", "run(): number;", "@invariant i0 Runs.", "@invariant i1 Returns a number.")),
  mdx(contract("Runner", "run(): number;", "@invariant i0 Runs.", "@invariant i1 Returns a number.", "@invariant i2 Returns soon.")),
  mdx(contract("Runner", "run(): number;", "@invariant i0 Runs once.", "@invariant i1 Returns a number.")),
  mdx(contract("Runner", "run(): number;", "@invariant i0 Runs."), contract("Other", "go(): void;", "@invariant o0 Goes.")),
  "# Module\n\n```ts design\nexport interface Broken {\n```\n",
];
const IMPLEMENTATIONS = [
  'import type { Value } from "shared";\n\n/** @implements Runner */\nexport class Impl {\n  run(): Value {\n    return 1;\n  }\n}\n',
  'import type { Value } from "shared";\n\n/** @implements Runner */\nexport class Impl {\n  run(): Value {\n    return 2;\n  }\n}\n',
  // The same size as the first two, and an error.
  'import type { Value } from "shared";\n\n/** @implements Runner */\nexport class Impl {\n  run(): Value {\n    return x;\n  }\n}\n',
  'import type { Value } from "shared";\n\nexport class Impl {\n  run(): Value {\n    return 1;\n  }\n}\n',
  'import type { Value } from "shared";\n\n/** @implements Runner */\nexport class Impl {\n  run(): Value {\n    return "one";\n  }\n}\n',
  '/** @implements Runner */\nexport class Impl {\n  run(): number {\n    return 1;\n  }\n}\n\n/** @implements Other */\nexport class Go {\n  go(): void {}\n}\n',
];
/**
 * The first two import a script the compiler resolves (it is there) and never reads (`allowJs` is off): whether it is
 * there, a file, decides whether the import is broken.
 */
const TESTS = [
  'import { describe, it } from "node:test";\nimport "../../vendor/x.js";\nimport { Impl } from "./impl.ts";\n\n/** @tests Runner */\ndescribe("Runner", () => {\n  /** @covers i0 */\n  it("runs", () => { new Impl().run(); });\n  /** @covers i1 */\n  it("returns", () => { new Impl().run(); });\n});\n',
  'import { describe, it } from "node:test";\nimport "../../vendor/x.js";\nimport { Impl } from "./impl.ts";\n\n/** @tests Runner */\ndescribe("Runner", () => {\n  /** @covers i0 */\n  it("runs", () => { new Impl().run(); });\n});\n',
  'import { describe, it } from "node:test";\nimport { Impl } from "./impl.ts";\n\n/** @tests Runner */\ndescribe("Runner", () => {\n  /** @covers i0 i1 i2 */\n  it("runs", () => { new Impl().run(); });\n});\n',
  'import { describe, it } from "node:test";\nimport { Impl } from "./gone.ts";\n\n/** @tests Runner */\ndescribe("Runner", () => {\n  /** @covers i0 */\n  it("runs", () => { new Impl().run(); });\n  /** @covers i1 */\n  it("returns", () => { new Impl().run(); });\n});\n',
];
const HELPERS = [
  "export function helper(): number {\n  return 1;\n}\n", "export function helper(): number {\n  return 2;\n}\n", "export const helper = 1;\n",
  'import type { Extra } from "extra";\n\nexport function helper(): Extra {\n  return 1;\n}\n',
];
/** A package found at the top of the repository, or nearer, in an app's own `node_modules`. */
const EXTRAS = ["export type Extra = number;\n", "export type Extra = string;\n", "export type Extra = 1;\n"];
const IGNORES = ["helper.ts\n", "", "other.ts\n"];
const GENERATED = ["export const generated = 1;\n", 'export const generated: number = "x";\n', "export const generated = 2;\n"];
const VALUES = ["export type Value = number;\n", "export type Value = string;\n", "export type Value = 1 | 2;\n", "export type Value = Missing;\n"];
/** The packages an app's `shared` link may point to: `shared3` holds the same files as `shared` (hard links) under another real path. */
const PACKAGES = ["shared", "shared2", "shared3"] as const;
type Package = (typeof PACKAGES)[number];
const CONFIGS = [
  { version: 1, review: "off", coverage: "require", exclude: ["**/node_modules/**", "**/gen/**"] },
  { version: 1, review: "off", coverage: "warn", exclude: ["**/node_modules/**", "**/gen/**"] },
  { version: 1, review: "require", coverage: "require", exclude: ["**/node_modules/**", "**/gen/**"] },
  { version: 1, review: "warn", coverage: "require", exclude: ["**/node_modules/**", "**/gen/**"] },
];
/** The configuration as written: each of the above, and one that is not JSON (repaired by the next write of another). */
const CONFIG_TEXTS = [...CONFIGS.map((config) => JSON.stringify(config)), '{ "version": 1, "review": '];
/** A second design, a second test of the first, and a file deep in a new directory the `gen/**` glob covers. */
const NEXT_DESIGN = mdx(contract("Next", "next(): number;", "@invariant n0 Is next."));
const MORE_TEST = 'import { describe, it } from "node:test";\nimport { Impl } from "../impl.ts";\n\n/** @tests Runner */\ndescribe("Runner more", () => {\n  /** @covers i1 */\n  it("returns again", () => { new Impl().run(); });\n});\n';
const TSCONFIGS = [
  { extends: "../../tsconfig.base.json", include: ["src/**/*.ts", "gen/**/*.ts", "../../packages/shared/lib.d.ts"] },
  { extends: "../../tsconfig.base.json", include: ["src/**/*.ts", "../../packages/shared/lib.d.ts"] },
];
const BASES = [
  { compilerOptions: { strict: true, lib: ["es5"], types: [], target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, allowImportingTsExtensions: true } },
  { compilerOptions: { strict: false, lib: ["es5"], types: [], target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, allowImportingTsExtensions: true } },
];

function git(root: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

/** The monorepo: two apps, each linking a shared package whose declarations are built into an ignored `dist`. */
function monorepo(t: TestContext): string {
  const top = scratchDirectory(t, "gate-states");
  writeFile(top, ".gitignore", "node_modules/\ndist/\ngen/\n");
  writeFile(top, "README.md", "Two apps.\n");
  writeFile(top, "tsconfig.base.json", JSON.stringify(BASES[0]));
  for (const name of ["shared", "shared2"]) {
    writeFile(top, `packages/${name}/package.json`, JSON.stringify({ name: "shared", version: "1.0.0", types: "dist/index.d.ts" }));
    writeFile(top, `packages/${name}/src/index.ts`, VALUES[0]);
    writeFile(top, `packages/${name}/dist/index.d.ts`, VALUES[name === "shared" ? 0 : 1]);
  }
  writeFile(top, "packages/shared/lib.d.ts", LIB);
  fs.mkdirSync(path.join(top, "packages/shared3/dist"), { recursive: true });
  fs.linkSync(path.join(top, "packages/shared/package.json"), path.join(top, "packages/shared3/package.json"));
  fs.linkSync(path.join(top, "packages/shared/dist/index.d.ts"), path.join(top, "packages/shared3/dist/index.d.ts"));
  writeFile(top, "node_modules/extra/package.json", JSON.stringify({ name: "extra", version: "1.0.0", types: "index.d.ts" }));
  writeFile(top, "node_modules/extra/index.d.ts", EXTRAS[0]);
  for (const app of APPS) {
    const root = path.join(top, "apps", app);
    writeFile(root, "package.json", JSON.stringify({ private: true, type: "module" }));
    writeFile(root, "tsconfig.json", JSON.stringify(TSCONFIGS[0]));
    // One app requires reviews and the other warns about them, from the start: their findings reach stored reports.
    writeFile(root, ".cage/config.json", JSON.stringify(CONFIGS[app === "a" ? 2 : 3]));
    writeFile(root, "src/m/m.cage.mdx", DESIGNS[0]);
    writeFile(root, "src/m/impl.ts", IMPLEMENTATIONS[0]);
    writeFile(root, "src/m/impl.test.ts", TESTS[0]);
    // One app reads the package at the top from the start: an app's own package can win over it later.
    writeFile(root, "src/m/helper.ts", HELPERS[app === "a" ? 0 : 3]);
    writeFile(root, "src/m/.cageignore", IGNORES[0]);
    writeFile(root, "gen/extra.ts", GENERATED[0]);
    writeFile(root, "vendor/x.js", "export const x = 1;\n");
    fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
    fs.symlinkSync(path.join(top, "packages/shared"), path.join(root, "node_modules/shared"));
    fs.symlinkSync(path.join(repositoryRoot, "node_modules/typescript"), path.join(root, "node_modules/typescript"));
  }
  git(top, "init", "--quiet", "--initial-branch=main");
  git(top, "add", "-A");
  git(top, "commit", "--quiet", "-m", "start");
  return top;
}

/** A full check of the project as the gate runs it, independent of anything the gate keeps. */
function fullCheck(root: string) {
  const { config, diagnostics } = loadConfig(root);
  const options = {
    root, tsconfig: config.tsconfig, designImportableTypes: config.designImportableTypes, designPatterns: config.designs, problems: diagnostics,
    designs: diagnostics.length > 0 ? [] : discoverDesigns(root, config),
    sources: diagnostics.length > 0 ? { implementations: [], tests: [] } : discoverSources(root, config),
    testAdapter: config.testAdapter, coverage: config.coverage, examples: config.examples, lint: config.lint,
    reviewScope: { ...config.reviewDependencies, exclude: [...config.exclude, ...config.reviewDependencies.exclude] },
  };
  return identifiedCheck(root, (sources) => runCheck(options, "implementation", { review: config.review, ...sources }));
}

/**
 * Returns once the file system stamps a write later than every write made before the call. macOS stamps a write from
 * a fine clock; Linux stamps it with the time of the kernel's last tick (milliseconds apart), so a Stop or session
 * start that begins within the tick of a step's last write cannot tell that write from one made during its run, and
 * rightly keeps no state from it. A Stop hook begins long after the edits before it: the liveness below is about one
 * that begins after the clock moved on.
 */
function afterTheClockMoves(directory: string): void {
  const written = fileClock(directory);
  while (fileClock(directory) <= written);
}

interface Answer { code: number; feedback: string; trace: typeof gateTrace }

/** The CLI in this process, with `tmp` as the system temporary directory. */
function cli(root: string, tmp: string, input: object, states: boolean): Answer {
  const before = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  useCheckedStates(states);
  let feedback = "";
  try {
    const code = runCli(["gate", "--root", root], { cwd: root, stdin: JSON.stringify(input), stdout: (text) => (feedback += text), stderr: (text) => (feedback += text) });
    return { code, feedback, trace: gateTrace };
  } finally {
    useCheckedStates(true);
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
}

/** Another command of the CLI in this process, as a person runs it in the project. */
function cliIn(root: string, ...args: string[]): { code: number; stdout: string } {
  let stdout = "";
  const code = runCli(args, { cwd: root, stdout: (text) => (stdout += text), stderr: () => {} });
  return { code, stdout };
}

/**
 * Records reviews of every contract the app's designs hold now, a finding weak where `weak` says so: later edits
 * make them stale, and a contract that appears has none. The exit code of `review --record`, or undefined when there
 * was nothing to record.
 */
function recordReviews(world: World, app: App, weak: (index: number) => boolean, only?: readonly string[]): number | undefined {
  const root = appRoot(world, app);
  const designs = ["src/m/m.cage.mdx", "src/n/n.cage.mdx"].map((file) => (fs.statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(path.join(root, file), "utf8") : "")).join("\n");
  const names = ["Runner", "Other", "Next"].filter((name) => designs.includes(`interface ${name}`) && (only === undefined || only.includes(name)));
  if (names.length === 0) return undefined;
  const packet = cliIn(root, "review", ...names, "--format", "json");
  if (packet.code !== 0) return undefined;
  const contracts = (JSON.parse(packet.stdout) as { contracts?: { contract: string; fingerprint: string; invariants: { id: string }[] }[] }).contracts ?? [];
  let index = 0;
  const verdicts = contracts.map(({ contract: name, fingerprint, invariants }) => ({
    contract: name,
    fingerprint,
    findings: (invariants.length > 0 ? invariants.map(({ id }) => id) : [null]).map((invariant) => ({
      invariant, assessment: weak(index++) ? "weak" : "adequate", reason: "Judged.", evidence: "src/m/impl.test.ts:1", suggestedChange: null,
    })),
  }));
  if (verdicts.length === 0) return undefined;
  const file = path.join(world.verdicts, `verdicts-${world.serial++}.json`);
  fs.writeFileSync(file, JSON.stringify({ version: 1, verdicts }));
  return cliIn(root, "review", "--record", file).code;
}

/** What a step touched: the apps that may read it. */
type Scope = App[];

interface World {
  top: string;
  /** Where verdict files are written: outside the repository. */
  verdicts: string;
  rng: Random;
  links: Record<App, Package>;
  commits: string[];
  serial: number;
}

const appRoot = (world: World, app: App) => path.join(world.top, "apps", app);
/** The apps whose link leads to the package's files: `shared3`'s are `shared`'s. */
const readers = (world: World, target: "shared" | "shared2"): Scope => APPS.filter((app) => (world.links[app] === "shared2") === (target === "shared2"));

/** Writes one of the variants, a different one when it can. */
function variant(world: World, file: string, variants: readonly string[]): void {
  const absolute = path.join(world.top, file);
  // A directory where the file was (a step below makes one) is a file again.
  if (fs.statSync(absolute, { throwIfNoEntry: false })?.isDirectory()) fs.rmSync(absolute, { recursive: true });
  const now = fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : undefined;
  const others = variants.filter((text) => text !== now);
  writeFile(world.top, file, world.rng.pick(others.length > 0 ? others : variants));
}

/** One random step: what it did, and the apps that may read what it changed. */
function step(world: World): { what: string; scope: Scope } {
  const { rng, top } = world;
  const app = rng.pick(APPS);
  const at = (file: string) => `apps/${app}/${file}`;
  switch (rng.int(33)) {
    case 0: case 1: variant(world, at("src/m/impl.ts"), IMPLEMENTATIONS); return { what: `${app}: implementation`, scope: [app] };
    case 2: case 3: variant(world, at("src/m/impl.test.ts"), TESTS); return { what: `${app}: test`, scope: [app] };
    case 4: variant(world, at("src/m/m.cage.mdx"), DESIGNS); return { what: `${app}: design`, scope: [app] };
    case 5: variant(world, at("src/m/helper.ts"), HELPERS); return { what: `${app}: helper`, scope: [app] };
    case 6: variant(world, at("src/m/.cageignore"), IGNORES); return { what: `${app}: .cageignore`, scope: [app] };
    case 7: variant(world, at("gen/extra.ts"), GENERATED); return { what: `${app}: ignored generated file`, scope: [app] };
    case 8: {
      // Written in place: `shared3` sees the bytes `shared` holds.
      const target = rng.pick(["shared", "shared2"] as const);
      variant(world, `packages/${target}/dist/index.d.ts`, VALUES);
      return { what: `${target}: built declarations`, scope: readers(world, target) };
    }
    case 9: {
      world.links[app] = rng.pick(PACKAGES.filter((name) => name !== world.links[app]));
      const link = path.join(appRoot(world, app), "node_modules/shared");
      fs.rmSync(link);
      fs.symlinkSync(path.join(top, "packages", world.links[app]), link);
      return { what: `${app}: package link to ${world.links[app]}`, scope: [app] };
    }
    case 10: {
      // Renamed away and back: the test's import breaks while it is away.
      const from = path.join(appRoot(world, app), "src/m/impl.ts");
      const to = path.join(appRoot(world, app), "src/m/renamed.ts");
      if (fs.existsSync(from)) fs.renameSync(from, to);
      else if (fs.existsSync(to)) fs.renameSync(to, from);
      return { what: `${app}: rename`, scope: [app] };
    }
    case 11: {
      const file = path.join(appRoot(world, app), "src/m/impl.test.ts");
      if (fs.existsSync(file)) fs.chmodSync(file, (fs.statSync(file).mode & 0o777) ^ 0o100);
      return { what: `${app}: mode`, scope: [app] };
    }
    case 12: {
      // The same bytes written again with the old modification time: only the change time moved.
      const file = path.join(appRoot(world, app), "src/m/helper.ts");
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
        const { atime, mtime } = fs.statSync(file);
        fs.writeFileSync(file, fs.readFileSync(file));
        fs.utimesSync(file, atime, mtime);
      }
      return { what: `${app}: rewrite with the old time`, scope: [app] };
    }
    case 13: {
      const directory = path.join(appRoot(world, app), "src/m/sub");
      if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true });
      else writeFile(directory, "n.ts", "export function n(): number {\n  return 1;\n}\n");
      return { what: `${app}: new or removed directory`, scope: [app] };
    }
    case 14: {
      const file = path.join(appRoot(world, app), "src/m/impl.test.ts");
      if (fs.existsSync(file)) fs.rmSync(file);
      else writeFile(appRoot(world, app), "src/m/impl.test.ts", TESTS[0]);
      return { what: `${app}: test deleted or added`, scope: [app] };
    }
    case 15: writeFile(appRoot(world, app), `notes-${world.serial++}.txt`, "Untracked.\n"); return { what: `${app}: untracked file at the root`, scope: [app] };
    case 16: variant(world, at(".cage/config.json"), CONFIG_TEXTS); return { what: `${app}: configuration`, scope: [app] };
    case 17: variant(world, at("tsconfig.json"), TSCONFIGS.map((config) => JSON.stringify(config))); return { what: `${app}: tsconfig`, scope: [app] };
    case 18: variant(world, "tsconfig.base.json", BASES.map((config) => JSON.stringify(config))); return { what: "tsconfig extended by both", scope: [...APPS] };
    case 19: {
      // Nothing either app reads: a tracked source the declarations are not built from, a note outside both, a README.
      const which = rng.int(3);
      if (which === 0) variant(world, "packages/shared/src/index.ts", VALUES);
      else if (which === 1) writeFile(top, `notes/${world.serial++}.txt`, "Untracked.\n");
      else fs.appendFileSync(path.join(top, "README.md"), "More.\n");
      return { what: "outside both apps", scope: [] };
    }
    case 20: {
      git(top, "add", "-A");
      git(top, "commit", "--quiet", "--allow-empty", "-m", `step ${world.serial++}`);
      world.commits.push(git(top, "rev-parse", "HEAD").trim());
      return { what: "commit", scope: [] };
    }
    case 21: {
      // The tracked files of an earlier commit, or of the last one under one app.
      if (rng.chance(0.5) && world.commits.length > 0) {
        git(top, "checkout", "--quiet", rng.pick(world.commits), "--", ".");
        return { what: "checkout of an earlier commit", scope: [...APPS] };
      }
      git(top, "checkout", "--quiet", "HEAD", "--", `apps/${app}`);
      return { what: `${app}: revert to the last commit`, scope: [app] };
    }
    case 22: variant(world, "node_modules/extra/index.d.ts", EXTRAS); return { what: "a package at the top", scope: [...APPS] };
    case 23: {
      // A package nearer than the top one: what was a path not found is there, or is gone again.
      const directory = path.join(appRoot(world, app), "node_modules/extra");
      if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true });
      else {
        writeFile(directory, "package.json", JSON.stringify({ name: "extra", version: "1.0.0", types: "index.d.ts" }));
        writeFile(directory, "index.d.ts", rng.pick(EXTRAS));
      }
      return { what: `${app}: a package in its node_modules`, scope: [app] };
    }
    case 24: {
      // The script the tests only find: deleted, replaced by a directory, or back.
      const file = path.join(appRoot(world, app), "vendor/x.js");
      const kind = fs.statSync(file, { throwIfNoEntry: false });
      if (kind?.isFile()) {
        fs.rmSync(file);
        if (rng.chance(0.5)) {
          writeFile(file, "README.md", "Not a script.\n");
          return { what: `${app}: a file only found, replaced by a directory`, scope: [app] };
        }
        return { what: `${app}: a file only found, deleted`, scope: [app] };
      }
      fs.rmSync(file, { recursive: true, force: true });
      writeFile(appRoot(world, app), "vendor/x.js", "export const x = 1;\n");
      return { what: `${app}: a file only found, back`, scope: [app] };
    }
    case 25: {
      // A design or test file replaced by a link to the same bytes, or the link by the file: discovery skips links.
      const name = rng.pick(["m.cage.mdx", "impl.test.ts"]);
      const file = path.join(appRoot(world, app), "src/m", name);
      const kind = fs.lstatSync(file, { throwIfNoEntry: false });
      if (kind === undefined) return { what: `${app}: no ${name} to link`, scope: [] };
      if (kind.isSymbolicLink()) {
        const bytes = fs.readFileSync(file);
        fs.rmSync(file);
        fs.writeFileSync(file, bytes);
        return { what: `${app}: ${name} a file again`, scope: [app] };
      }
      if (!kind.isFile()) return { what: `${app}: ${name} is neither`, scope: [] };
      // The target lies outside both apps, where neither discovers it.
      const target = path.join(top, "linked", app, name);
      writeFile(path.dirname(target), name, fs.readFileSync(file, "utf8"));
      fs.rmSync(file);
      fs.symlinkSync(target, file);
      return { what: `${app}: ${name} replaced by a link to the same bytes`, scope: [app] };
    }
    case 26: {
      const file = path.join(appRoot(world, app), "src/n/n.cage.mdx");
      if (fs.existsSync(file)) fs.rmSync(path.dirname(file), { recursive: true });
      else writeFile(appRoot(world, app), "src/n/n.cage.mdx", NEXT_DESIGN);
      return { what: `${app}: a new design, or gone`, scope: [app] };
    }
    case 27: {
      const file = path.join(appRoot(world, app), "src/m/more/more.test.ts");
      if (fs.existsSync(file)) fs.rmSync(path.dirname(file), { recursive: true });
      else writeFile(appRoot(world, app), "src/m/more/more.test.ts", MORE_TEST);
      return { what: `${app}: a new test file linking an invariant, or gone`, scope: [app] };
    }
    case 28: {
      const directory = path.join(appRoot(world, app), "gen/x");
      if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true });
      else writeFile(directory, "y/z/deep.ts", rng.pick(GENERATED).replace("generated", "deep"));
      return { what: `${app}: a new directory three levels down that a glob covers, or gone`, scope: [app] };
    }
    case 29: {
      // The helper replaced by a directory or by a link to other bytes, or a file again.
      const file = path.join(appRoot(world, app), "src/m/helper.ts");
      const kind = fs.lstatSync(file, { throwIfNoEntry: false });
      if (kind?.isFile()) {
        fs.rmSync(file);
        if (rng.chance(0.5)) {
          writeFile(file, "inner.ts", "export const inner = 1;\n");
          return { what: `${app}: helper replaced by a directory`, scope: [app] };
        }
        const target = path.join(top, "linked", app, "helper.ts");
        writeFile(path.dirname(target), "helper.ts", rng.pick(HELPERS));
        fs.symlinkSync(target, file);
        return { what: `${app}: helper replaced by a link`, scope: [app] };
      }
      fs.rmSync(file, { recursive: true, force: true });
      writeFile(appRoot(world, app), "src/m/helper.ts", rng.pick(HELPERS));
      return { what: `${app}: helper a file again`, scope: [app] };
    }
    case 30: case 31: {
      const recorded = recordReviews(world, app, () => rng.chance(0.3));
      return recorded === undefined ? { what: `${app}: no review to record`, scope: [] } : { what: `${app}: reviews recorded (${recorded})`, scope: [app] };
    }
    default:
      return { what: "nothing", scope: [] };
  }
}

const SESSION_STEPS = Number(process.env.CAGE_GATE_PROPERTY_STEPS ?? 60);
const SEEDS = Number(process.env.CAGE_GATE_PROPERTY_SEEDS ?? 4);

/** @tests Cli
 * @covers gate-checked-states gate */
test("on random edits of a monorepo, every answer from a checked state or an unchanged start is what a full check gives, and the gate answers as without checked states", (t) => {
  const kinds = new Map<string, number>();
  /** How many answers from a checked state held each review finding: missing, stale and weak, as errors and warnings. */
  const reviewCodes: Record<string, number> = Object.fromEntries(["E_REVIEW_MISSING", "E_REVIEW_STALE", "E_REVIEW_WEAK", "W_REVIEW_MISSING", "W_REVIEW_STALE", "W_REVIEW_WEAK"].map((code) => [code, 0]));
  const counts = { steps: 0, answers: 0, check: 0, stored: 0, unchanged: 0, strict: 0, otherOnly: 0, otherOnlyServed: 0, starts: 0, moved: 0, invariantsUnknown: 0 };
  const sync = process.env.CAGE_GATE_SYNC_WORKER;
  process.env.CAGE_GATE_SYNC_WORKER = "1";
  t.after(() => {
    if (sync === undefined) delete process.env.CAGE_GATE_SYNC_WORKER;
    else process.env.CAGE_GATE_SYNC_WORKER = sync;
  });
  for (let seed = 1; seed <= SEEDS; seed++) {
    const top = monorepo(t);
    const withStates = scratchDirectory(t, "gate-states-tmp");
    const without = scratchDirectory(t, "gate-states-off");
    const world: World = { top, verdicts: scratchDirectory(t, "gate-states-verdicts"), rng: random(seed), links: { a: "shared", b: "shared" }, commits: [git(top, "rev-parse", "HEAD").trim()], serial: 0 };
    // Reviews from the start, the first finding of each app weak; committed, so that a checkout keeps them. The app
    // that warns has a second design whose contract is not reviewed.
    writeFile(appRoot(world, "b"), "src/n/n.cage.mdx", NEXT_DESIGN);
    for (const app of APPS) assert.equal(recordReviews(world, app, (index) => index === 0, ["Runner"]), 0);
    git(top, "add", "-A");
    git(top, "commit", "--quiet", "-m", "reviews");
    world.commits.push(git(top, "rev-parse", "HEAD").trim());
    const sessions: Record<App, number> = { a: 0, b: 0 };
    const blocked: Record<App, boolean> = { a: false, b: false };
    /** Whether the app's last Stop left a state any later Stop may be answered from. */
    const settled: Record<App, boolean> = { a: false, b: false };
    const history: string[] = [];
    const start = (app: App) => {
      afterTheClockMoves(withStates);
      sessions[app]++;
      blocked[app] = false;
      settled[app] = false;
      counts.starts++;
      for (const [tmp, states] of [[withStates, true], [without, false]] as const) {
        const started = cli(appRoot(world, app), tmp, { session_id: `${app}-${sessions[app]}`, hook_event_name: "SessionStart", source: "startup" }, states);
        assert.equal(started.code, 0);
      }
    };
    for (const app of APPS) start(app);
    for (let index = 0; index < SESSION_STEPS; index++) {
      const { what, scope } = world.rng.chance(0.06) ? (() => {
        const app = world.rng.pick(APPS);
        start(app);
        return { what: `${app}: new session`, scope: [app] as Scope };
      })() : step(world);
      history.push(what);
      counts.steps++;
      afterTheClockMoves(withStates);
      const kind = what.replace(/^[ab]: /, "");
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
      for (const app of APPS) {
        const root = appRoot(world, app);
        const where = `seed ${seed}, step ${index}, ${app}:\n${history.map((line, at) => `  ${at}: ${line}`).join("\n")}`;
        const input = { session_id: `${app}-${sessions[app]}`, hook_event_name: "Stop", stop_hook_active: blocked[app] };
        const answer = cli(root, withStates, input, true);
        const reference = cli(root, without, input, false);
        assert.equal(answer.feedback, reference.feedback, `feedback, ${where}`);
        assert.equal(answer.code, reference.code, `exit code, ${where}`);
        const trace = answer.trace;
        assert.ok(trace, where);
        counts.answers++;
        counts[trace.answer]++;
        if (trace.answer === "stored" || trace.answer === "unchanged") {
          const now = fullCheck(root);
          assert.deepEqual(trace.errors, now.identified.errors, `errors, ${where}`);
          if (trace.answer === "stored") {
            if (trace.moved) counts.moved++;
            // A design error leaves the invariants not known: such a report too comes back as it was stored.
            if (trace.report?.counts.invariants === null) counts.invariantsUnknown++;
            for (const code of new Set(trace.report?.diagnostics.map((diagnostic) => diagnostic.code))) if (code in reviewCodes) reviewCodes[code]++;
            assert.deepEqual(trace.report, JSON.parse(JSON.stringify(now.report)), `report, ${where}`);
            assert.equal(formatGateReport(trace.report, "all"), formatGateReport(now.report, "all"), `feedback, ${where}`);
          }
        }
        // Liveness: a project whose last Stop was answered with what it read, and that read nothing this step changed,
        // is answered without a check.
        if (settled[app] && !scope.includes(app)) {
          counts.otherOnly++;
          assert.ok(trace.answer === "stored" || trace.answer === "unchanged", `an answer without a check, ${where}`);
          counts.otherOnlyServed++;
        }
        settled[app] = trace.answer !== "strict";
        blocked[app] = answer.code === 2;
      }
    }
  }
  const served = counts.stored + counts.unchanged;
  t.diagnostic(`${counts.steps} steps, ${counts.answers} Stops, ${counts.starts} session starts: ${counts.check} ran the check, ${counts.stored} answered from a checked state (${counts.moved} of them by content after their identities moved, ${counts.invariantsUnknown} with the invariants not known), ${counts.unchanged} unchanged, ${counts.strict} strict; ${Math.round((100 * served) / counts.answers)}% without a check; ${counts.otherOnlyServed} of ${counts.otherOnly} Stops after a step the project did not read answered without a check`);
  t.diagnostic(`review findings in answers from a checked state: ${Object.entries(reviewCodes).map(([code, count]) => `${code} ${count}`).join(", ")}`);
  t.diagnostic(`steps: ${[...kinds].sort(([a], [b]) => (a < b ? -1 : 1)).map(([kind, count]) => `${kind} ${count}`).join("; ")}`);
  assert.ok(counts.stored > 0 && counts.unchanged > 0 && counts.check > 0 && counts.invariantsUnknown > 0, JSON.stringify(counts));
  for (const [code, count] of Object.entries(reviewCodes)) assert.ok(count > 0, `no answer from a checked state held ${code}`);
});
