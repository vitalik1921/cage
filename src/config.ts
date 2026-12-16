import { defaultLint, resolveLint, validateLint, type LintConfig } from "./lint-config.ts";
import path from "node:path";
import type { Diagnostic } from "./diagnostic.ts";
import { stripBom, toProjectPath } from "./location.ts";
import { readTextFile } from "./file-view.ts";

/** Paths and glob patterns are relative to the project root and use `/`. */
export interface Config {
  version: 1;
  tsconfig: string;
  /** Exact project-relative file#export entries a design may import as types. */
  designImportableTypes: string[];
  designs: string[];
  implementations: string[];
  tests: string[];
  exclude: string[];
  testAdapter: "node:test" | "vitest";
  /** How `check` treats a contract without a fresh recorded review: not at all, as a warning, or as an error. */
  review: "off" | "warn" | "require";
  /** How `check` treats exported code of a designed module that nothing marks `@implements`: not at all, as a warning, or as an error. */
  coverage: "off" | "warn" | "require";
  /** Title links for Gherkin Examples, never a claim about assertions or execution. */
  examples: "off" | "warn" | "require";
  lint: false | LintConfig;
  /** How far a review's fingerprint follows the local files that implementations and tests import. */
  reviewDependencies: ReviewDependencies;
  /**
   * How many groups text `check` and `gate` show at most (JSON limits individual diagnostics); omitted violations are counted by code. What
   * matters most is kept: configuration and environment errors, then errors, then missing or outdated reviews. `"all"`
   * shows every one.
   */
  maxDiagnostics: number | "all";
  /**
   * Groups of checks that one entry point leaves out: `gate` reads `gate`, `check --staged` reads `preCommit`; every other
   * command ignores it. An excluded group is not run, exactly as its own setting turned off. Absent unless the file has it.
   */
  hooks?: Hooks;
  /**
   * The change workflow (`cage change`, the gate and the edit hooks): whether a change of the active promise needs a
   * design analysis (`design`, "require" by default), whether its new or changed rules need a semantic review of their
   * own (`review`: "changed"; "off" by default), and the project's Golden examples by path. Absent unless the file has it.
   */
  change?: ChangeSettings;
}

export interface ChangeSettings {
  design?: "require" | "warn" | "off";
  review?: "off" | "changed";
  golden?: { files: string[]; example: string }[];
}

/** The groups of checks an entry point may leave out: the configuration keys that already turn each off. */
export type CheckGroup = "coverage" | "review" | "examples" | "lint";

/** In the order a report names them. */
export const CHECK_GROUPS: readonly CheckGroup[] = ["coverage", "review", "examples", "lint"];

/** Per entry point, the groups it does not run. */
export interface Hooks {
  gate?: { exclude: CheckGroup[] };
  preCommit?: { exclude: CheckGroup[] };
}

/** The entry points that read `hooks`. */
export type Hook = keyof Hooks;

/** The groups `hook` excludes in `config`, in the order of `CHECK_GROUPS`; none without the block. */
export const excludedBy = (config: Config, hook: Hook): CheckGroup[] => CHECK_GROUPS.filter((group) => config.hooks?.[hook]?.exclude.includes(group) ?? false);

/** The configuration with `groups` turned off by their own settings: what an excluded group means, and all it means. */
export function withoutGroups(config: Config, groups: readonly CheckGroup[]): Config {
  return {
    ...config,
    coverage: groups.includes("coverage") ? "off" : config.coverage,
    review: groups.includes("review") ? "off" : config.review,
    examples: groups.includes("examples") ? "off" : config.examples,
    lint: groups.includes("lint") ? false : config.lint,
  };
}

/**
 * The bounds of the dependency part of a review's fingerprint. `depth`: import levels followed from an
 * implementation or test file (1 = its direct imports). `maxFiles`: dependency files fingerprinted per
 * contract. `exclude`: glob patterns of files neither fingerprinted nor followed, on top of `exclude`.
 * Configured bounds emit no scope-limit diagnostic; unreadable in-scope files remain errors.
 */
export interface ReviewDependencies {
  depth: number;
  maxFiles: number;
  exclude: string[];
}

export const DEFAULT_CONFIG_FILE = ".cage/config.json";

