import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { takeSnapshot } from "../src/gate-snapshot.ts";
import { DEFAULT_WAIT_MS, DEFAULT_WORKERS, startSession, usableRecord, workerFile, workerLimit } from "../src/gate-session.ts";
import { commit, delayed, files, gate, gateAsync, git, ranCheck, reason, recordOf, repository, start, stop, temporary, waitFor } from "./gate-helpers.ts";
import { cli, contract, designFile, designProject, editFile, fixturesDir, mdx, scratchDirectory, writeFile } from "./helpers.ts";

const SEND_TEST = "src/modules/campaigns/send.test.ts";
const unlinkSenderError = (root: string) => editFile(root, SEND_TEST, (text) => text.replace("/** @covers sender-error */", "/** unlinked */"));

/** The digest of what could add inputs, taken in this process. */
function digest(root: string): string {
  const snapshot = takeSnapshot(root);
  assert.ok(!("problem" in snapshot), JSON.stringify(snapshot));
  return snapshot.digest;
}

/**
 * A repository with a project in `app/` and every kind of file the state covers: tracked, untracked outside the
 * project, ignored under the project (a generated directory the configuration excludes, read by the compiler),
 * ignored outside the project (a declaration file the compiler reads), a nested repository, a skip-worktree file and
 * an install marker.
 */
function monorepo(t: TestContext): { top: string; app: string } {
  const top = scratchDirectory(t, "gate-state");
  const app = path.join(top, "app");
  fs.cpSync(path.join(fixturesDir, "vertical"), app, { recursive: true });
  writeFile(top, ".gitignore", "node_modules/\nshared/generated.d.ts\napp/generated/\n");
  writeFile(app, ".cage/config.json", JSON.stringify({ version: 1, review: "off", exclude: ["**/node_modules/**", "**/generated/**"] }));
  writeFile(app, "tsconfig.json", JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(app, "tsconfig.json"), "utf8")), include: ["src/**/*.ts", "generated/**/*.ts", "../shared/*.d.ts"] }));
  writeFile(app, "generated/api.ts", "export const generated = 1;\n");
  writeFile(top, "shared/generated.d.ts", "declare const sharedValue: number;\n");
  writeFile(top, "shared/README.md", "Shared.\n");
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

/** Rewrites a file with other content of the same length. */
const sameSize = (file: string) => {
  const text = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, text.replace("// edit", "// EDIT"));
  assert.equal(fs.statSync(file).size, Buffer.byteLength(text));
};

