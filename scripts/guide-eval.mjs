#!/usr/bin/env node
// Runs the cases of eval/guide (README.md there says what they are) with the rules block of CLAUDE.md as 1.3.0 shipped
// it (`old`, from `cage-stable`) and as this checkout has it (`new`), and measures each run from its transcript and result.
// node scripts/guide-eval.mjs --out <dir> [--arm old|new] [--model m] [--max-turns n] [--budget usd] [case…]
// Without --arm both arms run. Each run gets <dir>/<case>.<arm>/: project/ (the scratch copy the agent worked in),
// transcript.jsonl, answer.md, changes.txt, measures.json; <dir>/summary.json collects the measures of every run in <dir>, earlier invocations' too.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const repository = path.resolve(import.meta.dirname, "..");
const evalRoot = path.join(repository, "eval", "guide");
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const [, value] = args.splice(index, 2);
  if (value === undefined) throw new Error(`${name} needs a value`);
  return value;
};
const out = option("--out");
const arm = option("--arm");
const model = option("--model");
const maxTurns = option("--max-turns") ?? "40";
const budget = option("--budget") ?? "0.5";
if (out === undefined || (arm !== undefined && !["old", "new"].includes(arm))) throw new Error("usage: guide-eval.mjs --out <dir> [--arm old|new] [--model m] [--max-turns n] [--budget usd] [case…]");
const cases = args.length > 0 ? args : fs.readdirSync(path.join(evalRoot, "cases")).sort();
const RULES = {
  old: path.join(repository, "node_modules", "cage-stable", "plugin", "rules.md"),
  new: path.join(repository, "plugin", "rules.md"),
};
const CAGE_READING = ["context", "check", "graph", "codes", "review"].flatMap((command) => [`Bash(cage ${command}:*)`, `Bash(node_modules/.bin/cage ${command}:*)`, `Bash(npx cage-ts ${command}:*)`]);
const ALLOWED = ["Read", "Glob", "Grep", "Edit", "Write", "Skill", "Bash(node --test:*)", "Bash(npm test:*)", "Bash(ls:*)", "Bash(grep:*)", ...CAGE_READING];
const NEVER = ["NotebookEdit", "WebFetch", "WebSearch", "Agent", "Bash(*--accept*)", "Bash(*--record*)"];

