import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { createRequire } from "node:module";
import { inputIdentity, lstatKind, pathExists, readTextFile, recordingReads, recordingSystem, recordReads, UNRECORDED } from "../src/file-view.ts";
import type { CheckReport } from "../src/check.ts";
import { fileClock } from "../src/gate-snapshot.ts";
import { readCompilerOptions, type TypeScript } from "../src/typescript.ts";
import { runCli, useVersion } from "../src/main.ts";
import { configFrom } from "../src/config.ts";
import { configDigest, DEFAULT_WAIT_MS, DEFAULT_WORKERS, findState, MAX_DELAY_MS, MAX_STATES, MAX_WAIT_MS, MAX_WORKER_MS, onInputContent, settledInputs, startSession, storeState, usableRecord, workerFile, workerLimit } from "../src/gate-session.ts";
import { commit, delayed, files, forgetStates, gate, gateAsync, git, holdWorker, lookedForRecord, ranCheck, reason, recordOf, release, repository, start, stop, storedStates, temporary, waitFor } from "./gate-helpers.ts";
import { cli, contract, copyFixture, designFile, designProject, editFile, fixturesDir, mdx, scratchDirectory, writeFile } from "./helpers.ts";

const repositoryRoot = path.join(import.meta.dirname, "..");
const ts = createRequire(import.meta.url)("typescript") as TypeScript;

const SEND_TEST = "src/modules/campaigns/send.test.ts";
const unlinkSenderError = (root: string) => editFile(root, SEND_TEST, (text) => text.replace("/** @covers sender-error */", "/** unlinked */"));

/**
 * A repository with a project in `app/` and every kind of file the state covers: tracked, untracked outside the
 * project, ignored under the project (a generated directory the configuration excludes, read by the compiler; a
 * directory the discovery walks; a directory module resolution looks in), ignored outside the project (declaration
 * files an `include` glob reaches, one directory deep too), a sibling package linked into `node_modules` whose
 * declarations are not built yet, a declaration package in `node_modules`, the compiler linked into `node_modules`, a
 * nested repository, a skip-worktree file and an install marker.
 */
function monorepo(t: TestContext): { top: string; app: string } {
  const top = scratchDirectory(t, "gate-state");
  const app = path.join(top, "app");
  fs.cpSync(path.join(fixturesDir, "vertical"), app, { recursive: true });
  writeFile(top, ".gitignore", "node_modules/\nshared/generated.d.ts\nshared/types/\napp/generated/\napp/src/local/\napp/cache/\npackages/*/dist/\n");
  writeFile(app, ".cage/config.json", JSON.stringify({ version: 1, review: "off", exclude: ["**/node_modules/**", "**/generated/**", "**/cache/**"] }));
  const tsconfig = JSON.parse(fs.readFileSync(path.join(app, "tsconfig.json"), "utf8"));
  writeFile(app, "tsconfig.json", JSON.stringify({ ...tsconfig, compilerOptions: { ...tsconfig.compilerOptions, types: ["node", "extra"] }, include: ["src/**/*.ts", "generated/**/*.ts", "../shared/**/*.d.ts"] }));
  writeFile(app, "generated/api.ts", 'import type { Late } from "../cache/late.js";\nimport type { Sibling } from "sibling";\nexport const generated: Late = 1;\nexport type Both = [Late, Sibling];\n');
  writeFile(app, "generated/deep/keep.ts", "export const keep = 1;\n");
  writeFile(app, "cache/late.d.ts", "export type Late = number;\n");
  writeFile(app, "src/local/keep.txt", "Local.\n");
  writeFile(top, "shared/generated.d.ts", "declare const sharedValue: number;\n");
  writeFile(top, "shared/types/base.d.ts", "declare const baseValue: number;\n");
  writeFile(top, "shared/README.md", "Shared.\n");
  writeFile(top, "packages/sibling/package.json", JSON.stringify({ name: "sibling", version: "1.0.0", types: "dist/index.d.ts" }));
  writeFile(top, "packages/other/package.json", JSON.stringify({ name: "sibling", version: "1.0.0", types: "dist/index.d.ts" }));
  writeFile(top, "packages/other/dist/index.d.ts", "export type Sibling = boolean;\n");
  fs.mkdirSync(path.join(app, "node_modules"), { recursive: true });
  fs.symlinkSync(path.join(top, "packages/sibling"), path.join(app, "node_modules/sibling"));
  fs.symlinkSync(path.join(repositoryRoot, "node_modules/typescript"), path.join(app, "node_modules/typescript"));
  writeFile(app, "node_modules/@types/extra/index.d.ts", "declare const extraValue: number;\n");
  writeFile(app, "notes.txt", "Notes.\n");
  writeFile(app, "node_modules/.package-lock.json", "{}\n");
  git(top, "init", "--quiet", "--initial-branch=main");
  commit(top, "start");
  git(top, "update-index", "--skip-worktree", "app/notes.txt");
  writeFile(app, "vendor/lib/index.txt", "A nested repository.\n");
  git(path.join(app, "vendor/lib"), "init", "--quiet", "--initial-branch=main");
  commit(path.join(app, "vendor/lib"), "nested");
  return { top, app };
}

/** Points a link elsewhere, as a package manager or a person replaces it. */
const repoint = (link: string, target: string) => {
  fs.rmSync(link);
  fs.symlinkSync(target, link);
};

/** Rewrites a file with other content of the same length. */
const sameSize = (file: string) => {
  const text = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, text.replace("// edit", "// EDIT"));
  assert.equal(fs.statSync(file).size, Buffer.byteLength(text));
};

