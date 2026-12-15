import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { cli, copyFixture, scratchDirectory, writeFile } from "./helpers.ts";

// The gate's session-start record as a hook drives it: the CLI in processes of its own, with a temporary directory of the test.

const CLI = path.join(import.meta.dirname, "..", "src", "cli.ts");

/** A copy of a fixture committed in a Git repository of its own, with a configuration. */
export function repository(t: TestContext, config: object = { version: 1, review: "off" }, fixture = "vertical"): string {
  const root = copyFixture(t, fixture);
  writeFile(root, ".cage/config.json", JSON.stringify(config));
  git(root, "init", "--quiet", "--initial-branch=main");
  commit(root, "start");
  return root;
}

export function git(root: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

export const commit = (root: string, message: string) => {
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "--allow-empty", "-m", message);
};

/** A temporary directory of the test's own: the gate's records go there and nowhere else. */
export function temporary(t: TestContext): string {
  return scratchDirectory(t, "gate-tmp");
}

export interface Run { code: number | null; stdout: string; stderr: string }

/** The CLI in its own process, as a hook runs it, with the test's temporary directory and nothing of the gate's internal variables but `env`. */
function environment(tmp: string, env: Record<string, string>): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, ...env };
  for (const name of INTERNAL) if (!(name in env)) delete environment[name];
  return environment;
}

const INTERNAL = ["CAGE_PROFILE", "CAGE_GATE_WORKER", "CAGE_GATE_SESSION", "CAGE_GATE_SYNC_WORKER", "CAGE_GATE_WAIT_MS", "CAGE_GATE_WAIT_UNTIL", "CAGE_GATE_WORKERS", "CAGE_GATE_SLOT_WAIT_MS", "CAGE_GATE_WORKER_DELAY_MS", "CAGE_GATE_STOP_DELAY_MS"];

/** The same as `gate`, without waiting: the test acts while it runs. */
export function gateAsync(root: string, tmp: string, input: object, env: Record<string, string> = {}, ...args: string[]): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, "gate", "--root", root, ...args], { env: environment(tmp, env), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}

