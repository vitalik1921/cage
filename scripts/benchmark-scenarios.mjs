import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { median, percentile } from "./bench-stats.mjs";
import { designFile, HELPER_FILE, MARKER, testFile } from "./generate-project.mjs";

// One CLI, one project, several scenarios: wall time and CPU (user + system,
// measured inside the child by a preloaded probe) per run. Read-only unless
// --mutable: then the edit scenarios change one file (per run, or once for
// error-present) and restore its original bytes afterwards. --profile <dir>
// adds one CAGE_PROFILE run per scenario, not counted in the timings.
// Progress goes to stderr, the result to stdout.
const usage = "usage: node scripts/benchmark-scenarios.mjs --root <project> [--cli dist/cli.js] [--command check|design|lint|gate] [--scenarios cold,unchanged,test-edit,helper-edit,mdx-edit,error-present] [--samples 20] [--cache-dir <dir>] [--stdin empty|fresh-session|same-session] [--profile <dir>] [--mutable --test-file <file> --helper-file <file> --design-file <file>]";
const { values } = parseArgs({ options: {
  root: { type: "string" }, cli: { type: "string", default: "dist/cli.js" },
  command: { type: "string", default: "check" }, scenarios: { type: "string" },
  samples: { type: "string", default: "20" }, "cache-dir": { type: "string" },
  mutable: { type: "boolean", default: false }, "test-file": { type: "string" }, "helper-file": { type: "string" }, "design-file": { type: "string" },
  stdin: { type: "string", default: "empty" }, profile: { type: "string" },
} });
const COMMANDS = { check: ["check"], design: ["check", "--phase", "design"], lint: ["check", "--phase", "lint"], gate: ["gate"] };
// Per run: a different harmless change before each run. Once: one change for the whole scenario, then unchanged runs.
const EDITS = {
  "test-edit": { option: "test-file", once: false },
  "helper-edit": { option: "helper-file", once: false },
  "mdx-edit": { option: "design-file", once: false },
  "error-present": { option: "test-file", once: true },
};
const DEFAULT_FILES = { "test-file": testFile(0), "helper-file": HELPER_FILE, "design-file": designFile(0) };
assert.ok(values.root, usage);
assert.ok(values.command in COMMANDS, `--command is one of ${Object.keys(COMMANDS).join(", ")}`);
assert.ok(["empty", "fresh-session", "same-session"].includes(values.stdin), "--stdin is empty, fresh-session or same-session");
const samples = Number(values.samples);
assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 50, "samples must be an integer from 1 to 50");
const root = fs.realpathSync(path.resolve(values.root));
const cli = path.resolve(values.cli);
const cacheDir = values["cache-dir"] && path.resolve(root, values["cache-dir"]);
const generated = fs.existsSync(path.join(root, MARKER));
const scenarios = (values.scenarios ?? (values.mutable ? "cold,unchanged,test-edit,helper-edit,mdx-edit,error-present" : "cold,unchanged")).split(",");
for (const scenario of scenarios) assert.ok(["cold", "unchanged", ...Object.keys(EDITS)].includes(scenario), `unknown scenario ${scenario}`);

// The file each edit scenario changes, relative to the root.
const editFiles = {};
for (const scenario of scenarios.filter(item => item in EDITS)) {
  assert.ok(values.mutable, `${scenario} changes files of the project: pass --mutable`);
  const { option } = EDITS[scenario];
  const file = values[option] ?? (generated ? DEFAULT_FILES[option] : undefined);
  assert.ok(file, `${scenario} needs --${option}`);
  assert.ok(fs.statSync(path.join(root, file)).isFile(), `${file} is not a file under the root`);
  editFiles[scenario] = file;
}

// Never edit this repository's own tracked files.
if (Object.keys(editFiles).length > 0) {
  const repository = fs.realpathSync(path.join(import.meta.dirname, ".."));
  const relative = path.relative(repository, root);
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
    const tracked = spawnSync("git", ["-C", repository, "ls-files", "--", relative || "."], { encoding: "utf8" });
    assert.ok(tracked.status === 0 && tracked.stdout.trim() === "", `refusing to edit files under ${root}: it holds tracked files of this repository`);
  }
}

const originals = new Map();
const restore = () => {
  for (const [file, bytes] of originals) fs.writeFileSync(file, bytes);
};
let child;
process.on("SIGINT", () => {
  child?.kill("SIGINT");
  restore();
  process.exit(130);
});

/**
 * The text of an edited file. test-edit: `void n;` inside the first test body; helper-edit: `void n;` at the end;
 * mdx-edit: a prose line at the end of the document; error-present: the first `@covers` tag removed, so that an
 * invariant loses its test. n alternates, so each run sees content different from the previous one.
 */