describe("the gate takes a project as unchanged only when nothing that could change the check did", () => {
  /** @tests Cli
   * @covers gate-unchanged */
  test("every change to what the start's check read makes the Stop run the check; a change to nothing it read does not", (t) => {
    const tmp = temporary(t);
    const { top, app } = monorepo(t);
    const ignoredRoot = scratchDirectory(t, "gate-ignored-root");
    fs.cpSync(path.join(fixturesDir, "vertical"), path.join(ignoredRoot, "app"), { recursive: true });
    writeFile(ignoredRoot, ".gitignore", "app/\n");
    writeFile(ignoredRoot, "README.md", "The project is ignored.\n");
    git(ignoredRoot, "init", "--quiet", "--initial-branch=main");
    commit(ignoredRoot, "start");
    const ignoredApp = path.join(ignoredRoot, "app");
    const profile = path.join(tmp, "profile.json");

    // [kind, project, change, whether the start's check read what changed]
    const rows: [string, string, () => void, "inputs" | "nothing"][] = [
      ["nothing", app, () => {}, "nothing"],
      ["tracked edit", app, () => fs.appendFileSync(path.join(app, "src/modules/quota/memory-quota.ts"), "// edit\n"), "inputs"],
      ["same-size edit", app, () => sameSize(path.join(app, "src/modules/quota/memory-quota.ts")), "inputs"],
      ["untracked file outside the project", app, () => writeFile(top, "notes/todo.txt", "To do.\n"), "nothing"],
      ["tracked file outside the project", app, () => writeFile(top, "shared/README.md", "Shared, edited.\n"), "nothing"],
      ["a commit of nothing the check read", app, () => commit(top, "notes"), "nothing"],
      ["ignored file under the root an include glob picks up", app, () => writeFile(app, "generated/extra.ts", "export const extra = 1;\n"), "inputs"],
      ["ignored file under the root an include glob picks up, a directory down", app, () => writeFile(app, "generated/deep/more.ts", "export const more = 1;\n"), "inputs"],
      ["ignored file under the root that wins module resolution", app, () => writeFile(app, "cache/late.ts", "export type Late = string;\n"), "inputs"],
      ["ignored input outside the root, rewritten", app, () => writeFile(top, "shared/generated.d.ts", "declare const sharedValue: string;\n"), "inputs"],
      ["ignored file outside the root an include glob picks up, a directory down", app, () => writeFile(top, "shared/types/extra.d.ts", "declare const more: number;\n"), "inputs"],
      ["a sibling package's declarations built", app, () => writeFile(top, "packages/sibling/dist/index.d.ts", "export type Sibling = string;\n"), "inputs"],
      ["a sibling package's link pointed elsewhere", app, () => repoint(path.join(app, "node_modules/sibling"), path.join(top, "packages/other")), "inputs"],
      ["the compiler's link pointed elsewhere", app, () => repoint(path.join(app, "node_modules/typescript"), path.join(repositoryRoot, "node_modules/typescript-5")), "inputs"],
      ["a declaration file in node_modules edited by hand", app, () => writeFile(app, "node_modules/@types/extra/index.d.ts", "declare const extraValue: string;\n"), "inputs"],
      ["excluded generated directory, rewritten", app, () => writeFile(app, "generated/api.ts", `${fs.readFileSync(path.join(app, "generated/api.ts"), "utf8")}// more\n`), "inputs"],
      ["nested repository", app, () => fs.appendFileSync(path.join(app, "vendor/lib/index.txt"), "More.\n"), "nothing"],
      ["skip-worktree file", app, () => fs.appendFileSync(path.join(app, "notes.txt"), "More.\n"), "nothing"],
      ["install marker", app, () => writeFile(app, "node_modules/.package-lock.json", '{ "installed": true }\n'), "nothing"],
      // Last of this project: a design file that is not one stops every check before the compiler.
      ["ignored test file under the root", app, () => writeFile(app, "src/local/local.test.ts", "export {};\n"), "inputs"],
      ["ignored implementation file under the root", app, () => writeFile(app, "src/local/local.ts", "export const local = 1;\n"), "inputs"],
      ["ignored design file under the root", app, () => writeFile(app, "src/local/local.cage.mdx", "# Local\n"), "inputs"],
      ["root itself ignored, a new name", ignoredApp, () => writeFile(ignoredApp, "src/extra.json", "{}\n"), "inputs"],
      ["root itself ignored, rewritten", ignoredApp, () => fs.appendFileSync(path.join(ignoredApp, "src/modules/quota/memory-quota.ts"), "// edit\n"), "inputs"],
    ];
    for (const [index, [kind, root, change, seen]] of rows.entries()) {
      const session = `row-${index}`;
      assert.equal(start(root, tmp, session).code, 0, kind);
      change();
      // Every change is new: no state checked before has its inputs, so the check runs when it read what changed.
      const run = stop(root, tmp, session, { CAGE_PROFILE: profile });
      // A change may bring in an error; what matters here is that the check ran.
      assert.ok(run.code === 0 || run.code === 2, `${kind}: ${run.stderr}`);
      assert.equal(ranCheck(profile), seen !== "nothing", `${kind}: ${run.stderr}`);
    }
    // The gate wrote nothing into either repository.
    assert.doesNotMatch(git(top, "status", "--porcelain"), /cage-/);
    assert.equal(git(ignoredRoot, "status", "--porcelain"), "");
  });

  /** @tests Cli
   * @covers gate-unchanged */
  test("a file the check only found and never read is an input: deleted or replaced by a directory, neither an unchanged start nor a checked state answers", (t) => {
    const tmp = temporary(t);
    const profile = path.join(tmp, "profile.json");
    // A test imports a script file the compiler resolves (it is there) and never reads (`allowJs` is off): whether the
    // import resolves decides whether the file's tests are active.
    const changes: [string, (file: string) => void][] = [
      ["deleted", (file) => fs.rmSync(file)],
      ["replaced by a directory", (file) => {
        fs.rmSync(file);
        writeFile(file, "README.md", "Not a script.\n");
      }],
    ];
    for (const [what, change] of changes) {
      for (const answer of ["unchanged", "stored"] as const) {
        const root = repository(t);
        writeFile(root, "vendor/x.js", "export const x = 1;\n");
        editFile(root, SEND_TEST, (text) => `import "../../../vendor/x.js";\n${text}`);
        commit(root, "a found-only file");
        const strictBefore = cli(root, "check");
        assert.equal(strictBefore.code, 0, strictBefore.stdout);
        const session = `${what}-${answer}`;
        assert.equal(start(root, tmp, session).code, 0);
        if (answer === "stored") {
          // A state of its own, checked and stored by a Stop, and answering the next Stop without a check.
          fs.appendFileSync(path.join(root, "src/modules/quota/memory-quota.ts"), "// edit\n");
          assert.equal(stop(root, tmp, session, { CAGE_PROFILE: profile }).code, 0);
          assert.equal(ranCheck(profile), true, `${what}, ${answer}: the edit is checked`);
          assert.equal(stop(root, tmp, session, { CAGE_PROFILE: profile }).code, 0);
          assert.equal(ranCheck(profile), false, `${what}, ${answer}: the state answers`);
        }
        change(path.join(root, "vendor/x.js"));
        const strict = cli(root, "check");
        assert.match(strict.stdout, /E_TEST_INACTIVE/, `${what}, ${answer}: the full check finds the import broken`);
        const run = stop(root, tmp, session, { CAGE_PROFILE: profile });
        assert.equal(ranCheck(profile), true, `${what}, ${answer}: ${run.stderr}`);
        assert.equal(run.code, 2, `${what}, ${answer}: ${run.stderr}`);
        assert.match(run.stderr, /E_TEST_INACTIVE/, `${what}, ${answer}`);
      }
    }
  });

  /** @tests Cli
   * @covers gate-unchanged */
  test("a run during which what it read moved is neither a baseline nor a checked state, even when it moved back", async (t) => {
    const tmp = temporary(t);
    const { top, app } = monorepo(t);
    const states = () => storedStates(tmp);
    /** A rewrite and a restore, content and modification time both: only the change time stays moved. */
    const touchAndRestore = (file: string) => {
      const text = fs.readFileSync(file);
      const { atime, mtime } = fs.statSync(file);
      fs.writeFileSync(file, `${text}// moved\n`);
      fs.writeFileSync(file, text);
      fs.utimesSync(file, atime, mtime);
    };
    // [what, change, whether the run read what changed]
    const changes: [string, () => void, boolean][] = [
      ["a tracked input moved and moved back", () => touchAndRestore(path.join(app, "src/modules/quota/memory-quota.ts")), true],
      ["an ignored input outside the project moved and moved back", () => touchAndRestore(path.join(top, "shared/generated.d.ts")), true],
      // Neither read nor under the project: the run saw one state of what it read.
      ["a new untracked file outside the project", () => writeFile(top, `notes/${Date.now()}.txt`, "To do.\n"), false],
    ];
    for (const [index, [what, change, read]] of changes.entries()) {
      // The worker: the change happens while it waits after its check.
      const session = `worker-${index}`;
      const marks = files(tmp, "cage-gate-delay-");
      assert.equal(start(app, tmp, session, { CAGE_GATE_WORKER_DELAY_MS: String(MAX_DELAY_MS) }).code, 0);
      const cached = states();
      await delayed(tmp, marks);
      change();
      // The worker goes on when the change is made, not after a time that a loaded machine might outrun.
      release(tmp, marks);
      const record = recordOf(tmp, session);
      waitFor(record.replace(/\.json$/, ".baseline.json"));
      assert.equal(JSON.parse(fs.readFileSync(record.replace(/\.json$/, ".baseline.json"), "utf8")).status, read ? "tainted" : "complete", what);
      assert.equal(states(), cached + (read ? 0 : 1), `${what}: a state stored by the worker only when it saw one`);

      // A Stop that ran the check: the change happens while it waits after its check.
      const stopping = `stop-${index}`;
      assert.equal(start(app, tmp, stopping, { CAGE_GATE_SYNC_WORKER: "1" }).code, 0);
      fs.appendFileSync(path.join(app, "src/modules/quota/memory-quota.ts"), `// stop ${index}\n`);
      const before = states();
      const stopMarks = files(tmp, "cage-gate-delay-");
      const running = gateAsync(app, tmp, { session_id: stopping, hook_event_name: "Stop", stop_hook_active: false }, { CAGE_GATE_STOP_DELAY_MS: String(MAX_DELAY_MS) });
      await delayed(tmp, stopMarks);
      change();
      release(tmp, stopMarks);
      assert.equal((await running).code, 0);
      assert.equal(states(), before + (read ? 0 : 1), `${what}: a state stored by the Stop only when it saw one`);
    }
  });

  /** @tests Cli
   * @covers gate-session-record */
  test("a checked state is used only with the same configuration and base and while every input it read is as it was", (t) => {
    const tmp = temporary(t);
    const { top, app } = monorepo(t);
    writeFile(app, ".cage/strict.json", JSON.stringify({ version: 1, review: "require", exclude: ["**/node_modules/**", "**/generated/**"] }));
    commit(top, "a second configuration");
    const profile = path.join(tmp, "profile.json");
    const at = (session: string, ...args: string[]) => start(app, tmp, session, { CAGE_GATE_SYNC_WORKER: "1", CAGE_PROFILE: profile }, "startup", ...args);
    assert.equal(at("s1").code, 0);
    assert.equal(ranCheck(profile), true);
    assert.equal(at("s2").code, 0);
    assert.equal(ranCheck(profile), false);
    // Another configuration in the same state is another state: its missing reviews are errors of its start.
    assert.equal(at("s3", "--config", ".cage/strict.json").code, 0);
    assert.equal(ranCheck(profile), true);
    assert.match(stop(app, tmp, "s3", {}, false, "--config", ".cage/strict.json").stderr, /^cage gate: nothing changed since the session started; 3 errors \(3 E_REVIEW_MISSING\)/);
    // An input the stored check read, ignored and outside the project, rewritten: the state is not used.
    writeFile(top, "shared/generated.d.ts", "declare const sharedValue: boolean;\n");
    assert.equal(at("s4").code, 0);
    assert.equal(ranCheck(profile), true);

    // Another base in the same state is another state: a lock of the first base is gone from the lock file.
    const locked = designProject(t, { m: mdx(contract("Quota", "take(n: number): boolean;", "@final", "@invariant empty An empty quota refuses.")) });
    writeFile(locked, ".cage/config.json", JSON.stringify({ version: 1, review: "off" }));
    assert.equal(cli(locked, "lock").code, 0);
    git(locked, "init", "--quiet", "--initial-branch=main");
    commit(locked, "locked");
    const first = git(locked, "rev-parse", "HEAD").trim();
    fs.rmSync(path.join(locked, ".cage/lock.json"));
    commit(locked, "unlocked");
    const second = git(locked, "rev-parse", "HEAD").trim();
    const on = (session: string, base: string) => start(locked, tmp, session, { CAGE_GATE_SYNC_WORKER: "1", CAGE_PROFILE: profile }, "startup", "--base", base);
    assert.equal(on("b1", first).code, 0);
    assert.equal(ranCheck(profile), true);
    assert.match(stop(locked, tmp, "b1", {}, false, "--base", first).stderr, /E_LOCK_BASE/);
    assert.equal(on("b2", second).code, 0);
    assert.equal(ranCheck(profile), true);
    assert.doesNotMatch(stop(locked, tmp, "b2", {}, false, "--base", second).stderr, /E_LOCK_BASE/);
  });

  /** @tests Cli
   * @covers gate-session-record */
  test("only the worker the start launched computes a baseline, once, and never a run with hook input", async (t) => {
    const tmp = temporary(t);
    const root = repository(t, { version: 1, review: "require" });
    // Variables set in the environment do not make a Stop a worker: it is the gate, and blocks.
    unlinkSenderError(root);
    for (const env of [{ CAGE_GATE_WORKER: "1" } as Record<string, string>, { CAGE_GATE_WORKER: "s1", CAGE_GATE_SESSION: "s1" }, { CAGE_GATE_WORKER: "0".repeat(32), CAGE_GATE_SESSION: "s1" }]) {
      const run = stop(root, tmp, "s1", env);
      assert.equal(run.code, 2, JSON.stringify(env));
      assert.match(run.stderr, /^cage gate: blocked/);
    }
    // The error is there from the start of the sessions below.
    commit(root, "an error");

    // The token of a live worker's note, in the environment: a Stop of its session, a Stop of another session and a
    // gate without input are each the gate — the first two have hook input, and the worker took the token already.
    const marks = files(tmp, "cage-gate-delay-");
    assert.equal(start(root, tmp, "live", { CAGE_GATE_WORKER_DELAY_MS: "4000" }).code, 0);
    const record = recordOf(tmp, "live");
    const [note, claim, baseline] = [".worker.json", ".claim.json", ".baseline.json"].map((suffix) => record.replace(/\.json$/, suffix));
    const { token, pid } = JSON.parse(fs.readFileSync(note, "utf8")) as { token: string; pid: number };
    assert.match(token, /^[0-9a-f]{32}$/);
    await delayed(tmp, marks);
    assert.equal(JSON.parse(fs.readFileSync(claim, "utf8")).pid, pid, "the launched process claimed the token");
    const env = { CAGE_GATE_WORKER: token, CAGE_GATE_SESSION: "live" };
    const other = stop(root, tmp, "other", env);
    assert.equal(other.code, 2);
    assert.match(other.stderr, /^cage gate: blocked/);
    const bare = gate(root, tmp, undefined, env);
    assert.equal(bare.code, 2);
    assert.match(bare.stderr, /^cage gate: blocked/);
    assert.equal(JSON.parse(fs.readFileSync(claim, "utf8")).pid, pid, "nobody claimed it again");
    const own = stop(root, tmp, "live", env);
    assert.equal(own.code, 0);
    assert.match(own.stderr, /^cage gate: nothing changed since the session started; \d+ errors/);
    assert.ok(fs.existsSync(baseline));
    // A note whose baseline is there admits nobody, claimed or not.
    fs.rmSync(claim);
    const late = gate(root, tmp, "", env);
    assert.equal(late.code, 2);
    assert.match(late.stderr, /^cage gate: blocked/);
    assert.ok(!fs.existsSync(claim));
    // Nor does a value that is not the token.
    const forged = stop(root, tmp, "live", { CAGE_GATE_WORKER: "f".repeat(32), CAGE_GATE_SESSION: "live" });
    assert.match(forged.stderr, /^cage gate: nothing changed since the session started/);
    // A start that runs its worker itself claims the token the same way (in a state not cached yet).
    writeFile(root, "notes.txt", "A new state.\n");
    assert.equal(start(root, tmp, "sync").code, 0);
    const syncClaim = recordOf(tmp, "sync").replace(/\.json$/, ".claim.json");
    assert.ok(fs.existsSync(syncClaim));
    // A token nobody claimed yet and no baseline: a Stop that shows it is still the gate, since it has hook input.
    fs.rmSync(syncClaim);
    fs.rmSync(recordOf(tmp, "sync").replace(/\.json$/, ".baseline.json"));
    const unclaimed = JSON.parse(fs.readFileSync(recordOf(tmp, "sync").replace(/\.json$/, ".worker.json"), "utf8")) as { token: string };
    const hooked = stop(root, tmp, "sync", { CAGE_GATE_WORKER: unclaimed.token, CAGE_GATE_SESSION: "sync" });
    assert.equal(hooked.code, 2, hooked.stderr);
    assert.match(hooked.stderr, /^cage gate: blocked/);
    assert.ok(!fs.existsSync(syncClaim), "the Stop did not take the token");
  });

  /** @tests Cli
   * @covers gate-session-record */
  test("a Stop is strict at once when its worker is gone, never started, queued or past its bound, and waits no longer than its cap", (t) => {
    const tmp = temporary(t);
    const root = repository(t, { version: 1, review: "require" });
    assert.equal(start(root, tmp, "s2").code, 0);
    const record = recordOf(tmp, "s2");
    const [note, claim, baseline] = [".worker.json", ".claim.json", ".baseline.json"].map((suffix) => record.replace(/\.json$/, suffix));
    const { token } = JSON.parse(fs.readFileSync(note, "utf8")) as { token: string };
    const rewrite = (file: string, value: object | undefined) => {
      fs.rmSync(file, { force: true });
      if (value !== undefined) fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    };
    fs.rmSync(baseline);
    // How long the Stop looked for its record and baseline, waiting included: the check after it is no part of the
    // wait, so the bounds below hold however loaded the machine is.
    const profile = path.join(tmp, "profile.json");
    const looked = () => {
      let total = 0;
      let found = false;
      const walk = (span: { name: string; inclusiveSeconds: number; children: unknown[] }) => {
        if (span.name !== "gate-record") for (const child of span.children) walk(child as typeof span);
        else [total, found] = [total + span.inclusiveSeconds * 1000, true];
      };
      walk(JSON.parse(fs.readFileSync(profile, "utf8")).spans);
      assert.ok(found, "the Stop looked for its record");
      return total;
    };
    const dead = 2 ** 22 + 12345;
    const cases: [object | undefined, object | undefined, string][] = [
      [{ token, pid: dead }, undefined, "the worker computing the baseline of the session start ended without one"],
      [{ token, pid: null }, undefined, "no worker is computing the baseline of the session start"],
      [undefined, undefined, "no worker is computing the baseline of the session start"],
      [{ token, pid: process.pid }, { pid: dead, state: "running", since: Date.now() }, "the worker computing the baseline of the session start ended without one"],
      [{ token, pid: process.pid }, { pid: process.pid, state: "queued", since: Date.now() }, "the worker of the session start is waiting for a free worker slot"],
      [{ token, pid: process.pid }, { pid: process.pid, state: "running", since: Date.now() - MAX_WORKER_MS - 1000 }, "the worker of the session start has run longer than 10 minutes"],
    ];
    for (const [noted, claimed, why] of cases) {
      rewrite(note, noted);
      rewrite(claim, claimed);
      assert.equal(reason(stop(root, tmp, "s2", { CAGE_GATE_WAIT_MS: "60000", CAGE_PROFILE: profile })), why);
      assert.ok(looked() < MAX_WAIT_MS / 3, `${why}: not the whole wait (${looked()} ms)`);
    }
    // A worker computing (this process stands for it): the wait ends at its cap, whatever the variable asks for.
    assert.equal(MAX_WAIT_MS, DEFAULT_WAIT_MS);
    rewrite(claim, { pid: process.pid, state: "running", since: Date.now() });
    assert.equal(reason(stop(root, tmp, "s2", { CAGE_GATE_WAIT_MS: "600000", CAGE_PROFILE: profile })), "the baseline of the session start was not ready in time");
    const waited = looked();
    assert.ok(waited >= MAX_WAIT_MS - 500 && waited < MAX_WAIT_MS + 5_000, `waited ${waited} ms`);
    assert.equal(MAX_DELAY_MS, 10_000);

    // A worker that could not be started: the start says so in a failed baseline, and the Stop is strict at once.
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      const configuration = { path: null, read: "missing" as const, file: ".cage/config.json" };
      const context = { root, version: "test", config: configDigest(null, configFrom(configuration.read, configuration.file)), base: null, configuration };
      assert.equal(startSession(context, "s3", "startup", () => undefined), "no-worker");
      assert.ok(!fs.existsSync(workerFile("s3", root)) || JSON.parse(fs.readFileSync(workerFile("s3", root), "utf8")).pid === null);
      assert.deepEqual(usableRecord(context, "s3", Date.now() + 60_000), { reason: "the baseline of the session start could not be computed: its worker could not be started" });
    } finally {
      process.env.TMPDIR = previous;
    }
  });

  /** @tests Cli
   * @covers gate-session-record */
  test("a Stop that finds the baseline still being computed checks first: a clean check passes at once, errors wait for the baseline within the budget", async (t) => {
    const tmp = temporary(t);
    const profile = path.join(tmp, "profile.json");
    /**
     * Starts a session whose worker is still computing as far as any Stop can tell (held: this process stands for it,
     * its baseline set aside), with no checked state to answer from, so that the Stop runs its check.
     */
    const busy = (root: string, session: string) => {
      assert.equal(start(root, tmp, session).code, 0);
      forgetStates(tmp);
      return holdWorker(tmp, session);
    };
    // Clean: the Stop's own check finds nothing that blocks, and it passes without waiting for the baseline — it does
    // not look for it a second time.
    const clean = repository(t, { version: 1, review: "off" });
    busy(clean, "clean");
    const passed = stop(clean, tmp, "clean", { CAGE_PROFILE: profile });
    assert.deepEqual(passed, { code: 0, stdout: "", stderr: "" });
    assert.equal(ranCheck(profile), true);
    assert.equal(lookedForRecord(profile).calls, 1, "the Stop did not wait for the baseline");

    // Errors that were there at the start: the Stop waits for the baseline and excuses them when it arrives in time.
    // The Stop holds after its check until the test lets the baseline appear and the Stop go on.
    const errors = repository(t, { version: 1, review: "require" });
    const held = busy(errors, "errors");
    const marks = files(tmp, "cage-gate-delay-");
    const waiting = gateAsync(errors, tmp, { session_id: "errors", hook_event_name: "Stop", stop_hook_active: false }, { CAGE_GATE_STOP_DELAY_MS: String(MAX_DELAY_MS), CAGE_PROFILE: profile });
    await delayed(tmp, marks);
    held.restore();
    release(tmp, marks);
    const excused = await waiting;
    assert.equal(excused.code, 0, excused.stderr);
    assert.equal(excused.stderr, "cage gate: nothing changed since the session started; 3 errors (3 E_REVIEW_MISSING) that were there at its start do not block; `cage check` lists them.\n");
    assert.equal(lookedForRecord(profile).calls, 2, "the Stop looked for the baseline again after its check");

    // Not in time: strict, with the reason, after the check and what was left of the budget, not more.
    const late = repository(t, { version: 1, review: "require" });
    busy(late, "late");
    const began = Date.now();
    const strict = stop(late, tmp, "late", { CAGE_GATE_WAIT_MS: "2000", CAGE_PROFILE: profile });
    const waited = Date.now() - began;
    assert.equal(strict.code, 2);
    assert.equal(reason(strict), "the baseline of the session start was not ready in time");
    // At least the budget passed; the looks for the baseline, waits included, took no more than the budget.
    assert.ok(waited >= 2000, `waited ${waited} ms`);
    assert.ok(lookedForRecord(profile).ms < 2000 + 1500, `looked ${lookedForRecord(profile).ms} ms`);
  });

  /** @tests Cli
   * @covers gate-session-record */
  test("at most as many workers compute at once as allowed; a slot whose holder is gone or that is past the bound is taken over and swept", async (t) => {
    const tmp = temporary(t);
    // Two workers by default, and only a number changes that.
    assert.deepEqual([undefined, "", "0", "x", "-1", "3"].map(workerLimit), [DEFAULT_WORKERS, DEFAULT_WORKERS, DEFAULT_WORKERS, DEFAULT_WORKERS, DEFAULT_WORKERS, 3]);
    assert.equal(DEFAULT_WORKERS, 2);
    const slots = () => files(tmp, "cage-worker-slot-");
    const slot = () => path.join(tmp, `cage-worker-slot-${process.getuid!()}-0.lock`);
    const lock = (pid: number, takenAt: number) => fs.writeFileSync(slot(), JSON.stringify({ pid, nonce: "0123456789abcdef", takenAt }), { mode: 0o600 });
    const one = { CAGE_GATE_WORKERS: "1" };

    // Workers wait for a slot: with one allowed, two starts compute one after the other.
    const [first, second] = [repository(t, { version: 1, review: "off" }), repository(t, { version: 1, review: "off" })];
    const env = { ...one, CAGE_GATE_WORKER_DELAY_MS: "1500" };
    const began = Date.now();
    assert.equal(start(first, tmp, "q1", env).code, 0);
    assert.equal(start(second, tmp, "q2", env).code, 0);
    let most = 0;
    const done = [recordOf(tmp, "q1"), recordOf(tmp, "q2")].map((file) => file.replace(/\.json$/, ".baseline.json"));
    while (!done.every((file) => fs.existsSync(file))) {
      most = Math.max(most, slots().filter((name) => name.endsWith(".lock")).length);
      assert.ok(Date.now() - began < 120_000);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(most, 1);
    assert.ok(Date.now() - began >= 3000, "one after the other");
    for (const [root, session] of [[first, "q1"], [second, "q2"]] as const) assert.equal(stop(root, tmp, session).code, 0);
    assert.deepEqual(slots(), []);

    // A slot held by a live process (this one) keeps the worker queued, and its Stop is strict at once; freed, the
    // worker computes. Its project has errors, so that the strict gate says why.
    const third = repository(t, { version: 1, review: "require" });
    lock(process.pid, Date.now());
    assert.equal(start(third, tmp, "q3", one).code, 0);
    const claim = recordOf(tmp, "q3").replace(/\.json$/, ".claim.json");
    const queued = Date.now();
    while (!(fs.existsSync(claim) && JSON.parse(fs.readFileSync(claim, "utf8")).state === "queued")) {
      assert.ok(Date.now() - queued < 60_000, "the worker did not queue");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(reason(stop(third, tmp, "q3")), "the worker of the session start is waiting for a free worker slot");
    fs.rmSync(slot());
    waitFor(recordOf(tmp, "q3").replace(/\.json$/, ".baseline.json"));
    assert.match(stop(third, tmp, "q3").stderr, /^cage gate: nothing changed since the session started/);

    // Stale: a live process that took the slot longer ago than a worker may run (pid 1 after a reboot, a reused
    // id), or a process that is gone — the next worker takes it over at once. Its wait for a slot is cut to 3 s, so a
    // slot not taken over fails the worker within seconds instead of after the ten-minute wait.
    for (const [pid, age] of [[1, MAX_WORKER_MS + 60_000], [process.pid, MAX_WORKER_MS + 60_000], [2 ** 22 + 12345, 0]] as const) {
      const project = repository(t, { version: 1, review: "off" });
      lock(pid, Date.now() - age);
      assert.equal(start(project, tmp, `stale-${pid}`, { ...one, CAGE_GATE_SYNC_WORKER: "1", CAGE_GATE_SLOT_WAIT_MS: "3000" }).code, 0);
      // Not queued: a slot not taken over would have failed the worker after its 3 s wait, with no complete baseline.
      assert.equal(JSON.parse(fs.readFileSync(recordOf(tmp, `stale-${pid}`).replace(/\.json$/, ".baseline.json"), "utf8")).status, "complete");
      assert.deepEqual(slots(), []);
    }
    // The sweep removes a stale slot, and what an interrupted takeover left, with the rest.
    lock(2 ** 22 + 12345, Date.now());
    const aside = `${slot()}.99.abcd.aside`;
    fs.writeFileSync(aside, "{}", { mode: 0o600 });
    fs.utimesSync(aside, new Date(Date.now() - 2 * 60 * 60 * 1000), new Date(Date.now() - 2 * 60 * 60 * 1000));
    stop(first, tmp, "q1");
    assert.deepEqual(slots(), []);
  });
});

describe("what makes an error the session's", () => {
  /** @tests Cli
   * @covers diagnostic-identity */
  test("a locked declaration changed again, or an erroring line edited, is a new error; a moved or re-indented line is not", (t) => {
    const tmp = temporary(t);
    // A @final contract changed and committed before the session: a lock violation at its start.
    const root = designProject(t, { m: mdx(contract("Quota", "take(n: number): boolean;\n  left(): number;", "@final", "@invariant empty An empty quota refuses.")) });
    writeFile(root, ".cage/config.json", JSON.stringify({ version: 1, review: "off" }));
    assert.equal(cli(root, "lock").code, 0);
    editFile(root, designFile("m"), (text) => text.replace("left(): number;", "left(): string;"));
    git(root, "init", "--quiet", "--initial-branch=main");
    commit(root, "a locked contract changed");
    assert.match(cli(root, "check").stdout, /^E_LOCK_VIOLATION: /m);
    assert.equal(start(root, tmp, "s1").code, 0);
    // The same violation on another line of the document: not new.
    editFile(root, designFile("m"), (text) => text.replace("# Module\n", "# Module\n\nMore prose.\n"));
    assert.equal(stop(root, tmp, "s1").code, 0);
    // The same declaration changed again, on a line other than the one the violation points at: new, and it blocks.
    editFile(root, designFile("m"), (text) => text.replace("left(): string;", "left(): boolean;"));
    const blocked = stop(root, tmp, "s1");
    assert.equal(blocked.code, 2);
    assert.match(blocked.stderr, /^E_LOCK_VIOLATION: /m);

    // A locked contract whose invariant changed before the session: the same invariant changed again is a new error.
    const invariant = designProject(t, { m: mdx(contract("Quota", "take(n: number): boolean;", "@final", "@invariant empty An empty quota refuses.")) });
    writeFile(invariant, ".cage/config.json", JSON.stringify({ version: 1, review: "off" }));
    assert.equal(cli(invariant, "lock").code, 0);
    editFile(invariant, designFile("m"), (text) => text.replace("An empty quota refuses.", "An empty quota refuses at once."));
    git(invariant, "init", "--quiet", "--initial-branch=main");
    commit(invariant, "a locked invariant changed");
    assert.match(cli(invariant, "check").stdout, /^E_LOCK_VIOLATION: /m);
    assert.equal(start(invariant, tmp, "s3").code, 0);
    assert.equal(stop(invariant, tmp, "s3").code, 0);
    editFile(invariant, designFile("m"), (text) => text.replace("An empty quota refuses at once.", "An empty quota refuses later."));
    const again = stop(invariant, tmp, "s3");
    assert.equal(again.code, 2, again.stderr);
    assert.match(again.stderr, /^E_LOCK_VIOLATION: /m);

    // A type error at the start; its line moved, re-indented, then edited.
    const typed = repository(t);
    const file = "src/modules/quota/memory-quota.ts";
    fs.appendFileSync(path.join(typed, file), 'export const broken: number = "a";\n');
    commit(typed, "a type error");
    assert.match(cli(typed, "check").stdout, /^E_TYPESCRIPT: /m);
    assert.equal(start(typed, tmp, "s2").code, 0);
    editFile(typed, file, (text) => `// A line above.\n${text.replace('export const broken: number = "a";', '   export   const broken: number = "a";')}`);
    assert.equal(stop(typed, tmp, "s2").code, 0);
    editFile(typed, file, (text) => text.replace('"a";', '"b";'));
    const edited = stop(typed, tmp, "s2");
    assert.equal(edited.code, 2);
    assert.match(edited.stderr, /^E_TYPESCRIPT: /m);
  });
});

describe("what a run of the check read", () => {
  /** @tests Cli
   * @covers gate-unchanged */
  test("a recursive listing is followed directory by directory, as the compiler lists it, and a listing that cannot be followed is not trusted", (t) => {
    const { top, app } = monorepo(t);
    const tsconfig = path.join(app, "tsconfig.json");
    const { result, inputs, distrust } = recordReads(() => readCompilerOptions(ts, tsconfig));
    assert.equal(distrust, undefined);
    const keys = new Set(inputs.map(([key]) => key));
    // The files the compiler's expansion found, and every directory it visited to find them, inside and outside the root.
    for (const file of ["generated/deep/keep.ts", "../shared/types/base.d.ts", "../shared/generated.d.ts"]) assert.ok(result.fileNames.includes(path.join(app, file)), file);
    for (const directory of [app, path.join(app, "generated"), path.join(app, "generated/deep"), path.join(top, "shared"), path.join(top, "shared/types")]) assert.ok(keys.has(directory), directory);
    // The port over the disk lists what the compiler listed.
    const parsed = JSON.parse(fs.readFileSync(tsconfig, "utf8")) as { include: string[] };
    const extensions = [".ts", ".tsx", ".d.ts"];
    const compiler = ts.sys.readDirectory(app, extensions, undefined, parsed.include);
    const ported = recordReads(() => recordingSystem({ ...ts.sys }, ts.sys.useCaseSensitiveFileNames).readDirectory(app, extensions, undefined, parsed.include));
    assert.deepEqual(ported.result, compiler);
    assert.equal(ported.distrust, undefined);
    // A listing the port cannot follow — here a system that lists a file the disk does not hold — is not trusted.
    const lying = { ...ts.sys, readDirectory: (...args: Parameters<typeof ts.sys.readDirectory>) => [...ts.sys.readDirectory(...args), path.join(app, "generated/phantom.ts")] };
    const doubted = recordReads(() => recordingSystem(lying, ts.sys.useCaseSensitiveFileNames).readDirectory(app, extensions, undefined, parsed.include));
    assert.match(doubted.distrust ?? "", /could not be followed directory by directory/);
  });

  /** @tests Cli
   * @covers gate-unchanged */
  test("what reads the disk unrecorded is not offered to a recorded run, and a recorded check calls none of it", (t) => {
    const offered = recordingSystem({ ...ts.sys }, ts.sys.useCaseSensitiveFileNames);
    for (const name of UNRECORDED) assert.equal(name in offered, false, name);
    // A whole check, recorded: the compiler's own system is watched for the same calls.
    const root = copyFixture(t, "vertical");
    const system = ts.sys as unknown as Record<string, unknown>;
    const calls: string[] = [];
    const originals = UNRECORDED.map((name) => [name, system[name]] as const);
    t.after(() => {
      for (const [name, original] of originals) system[name] = original;
    });
    for (const [name, original] of originals) {
      if (typeof original === "function") system[name] = (...args: unknown[]) => {
        calls.push(name);
        return (original as (...args: unknown[]) => unknown).apply(ts.sys, args);
      };
    }
    const run = recordReads(() => cli(root, "check"));
    assert.ok(run.inputs.length > 0);
    assert.deepEqual(calls, []);
  });

  /** @tests Cli
   * @covers gate-unchanged */
  test("a lookup without following a link, and where each link of a listing leads, are inputs: a change to either is one", (t) => {
    const directory = scratchDirectory(t, "gate-kinds");
    writeFile(directory, "listed/plain.ts", "export {};\n");
    writeFile(directory, "target/index.d.ts", "export {};\n");
    writeFile(directory, "other.d.ts", "export {};\n");
    const listed = path.join(directory, "listed");
    const link = path.join(listed, "linked");
    fs.symlinkSync(path.join(directory, "target"), link);
    // A link to a file the expansion does not list (no matching extension), later a directory it enters.
    writeFile(directory, "data.txt", "Data.\n");
    const dataLink = path.join(listed, "data.txt");
    fs.symlinkSync(path.join(directory, "data.txt"), dataLink);
    const file = path.join(listed, "plain.ts");
    const changed = (inputs: [string, string][]) => inputs.filter(([key, identity]) => inputIdentity(key) !== identity).map(([key]) => key);

    // A file found by `lstat` (discovery's look at one path), then replaced by a link to the same bytes.
    const looked = recordReads(() => lstatKind(file).isFile());
    assert.deepEqual(looked.inputs, [[`lkind:${file}`, "file"]]);
    fs.renameSync(file, path.join(directory, "plain.ts"));
    fs.symlinkSync(path.join(directory, "plain.ts"), file);
    assert.deepEqual(changed(looked.inputs), [`lkind:${file}`]);

    // A listing that follows links: the link leads to a directory, then to a file. The listed directory's own
    // identity does not move, since its entries are the same names of the same kinds.
    const system = recordingSystem({ ...ts.sys }, ts.sys.useCaseSensitiveFileNames);
    const directories = recordReads(() => system.getDirectories(listed));
    const expanded = recordReads(() => system.readDirectory(listed, [".ts", ".d.ts"], undefined, ["**/*"]));
    assert.deepEqual(directories.result, ["linked"]);
    assert.ok(expanded.result.includes(path.join(link, "index.d.ts").split(path.sep).join("/")), JSON.stringify(expanded.result));
    // What the link leads to becomes a file; the link and the listed directory are untouched.
    fs.rmSync(path.join(directory, "target"), { recursive: true });
    fs.copyFileSync(path.join(directory, "other.d.ts"), path.join(directory, "target"));
    assert.deepEqual(changed(directories.inputs), [`kind:${link}`]);
    // The directory it entered through the link is in its inputs by its full identity (which holds the kind).
    assert.ok(changed(expanded.inputs).includes(link), JSON.stringify(changed(expanded.inputs)));
    fs.rmSync(path.join(directory, "data.txt"));
    writeFile(directory, "data.txt/more.ts", "export {};\n");
    assert.ok(changed(expanded.inputs).includes(`kind:${dataLink}`), JSON.stringify(changed(expanded.inputs)));
  });

  /** @tests Cli
   * @covers gate-unchanged */
  test("a run saw one state only when no input changed after it first read it and none was written after the run began", (t) => {
    const directory = scratchDirectory(t, "gate-settled");
    const file = path.join(directory, "input.ts");
    writeFile(directory, "input.ts", "export const a = 1;\n");
    const missing = path.join(directory, "missing.ts");
    const read = recordReads(() => {
      readTextFile(file);
      return pathExists(missing);
    });
    assert.equal(read.result, false);
    assert.deepEqual(read.inputs, [[file, read.inputs[0][1]], [`kind:${missing}`, "missing"]]);
    // A lookup that found something is an input as well, by the kind it found; one of a path read too is in the read.
    const found = recordReads(() => [pathExists(file), pathExists(directory)]);
    assert.deepEqual(found.inputs, [[`kind:${directory}`, "directory"], [`kind:${file}`, "file"]]);
    assert.deepEqual(recordReads(() => [pathExists(file), readTextFile(file)]).inputs.map(([key]) => key), [file]);
    const clock = fileClock(directory);
    // Settled: identities as first read, and nothing written since the clock.
    assert.ok(!("unsettled" in settledInputs(read, clock + 10n ** 12n)));
    // An input that is no longer what the run first read is not settled, whatever its times say (a coarse or stepped clock).
    const moved: [string, string][] = [[file, "1:1:1:1:1"], read.inputs[1]];
    assert.ok("unsettled" in settledInputs({ inputs: moved }, 2n ** 80n));
    // Nor is one written at or after the clock, even when its identity is the one first read.
    assert.ok("unsettled" in settledInputs(read, 0n));
    // Written at the clock is written after it: Linux stamps a write with the time of the kernel's last tick, so a
    // write made as the run began carries the run's own time. One nanosecond later the input is settled.
    const stamped = fs.statSync(file, { bigint: true });
    const last = stamped.mtimeNs > stamped.ctimeNs ? stamped.mtimeNs : stamped.ctimeNs;
    assert.ok("unsettled" in settledInputs(read, last));
    assert.ok(!("unsettled" in settledInputs(read, last + 1n)));
    // A path looked up and not found, there now: not as first read.
    writeFile(directory, "missing.ts", "export {};\n");
    assert.ok("unsettled" in settledInputs(read, clock + 10n ** 12n));
    // Recording costs nothing outside a run: a read outside `recordReads` notes nothing anywhere.
    assert.equal(recordingReads(), false);
  });
});

describe("what a checked state keeps", () => {
  /** @tests Cli
   * @covers gate-checked-states */
  test("what an input holds is kept only when it did not move while it was read, and a result with an environment error is not kept", (t) => {
    const tmp = temporary(t);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    t.after(() => {
      onInputContent(undefined);
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    });
    const root = scratchDirectory(t, "gate-content");
    const file = path.join(root, "input.ts");
    const [a, b] = ["export const a = 1;\n", "export const b = 22;\n"];
    fs.writeFileSync(file, a);
    const context = { root, version: "test", config: "0".repeat(64), base: null };
    const report = (codes: string[]) => ({ diagnostics: codes.map((code) => ({ code, severity: "error" })) }) as unknown as CheckReport;
    const state = (identity: string, codes: string[] = []) => ({ implementation: true, errors: [], inputs: [[file, identity]] as [string, string][], report: report(codes) });
    const contents = () => {
      const [name] = files(tmp, "cage-states-");
      return (JSON.parse(fs.readFileSync(path.join(tmp, name), "utf8")) as { variants: [string, string | null][][] }).variants.flat().map(([, content]) => content);
    };

    // A result with an environment error: not stored.
    assert.equal(storeState(context, { ...state(inputIdentity(file), ["E_ENVIRONMENT"]), errors: ["x"] }), false);
    assert.deepEqual(files(tmp, "cage-states-"), []);

    // Written between the read of its bytes and the look at its identity after it: the bytes are not kept.
    onInputContent((key) => key === file && fs.writeFileSync(file, b));
    assert.equal(storeState(context, state(inputIdentity(file))), true);
    onInputContent(undefined);
    assert.deepEqual(contents(), [null]);
    fs.rmSync(path.join(tmp, files(tmp, "cage-states-")[0]));

    // Changed before the state is stored: what it holds now is not what the run read, and answers for nothing.
    fs.writeFileSync(file, a);
    const read = inputIdentity(file);
    fs.writeFileSync(file, b);
    assert.equal(storeState(context, state(read)), true);
    assert.deepEqual(contents(), [null]);
    assert.equal(findState(context), undefined);
    fs.rmSync(path.join(tmp, files(tmp, "cage-states-")[0]));

    // Stored with its bytes; the same bytes written again move the identity and still match, by content.
    fs.writeFileSync(file, a);
    assert.equal(storeState(context, state(inputIdentity(file))), true);
    assert.equal(contents()[0]?.startsWith("f:"), true);
    fs.writeFileSync(file, a);
    // Other bytes written between the read of the bytes there now and the look after it: no match.
    onInputContent((key) => key === file && fs.writeFileSync(file, b));
    assert.equal(findState(context), undefined);
    onInputContent(undefined);
    fs.writeFileSync(file, a);
    assert.equal(findState(context)?.moved, true);
  });

  /** @tests Cli
   * @covers gate-checked-states */
  test("bytes inside node_modules are never matched, a file a link leads there from outside is; the states kept are the most recently used", (t) => {
    const tmp = temporary(t);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    t.after(() => {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    });
    const root = scratchDirectory(t, "gate-states-kept");
    const context = { root, version: "test", config: "0".repeat(64), base: null };
    const report = { diagnostics: [] } as unknown as CheckReport;
    const store = (...files: string[]) => assert.equal(storeState(context, { implementation: true, errors: [], inputs: files.map((file): [string, string] => [file, inputIdentity(file)]), report }), true);
    const rewrite = (file: string, text = fs.readFileSync(file, "utf8")) => {
      fs.rmSync(file, { force: true });
      fs.writeFileSync(file, text);
    };

    // A package installed in node_modules, written again with the same bytes (a reinstall): no match by content. A
    // package linked into node_modules from outside it, written again the same: a match, by content.
    writeFile(root, "node_modules/pkg/index.d.ts", "export {};\n");
    writeFile(root, "packages/linked/index.d.ts", "export {};\n");
    fs.symlinkSync(path.join(root, "packages/linked"), path.join(root, "node_modules/linked"));
    const installed = path.join(root, "node_modules/pkg/index.d.ts");
    const linked = path.join(root, "node_modules/linked/index.d.ts");
    store(installed);
    rewrite(installed);
    assert.equal(findState(context), undefined, "bytes inside node_modules are not matched");
    for (const name of files(tmp, "cage-states-")) fs.rmSync(path.join(tmp, name));
    store(linked);
    rewrite(path.join(root, "packages/linked/index.d.ts"));
    assert.equal(findState(context)?.moved, true, "a file a link leads to from outside node_modules is matched by its bytes");
    for (const name of files(tmp, "cage-states-")) fs.rmSync(path.join(tmp, name));

    // Eviction: one input, a state per content it held. The first state, used again, outlives the ones after it.
    const file = path.join(root, "input.ts");
    for (let index = 0; index < MAX_STATES; index++) {
      rewrite(file, `export const value = ${index};\n`);
      store(file);
    }
    rewrite(file, "export const value = 0;\n");
    assert.ok(findState(context), "the first state answers, and becomes the most recent");
    rewrite(file, `export const value = ${MAX_STATES};\n`);
    store(file);
    assert.equal(storedStates(tmp), MAX_STATES);
    const answers = (index: number) => {
      rewrite(file, `export const value = ${index};\n`);
      return findState(context) !== undefined;
    };
    assert.equal(answers(1), false, "the least recently used state is the one dropped");
    for (const index of [0, 2, MAX_STATES - 1, MAX_STATES]) assert.equal(answers(index), true, `state ${index} is kept`);
  });

  /** @tests Cli
   * @covers gate-checked-states */
  test("plain check and a gate without a usable record never look at checked states", (t) => {
    const tmp = temporary(t);
    const root = repository(t, { version: 1, review: "require" });
    // Each run writes a profile of its own: a run that wrote none is never judged by an earlier run's file.
    const profileOf = (run: string) => {
      const file = path.join(tmp, `profile-${run}.json`);
      assert.ok(!fs.existsSync(file), file);
      return file;
    };
    const written = (profile: string) => {
      assert.ok(fs.existsSync(profile), `no profile at ${profile}`);
      return profile;
    };
    const spans = (profile: string) => {
      const names: string[] = [];
      const walk = (span: { name: string; children: unknown[] }) => {
        names.push(span.name);
        for (const child of span.children) walk(child as typeof span);
      };
      walk(JSON.parse(fs.readFileSync(written(profile), "utf8")).spans);
      return names;
    };
    assert.equal(start(root, tmp, "s1").code, 0);
    assert.equal(storedStates(tmp), 1);
    // The control: a state that answers a start in this state without a check.
    const control = profileOf("control");
    assert.equal(start(root, tmp, "s2", { CAGE_GATE_SYNC_WORKER: "1", CAGE_PROFILE: control }).code, 0);
    assert.equal(ranCheck(written(control)), false);
    // A Stop of a session that has no record is strict: it checks, and never looks for a checked state.
    const strictProfile = profileOf("strict");
    const strict = stop(root, tmp, "no-record", { CAGE_PROFILE: strictProfile });
    assert.equal(strict.code, 2);
    assert.equal(ranCheck(written(strictProfile)), true);
    assert.ok(!spans(strictProfile).includes("gate-states"), spans(strictProfile).join(", "));
    // Plain check: the same.
    const plainProfile = profileOf("plain");
    const run = spawnSync(process.execPath, [path.join(repositoryRoot, "src/cli.ts"), "check", "--root", root], { encoding: "utf8", env: { ...process.env, TMPDIR: tmp, CAGE_PROFILE: plainProfile } });
    assert.equal(run.status, 1, run.stderr);
    assert.equal(ranCheck(written(plainProfile)), true);
    assert.ok(!spans(plainProfile).includes("gate-states"), spans(plainProfile).join(", "));
  });

  /** @tests Cli
   * @covers gate-checked-states */
  test("two versions of cage never share a states file or a state", (t) => {
    const tmp = temporary(t);
    const root = repository(t);
    const previous = [process.env.TMPDIR, process.env.CAGE_GATE_SYNC_WORKER];
    process.env.TMPDIR = tmp;
    process.env.CAGE_GATE_SYNC_WORKER = "1";
    t.after(() => {
      useVersion(undefined);
      for (const [name, value] of [["TMPDIR", previous[0]], ["CAGE_GATE_SYNC_WORKER", previous[1]]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    const startAs = (version: string, session: string) => {
      useVersion(version);
      const code = runCli(["gate", "--root", root, "--session-start"], { cwd: root, stdin: JSON.stringify({ session_id: session, hook_event_name: "SessionStart", source: "startup" }), stdout: () => {}, stderr: () => {} });
      assert.equal(code, 0);
      return files(tmp, "cage-states-");
    };
    const first = startAs("9.9.9-one", "s1");
    assert.equal(first.length, 1);
    // The same version in the same state: its state, and no other.
    assert.deepEqual(startAs("9.9.9-one", "s2"), first);
    assert.equal(storedStates(tmp), 1);
    // Another version in the same state: a file and a state of its own.
    const second = startAs("9.9.9-two", "s3");
    assert.equal(second.length, 2);
    assert.equal(storedStates(tmp), 2);
  });
});
