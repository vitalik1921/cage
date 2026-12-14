import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

const repository = path.join(import.meta.dirname, "..");

/** The fixed 1.0.1 release (`cage-baseline`); unlike `cage-stable` it never follows releases. */
export const BASELINE_CLI = path.join(repository, "node_modules/cage-baseline/dist/cli.js");
/** The working tree's CLI, run by Node without a build. */
export const CANDIDATE_CLI = path.join(repository, "src/cli.ts");

export interface ProcessRun { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

/** Runs a CLI entry point in its own process with `--root`, stdin given (empty by default). */
export function runCliProcess(cli: string, root: string, args: readonly string[], stdin = ""): ProcessRun {
  const run = spawnSync(process.execPath, [cli, ...args, "--root", root], { input: stdin, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
  if (run.error) throw run.error;
  return { status: run.status, signal: run.signal, stdout: run.stdout, stderr: run.stderr };
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * Removes a dot path from a parsed JSON document; `*` stands for every element
 * of an array or every value of an object. Returns how many values it removed.
 */
function removePath(value: Json, keys: readonly string[]): number {
  if (value === null || typeof value !== "object" || keys.length === 0) return 0;
  const [key, ...rest] = keys;
  const children: [string | number, Json][] = Array.isArray(value) ? value.map((item, index) => [index, item]) : Object.entries(value);
  let removed = 0;
  for (const [name, child] of children) {
    if (key !== "*" && String(name) !== key) continue;
    if (rest.length > 0) removed += removePath(child, rest);
    else if (!Array.isArray(value)) {
      delete value[name as string];
      removed++;
    }
  }
  return removed;
}

export interface SameOutputOptions {
  stdin?: string;
  /**
   * JSON paths in stdout (`a.b`, `diagnostics.*.field`) that the candidate may
   * add or change: each one a documented new field. Empty means byte equality.
   */
  ignoreJsonPaths?: readonly string[];
}

/**
 * Asserts that the baseline and the candidate CLI give the same exit code,
 * stdout and stderr for one command on one project.
 */
export function assertSameOutput(root: string, args: readonly string[], options: SameOutputOptions = {}, baseline = BASELINE_CLI, candidate = CANDIDATE_CLI): ProcessRun {
  const expected = runCliProcess(baseline, root, args, options.stdin);
  const actual = runCliProcess(candidate, root, args, options.stdin);
  const label = `cage ${args.join(" ")} on ${path.basename(root)}`;
  assert.equal(actual.signal, null, `${label}: candidate terminated by ${actual.signal}`);
  assert.equal(actual.status, expected.status, `${label}: exit code\n${actual.stderr}`);
  assert.equal(actual.stderr, expected.stderr, `${label}: stderr`);
  const ignored = options.ignoreJsonPaths ?? [];
  if (ignored.length === 0) {
    assert.equal(actual.stdout, expected.stdout, `${label}: stdout`);
    return actual;
  }
  const strip = (stdout: string, who: string) => {
    const document = JSON.parse(stdout) as Json;
    const removed = ignored.map(item => removePath(document, item.split(".")));
    return { document, removed, who };
  };
  const before = strip(expected.stdout, "baseline");
  const after = strip(actual.stdout, "candidate");
  // An ignored path that matches nothing in either output is a stale exception.
  ignored.forEach((item, index) => assert.ok(before.removed[index] + after.removed[index] > 0, `${label}: ignored path ${item} matches nothing`));
  assert.deepEqual(after.document, before.document, `${label}: stdout without ${ignored.join(", ")}`);
  return actual;
}