export function gate(root: string, tmp: string, input: object | string | undefined, env: Record<string, string> = {}, ...args: string[]): Run {
  const result = spawnSync(process.execPath, [CLI, "gate", "--root", root, ...args], { input: typeof input === "object" ? JSON.stringify(input) : (input ?? ""), env: environment(tmp, env), encoding: "utf8" });
  if (result.error) throw result.error;
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The SessionStart hook as `init` writes it; the baseline is computed before it returns unless `env` says otherwise. */
export const start = (root: string, tmp: string, session: string, env: Record<string, string> = { CAGE_GATE_SYNC_WORKER: "1" }, source: string | null = "startup", ...args: string[]) =>
  gate(root, tmp, { session_id: session, hook_event_name: "SessionStart", ...(source === null ? {} : { source }), cwd: root }, env, "--session-start", ...args);

export const stop = (root: string, tmp: string, session: string, env: Record<string, string> = {}, active = false, ...args: string[]) =>
  gate(root, tmp, { session_id: session, hook_event_name: "Stop", stop_hook_active: active }, env, ...args);

/** The gate's files in the temporary directory. */
export const files = (tmp: string, prefix = "cage-") => fs.readdirSync(tmp).filter((name) => name.startsWith(prefix)).sort();
/** How many checked states the gate keeps in the temporary directory, over every project and context. */
export const storedStates = (tmp: string) =>
  files(tmp, "cage-states-").reduce((sum, name) => sum + (JSON.parse(fs.readFileSync(path.join(tmp, name), "utf8")) as { states: unknown[] }).states.length, 0);
/** The record file of a session, or the only record when no session is named. */
export const recordOf = (tmp: string, session?: string) => {
  const names = files(tmp, "cage-session-").filter((file) => /^cage-session-[0-9a-f]+-[0-9a-f]+\.json$/.test(file));
  const name = session === undefined ? names[0] : names.find((file) => JSON.parse(fs.readFileSync(path.join(tmp, file), "utf8")).session === session);
  assert.ok(name, "a session record");
  return path.join(tmp, name);
};

/** Ends the delays of the runs that began theirs since `before` (`files(tmp, "cage-gate-delay-")`): each ends when its marker is gone. */
export const release = (tmp: string, before: readonly string[]) => {
  for (const name of files(tmp, "cage-gate-delay-")) if (!before.includes(name)) fs.rmSync(path.join(tmp, name), { force: true });
};

/**
 * Makes the session's worker look busy for as long as the test likes: its baseline set aside, and the note and claim
 * naming this process (alive) as the worker computing it. `restore` puts the baseline back. A held worker never
 * finishes early or late, whatever the machine's load.
 */
export function holdWorker(tmp: string, session: string): { restore: () => void } {
  const record = recordOf(tmp, session);
  const [note, claim, baseline] = [".worker.json", ".claim.json", ".baseline.json"].map((suffix) => record.replace(/\.json$/, suffix));
  const { token } = JSON.parse(fs.readFileSync(note, "utf8")) as { token: string };
  const aside = `${baseline}.held`;
  fs.renameSync(baseline, aside);
  for (const [file, value] of [[note, { token, pid: process.pid }], [claim, { pid: process.pid, state: "running", since: Date.now() }]] as const) {
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  }
  return { restore: () => fs.renameSync(aside, baseline) };
}

/** Removes the checked states the gate keeps, so that the next run checks. */
export const forgetStates = (tmp: string) => {
  for (const name of files(tmp, "cage-states-")) fs.rmSync(path.join(tmp, name));
};

/** How many times a profiled run looked for its record and baseline, and how long that took (ms), waits included. */
export function lookedForRecord(profile: string): { calls: number; ms: number } {
  let calls = 0;
  let ms = 0;
  const walk = (span: { name: string; calls: number; inclusiveSeconds: number; children: unknown[] }) => {
    if (span.name === "gate-record") [calls, ms] = [calls + span.calls, ms + span.inclusiveSeconds * 1000];
    else for (const child of span.children) walk(child as typeof span);
  };
  walk(JSON.parse(fs.readFileSync(profile, "utf8")).spans);
  return { calls, ms };
}

/** Waits until a delayed run of the gate is in its delay: it marks that with a file of its process. */
export async function delayed(tmp: string, before: readonly string[]): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!files(tmp, "cage-gate-delay-").some((name) => !before.includes(name))) {
    assert.ok(Date.now() < deadline, "the run did not reach its delay");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Whether the run whose profile is in `file` ran the check: the implementation phase is a span of every full check. */
export function ranCheck(file: string): boolean {
  const names: string[] = [];
  const walk = (span: { name: string; children: unknown[] }) => {
    names.push(span.name);
    for (const child of span.children) walk(child as { name: string; children: unknown[] });
  };
  walk(JSON.parse(fs.readFileSync(file, "utf8")).spans);
  return names.includes("implementation-phase");
}

/** Waits until a file is there; a worker writes it. */
export function waitFor(file: string, ms = 60_000): void {
  const deadline = Date.now() + ms;
  while (!fs.existsSync(file)) {
    assert.ok(Date.now() < deadline, `${file} did not appear`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

/** The reason the strict gate gives on its last line. */
export const reason = (run: Run) => /cage gate: every error blocks: (.*)\.\n$/.exec(run.stderr)?.[1];

/** Records an adequate verdict for every contract. */
export function recordReviews(root: string): void {
  const index = JSON.parse(cli(root, "review", "--all", "--format", "json").stdout) as { contracts: { contract: string; fingerprint: string; invariants: string[] }[] };
  const verdicts = index.contracts.map(({ contract, fingerprint, invariants }) => ({
    contract,
    fingerprint,
    findings: invariants.map((invariant) => ({ invariant, assessment: "adequate", reason: "Judged.", evidence: "a test", suggestedChange: null })),
  }));
  writeFile(root, "verdicts.json", JSON.stringify({ version: 1, verdicts }));
  assert.equal(cli(root, "review", "--record", "verdicts.json").code, 0);
  fs.rmSync(path.join(root, "verdicts.json"));
}
