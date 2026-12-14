import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { median, percentile } from "./bench-stats.mjs";
import { HELPER_FILE, MARKER, testFile } from "./generate-project.mjs";

// One CLI, one project, several scenarios: wall time and CPU (user + system,
// measured inside the child by a preloaded probe) per run. Read-only unless
// --mutable: then the edit scenarios change one file per run and restore its
// original bytes afterwards. Progress goes to stderr, the result to stdout.
const usage = "usage: node scripts/benchmark-scenarios.mjs --root <project> [--cli dist/cli.js] [--command check|design|lint|gate] [--scenarios cold,unchanged,test-edit,helper-edit] [--samples 20] [--cache-dir <dir>] [--mutable --test-file <file> --helper-file <file>]";
const { values } = parseArgs({ options: {
  root: { type: "string" }, cli: { type: "string", default: "dist/cli.js" },
  command: { type: "string", default: "check" }, scenarios: { type: "string" },
  samples: { type: "string", default: "20" }, "cache-dir": { type: "string" },
  mutable: { type: "boolean", default: false }, "test-file": { type: "string" }, "helper-file": { type: "string" },
} });
const COMMANDS = { check: ["check"], design: ["check", "--phase", "design"], lint: ["check", "--phase", "lint"], gate: ["gate"] };
const EDITS = { "test-edit": "test-file", "helper-edit": "helper-file" };
assert.ok(values.root, usage);
assert.ok(values.command in COMMANDS, `--command is one of ${Object.keys(COMMANDS).join(", ")}`);
const samples = Number(values.samples);
assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 50, "samples must be an integer from 1 to 50");
const root = fs.realpathSync(path.resolve(values.root));
const cli = path.resolve(values.cli);
const cacheDir = values["cache-dir"] && path.resolve(root, values["cache-dir"]);
const generated = fs.existsSync(path.join(root, MARKER));
const scenarios = (values.scenarios ?? (values.mutable ? "cold,unchanged,test-edit,helper-edit" : "cold,unchanged")).split(",");
for (const scenario of scenarios) assert.ok(["cold", "unchanged", ...Object.keys(EDITS)].includes(scenario), `unknown scenario ${scenario}`);

// The file each edit scenario changes, relative to the root.
const editFiles = {};
for (const scenario of scenarios.filter(item => item in EDITS)) {
  assert.ok(values.mutable, `${scenario} changes files of the project: pass --mutable`);
  const option = EDITS[scenario];
  const file = values[option] ?? (generated ? (option === "test-file" ? testFile(0) : HELPER_FILE) : undefined);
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

/** A real token change: `void n;` inside the first test body of a test file, or at the end of any other file. */
function edited(text, file, round) {
  const statement = `void ${round % 2};`;
  if (file === editFiles["test-edit"]) {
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

function run() {
  fs.rmSync(probeFile, { force: true });
  return new Promise((resolve, reject) => {
    const start = performance.now();
    child = spawn(process.execPath, ["--import", pathToFileURL(probe).href, cli, ...args], {
      env: { ...process.env, CAGE_BENCH_PROBE: probeFile }, stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = [], stderr = [];
    child.stdout.on("data", chunk => stdout.push(chunk));
    child.stderr.on("data", chunk => stderr.push(chunk));
    child.on("error", reject);
    child.stdin.end("");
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
    // A warm scenario starts from a state that one unmeasured run has prepared.
    if (scenario !== "cold") await run();
    const runs = [];
    for (let sample = 0; sample < samples; sample++) {
      if (scenario === "cold" && cacheDir) fs.rmSync(cacheDir, { recursive: true, force: true });
      if (file) fs.writeFileSync(file, edited(originals.get(file).toString("utf8"), editFiles[scenario], sample));
      const current = await run();
      process.stderr.write(`${scenario} ${sample + 1}/${samples}: ${current.wallSeconds.toFixed(3)} s wall, ${current.cpuSeconds.toFixed(3)} s cpu, exit ${current.status}\n`);
      if (runs.length > 0) {
        assert.equal(current.status, runs[0].status, `${scenario}: the exit code changed between runs`);
        if (!file) assert.equal(current.stdout, runs[0].stdout, `${scenario}: the output changed between runs of an unchanged project`);
      }
      runs.push(current);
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
    };
  }
} finally {
  restore();
  fs.rmSync(path.dirname(probeFile), { recursive: true, force: true });
}

const cpus = os.cpus();
console.log(JSON.stringify({
  node: process.version, os: { platform: os.platform(), release: os.release(), arch: os.arch() },
  cpu: { model: cpus[0]?.model ?? null, count: cpus.length },
  cli, root, command: ["cage", ...COMMANDS[values.command]].join(" "), samples,
  cacheDir: cacheDir ?? null, scenarios: results,
}, null, 2));
