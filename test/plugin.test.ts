import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { copyFixture, scratchDirectory, writeFile } from "./helpers.ts";

const PLUGIN = path.resolve("plugin");
const CLI = path.resolve("src/cli.ts");
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));

/** Runs a hook script of the plugin the way Claude Code does: in the repository, with the hook's input on stdin. */
function hook(script: string, repository: string, input = "", env: Record<string, string> = {}) {
  const result = spawnSync("sh", [path.join(PLUGIN, "scripts", script)], {
    cwd: repository,
    input,
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: repository, CLAUDE_PLUGIN_ROOT: PLUGIN, CAGE_BIN: `${process.execPath} ${CLI}`, ...env },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("the plugin carries the package's version, and its manifest, hooks and marketplace entry point at files that exist", () => {
  assert.equal(readJson(path.join(PLUGIN, ".claude-plugin/plugin.json")).version, readJson("package.json").version);
  assert.deepEqual(readJson(".claude-plugin/marketplace.json").plugins.map((entry: { name: string; source: string }) => [entry.name, entry.source]), [["cage", "./plugin"]]);
  const hooks = readJson(path.join(PLUGIN, "hooks/hooks.json")).hooks as Record<string, { hooks: { command: string }[] }[]>;
  for (const [event, groups] of Object.entries(hooks)) {
    for (const { command } of groups.flatMap((group) => group.hooks)) {
      // A script run through `sh` needs no executable bit; one run directly does.
      const viaShell = command.startsWith("sh ");
      const script = command.replace(/^sh /, "").replaceAll('"', "").replace("${CLAUDE_PLUGIN_ROOT}", PLUGIN);
      assert.ok(viaShell ? fs.statSync(script).isFile() : fs.statSync(script).mode & 0o111, `${event}: ${script} is ${viaShell ? "there" : "executable"}`);
    }
  }
  for (const skill of ["cage-change", "cage-design", "cage-review"]) assert.ok(fs.existsSync(path.join(PLUGIN, "skills", skill, "SKILL.md")));
});

test("without a cage project the hooks say nothing and let the agent stop", (t) => {
  const repository = scratchDirectory(t, "plugin-empty");
  writeFile(repository, "src/index.ts", "export const x = 1;\n");
  assert.deepEqual(hook("gate.sh", repository, "{}"), { code: 0, stdout: "", stderr: "" });
  assert.deepEqual(hook("context.sh", repository), { code: 0, stdout: "", stderr: "" });
});

test("the gate hook runs cage gate for each project of the repository and blocks when one blocks", (t) => {
  const repository = copyFixture(t, "vertical");
  writeFile(repository, ".cage/config.json", JSON.stringify({ version: 1, review: "require" }));
  const id = `plugin-${process.pid}-${Date.now()}`;
  t.after(() => {
    for (const name of fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith(`cage-gate-${id}-`))) fs.rmSync(path.join(os.tmpdir(), name), { force: true });
  });
  const blocked = hook("gate.sh", repository, JSON.stringify({ session_id: id, stop_hook_active: false }));
  assert.equal(blocked.code, 2);
  assert.match(blocked.stderr, new RegExp(`^cage project ${repository.replaceAll("/", "\\/")}:\\n`));
  assert.match(blocked.stderr, /^E_REVIEW_MISSING: Send \(/m);
  // The hook's input reached the gate: it counted a block for this session.
  assert.equal(fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith(`cage-gate-${id}-`)).length, 1);

  writeFile(repository, ".cage/config.json", JSON.stringify({ version: 1, review: "warn" }));
  assert.deepEqual(hook("gate.sh", repository, JSON.stringify({ session_id: id })), { code: 0, stdout: "", stderr: "" });
});

test("the edit hook refuses code of a module whose promise changed without a design analysis, and says nothing otherwise", (t) => {
  const repository = copyFixture(t, "quota-gherkin");
  for (const args of [["init", "--quiet"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "start"]]) {
    assert.equal(spawnSync("git", args, { cwd: repository }).status, 0);
  }
  const edit = (file: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: path.join(repository, file) }, cwd: repository });
  assert.deepEqual(hook("change.sh", repository, edit("src/memory-quota.ts")), { code: 0, stdout: "", stderr: "" });
  const design = path.join(repository, "src/quota.cage.mdx");
  fs.writeFileSync(design, fs.readFileSync(design, "utf8").replace("exactly one send from", "exactly two sends from"));
  const denied = hook("change.sh", repository, edit("src/memory-quota.ts"));
  assert.equal(denied.code, 0);
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.match(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecisionReason, /E_CHANGE_DESIGN_MISSING: Quota\.consume/);
  assert.deepEqual(hook("change.sh", repository, edit("src/quota.test.ts")), { code: 0, stdout: "", stderr: "" });
});