export const defaultConfig: Config = {
  version: 1,
  tsconfig: "tsconfig.json",
  designImportableTypes: [],
  designs: ["src/**/*.cage.mdx"],
  implementations: ["src/**/*.ts"],
  tests: ["src/**/*.test.ts", "tests/**/*.test.ts"],
  exclude: ["**/node_modules/**", "**/dist/**", "**/build/**", "**/coverage/**"],
  testAdapter: "node:test",
  review: "warn",
  coverage: "warn",
  examples: "warn",
  lint: defaultLint,
  reviewDependencies: { depth: 3, maxFiles: 40, exclude: [] },
  maxDiagnostics: 50,
};

/** The bound of `maxDiagnostics`: a report longer than this is for a machine, which reads the JSON with `"all"`. */
export const MAX_DIAGNOSTICS_LIMIT = 10000;

/** `maxDiagnostics` as written in the configuration or on the command line: a whole number from 0 to the bound, or "all". */
export const isMaxDiagnostics = (value: unknown): value is Config["maxDiagnostics"] => value === "all" || (Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_DIAGNOSTICS_LIMIT);

export interface LoadedConfig {
  config: Config;
  diagnostics: Diagnostic[];
}

/**
 * Loads `configPath` (relative to `root`), or `.cage/config.json` when it
 * exists, or the defaults. Fields left out of the file keep their defaults;
 * a given array replaces the default one.
 * @implements ConfigLoader
 */
export function loadConfig(root: string, configPath?: string): LoadedConfig {
  const { read, file } = readConfig(root, configPath);
  return configFrom(read, file);
}

/** What reading the configuration file gives, before it is parsed: the input of `configFrom`. */
export interface ConfigRead {
  read: { text: string } | "missing" | { problem: string };
  /** The project-relative path the diagnostics name. */
  file: string;
}

/** Reads `configPath` (relative to `root`), or `.cage/config.json`; `loadConfig` is this and `configFrom`. */
export function readConfig(root: string, configPath?: string): ConfigRead {
  const file = path.resolve(root, configPath ?? DEFAULT_CONFIG_FILE);
  try {
    return { read: { text: readTextFile(file) }, file: toProjectPath(root, file) };
  } catch (cause) {
    const missing = configPath === undefined && (cause as NodeJS.ErrnoException).code === "ENOENT";
    return { read: missing ? "missing" : { problem: (cause as Error).message }, file: toProjectPath(root, file) };
  }
}

/**
 * The configuration from what reading its file gave: its text, the file missing (the defaults), or why it could not
 * be read. `file` is the project-relative path the diagnostics name. `loadConfig` reads the disk with it; a reader of
 * another state of the project (a Git revision) gives it what that state holds.
 */
export function configFrom(read: { text: string } | "missing" | { problem: string }, file: string): LoadedConfig {
  const error = (message: string): Diagnostic => ({ code: "E_CONFIG", severity: "error", message, file });
  if (read === "missing") return { config: defaultConfig, diagnostics: [] };
  if ("problem" in read) return { config: defaultConfig, diagnostics: [error(`cannot read the configuration: ${read.problem}`)] };

  let value: unknown;
  try {
    value = JSON.parse(stripBom(read.text));
  } catch (cause) {
    return { config: defaultConfig, diagnostics: [error(`invalid JSON: ${(cause as Error).message}`)] };
  }

  const problems = validate(value);
  if (problems.length > 0) return { config: defaultConfig, diagnostics: problems.map(error) };
  const given = value as Partial<Config>;
  // The bounds are merged field by field: a configuration may raise one and keep the others.
  return { config: { ...defaultConfig, ...given, lint: resolveLint(given.lint), reviewDependencies: { ...defaultConfig.reviewDependencies, ...given.reviewDependencies } }, diagnostics: [] };
}

const isText = (value: unknown) => typeof value === "string" && value.trim() !== "";
const isTextList = (value: unknown) => Array.isArray(value) && value.every(isText);

