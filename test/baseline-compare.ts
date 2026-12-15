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

/** A missing, outdated or weak review that `"review": "require"` makes an error. */
const REVIEW_ERROR = /^E_REVIEW_(MISSING|STALE|WEAK)$/;

/**
 * The order this build documents, made from the check's order (1.0.1's): the review errors moved, in their order, to
 * directly after the last other error; without another error or without a review error, nothing moves. Computed here,
 * independently of the harness.
 */
export function reviewErrorsAfterOthers<T>(items: readonly T[], codeOf: (item: T) => string, isError: (item: T) => boolean): T[] {
  const review = (item: T) => REVIEW_ERROR.test(codeOf(item));
  const rest = items.filter((item) => !review(item));
  const last = rest.findLastIndex(isError);
  if (last < 0) return [...items];
  return [...rest.slice(0, last + 1), ...items.filter(review), ...rest.slice(last + 1)];
}

/**
 * A text report (check or gate) with its diagnostics in the order this build documents. A diagnostic is a line
 * `CODE: …` with the indented lines under it; every other line (blank lines between the gate's blocks, the omitted line,
 * the summary) stays where it is, and the diagnostics fill the places diagnostics had. Text does not show a severity:
 * `errorCodes` are the codes that are errors in this report (a lint code can be raised to one), read from its JSON.
 */
export function reviewErrorsAfterOthersInText(text: string, errorCodes: ReadonlySet<string>): string {
  const pieces: { code: string | null; lines: string[] }[] = [];
  for (const line of text.split("\n")) {
    const head = /^([EW]_[A-Z_]+): /.exec(line);
    if (head) pieces.push({ code: head[1], lines: [line] });
    else if (/^\s+\S/.test(line) && pieces.at(-1)?.code) pieces.at(-1)!.lines.push(line);
    else pieces.push({ code: null, lines: [line] });
  }
  const diagnostics = pieces.filter((piece) => piece.code !== null);
  const ordered = reviewErrorsAfterOthers(diagnostics, (piece) => piece.code!, (piece) => errorCodes.has(piece.code!));
  let next = 0;
  return pieces.map((piece) => (piece.code === null ? piece : ordered[next++])).flatMap((piece) => piece.lines).join("\n");
}

/**
 * A JSON report of 1.0.1 (stdout) with its `diagnostics` in the order this build documents, serialised as the CLI
 * serialises a report (two-space indent, a final newline), with every key in its place: the bytes this build must print.
 * Re-serialising 1.0.1's report unchanged must first give its bytes back, so that the comparison is of bytes, not of
 * parsed values.
 */
export function jsonWithReviewErrorsAfterOthers(stdout: string): string {
  const serialise = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const report = JSON.parse(stdout) as { diagnostics: { code: string; severity: string }[] };
  assert.equal(serialise(report), stdout, "1.0.1's JSON re-serialised unchanged is its own bytes");
  return serialise({ ...report, diagnostics: reviewErrorsAfterOthers(report.diagnostics, ({ code }) => code, ({ severity }) => severity === "error") });
}