test("the gate hook gives all its projects one deadline for the wait for a session-start baseline", (t) => {
  const repository = scratchDirectory(t, "plugin-projects");
  for (const project of ["a", "b", "c"]) writeFile(repository, `${project}/.cage/config.json`, JSON.stringify({ version: 1 }));
  // A cage that notes the deadline it was given and lets the agent stop.
  const seen = path.join(repository, "seen.txt");
  writeFile(repository, "cage.sh", `printf '%s\\n' "$CAGE_GATE_WAIT_UNTIL" >> '${seen}'\nsleep 1\n`);
  const began = Math.floor(Date.now() / 1000);
  assert.deepEqual(hook("gate.sh", repository, JSON.stringify({ session_id: "deadline" }), { CAGE_BIN: `sh ${path.join(repository, "cage.sh")}` }), { code: 0, stdout: "", stderr: "" });
  const deadlines = fs.readFileSync(seen, "utf8").trim().split("\n").map(Number);
  assert.equal(deadlines.length, 3);
  assert.equal(new Set(deadlines).size, 1, "one deadline for every project, though each ran a second after the other");
  // Fifteen seconds from a moment while the hook ran, however long a loaded machine took to start it.
  const ended = Math.ceil(Date.now() / 1000);
  assert.ok(deadlines[0] >= began + 15 && deadlines[0] <= ended + 15, `${deadlines[0] - began} s after the start, the hook took ${ended - began} s`);
});

test("the context hook gives the rules and the command that runs cage for each project", (t) => {
  const repository = copyFixture(t, "vertical");
  writeFile(repository, ".cage/config.json", JSON.stringify({ version: 1 }));
  const { code, stdout } = hook("context.sh", repository);
  assert.equal(code, 0);
  assert.ok(stdout.startsWith(fs.readFileSync(path.join(PLUGIN, "rules.md"), "utf8")));
  assert.ok(stdout.includes(`- ${repository}: \`${process.execPath} ${CLI}\``));
  assert.match(stdout, /never a bare `npx cage`/);
});

test("the context hook hands a session start to cage gate for each project and adds nothing to the context", (t) => {
  const repository = copyFixture(t, "vertical");
  writeFile(repository, ".cage/config.json", JSON.stringify({ version: 1 }));
  assert.equal(spawnSync("git", ["init", "--quiet"], { cwd: repository }).status, 0);
  const tmp = scratchDirectory(t, "plugin-tmp");
  const env = { TMPDIR: tmp, CAGE_GATE_SYNC_WORKER: "1" };
  const plain = hook("context.sh", repository, "", env);
  assert.deepEqual(fs.readdirSync(tmp), []);
  const started = hook("context.sh", repository, JSON.stringify({ session_id: "plugin-session", hook_event_name: "SessionStart", source: "startup" }), env);
  assert.deepEqual(started, plain);
  assert.equal(started.code, 0);
  // The gate recorded where the session started, and its baseline.
  assert.equal(fs.readdirSync(tmp).filter((name) => /^cage-session-[0-9a-f]+-[0-9a-f]+(\.baseline)?\.json$/.test(name)).length, 2);
});

test("the skills installed in this repository by init are the plugin's, byte for byte", () => {
  // cage checks itself with the published package; its agent must review with the skills the next release ships.
  for (const skill of ["cage-design", "cage-review"]) {
    const installed = fs.readFileSync(path.resolve(".claude/skills", skill, "SKILL.md"), "utf8");
    const shipped = fs.readFileSync(path.join(PLUGIN, "skills", skill, "SKILL.md"), "utf8");
    assert.equal(installed, shipped, `.claude/skills/${skill}/SKILL.md differs from plugin/skills: copy the plugin's`);
  }
});