describe("the gate takes a project as unchanged only when nothing that could change the check did", () => {
  /** @tests Cli
   * @covers gate-unchanged */
  test("every kind of change makes the Stop run the check, through the snapshot or through the inputs the start's check read", (t) => {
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

    // [kind, project, change, what sees it]
    const rows: [string, string, () => void, "snapshot" | "inputs" | "nothing"][] = [
      ["nothing", app, () => {}, "nothing"],
      ["tracked edit", app, () => fs.appendFileSync(path.join(app, "src/modules/quota/memory-quota.ts"), "// edit\n"), "snapshot"],
      ["same-size edit", app, () => sameSize(path.join(app, "src/modules/quota/memory-quota.ts")), "snapshot"],
      ["untracked file outside the project", app, () => writeFile(top, "notes/todo.txt", "To do.\n"), "snapshot"],
      ["ignored file under the root, a new name", app, () => writeFile(app, "generated/extra.ts", "export const extra = 1;\n"), "snapshot"],
      ["ignored input outside the root, rewritten", app, () => writeFile(top, "shared/generated.d.ts", "declare const sharedValue: string;\n"), "inputs"],
      ["excluded generated directory, rewritten", app, () => writeFile(app, "generated/api.ts", "export const generated = 2;\n"), "inputs"],
      ["nested repository", app, () => fs.appendFileSync(path.join(app, "vendor/lib/index.txt"), "More.\n"), "snapshot"],
      ["skip-worktree file", app, () => fs.appendFileSync(path.join(app, "notes.txt"), "More.\n"), "snapshot"],
      ["install marker", app, () => writeFile(app, "node_modules/.package-lock.json", '{ "installed": true }\n'), "snapshot"],
      ["root itself ignored, a new name", ignoredApp, () => writeFile(ignoredApp, "src/extra.json", "{}\n"), "snapshot"],
      ["root itself ignored, rewritten", ignoredApp, () => fs.appendFileSync(path.join(ignoredApp, "src/modules/quota/memory-quota.ts"), "// edit\n"), "inputs"],
    ];
    for (const [index, [kind, root, change, seen]] of rows.entries()) {
      const session = `row-${index}`;
      assert.equal(start(root, tmp, session).code, 0, kind);
      const before = digest(root);
      change();
      // Which layer saw it: the digest, or only the inputs the start's check read.
      if (seen === "snapshot") assert.notEqual(digest(root), before, kind);
      else assert.equal(digest(root), before, kind);
      const run = stop(root, tmp, session, { CAGE_PROFILE: profile });
      assert.equal(run.code, 0, `${kind}: ${run.stderr}`);
      assert.equal(ranCheck(profile), seen !== "nothing", kind);
    }
    // The gate wrote nothing into either repository.
    assert.doesNotMatch(git(top, "status", "--porcelain"), /cage-/);
    assert.equal(git(ignoredRoot, "status", "--porcelain"), "");
  });

  /** @tests Cli
   * @covers gate-unchanged */
  test("a run during which the project moved is neither a baseline nor a cached state, even when it moved back", async (t) => {
    const tmp = temporary(t);
    const { top, app } = monorepo(t);
    const states = () => files(tmp, "cage-state-").length;
    /** A rewrite and a restore, content and modification time both: only the change time stays moved. */
    const touchAndRestore = (file: string) => {
      const text = fs.readFileSync(file);
      const { atime, mtime } = fs.statSync(file);
      fs.writeFileSync(file, `${text}// moved\n`);
      fs.writeFileSync(file, text);
      fs.utimesSync(file, atime, mtime);
    };
    const changes: [string, () => void][] = [
      // Tracked and read: the snapshot sees the file's identity move.
      ["a tracked input moved and moved back", () => touchAndRestore(path.join(app, "src/modules/quota/memory-quota.ts"))],
      // Ignored outside the project and read: only the inputs' times show it.
      ["an ignored input outside the project moved and moved back", () => touchAndRestore(path.join(top, "shared/generated.d.ts"))],
      // Neither read nor under the project: only the snapshot shows it.
      ["a new untracked file outside the project", () => writeFile(top, `notes/${Date.now()}.txt`, "To do.\n")],
    ];
    for (const [index, [what, change]] of changes.entries()) {
      // The worker: the change happens while it waits before its second snapshot.
      const session = `worker-${index}`;
      const marks = files(tmp, "cage-gate-delay-");
      assert.equal(start(app, tmp, session, { CAGE_GATE_WORKER_DELAY_MS: "1500" }).code, 0);
      const cached = states();
      await delayed(tmp, marks);
      change();
      const record = recordOf(tmp, session);
      waitFor(record.replace(/\.json$/, ".baseline.json"));
      assert.equal(JSON.parse(fs.readFileSync(record.replace(/\.json$/, ".baseline.json"), "utf8")).status, "tainted", what);
      assert.equal(states(), cached, `${what}: no state cached by the worker`);

      // A Stop that ran the check: the change happens while it waits before its second snapshot.
      const stopping = `stop-${index}`;
      assert.equal(start(app, tmp, stopping, { CAGE_GATE_SYNC_WORKER: "1" }).code, 0);
      fs.appendFileSync(path.join(app, "src/modules/quota/memory-quota.ts"), `// stop ${index}\n`);
      const before = states();
      const stopMarks = files(tmp, "cage-gate-delay-");
      const running = gateAsync(app, tmp, { session_id: stopping, hook_event_name: "Stop", stop_hook_active: false }, { CAGE_GATE_STOP_DELAY_MS: "1500" });
      await delayed(tmp, stopMarks);
      change();
      assert.equal((await running).code, 0);
      assert.equal(states(), before, `${what}: no state cached by the Stop`);
    }
  });

  /** @tests Cli
   * @covers gate-session-record */
  test("a cached state is used only with the same configuration and while every input it read is as it was", (t) => {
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
    // An input the cached check read, rewritten where the snapshot does not look: the cache is not used.
    writeFile(top, "shared/generated.d.ts", "declare const sharedValue: boolean;\n");
    assert.equal(at("s4").code, 0);
    assert.equal(ranCheck(profile), true);
  });

  /** @tests Cli
   * @covers gate-session-record */
  test("only the worker the start launched computes a baseline, at most as many at once as allowed, and a missing or dead one makes the Stop strict at once", async (t) => {
    const tmp = temporary(t);
    const root = repository(t, { version: 1, review: "require" });
    // Variables set in the environment do not make a Stop a worker: it is the gate, and blocks.
    unlinkSenderError(root);
    for (const env of [{ CAGE_GATE_WORKER: "1" } as Record<string, string>, { CAGE_GATE_WORKER: "s1", CAGE_GATE_SESSION: "s1" }, { CAGE_GATE_WORKER: "0".repeat(32), CAGE_GATE_SESSION: "s1" }]) {
      const run = stop(root, tmp, "s1", env);
      assert.equal(run.code, 2, JSON.stringify(env));
      assert.match(run.stderr, /^cage gate: blocked/);
    }
    git(root, "checkout", "--quiet", "--", ".");
    // Nor once the start wrote its token: another value is still not the worker's.
    assert.equal(start(root, tmp, "s2", { CAGE_GATE_SYNC_WORKER: "1" }).code, 0);
    const record = recordOf(tmp, "s2");
    const worker = record.replace(/\.json$/, ".worker.json");
    const baseline = record.replace(/\.json$/, ".baseline.json");
    const { token } = JSON.parse(fs.readFileSync(worker, "utf8")) as { token: string };
    assert.match(token, /^[0-9a-f]{32}$/);
    const forged = gate(root, tmp, { session_id: "s2", hook_event_name: "Stop" }, { CAGE_GATE_WORKER: "f".repeat(32), CAGE_GATE_SESSION: "s2" });
    assert.match(forged.stderr, /^cage gate: nothing changed since the session started/);

    // A worker that is gone, or that never got a process, with no baseline: strict at once, not after the wait.
    fs.rmSync(baseline);
    const writeWorker = (pid: number | null) => {
      fs.rmSync(worker, { force: true });
      fs.writeFileSync(worker, JSON.stringify({ token, pid }), { mode: 0o600 });
    };
    for (const [pid, why] of [[2 ** 22 + 12345, "the worker computing the baseline of the session start ended without one"], [null, "no worker is computing the baseline of the session start"]] as const) {
      writeWorker(pid);
      const began = Date.now();
      assert.equal(reason(stop(root, tmp, "s2")), why);
      assert.ok(Date.now() - began < 10_000, "not the whole wait");
    }
    fs.rmSync(worker);
    assert.equal(reason(stop(root, tmp, "s2")), "no worker is computing the baseline of the session start");

    // A worker that could not be started: the start says so in a failed baseline, and the Stop is strict at once.
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      const context = { root, version: "test", config: "0".repeat(64), base: null };
      assert.equal(startSession(context, "s3", "startup", () => undefined), "no-worker");
      assert.ok(!fs.existsSync(workerFile("s3", root)) || JSON.parse(fs.readFileSync(workerFile("s3", root), "utf8")).pid === null);
      assert.deepEqual(usableRecord(context, "s3", Date.now() + 60_000), { reason: "the baseline of the session start could not be computed: its worker could not be started" });
    } finally {
      process.env.TMPDIR = previous;
    }

    // A Stop waits 15 s at most, well inside the hook's timeout with the check after it; two workers by default, and only a number changes that.
    assert.equal(DEFAULT_WAIT_MS, 15_000);
    assert.deepEqual([undefined, "", "0", "x", "-1", "3"].map(workerLimit), [DEFAULT_WORKERS, DEFAULT_WORKERS, DEFAULT_WORKERS, DEFAULT_WORKERS, DEFAULT_WORKERS, 3]);
    assert.equal(DEFAULT_WORKERS, 2);

    // Workers wait for a slot: with one allowed, two starts compute one after the other.
    const [first, second] = [repository(t, { version: 1, review: "off" }), repository(t, { version: 1, review: "off" })];
    const env = { CAGE_GATE_WORKERS: "1", CAGE_GATE_WORKER_DELAY_MS: "1500" };
    const began = Date.now();
    assert.equal(start(first, tmp, "q1", env).code, 0);
    assert.equal(start(second, tmp, "q2", env).code, 0);
    let most = 0;
    const done = [recordOf(tmp, "q1"), recordOf(tmp, "q2")].map((file) => file.replace(/\.json$/, ".baseline.json"));
    while (!done.every((file) => fs.existsSync(file))) {
      most = Math.max(most, files(tmp, "cage-worker-slot-").filter((name) => name.endsWith(".lock")).length);
      assert.ok(Date.now() - began < 120_000);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(most, 1);
    assert.ok(Date.now() - began >= 3000, "one after the other");
    for (const [root, session] of [[first, "q1"], [second, "q2"]] as const) assert.equal(stop(root, tmp, session).code, 0);
    assert.deepEqual(files(tmp, "cage-worker-slot-"), []);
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