const fields: Record<keyof Config, { expected: string; valid: (value: unknown) => boolean }> = {
  version: { expected: "1", valid: (value) => value === 1 },
  tsconfig: { expected: "a non-empty string", valid: isText },
  designImportableTypes: {
    expected: "an array of project-relative file#Export entries (no globs or parent traversal)",
    valid: (value) => Array.isArray(value) && value.every((entry) => typeof entry === "string" &&
      /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^#*?\\]+\.[cm]?tsx?#[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(entry)),
  },
  designs: { expected: "an array of non-empty strings", valid: isTextList },
  implementations: { expected: "an array of non-empty strings", valid: isTextList },
  tests: { expected: "an array of non-empty strings", valid: isTextList },
  exclude: { expected: "an array of non-empty strings", valid: isTextList },
  testAdapter: { expected: '"node:test" or "vitest"', valid: (value) => value === "node:test" || value === "vitest" },
  review: { expected: '"off", "warn" or "require"', valid: (value) => value === "off" || value === "warn" || value === "require" },
  coverage: { expected: '"off", "warn" or "require"', valid: (value) => value === "off" || value === "warn" || value === "require" },
  examples: { expected: '"off", "warn" or "require"', valid: (value) => value === "off" || value === "warn" || value === "require" },
  lint: { expected: "false or a core lint object", valid: value => validateLint(value).length === 0 },
  reviewDependencies: {
    expected: 'an object with "depth" (0–10), "maxFiles" (0–1000) and "exclude" (an array of non-empty strings), each optional',
    valid: (value) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      const { depth, maxFiles, exclude, ...rest } = value as Record<string, unknown>;
      const whole = (number: unknown, max: number) => number === undefined || (Number.isInteger(number) && (number as number) >= 0 && (number as number) <= max);
      return Object.keys(rest).length === 0 && whole(depth, 10) && whole(maxFiles, 1000) && (exclude === undefined || isTextList(exclude));
    },
  },
  maxDiagnostics: { expected: `a whole number from 0 to ${MAX_DIAGNOSTICS_LIMIT}, or "all"`, valid: isMaxDiagnostics },
  // Checked by `validateHooks`, which names the field inside it.
  hooks: { expected: "", valid: () => true },
  change: {
    expected: 'an object with "design" ("require", "warn" or "off"), "review" ("off" or "changed") and "golden" (an array of { "files": [patterns], "example": path }), each optional',
    valid: (value) => {
      if (!isObject(value)) return false;
      const { design, review, golden, ...rest } = value;
      const goldenValid = golden === undefined || (Array.isArray(golden) && golden.every((entry) => isObject(entry) && Object.keys(entry).sort().join() === "example,files" && isTextList(entry.files) && (entry.files as unknown[]).length > 0 && isText(entry.example)));
      return Object.keys(rest).length === 0 && (design === undefined || design === "require" || design === "warn" || design === "off") && (review === undefined || review === "off" || review === "changed") && goldenValid;
    },
  },
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const GROUP_LIST = '"coverage", "review", "examples" or "lint"';

/** What is wrong with `hooks`, one problem a message, each naming the field it is about. */
function validateHooks(value: unknown): string[] {
  if (!isObject(value)) return ['"hooks" must be an object with "gate" and/or "preCommit"'];
  const problems: string[] = [];
  for (const [hook, entry] of Object.entries(value)) {
    if (hook !== "gate" && hook !== "preCommit") {
      problems.push(`unknown field "hooks.${hook}"`);
      continue;
    }
    if (!isObject(entry) || !("exclude" in entry)) {
      problems.push(`"hooks.${hook}" must be an object with "exclude"`);
      continue;
    }
    for (const name of Object.keys(entry)) if (name !== "exclude") problems.push(`unknown field "hooks.${hook}.${name}"`);
    const { exclude } = entry;
    if (!Array.isArray(exclude) || !exclude.every((group) => typeof group === "string")) {
      problems.push(`"hooks.${hook}.exclude" must be an array of ${GROUP_LIST}`);
      continue;
    }
    const seen = new Set<string>();
    const repeated = new Set<string>();
    for (const group of exclude as string[]) {
      if (!(CHECK_GROUPS as readonly string[]).includes(group)) problems.push(`"hooks.${hook}.exclude" names an unknown group ${JSON.stringify(group)}; expected ${GROUP_LIST}`);
      else if (seen.has(group) && !repeated.has(group)) {
        problems.push(`"hooks.${hook}.exclude" names ${JSON.stringify(group)} more than once`);
        repeated.add(group);
      }
      seen.add(group);
    }
  }
  return problems;
}

function validate(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return ["not a JSON object"];
  const problems: string[] = [];
  if (!("version" in value)) problems.push('"version" must be 1');
  for (const [name, fieldValue] of Object.entries(value)) {
    if (name === "lint") { problems.push(...validateLint(fieldValue)); continue; }
    if (name === "hooks") { problems.push(...validateHooks(fieldValue)); continue; }
    const field = Object.hasOwn(fields, name) ? fields[name as keyof Config] : undefined;
    if (!field) problems.push(`unknown field "${name}"`);
    else if (!field.valid(fieldValue)) problems.push(`"${name}" must be ${field.expected}`);
  }
  return problems;
}