function edited(text, scenario, round) {
  if (scenario === "error-present") {
    const removed = text.replace(/@covers[^\n*]*/, "");
    assert.notEqual(removed, text, `error-present: no @covers tag in ${editFiles[scenario]}`);
    return removed;
  }
  if (scenario === "mdx-edit") return `${text}${text.endsWith("\n") ? "" : "\n"}\nBenchmark note ${round % 2}.\n`;
  const statement = `void ${round % 2};`;
  if (scenario === "test-edit") {
    const body = /\b(?:it|test)(?:\.\w+)?\(\s*["'`][\s\S]*?=>\s*\{/.exec(text);
    if (body) {
      const at = body.index + body[0].length;
      return `${text.slice(0, at)}\n    ${statement}${text.slice(at)}`;
    }
  }
  return `${text}${text.endsWith("\n") ? "" : "\n"}${statement}\n`;
}

const probe = path.join(import.meta.dirname, "cpu-probe.mjs");
const probeFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cage-bench-")), "probe.json");
const args = [...COMMANDS[values.command], "--root", root];
// The hook input of gate: none, a new session each run (a first Stop), or one session throughout (consecutive Stops).
const sessions = new Set();
const sameSession = `cage-bench-${randomBytes(6).toString("hex")}`;
const hookInput = () => {
  if (values.stdin === "empty") return "";
  const id = values.stdin === "same-session" ? sameSession : `cage-bench-${randomBytes(6).toString("hex")}`;
  sessions.add(id);
  return JSON.stringify({ session_id: id, stop_hook_active: false });
};
const profileDir = values.profile && path.resolve(values.profile);
if (profileDir) fs.mkdirSync(profileDir, { recursive: true });

function run(profile) {
  fs.rmSync(probeFile, { force: true });
  const env = { ...process.env, CAGE_BENCH_PROBE: probeFile };
  delete env.CAGE_PROFILE;
  if (profile) env.CAGE_PROFILE = profile;
  return new Promise((resolve, reject) => {
    const start = performance.now();
    child = spawn(process.execPath, ["--import", pathToFileURL(probe).href, cli, ...args], {
      env, stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = [], stderr = [];
    child.stdout.on("data", chunk => stdout.push(chunk));
    child.stderr.on("data", chunk => stderr.push(chunk));
    child.on("error", reject);
    child.stdin.end(hookInput());
    child.on("close", (status, signal) => {
      const wallSeconds = (performance.now() - start) / 1000;
      child = undefined;
      if (signal) return reject(new Error(`cage ${args.join(" ")} terminated by ${signal}`));
      const usage = JSON.parse(fs.readFileSync(probeFile, "utf8"));
      resolve({
        status, wallSeconds, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"),
        cpuSeconds: (usage.userMicros + usage.systemMicros) / 1e6, maxRssMb: usage.maxRssKb / 1024,
      });
    });
  });
}

const round3 = value => Math.round(value * 1000) / 1000;
const summary = values => ({ median: round3(median(values)), p95: round3(percentile(values, 95)), samples: values.map(round3) });
const results = {};
try {
  for (const scenario of scenarios) {
    const file = editFiles[scenario] && path.join(root, editFiles[scenario]);
    if (file && !originals.has(file)) originals.set(file, fs.readFileSync(file));
    const once = EDITS[scenario]?.once === true;
    const perRun = file !== undefined && !once;
    const apply = round => fs.writeFileSync(file, edited(originals.get(file).toString("utf8"), scenario, round));
    if (once) apply(0);
    // A warm scenario starts from a state that one unmeasured run has prepared.
    if (scenario !== "cold") await run();
    const runs = [];
    for (let sample = 0; sample < samples; sample++) {
      if (scenario === "cold" && cacheDir) fs.rmSync(cacheDir, { recursive: true, force: true });
      if (perRun) apply(sample);
      const current = await run();
      process.stderr.write(`${scenario} ${sample + 1}/${samples}: ${current.wallSeconds.toFixed(3)} s wall, ${current.cpuSeconds.toFixed(3)} s cpu, exit ${current.status}\n`);
      if (runs.length > 0) {
        assert.equal(current.status, runs[0].status, `${scenario}: the exit code changed between runs`);
        if (!perRun) assert.equal(current.stdout, runs[0].stdout, `${scenario}: the output changed between runs of an unchanged project`);
      }
      runs.push(current);
    }
    if (once) assert.notEqual(runs[0].status, 0, `error-present: the edit of ${editFiles[scenario]} did not make the check fail`);
    // One more run of the same state with the profile on; its timing is not a sample.
    let profile;
    if (profileDir) {
      if (scenario === "cold" && cacheDir) fs.rmSync(cacheDir, { recursive: true, force: true });
      if (perRun) apply(samples);
      profile = path.join(profileDir, `${values.command}-${scenario}.json`);
      const profiled = await run(profile);
      assert.equal(profiled.status, runs[0].status, `${scenario}: the profiled run ended differently`);
      if (!perRun) assert.equal(profiled.stdout, runs[0].stdout, `${scenario}: the profiled run printed something else`);
      assert.ok(fs.existsSync(profile), `${scenario}: the profiled run wrote no profile`);
    }
    if (file) fs.writeFileSync(file, originals.get(file));
    results[scenario] = {
      runs: runs.length,
      ...(file ? { editedFile: editFiles[scenario] } : {}),
      wallSeconds: summary(runs.map(item => item.wallSeconds)),
      cpuSeconds: summary(runs.map(item => item.cpuSeconds)),
      maxRssMb: Math.round(Math.max(...runs.map(item => item.maxRssMb))),
      exitCode: runs[0].status,
      // For an edit scenario: the output of the last run.
      outputSha256: createHash("sha256").update(runs.at(-1).stdout).digest("hex"),
      ...(profile ? { profile } : {}),
    };
  }
} finally {
  restore();
  fs.rmSync(path.dirname(probeFile), { recursive: true, force: true });
  // The gate's block counters of the sessions this run made up.
  for (const name of fs.readdirSync(os.tmpdir())) if ([...sessions].some(id => name.startsWith(`cage-gate-${id}-`))) fs.rmSync(path.join(os.tmpdir(), name), { force: true });
}

const cpus = os.cpus();
console.log(JSON.stringify({
  node: process.version, os: { platform: os.platform(), release: os.release(), arch: os.arch() },
  cpu: { model: cpus[0]?.model ?? null, count: cpus.length },
  cli, root, command: ["cage", ...COMMANDS[values.command]].join(" "), stdin: values.stdin, samples,
  cacheDir: cacheDir ?? null, scenarios: results,
}, null, 2));
