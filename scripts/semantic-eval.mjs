#!/usr/bin/env node
// Lays out the cases of eval/semantic (rubric.md says what they are) and, with --run, asks `claude -p` each one.
// node scripts/semantic-eval.mjs --out <dir> [--run] [--max-turns n] [case…]
// The answers are graded by a person against eval/semantic/rubric.md; this script grades nothing.
import { execFileSync } from "node:child_process";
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
const run = args.includes("--run");
const names = args.filter((arg) => arg !== "--run");
if (out === undefined) throw new Error("usage: semantic-eval.mjs --out <dir> [--run] [--max-turns n] [case…]");
const cases = names.length > 0 ? names : fs.readdirSync(path.join(evalRoot, "cases")).sort();

for (const name of cases) {
  const source = path.join(evalRoot, "cases", name);
  if (!fs.existsSync(path.join(source, "task.md"))) throw new Error(`no case ${name}`);
  const target = path.join(path.resolve(out), name);
  const project = path.join(target, "project");
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(path.join(evalRoot, "base"), project, { recursive: true });
  if (fs.existsSync(path.join(source, "project"))) fs.cpSync(path.join(source, "project"), project, { recursive: true });
  fs.writeFileSync(path.join(project, "CLAUDE.md"), fs.readFileSync(path.join(repository, "plugin", "rules.md"), "utf8"));
  for (const skill of ["cage-design", "cage-review"]) {
    fs.mkdirSync(path.join(project, ".claude", "skills", skill), { recursive: true });
    fs.copyFileSync(path.join(repository, "plugin", "skills", skill, "SKILL.md"), path.join(project, ".claude", "skills", skill, "SKILL.md"));
  }
  const bin = path.join(project, "node_modules", ".bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "cage"), `#!/bin/sh\nexec node ${JSON.stringify(path.join(repository, "src", "cli.ts"))} "$@"\n`, { mode: 0o755 });
  const task = fs.readFileSync(path.join(source, "task.md"), "utf8");
  if (!run) {
    console.log(`${name}: laid out in ${project}`);
    continue;
  }
  // A case may name its own tools (`claude.json`): a review case writes its verdict and records it.
  const tools = fs.existsSync(path.join(source, "claude.json")) ? JSON.parse(fs.readFileSync(path.join(source, "claude.json"), "utf8")) : {};
  const allowed = tools.allowedTools ?? ["Read", "Glob", "Grep", "Skill", "Bash(node_modules/.bin/cage:*)", "Bash(cage:*)"];
  const disallowed = tools.disallowedTools ?? ["Write", "Edit", "NotebookEdit", "WebFetch", "WebSearch", "Agent"];
  const before = snapshot(project);
  const result = execFileSync("claude", [
    "-p", task,
    "--output-format", "json",
    "--max-turns", maxTurns,
    "--setting-sources", "project",
    "--strict-mcp-config",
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
  console.log(`${name}: ${parsed.subtype ?? parsed.terminal_reason}, ${parsed.num_turns} turns, $${Number(parsed.total_cost_usd).toFixed(2)} → ${path.join(target, "answer.md")}`);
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