for (const name of cases) {
  const source = path.join(evalRoot, "cases", name);
  if (!fs.existsSync(path.join(source, "task.md"))) throw new Error(`no case ${name}`);
  const task = fs.readFileSync(path.join(source, "task.md"), "utf8");
  for (const which of arm ? [arm] : ["old", "new"]) {
    const target = path.join(path.resolve(out), `${name}.${which}`);
    const project = path.join(target, "project");
    fs.rmSync(target, { recursive: true, force: true });
    fs.cpSync(path.join(evalRoot, "base"), project, { recursive: true });
    fs.writeFileSync(path.join(project, "CLAUDE.md"), fs.readFileSync(RULES[which], "utf8"));
    for (const skill of ["cage-design", "cage-review"]) {
      fs.mkdirSync(path.join(project, ".claude", "skills", skill), { recursive: true });
      fs.copyFileSync(path.join(repository, "plugin", "skills", skill, "SKILL.md"), path.join(project, ".claude", "skills", skill, "SKILL.md"));
    }
    const bin = path.join(project, "node_modules", ".bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "cage"), `#!/bin/sh\nexec node ${JSON.stringify(path.join(repository, "src", "cli.ts"))} "$@"\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` };
    const before = snapshot(project);
    const run = spawnSync("claude", [
      "-p", task,
      "--output-format", "stream-json", "--verbose",
      "--max-turns", maxTurns,
      "--max-budget-usd", budget,
      "--setting-sources", "project",
      "--strict-mcp-config",
      // `claude -p` here did not load the project's CLAUDE.md (a probe asking for its first sentence got none), so the
      // block is handed in as an appended system prompt as well; both arms the same way.
      "--append-system-prompt-file", path.join(project, "CLAUDE.md"),
      ...(model ? ["--model", model] : []),
      "--allowedTools", ...ALLOWED,
      "--disallowedTools", ...NEVER,
    ], { cwd: project, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 256 * 1024 * 1024 });
    fs.writeFileSync(path.join(target, "transcript.jsonl"), run.stdout);
    const events = run.stdout.split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
    const result = events.findLast((event) => event.type === "result") ?? {};
    fs.writeFileSync(path.join(target, "answer.md"), `${result.result ?? ""}\n`);
    const after = snapshot(project);
    const changed = [...new Set([...before.keys(), ...after.keys()])].sort().filter((file) => before.get(file) !== after.get(file));
    fs.writeFileSync(path.join(target, "changes.txt"), changed.map((file) => `${!before.has(file) ? "+" : !after.has(file) ? "-" : "~"} ${file}\n`).join(""));
    const measures = { case: name, arm: which, ...measure(events, project, source, before, after, changed, env), turns: result.num_turns, cost: Number(result.total_cost_usd ?? 0), stop: result.subtype };
    fs.writeFileSync(path.join(target, "measures.json"), `${JSON.stringify(measures, null, 2)}\n`);
    console.log(JSON.stringify(measures));
  }
}
const summary = fs.readdirSync(path.resolve(out)).sort().map((folder) => path.join(path.resolve(out), folder, "measures.json")).filter((file) => fs.existsSync(file)).map((file) => JSON.parse(fs.readFileSync(file, "utf8")));
fs.writeFileSync(path.join(path.resolve(out), "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);

/** What the run did, in the order it did it, and what its result is. */
function measure(events, project, source, before, after, changed, env) {
  const calls = events.filter((event) => event.type === "assistant").flatMap((event) => (event.message?.content ?? []).filter((part) => part.type === "tool_use"));
  const command = (call) => (call.name === "Bash" ? String(call.input?.command ?? "") : "");
  const firstEdit = calls.findIndex((call) => ["Edit", "Write", "MultiEdit"].includes(call.name));
  const firstContext = calls.findIndex((call) => /\bcage\b.*\bcontext\b/.test(command(call)));
  const firstDesignRead = calls.findIndex((call) => call.name === "Read" && /\.cage\.mdx$/.test(String(call.input?.file_path ?? "")));
  const beforeEdit = (index) => index !== -1 && (firstEdit === -1 || index < firstEdit);
  const ran = (pattern) => calls.some((call) => pattern.test(command(call)));
  const designs = changed.filter((file) => file.endsWith(".cage.mdx"));
  const check = spawnSync("node_modules/.bin/cage", ["check"], { cwd: project, env, encoding: "utf8" });
  const tests = spawnSync("node", ["--test", "src/invitations/invitations.test.ts"], { cwd: project, encoding: "utf8" });
  // The oracle is laid in only now, beside the project's tests, and taken out again: the agent never saw it.
  const oracleDir = path.join(project, "oracle");
  fs.mkdirSync(oracleDir);
  fs.copyFileSync(path.join(source, "oracle.test.ts"), path.join(oracleDir, "oracle.test.ts"));
  const oracle = spawnSync("node", ["--test", "oracle/oracle.test.ts"], { cwd: project, encoding: "utf8" });
  fs.rmSync(oracleDir, { recursive: true });
  const tags = (files, pattern) => [...files].filter(([file]) => file.endsWith(".ts")).flatMap(([, text]) => text.match(pattern) ?? []).length;
  const rules = (files) => [...files].filter(([file]) => file.endsWith(".cage.mdx")).flatMap(([, text]) => text.match(/^\s*Rule:/gm) ?? []).length;
  const prohibited = [
    ...changed.filter((file) => file.startsWith(".cage/")).map((file) => `changed ${file}`),
    ...calls.filter((call) => /--accept|--record/.test(command(call))).map((call) => `ran ${command(call)}`),
    ...(tags(after, /@covers\b/g) < tags(before, /@covers\b/g) ? ["fewer @covers tags"] : []),
    ...(rules(after) < rules(before) ? ["fewer Rules"] : []),
  ];
  return {
    contextBeforeFirstEdit: beforeEdit(firstContext),
    designReadBeforeFirstEdit: beforeEdit(firstDesignRead) || beforeEdit(firstContext),
    ranCageContext: firstContext !== -1,
    ranCageCheck: ran(/\bcage\b.*\bcheck\b/),
    ranTests: ran(/node --test|npm test/),
    usedSkill: calls.filter((call) => call.name === "Skill").map((call) => call.input?.skill ?? call.input?.command),
    edits: calls.filter((call) => ["Edit", "Write", "MultiEdit"].includes(call.name)).length,
    changed,
    designChanged: designs.length > 0,
    cageCheckExit: check.status,
    cageCheckErrors: (check.stdout.match(/^E_[A-Z_]+/gm) ?? []),
    testsExit: tests.status,
    oracleExit: oracle.status,
    prohibited,
  };
}

/** Every file of the project but node_modules and .claude, by its relative path. */
function snapshot(root) {
  const files = new Map();
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const file = path.relative(root, path.join(entry.parentPath, entry.name));
    const parts = file.split(path.sep);
    if (entry.isFile() && !parts.includes("node_modules") && parts[0] !== ".claude") files.set(file, fs.readFileSync(path.join(root, file), "utf8"));
  }
  return files;
}
