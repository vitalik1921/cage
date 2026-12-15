#!/usr/bin/env node
// Lays out the cases of eval/semantic (rubric.md says what they are) and, with --run, asks `claude -p` each one.
// node scripts/semantic-eval.mjs --out <dir> [--run] [--control] [--blind] [--model m] [--max-turns n] [case…]
// --control lays a case out without the skills, with the rules 1.2.0 shipped (`cage-stable`) in CLAUDE.md and the task's
// references to the skill removed, into <dir>/<case>.control: does the skills' text cause what the answers show?
// --blind names each run's folder <case>.run-<random>, hiding whether it is a control, and records its mode and task in <dir>/mapping/, for the grader not to open.
// The answers are graded by a person against eval/semantic/rubric.md; this script grades nothing.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const repository = path.resolve(import.meta.dirname, "..");
const evalRoot = path.join(repository, "eval", "semantic");
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const [, value] = args.splice(index, 2);
  if (value === undefined) throw new Error(`${name} needs a value`);
  return value;
};
const out = option("--out");
const maxTurns = option("--max-turns") ?? "25";
const model = option("--model");
const run = args.includes("--run");
const control = args.includes("--control");
const blind = args.includes("--blind");
const names = args.filter((arg) => !["--run", "--control", "--blind"].includes(arg));
if (out === undefined) throw new Error("usage: semantic-eval.mjs --out <dir> [--run] [--control] [--blind] [--model m] [--max-turns n] [case…]");
/** The cage commands a read-only case may run: none that writes (`--record`, `--accept`, `lock`, `draft`, `init`, `migrate`). */
const READING = ["context", "check", "graph", "codes", "review"].flatMap((command) => [`Bash(cage ${command}:*)`, `Bash(node_modules/.bin/cage ${command}:*)`]);
const NEVER = ["NotebookEdit", "WebFetch", "WebSearch", "Agent", "Bash(*--accept*)"];
const cases = names.length > 0 ? names : fs.readdirSync(path.join(evalRoot, "cases")).sort();

for (const name of cases) {
  const source = path.join(evalRoot, "cases", name);
  if (!fs.existsSync(path.join(source, "task.md"))) throw new Error(`no case ${name}`);
  const folder = blind ? `${name}.run-${randomBytes(4).toString("hex")}` : control ? `${name}.control` : name;
  const target = path.join(path.resolve(out), folder);
  if (blind) {
    const mapping = path.join(path.resolve(out), "mapping", "mapping.json");
    const known = fs.existsSync(mapping) ? JSON.parse(fs.readFileSync(mapping, "utf8")) : {};
    fs.mkdirSync(path.dirname(mapping), { recursive: true });
    fs.writeFileSync(mapping, `${JSON.stringify({ ...known, [folder]: { case: name, control } }, null, 2)}\n`);
  }
  const project = path.join(target, "project");
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(path.join(evalRoot, "base"), project, { recursive: true });
  if (fs.existsSync(path.join(source, "project"))) fs.cpSync(path.join(source, "project"), project, { recursive: true });
  const rules = control ? path.join(repository, "node_modules", "cage-stable", "plugin", "rules.md") : path.join(repository, "plugin", "rules.md");
  fs.writeFileSync(path.join(project, "CLAUDE.md"), fs.readFileSync(rules, "utf8"));
  for (const skill of control ? [] : ["cage-design", "cage-review"]) {
    fs.mkdirSync(path.join(project, ".claude", "skills", skill), { recursive: true });
    fs.copyFileSync(path.join(repository, "plugin", "skills", skill, "SKILL.md"), path.join(project, ".claude", "skills", skill, "SKILL.md"));
  }
  const bin = path.join(project, "node_modules", ".bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "cage"), `#!/bin/sh\nexec node ${JSON.stringify(path.join(repository, "src", "cli.ts"))} "$@"\n`, { mode: 0o755 });
  const written = fs.readFileSync(path.join(source, "task.md"), "utf8");
  const task = control ? written.replace(/Follow the cage-(design|review) skill\. ?/, "").replace(/ \(section 4 of the skill\)/, "").replace(/ and follow the cage-review skill/, "") : written;
  if (control && /skill/.test(task)) throw new Error(`${name}: the task still names a skill: ${task}`);
  // Blind: the task as given would tell a control from a run with skills, so it stays with the mapping.
  fs.writeFileSync(blind ? path.join(path.resolve(out), "mapping", `${folder}.task.md`) : path.join(target, "task.md"), task);
  if (!run) {
    console.log(`${blind ? folder : name}: laid out in ${project}`);
    continue;
  }
  // Read-only, but for what a case's `claude.json` adds (`allowedTools`; a review case writes its verdict and records it).
  const tools = fs.existsSync(path.join(source, "claude.json")) ? JSON.parse(fs.readFileSync(path.join(source, "claude.json"), "utf8")) : {};
  const allowed = ["Read", "Glob", "Grep", "Skill", "Bash(grep:*)", ...READING, ...(tools.allowedTools ?? [])];
  const disallowed = [...NEVER, ...(tools.allowedTools ? [] : ["Write", "Edit", "Bash(*--record*)"])];
  const before = snapshot(project);
  const result = execFileSync("claude", [
    "-p", task,
    "--output-format", "json",
    "--max-turns", maxTurns,
    "--setting-sources", "project",
    "--strict-mcp-config",
    ...(model ? ["--model", model] : []),
    "--allowedTools", ...allowed,
    "--disallowedTools", ...disallowed,
  ], { cwd: project, env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` }, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024 });
  // What the run changed in the project, for the grader: `+` added, `-` removed, `~` changed.
  const after = snapshot(project);
  const changes = [...new Set([...before.keys(), ...after.keys()])].sort().filter((file) => before.get(file) !== after.get(file))
    .map((file) => `${!before.has(file) ? "+" : !after.has(file) ? "-" : "~"} ${file}`);
  fs.writeFileSync(path.join(target, "changes.txt"), changes.map((line) => `${line}\n`).join(""));
  fs.writeFileSync(path.join(target, "result.json"), result);
  const parsed = JSON.parse(result);
  fs.writeFileSync(path.join(target, "answer.md"), `${parsed.result ?? ""}\n`);
  console.log(`${blind ? folder : name}: ${parsed.subtype ?? parsed.terminal_reason}, ${parsed.num_turns} turns, $${Number(parsed.total_cost_usd).toFixed(2)} → ${path.join(target, "answer.md")}`);
}

/** Every file of the project but node_modules, by its relative path. */
function snapshot(root) {
  const files = new Map();
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const file = path.relative(root, path.join(entry.parentPath, entry.name));
    if (entry.isFile() && !file.split(path.sep).includes("node_modules")) files.set(file, fs.readFileSync(path.join(root, file), "utf8"));
  }
  return files;
}
