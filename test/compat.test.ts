import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { BASELINE_CLI, CANDIDATE_CLI, jsonWithReviewErrorsAfterOthers, reviewErrorsAfterOthersInText } from "./baseline-compare.ts";
import { contract, copyFixture, data, designFile, designProject, editFile, mdx, outdatedReviewProject, readFile, scratchDirectory, writeFile } from "./helpers.ts";

// The compatibility matrix between the 1.0.1 release (`cage-baseline`) and this build: who wrote a file a project
// keeps × who reads it, and what a tool reads from either. Each cell is "identical" or a named difference; the table
// in docs/reference.md, "Compatibility with 1.0.x", lists the same cells. A later change that breaks a cell edits the
// cell here and the row there, on purpose. Designs and tests read by both are `test/baseline.test.ts`.

const OLD = BASELINE_CLI;
const NEW = CANDIDATE_CLI;
const REVIEW_FILE = ".cage/review.json";
const LOCK_FILE = ".cage/lock.json";

interface Run { status: number | null; stdout: string; stderr: string }

/**
 * How many processes run at once. A cell may start some fifty CLIs together, each with a compiler loaded (about 150 MB
 * apiece): unbounded, that is more memory than a small CI runner or container has, and a test that waits on swapping
 * processes says nothing about either version. No cell depends on two runs overlapping.
 */
const PROCESSES = Math.max(2, os.availableParallelism());
let running = 0;
const waiting: (() => void)[] = [];

/** A process with its stdin, environment and working directory; never a shell unless the command is one. */
async function exec(file: string, args: readonly string[], options: { cwd: string; env?: Record<string, string>; stdin?: string }): Promise<Run> {
  // A slot is handed from a process that ends to the next waiting one, so that no more than `PROCESSES` ever run.
  if (running < PROCESSES) running++;
  else await new Promise<void>((resume) => waiting.push(resume));
  try {
    return await spawned(file, args, options);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

function spawned(file: string, args: readonly string[], options: { cwd: string; env?: Record<string, string>; stdin?: string }): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(options.stdin ?? "");
  });
}

/**
 * The system temporary directory of every run, so that the gate's block counters of a test never reach the real one
 * and are removed with the test.
 */
function temporary(t: TestContext): string {
  return scratchDirectory(t, "compat-tmp");
}

/** One CLI on a project, `--root` last, with an isolated temporary directory. */
const cage = (cli: string, root: string, args: readonly string[], tmp: string, stdin = "") =>
  exec(process.execPath, [cli, ...args, "--root", root], { cwd: root, env: { TMPDIR: tmp }, stdin });

/** Both CLIs on the same project, at once as far as `PROCESSES` allows. */
const both = (root: string, args: readonly string[], tmp: string, stdin = "") => Promise.all([cage(OLD, root, args, tmp, stdin), cage(NEW, root, args, tmp, stdin)]);

/**
 * Asserts that both CLIs give the same exit code, stdout and stderr for one command on one project. The gate too:
 * without any session-start record of the project, this build's strict gate prints what 1.0.1 prints.
 */
async function same(root: string, args: readonly string[], tmp: string, stdin = ""): Promise<Run> {
  const [old, now] = await both(root, args, tmp, stdin);
  const label = `cage ${args.join(" ")} on ${path.basename(root)}`;
  assert.equal(now.status, old.status, `${label}: exit code\n${now.stderr}`);
  assert.equal(now.stderr, old.stderr, `${label}: stderr`);
  assert.equal(now.stdout, old.stdout, `${label}: stdout`);
  return now;
}

/**
 * As `same`, where the two versions differ by the one order this build documents: under `"review": "require"` it lists
 * the review errors after the other errors, 1.0.1 in the check's order. 1.0.1's output, with its diagnostics put in that
 * order (computed by the test), must be this build's byte for byte: the same diagnostics, each version in its own order,
 * and nothing else different. `moves` says whether the cell expects that order to move something, so that a cell
 * cannot compare two outputs that are the same anyway without saying so; where nothing moves, that is `same`.
 */
async function sameButReviewOrder(root: string, args: readonly string[], tmp: string, moves: boolean, stdin = ""): Promise<Run> {
  const [old, now] = await both(root, args, tmp, stdin);
  const label = `cage ${args.join(" ")} on ${path.basename(root)}`;
  assert.equal(now.status, old.status, `${label}: exit code\n${now.stderr}`);
  const codes = await errorCodes(root, args, tmp);
  assert.equal(now.stderr, reviewErrorsAfterOthersInText(old.stderr, codes), `${label}: stderr`);
  assert.equal(now.stdout, args.includes("json") ? jsonWithReviewErrorsAfterOthers(old.stdout) : reviewErrorsAfterOthersInText(old.stdout, codes), `${label}: stdout`);
  assert.equal(now.stdout !== old.stdout || now.stderr !== old.stderr, moves, `${label}: ${moves ? "nothing moved" : "something moved"}`);
  return now;
}

interface Severe { code: string; severity: string }
const isSevere = ({ severity }: Severe) => severity === "error";

/** The codes that are errors in 1.0.1's full JSON check of the project, with the options of `args` that select it. */
async function errorCodes(root: string, args: readonly string[], tmp: string): Promise<Set<string>> {
  const base = args.includes("--base") ? ["--base", args[args.indexOf("--base") + 1]] : [];
  const run = await cage(OLD, root, ["check", "--format", "json", "--max-diagnostics", "all", ...base], tmp);
  return new Set((JSON.parse(run.stdout) as { diagnostics: Severe[] }).diagnostics.filter(isSevere).map(({ code }) => code));
}

/** Every file of a project but its Git and node_modules directories, to see what a command wrote. */
function files(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/");
    if (file.startsWith(".git/") || file.split("/").includes("node_modules")) continue;
    found[file] = fs.readFileSync(path.join(root, file), "utf8");
  }
  return found;
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
/** Makes a scratch project its own repository, never the harness's, and commits everything on `main`. */
function repository(root: string): void {
  git(root, "init", "--quiet", "--initial-branch=main");
  assert.equal(fs.realpathSync(git(root, "rev-parse", "--show-toplevel").trim()), fs.realpathSync(root));
  git(root, "add", "--all");
  git(root, "commit", "--quiet", "--message", "base");
}

/** The verdict file for Quota of the quota fixture, from one CLI's packet, outside the project. */
async function verdictFile(cli: string, root: string, tmp: string): Promise<string> {
  const packet = await cage(cli, root, ["review", "Quota", "--format", "json"], tmp);
  assert.equal(packet.status, 0, packet.stderr);
  const { fingerprint } = (JSON.parse(packet.stdout) as { contracts: { fingerprint: string }[] }).contracts[0];
  const findings = JSON.parse(readFile(root, "review-findings.json"));
  const file = path.join(tmp, `verdict-${crypto.randomUUID()}.json`);
  fs.writeFileSync(file, JSON.stringify({ version: 1, verdicts: [{ contract: "Quota", fingerprint, findings }] }));
  return file;
}

const stopInput = (session: string, active = false) => JSON.stringify({ session_id: session, transcript_path: "/nonexistent/transcript.jsonl", cwd: "/", hook_event_name: "Stop", stop_hook_active: active });
const session = () => `compat-${crypto.randomUUID().slice(0, 8)}`;

/** What a reader of `.cage/review.json` prints: the check, its gate, the review index and a packet. */
const REVIEW_READERS: string[][] = [
  ["check", "--format", "json", "--max-diagnostics", "all"],
  ["review"],
  ["check"],
  ["gate"],
  ["review", "--format", "json"],
  ["review", "--all", "--format", "json"],
  ["review", "Quota", "--format", "json"],
  ["review", "Quota"],
];

/** @tests Cli
 * @covers compatible-1-0 */
test("a review file recorded or accepted by either version is the same bytes, and each version reads the other's with the same report", async (t) => {
  const tmp = temporary(t);
  const [byOld, byNew] = [copyFixture(t, "quota-gherkin"), copyFixture(t, "quota-gherkin")];
  // The packets the verdicts are written from are the same, fingerprint included.
  const [oldPacket, newPacket] = await Promise.all([cage(OLD, byOld, ["review", "Quota", "--format", "json"], tmp), cage(NEW, byNew, ["review", "Quota", "--format", "json"], tmp)]);
  assert.equal(newPacket.stdout, oldPacket.stdout);
  const [oldVerdict, newVerdict] = await Promise.all([verdictFile(OLD, byOld, tmp), verdictFile(NEW, byNew, tmp)]);
  const [oldRecord, newRecord] = await Promise.all([cage(OLD, byOld, ["review", "--record", oldVerdict], tmp), cage(NEW, byNew, ["review", "--record", newVerdict], tmp)]);
  assert.deepEqual([newRecord.status, newRecord.stdout, newRecord.stderr], [oldRecord.status, oldRecord.stdout, oldRecord.stderr]);
  assert.equal(oldRecord.status, 0, oldRecord.stderr);
  assert.equal(readFile(byNew, REVIEW_FILE), readFile(byOld, REVIEW_FILE));

  // Each reads the file the other wrote as it reads its own: an upgraded project finds its reviews fresh, and a
  // teammate on 1.0.1 reads what this build recorded.
  await Promise.all([byOld, byNew].flatMap((root) => REVIEW_READERS.map((args) => same(root, args, tmp, args[0] === "gate" ? stopInput(session()) : ""))));
  const upgraded = await cage(NEW, byOld, ["check", "--format", "json"], tmp);
  assert.equal(upgraded.status, 0, upgraded.stdout);
  const report = JSON.parse(upgraded.stdout) as { diagnostics: { code: string }[]; invariants: { review: string | null }[] };
  assert.deepEqual(report.diagnostics.filter(({ code }) => code.includes("REVIEW")), []);
  assert.deepEqual(new Set(report.invariants.map(({ review }) => review)), new Set(["adequate"]));

  // Accepted without a review: the same bytes, read alike.
  const [acceptedByOld, acceptedByNew] = [copyFixture(t, "quota-gherkin"), copyFixture(t, "quota-gherkin")];
  const [oldAccept, newAccept] = await Promise.all([cage(OLD, acceptedByOld, ["review", "--accept"], tmp), cage(NEW, acceptedByNew, ["review", "--accept"], tmp)]);
  assert.deepEqual([newAccept.status, newAccept.stdout, newAccept.stderr], [oldAccept.status, oldAccept.stdout, oldAccept.stderr]);
  assert.equal(readFile(acceptedByNew, REVIEW_FILE), readFile(acceptedByOld, REVIEW_FILE));
  await Promise.all([acceptedByOld, acceptedByNew].flatMap((root) => REVIEW_READERS.map((args) => same(root, args, tmp, args[0] === "gate" ? stopInput(session()) : ""))));

  // A recorded review gone stale reads the same: the same changed parts, the same packet of changed lines.
  editFile(byOld, "src/quota.test.ts", (text) => `${text}// a comment the fingerprint keeps out\n`);
  editFile(byOld, "src/quota.cage.mdx", (text) => text.replace("# ", "# Changed: "));
  const [stale] = await Promise.all(REVIEW_READERS.map((args) => same(byOld, args, tmp, args[0] === "gate" ? stopInput(session()) : "")));
  assert.deepEqual((JSON.parse(stale.stdout) as { diagnostics: { code: string }[] }).diagnostics.map(({ code }) => code), ["E_REVIEW_STALE"]);
});

/** The fixed 1.1.0 and 1.2.0 releases (`cage-1-1`, `cage-1-2`), beside 1.0.1: none of them knows the navigation document or the glossary. Unlike `cage-stable` they never follow releases: 1.3.0 reads both. */
const RELEASE_1_1 = path.join(import.meta.dirname, "..", "node_modules/cage-1-1/dist/cli.js");
const RELEASE_1_2 = path.join(import.meta.dirname, "..", "node_modules/cage-1-2/dist/cli.js");

/** @tests Cli
 * @covers compatible-1-0 context-not-material */
test("a navigation document .cage/context.md changes nothing for 1.0.1, 1.1.0 and 1.2.0, and a review either records stays fresh in this build", async (t) => {
  const tmp = temporary(t);
  const root = copyFixture(t, "quota-gherkin");
  const verdict = await verdictFile(OLD, root, tmp);
  assert.equal((await cage(OLD, root, ["review", "--record", verdict], tmp)).status, 0);
  const readers = (cli: string) => Promise.all(REVIEW_READERS.map((args) => cage(cli, root, args, tmp, args[0] === "gate" ? stopInput(session()) : "")));
  const [oldBefore, release11Before, release12Before] = await Promise.all([readers(OLD), readers(RELEASE_1_1), readers(RELEASE_1_2)]);
  assert.equal(oldBefore[0].status, 0, oldBefore[0].stdout);

  // A sound document: this build reads it without a finding and prints what 1.0.1 prints, every reader of the review file alike.
  writeFile(root, ".cage/context.md", "# Platform\n\nTeams take quota.\n\n## Sending\n\n- [Quota](cage:Quota)\n");
  await Promise.all(REVIEW_READERS.map((args) => same(root, args, tmp, args[0] === "gate" ? stopInput(session()) : "")));
  // A broken link: 1.0.1, 1.1.0 and 1.2.0 still print what they printed without the file; this build reports the link and nothing else.
  writeFile(root, ".cage/context.md", "# Platform\n\n## Sending\n\n- [Quota](cage:Quota)\n- [Gone](cage:Gone)\n");
  const [oldAfter, release11After, release12After] = await Promise.all([readers(OLD), readers(RELEASE_1_1), readers(RELEASE_1_2)]);
  assert.deepEqual(oldAfter, oldBefore);
  assert.deepEqual(release11After, release11Before);
  assert.deepEqual(release12After, release12Before);
  const now = await cage(NEW, root, ["check", "--format", "json"], tmp);
  assert.equal(now.status, 1);
  const report = JSON.parse(now.stdout) as { diagnostics: { code: string; file?: string; line?: number; column?: number }[]; invariants: { review: string | null }[] };
  assert.deepEqual(report.diagnostics.map(({ code, file, line, column }) => ({ code, file, line, column })), [{ code: "E_CONTEXT_LINK", file: ".cage/context.md", line: 6, column: 3 }]);
  assert.deepEqual(new Set(report.invariants.map(({ review }) => review)), new Set(["adequate"]));
  // The packet and its fingerprint are 1.0.1's: the document is no part of the material.
  const [oldPacket, newPacket] = await both(root, ["review", "Quota", "--format", "json"], tmp);
  assert.equal(newPacket.stdout, oldPacket.stdout);
  // `cage context` is a command 1.0.1 does not know: a usage error, nothing on stdout.
  const [oldContext, newContext] = await both(root, ["context", "Quota"], tmp);
  assert.deepEqual([oldContext.status, oldContext.stdout], [2, ""]);
  assert.match(oldContext.stderr, /^cage: Unknown command "context"\.\nRun `cage --help` for usage\.\n$/);
  assert.equal(newContext.status, 0, newContext.stderr);
  // So is `cage mutants`; this build refuses the reports that are not there as an environment error.
  const [oldMutants, newMutants] = await both(root, ["mutants", "before.json", "after.json"], tmp);
  assert.deepEqual([oldMutants.status, oldMutants.stdout], [2, ""]);
  assert.match(oldMutants.stderr, /^cage: Unknown command "mutants"\.\nRun `cage --help` for usage\.\n$/);
  assert.equal(newMutants.status, 2);
  assert.match(newMutants.stdout, /^E_ENVIRONMENT: cannot read the report before\.json/);
});

/** @tests Cli
 * @covers compatible-1-0 glossary-not-material */
test("a glossary .cage/glossary.md changes nothing for 1.0.1, 1.1.0 and 1.2.0, and a review either records stays fresh in this build", async (t) => {
  const tmp = temporary(t);
  const root = copyFixture(t, "quota-gherkin");
  // A design that links a shared term: prose 1.0.1 reads as an ordinary link.
  editFile(root, "src/quota.cage.mdx", (text) => text.replace("# Quota\n", "# Quota\n\nEach [account](term:Billing.Payer) has a quota.\n"));
  const verdict = await verdictFile(OLD, root, tmp);
  assert.equal((await cage(OLD, root, ["review", "--record", verdict], tmp)).status, 0);
  const readers = (cli: string) => Promise.all(REVIEW_READERS.map((args) => cage(cli, root, args, tmp, args[0] === "gate" ? stopInput(session()) : "")));
  const [oldBefore, release11Before, release12Before] = await Promise.all([readers(OLD), readers(RELEASE_1_1), readers(RELEASE_1_2)]);
  assert.equal(oldBefore[0].status, 0, oldBefore[0].stdout);

  // A sound glossary: this build reads it without a finding and prints what 1.0.1 prints, every reader of the review file alike.
  writeFile(root, ".cage/glossary.md", "# Glossary\n\n## Billing.Account\n\nWho pays for the sends.\n\n- Aliases: Payer\n");
  await Promise.all(REVIEW_READERS.map((args) => same(root, args, tmp, args[0] === "gate" ? stopInput(session()) : "")));
  // A broken glossary: 1.0.1, 1.1.0 and 1.2.0 still print what they printed without it; this build reports the glossary and nothing else.
  writeFile(root, ".cage/glossary.md", "# Glossary\n\n## Billing.Account\n\nWho pays.\n\n- Aliases: Payer\n\n## Workspace\n\nWhat is paid for.\n\n## Workspace\n\nAgain.\n");
  const [oldAfter, release11After, release12After] = await Promise.all([readers(OLD), readers(RELEASE_1_1), readers(RELEASE_1_2)]);
  assert.deepEqual(oldAfter, oldBefore);
  assert.deepEqual(release11After, release11Before);
  assert.deepEqual(release12After, release12Before);
  const now = await cage(NEW, root, ["check", "--format", "json"], tmp);
  assert.equal(now.status, 1);
  const report = JSON.parse(now.stdout) as { diagnostics: { code: string; file?: string; line?: number; column?: number }[]; invariants: { review: string | null }[] };
  assert.deepEqual(report.diagnostics.map(({ code, file, line, column }) => ({ code, file, line, column })), [{ code: "E_GLOSSARY", file: ".cage/glossary.md", line: 13, column: 1 }]);
  assert.deepEqual(new Set(report.invariants.map(({ review }) => review)), new Set(["adequate"]));
  // The packet and its fingerprint are 1.0.1's: the glossary is no part of the material.
  const [oldPacket, newPacket] = await both(root, ["review", "Quota", "--format", "json"], tmp);
  assert.equal(newPacket.stdout, oldPacket.stdout);
});

const ACCOUNT_ID = data("AccountId").replace(" * @data", " * @data\n * @final");
const QUOTA = contract("Quota", "take(account: AccountId): boolean;", "@final", "@invariant empty An empty quota refuses.");
const STORE = contract("Store", "get(key: string): string | null;", "@extendable", "@invariant miss An unknown key gives null.");

/** @tests Cli
 * @covers compatible-1-0 */
test("a lock file written by either version is the same bytes, and check and check --base of each read the other's alike", async (t) => {
  const tmp = temporary(t);
  const [byOld, byNew] = [designProject(t, { m: mdx(ACCOUNT_ID, QUOTA, STORE) }), designProject(t, { m: mdx(ACCOUNT_ID, QUOTA, STORE) })];
  const [oldLock, newLock] = await Promise.all([cage(OLD, byOld, ["lock"], tmp), cage(NEW, byNew, ["lock"], tmp)]);
  assert.deepEqual([newLock.status, newLock.stdout, newLock.stderr], [oldLock.status, oldLock.stdout, oldLock.stderr]);
  assert.equal(oldLock.status, 0, oldLock.stderr);
  assert.equal(readFile(byNew, LOCK_FILE), readFile(byOld, LOCK_FILE));
  for (const root of [byOld, byNew]) repository(root);

  const readers = [["check", "--phase", "design", "--format", "json"], ["check", "--phase", "design"], ["check"], ["lock", "--format", "json"]];
  await Promise.all([byOld, byNew].flatMap((root) => readers.map((args) => same(root, args, tmp))));
  // Against the base: text the same while nothing was lost; JSON the same but for the one key `base` this build adds.
  const sameAgainstBase = async (root: string) => {
    const [oldText, newText] = await both(root, ["check", "--phase", "design", "--base", "main"], tmp);
    assert.deepEqual([newText.status, newText.stdout, newText.stderr], [oldText.status, oldText.stdout, oldText.stderr]);
    return onlyBaseAdded(root, ["check", "--phase", "design", "--format", "json", "--base", "main"], tmp);
  };
  for (const root of [byOld, byNew]) assert.equal((await sameAgainstBase(root)).status, 0);

  // A lock lifted in the working tree (its tag removed), re-recorded by the version that did not write the base's lock file: the new
  // lock files are the same bytes again, and both refuse the lifted lock against the base alike.
  for (const root of [byOld, byNew]) {
    editFile(root, designFile("m"), (text) => text.replace(" * @final\n * @invariant empty", " * @invariant empty"));
    // The entry taken out of the lock file by hand, the way a lock is lifted; `lock` then writes the file again.
    const lock = JSON.parse(readFile(root, LOCK_FILE)) as { locks: { name: string }[] };
    writeFile(root, LOCK_FILE, JSON.stringify({ ...lock, locks: lock.locks.filter(({ name }) => name !== "Quota") }));
  }
  const [oldRelock, newRelock] = await Promise.all([cage(NEW, byOld, ["lock"], tmp), cage(OLD, byNew, ["lock"], tmp)]);
  assert.deepEqual([newRelock.status, newRelock.stdout], [oldRelock.status, oldRelock.stdout]);
  assert.equal(readFile(byNew, LOCK_FILE), readFile(byOld, LOCK_FILE));
  for (const root of [byOld, byNew]) {
    const refused = await sameAgainstBase(root);
    assert.equal(refused.status, 1);
    assert.deepEqual((JSON.parse(refused.stdout) as { diagnostics: { code: string }[] }).diagnostics.map(({ code }) => code), ["E_LOCK_BASE"]);
  }

  // A new lock recorded by the version that did not write the lock file there: an entry is added to the other's file,
  // the files are the same bytes again, and each version reads them alike.
  const LEDGER = contract("Ledger", "add(entry: string): void;", "@final", "@invariant kept An added entry is kept.");
  const before = [readFile(byOld, LOCK_FILE), readFile(byNew, LOCK_FILE)];
  for (const root of [byOld, byNew]) editFile(root, designFile("m"), (text) => `${text}\n\`\`\`ts design\n${LEDGER}\n\`\`\`\n`);
  const [oldAdd, newAdd] = await Promise.all([cage(OLD, byOld, ["lock"], tmp), cage(NEW, byNew, ["lock"], tmp)]);
  assert.deepEqual([newAdd.status, newAdd.stdout], [oldAdd.status, oldAdd.stdout]);
  assert.equal(oldAdd.status, 0, oldAdd.stderr);
  const after = [readFile(byOld, LOCK_FILE), readFile(byNew, LOCK_FILE)];
  assert.equal(after[1], after[0]);
  for (const [index, text] of after.entries()) {
    assert.notEqual(text, before[index]);
    assert.ok((JSON.parse(text) as { locks: { name: string }[] }).locks.some(({ name }) => name === "Ledger"), text);
  }
  await Promise.all([byOld, byNew].flatMap((root) => readers.map((args) => same(root, args, tmp))));
  for (const root of [byOld, byNew]) await sameAgainstBase(root);
});

/**
 * Runs a command with `--base` in JSON on both and asserts that this build's report is 1.0.1's with exactly one
 * top-level key more, `base`; returns this build's run. With `reviewOrder`, 1.0.1's diagnostics are first put in the
 * order this build documents under `"review": "require"` (`sameButReviewOrder`).
 */
async function onlyBaseAdded(root: string, args: readonly string[], tmp: string, reviewOrder = false): Promise<Run> {
  const [old, now] = await both(root, args, tmp);
  assert.equal(now.status, old.status, now.stderr);
  assert.equal(now.stderr, old.stderr);
  // 1.0.1's report, in this build's order where it documents one, as bytes; `base` is put where this build has it.
  const expected = JSON.parse(reviewOrder ? jsonWithReviewErrorsAfterOthers(old.stdout) : old.stdout) as Record<string, unknown>;
  assert.equal(`${JSON.stringify(expected, null, 2)}\n`, reviewOrder ? jsonWithReviewErrorsAfterOthers(old.stdout) : old.stdout);
  const after = JSON.parse(now.stdout) as Record<string, unknown>;
  assert.deepEqual(Object.keys(after).filter((key) => key !== "base"), Object.keys(expected));
  assert.ok("base" in after);
  assert.equal(now.stdout, `${JSON.stringify(Object.fromEntries(Object.keys(after).map((key) => [key, key === "base" ? after.base : expected[key]])), null, 2)}\n`);
  if (reviewOrder) assert.notEqual(jsonWithReviewErrorsAfterOthers(old.stdout), old.stdout, "nothing moved");
  return now;
}

/** Every key the 1.0.1 reference documents, each set to something other than its default. */
const EVERY_KEY = {
  version: 1,
  tsconfig: "tsconfig.json",
  designImportableTypes: [],
  designs: ["src/**/*.cage.mdx"],
  implementations: ["src/**/*.ts"],
  tests: ["src/**/*.test.ts"],
  exclude: ["**/node_modules/**", "**/generated/**"],
  testAdapter: "node:test",
  review: "require",
  coverage: "off",
  examples: "warn",
  lint: { severity: { W_MODULE_SIZE: "error" }, limits: { contractsPerModule: 0, membersPerContract: 7, rulesPerContract: 7 }, historyPatterns: ["\\bformerly\\b"] },
  reviewDependencies: { depth: 2, maxFiles: 30, exclude: ["src/vendor/**"] },
  maxDiagnostics: 20,
};

/** @tests Cli
 * @covers compatible-1-0 */
test("every documented configuration key is read alike, an unknown key is E_CONFIG for both, and hooks is E_CONFIG for 1.0.1 only", async (t) => {
  const tmp = temporary(t);
  const configure = (config: unknown) => {
    const root = copyFixture(t, "quota-gherkin");
    writeFile(root, ".cage/config.json", `${JSON.stringify(config, null, 2)}\n`);
    return root;
  };
  const every = configure(EVERY_KEY);
  const lintOff = configure({ ...EVERY_KEY, lint: false, maxDiagnostics: "all", testAdapter: "vitest" });
  // A key 1.0.1 does not know, at the top and inside an object: what a later version adds must be opt-in for this reason.
  const unknown = configure({ ...EVERY_KEY, policy: { stop: "gate" } });
  // The one this build knows: the per entry point exclusions, as a person writes them.
  const hooked = configure({ ...EVERY_KEY, hooks: { gate: { exclude: ["review"] }, preCommit: { exclude: ["review", "lint"] } } });
  const reviewOff = configure({ ...EVERY_KEY, review: "off" });
  const nested = configure({ ...EVERY_KEY, reviewDependencies: { depth: 2, follow: "all" } });
  const wrong = configure({ ...EVERY_KEY, review: "block", maxDiagnostics: -1 });
  const commands = [["check", "--format", "json", "--max-diagnostics", "all"], ["check"], ["check", "--phase", "lint", "--format", "json"], ["gate"], ["review", "--format", "json"]];
  // Under "review": "require" this build lists the review errors after the other errors; nothing else differs.
  // It moves something where a review error and another error are reported: the full check and the gate of `every` (the
  // lint finding raised to an error) and of `lintOff` (the vitest adapter's tags out of place in a node:test file); the
  // lint phase and review have no review error, and a configuration error stops everything.
  const moves = (root: string, args: readonly string[]) => (root === every || root === lintOff) && (args[0] === "gate" || (args[0] === "check" && !args.includes("--phase")));
  const runs = await Promise.all([every, lintOff, unknown, nested, wrong].flatMap((root) => commands.map((args) => sameButReviewOrder(root, args, tmp, moves(root, args), args[0] === "gate" ? stopInput(session()) : ""))));
  const [checkEvery] = runs;
  // The keys were applied, not ignored: the module is over its lint limit of no contract, an error now.
  assert.deepEqual((JSON.parse(checkEvery.stdout) as { diagnostics: { code: string; severity: string }[] }).diagnostics.map(({ code, severity }) => `${code} ${severity}`), ["W_MODULE_SIZE error", "E_REVIEW_MISSING error"]);
  const oldEvery = await cage(OLD, every, commands[0], tmp);
  assert.deepEqual((JSON.parse(oldEvery.stdout) as { diagnostics: { code: string; severity: string }[] }).diagnostics.map(({ code, severity }) => `${code} ${severity}`), ["E_REVIEW_MISSING error", "W_MODULE_SIZE error"]);
  for (const [root, field] of [[unknown, 'unknown field "policy"'], [hooked, 'unknown field "hooks"'], [nested, '"reviewDependencies" must be']] as const) {
    const run = await cage(OLD, root, ["check", "--format", "json"], tmp);
    assert.equal(run.status, 2);
    const { diagnostics } = JSON.parse(run.stdout) as { diagnostics: { code: string; message: string }[] };
    assert.deepEqual(diagnostics.map(({ code }) => code), ["E_CONFIG"]);
    assert.ok(diagnostics[0].message.includes(field), diagnostics[0].message);
    // The gate of 1.0.1 blocks on it: a key it does not know stops every agent of a team member still on 1.0.1.
    const gate = await cage(OLD, root, ["gate"], tmp, stopInput(session()));
    assert.equal(gate.status, 2);
    assert.ok(gate.stderr.includes("E_CONFIG"), gate.stderr);
  }
  // This build reads hooks: every command but the gate prints what it prints without them, and the gate leaves review
  // out as "review": "off" does, with one line saying so.
  const [withHooks, without] = await Promise.all([hooked, every].map((root) => Promise.all(commands.filter(([name]) => name !== "gate").map((args) => cage(NEW, root, args, tmp)))));
  assert.deepEqual(withHooks, without);
  const [narrowed, off] = await Promise.all([hooked, reviewOff].map((root) => cage(NEW, root, ["gate"], tmp, stopInput(session()))));
  assert.equal(narrowed.status, 2);
  assert.ok(narrowed.stderr.endsWith("cage gate: not run (excluded by hooks.gate): review; `cage check` runs it.\n"), narrowed.stderr);
  assert.deepEqual({ ...narrowed, stderr: narrowed.stderr.replace("cage gate: not run (excluded by hooks.gate): review; `cage check` runs it.\n", "") }, off);
});

const generator = path.join(import.meta.dirname, "..", "scripts", "generate-project.mjs");

/** @tests Cli
 * @covers compatible-1-0 */
test("the JSON of check, review, graph and codes and every exit code are 1.0.1's, and check --base adds only its own key and lines", async (t) => {
  const tmp = temporary(t);
  const generated = scratchDirectory(t, "compat-generated");
  const made = spawnSync(process.execPath, [generator, "--contracts", "8", "--out", generated], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  // Without --base: the same bytes (`check --format json` on the fixtures and this project is test/baseline.test.ts).
  const commands = [
    ["review", "--format", "json"], ["review", "--all", "--format", "json"], ["review", "Unit0001", "--format", "json"], ["review", "Unit0001", "Unit0002", "--format", "json", "--files", "all"],
    ["graph", "--format", "json"], ["graph", "Unit0001", "--used-by", "--format", "json"], ["graph", "--format", "mermaid"],
    ["codes", "--format", "json"], ["lock", "--format", "json"], ["check", "--format", "json", "--max-diagnostics", "0"],
  ];
  const [, , , , graph, , , codesJson] = await Promise.all(commands.map((args) => same(generated, args, tmp)));
  assert.equal(graph.status, 0);
  // The legend is 1.0.1's with the lines of the navigation document's, the glossary's and the change workflow's codes; the width of its column is the same.
  const [oldCodes, newCodes] = await both(generated, ["codes"], tmp);
  assert.deepEqual([newCodes.status, newCodes.stderr], [oldCodes.status, oldCodes.stderr]);
  assert.equal(oldCodes.status, 0);
  const addedCodes = newCodes.stdout.split("\n").filter((line) => /^(E_CONTEXT_LINK|E_GLOSSARY|E_TERM_LINK|[EW]_CHANGE_[A-Z_]+) /.test(line));
  assert.equal(addedCodes.length, 3 + 16);
  assert.equal(addedCodes.reduce((text, line) => text.replace(`${line}\n`, ""), newCodes.stdout), oldCodes.stdout);
  // `codes` takes no --format: both refuse it alike, a usage error.
  assert.deepEqual([codesJson.status, codesJson.stdout], [2, ""]);

  // Exit codes: success, a violated rule, a configuration error, an environment error, a usage error.
  const quota = copyFixture(t, "quota-gherkin");
  repository(quota);
  const broken = (config: unknown) => {
    const root = copyFixture(t, "quota-gherkin");
    writeFile(root, ".cage/config.json", JSON.stringify(config));
    return root;
  };
  const exits: [string, string[], number][] = [
    [generated, ["check"], 0],
    [quota, ["check"], 1],
    [broken({ version: 2 }), ["check"], 2],
    [broken({ version: 1, tsconfig: "missing.json" }), ["check"], 2],
    [quota, ["check", "--base", "no-such-revision"], 2],
    [quota, ["check", "--no-such-option"], 2],
    [quota, ["no-such-command"], 2],
    [quota, ["review", "NoSuchContract", "--format", "json"], 1],
  ];
  const ran = await Promise.all(exits.map(([root, args]) => same(root, args, tmp)));
  assert.deepEqual(ran.map(({ status }) => status), exits.map(([, , status]) => status));

  // `check --staged` is new: 1.0.1 refuses it as an unknown option (usage, exit 2, nothing on stdout); this build checks
  // the index, here equal to the committed working tree, and prints the check with its one line about the index.
  const [oldStaged, newStaged] = await both(quota, ["check", "--staged"], tmp);
  assert.deepEqual([oldStaged.status, oldStaged.stdout], [2, ""]);
  assert.match(oldStaged.stderr, /^cage: Unknown option '--staged'\.[^\n]*\nRun `cage --help` for usage\.\n$/);
  const [, newPlain] = await both(quota, ["check"], tmp);
  assert.equal(newStaged.status, 1);
  assert.equal(newStaged.stdout.replace("Checked the Git index (what the next commit holds), not the working tree.\n", ""), newPlain.stdout);
  // Its help is 1.0.1's with the option's one line, the gate's session start in three lines, the context command in four
  // the mutants command in four, and the change command in eleven with its two options.
  const [oldHelp, newHelp] = await both(quota, ["--help"], tmp);
  const added = [
    "  check --staged        Check what the Git index holds (the next commit) instead of the working tree; writes nothing\n",
    "                        With --session-start (the SessionStart hook) it records where the session started, when it starts or\n                        is cleared (prints nothing, exits 0); at the stop of that session only the errors it brought in block\n",
    "  --session-start   gate: the SessionStart hook's run (records where the session started; prints nothing, exits 0)\n",
    "  context <name...>     What to read before changing a contract: the overview and the sections of .cage/context.md that link\n                        it, its design text, rules and examples, its dependencies, consumers and linked tests; writes nothing\n  context --files <path...>\n                        The same for the contracts the files implement (@implements) or test (@tests); paths relative to the root\n",
    "  mutants <before.json> <after.json>\n                        Compare two recorded Stryker reports (mutation-testing-report-schema JSON) of the same implementation:\n                        mutants killed before and surviving after (lost detection), and the rule each lost one is linked to\n                        through the test that killed it, where that is proven; runs nothing, writes nothing; exit 1 on a loss\n",
    "  change start <Name...> [--kind feature|repair|refactor|migration|read-only] [--id <id>]\n                        Start (or continue) the workflow of one change in .cage/changes/<id>.json and print its phases\n  change status|verify [--id <id>]\n                        The phases — discovery, clarify, design, plan, implement, verify, review — with what is next, the skill\n                        it needs and why anything is blocked; verify runs the check for the change's contracts\n  change record <file|-> [--id <id>]\n                        Record a design analysis, an answer of the person, a plan, a finished step or per-rule verdicts\n                        (cage change schema <kind> prints the shape); the command checks structure and freshness\n  change close --id <id>\n                        Remove the change's record\n  change hook           PreToolUse/PostToolUse hook of an agent's file tools; reads the hook's JSON on stdin\n",
    "  --kind <kind>     change start: feature (default), repair, refactor, migration or read-only\n  --id <id>         change: which change; the only open one by default\n",
  ];
  for (const lines of added) assert.equal(newHelp.stdout.split(lines).length, 2, lines);
  assert.equal(added.reduce((help, lines) => help.replace(lines, ""), newHelp.stdout), oldHelp.stdout);

  // With --base and nothing lost: JSON one key more, text and gate the same.
  await onlyBaseAdded(quota, ["check", "--format", "json", "--base", "main"], tmp);
  await same(quota, ["check", "--base", "main"], tmp);
  // With a rule removed: this build's text is 1.0.1's with the comparison before the summary line and the summary
  // saying what it found; its JSON one key more; the gate prints what 1.0.1 printed.
  editFile(quota, "src/quota.cage.mdx", (text) => text.replace(/\n {2}@Quota\.take\n {2}Rule: consume[\s\S]*?(?=\n```)/, ""));
  const [oldText, newText] = await both(quota, ["check", "--base", "main"], tmp);
  assert.equal(newText.status, oldText.status);
  const summary = oldText.stdout.trimEnd().split("\n").at(-1)!;
  const commit = git(quota, "rev-parse", "--short=12", "main").trim();
  const block = [
    `Compared with main (${commit}):`,
    `  removed guarantee Quota.consume (base src/quota.cage.mdx:${find(git(quota, "show", "main:src/quota.cage.mdx"), "Rule: consume")})`,
    `    with its test "MemoryQuota > takes exactly one send" (base src/quota.test.ts:${find(readFile(quota, "src/quota.test.ts"), 'it("takes exactly one send"')})`,
    "  added: 0 guarantees, 0 test links, not listed",
  ];
  // The review error follows the other error in this build (`reviewErrorsAfterOthersInText`), 1.0.1 keeps the check's order.
  assert.equal(newText.stdout, reviewErrorsAfterOthersInText(oldText.stdout, await errorCodes(quota, ["--base", "main"], tmp)).replace(`${summary}\n`, [...block, `${summary} Against main: 1 guarantee removed.`, ""].join("\n")));
  await onlyBaseAdded(quota, ["check", "--format", "json", "--base", "main"], tmp, true);
  // The removal committed on a branch of its own (main stays the base): since 1.5.0 an uncommitted change of the active
  // promise without a design analysis blocks as well (E_CHANGE_DESIGN_MISSING), a line 1.0.1 has not.
  git(quota, "checkout", "--quiet", "-b", "edits");
  git(quota, "commit", "--quiet", "-am", "edits");
  await sameButReviewOrder(quota, ["gate", "--base", "main"], tmp, true, stopInput(session()));
});

/** The line of the first line holding `needle`, counted independently of the harness. */
function find(text: string, needle: string): number {
  const at = text.split("\n").findIndex((line) => line.includes(needle));
  assert.ok(at >= 0, `${needle} not found`);
  return at + 1;
}

/** The installed `cage` of a project as a hook finds it: a script that runs one of the two CLIs. */
function install(root: string, cli: string): void {
  const bin = path.join(root, "node_modules", ".bin", "cage");
  writeFile(root, "node_modules/.bin/cage", `#!/bin/sh\nexec '${process.execPath}' '${cli}' "$@"\n`);
  fs.chmodSync(bin, 0o755);
}

/** The quota fixture before `init`: no configuration, its own repository, with a CLI installed. */
function uninitialised(t: TestContext, cli: string): string {
  const root = copyFixture(t, "quota-gherkin");
  fs.rmSync(path.join(root, ".cage"), { recursive: true });
  fs.rmSync(path.join(root, "review-findings.json"));
  git(root, "init", "--quiet", "--initial-branch=main");
  assert.equal(fs.realpathSync(git(root, "rev-parse", "--show-toplevel").trim()), fs.realpathSync(root));
  install(root, cli);
  return root;
}

/** The Stop hook commands `init` wrote: Claude Code's from its settings, Codex's from its TOML. */
function hookCommands(root: string): { claude: string; codex: string } {
  const settings = JSON.parse(readFile(root, ".claude/settings.json")) as { hooks: { Stop: { hooks: { command: string }[] }[] } };
  const [claude] = settings.hooks.Stop.flatMap(({ hooks }) => hooks.map(({ command }) => command));
  const codex = /^command = (".*")$/m.exec(readFile(root, ".codex/config.toml"));
  assert.ok(codex, readFile(root, ".codex/config.toml"));
  return { claude, codex: JSON.parse(codex[1]) as string };
}

/**
 * The settings `init` of 1.0.1 wrote, with the entries this build adds: SessionStart, the Stop command with
 * `--session-start`; PreToolUse and PostToolUse on the file tools, the same cage with `change hook` for the project.
 */
function withSessionStart(settings: string): unknown {
  const parsed = JSON.parse(settings) as { hooks: Record<string, unknown> & { Stop: { hooks: { command: string }[] }[] } };
  const [command] = parsed.hooks.Stop.flatMap(({ hooks }) => hooks.map(({ command }) => command));
  const edit = { matcher: "Edit|Write|MultiEdit|NotebookEdit", hooks: [{ type: "command", command: command!.replace(" gate --root ", " change hook --root "), timeout: 30 }] };
  return { ...parsed, hooks: { ...parsed.hooks, SessionStart: [{ hooks: [{ type: "command", command: `${command} --session-start`, timeout: 30 }] }], PreToolUse: [edit], PostToolUse: [edit] } };
}

/** The rules for an agent in CLAUDE.md and AGENTS.md, as 1.0.1 ships them and as this build does: this build's are a work guide, rewritten as a whole. */
const RULES = [path.join(path.dirname(OLD), "..", "plugin", "rules.md"), path.join(import.meta.dirname, "..", "plugin", "rules.md")].map((file) => fs.readFileSync(file, "utf8"));

/** The skills `init` copies, as 1.0.1 ships them and as this build does: this build's compare names and rules across modules. */
const SKILL_TEXTS = new Map(["cage-design", "cage-review"].map((name) => [name, [path.dirname(OLD), import.meta.dirname].map((root) => fs.readFileSync(path.join(root, "..", "plugin", "skills", name, "SKILL.md"), "utf8"))] as const));

/** Files 1.0.1's init wrote, with its rules for an agent — 1.0.1's exactly, once in each instructions file — replaced by this build's, and each skill it copied — 1.0.1's exactly — by this build's. */
function withNewRules(written: Record<string, string>): Record<string, string> {
  const [before, after] = RULES;
  assert.notEqual(after, before);
  return Object.fromEntries(Object.entries(written).map(([file, text]) => {
    const skill = /^\.(?:claude|agents)\/skills\/([^/]+)\/SKILL\.md$/.exec(file);
    if (file === "CLAUDE.md" || file === "AGENTS.md") {
      assert.equal(text.split(before).length, 2, `${file} does not hold the rules 1.0.1 ships exactly once`);
      return [file, text.replace(before, () => after)];
    }
    if (skill === null) return [file, text];
    const [shipped, current] = SKILL_TEXTS.get(skill[1]) ?? assert.fail(`an unknown skill ${file}`);
    assert.equal(text, shipped, `${file} is not the skill 1.0.1 ships`);
    assert.notEqual(current, shipped);
    return [file, current];
  }));
}

const INIT_LINE_OLD = "init: Stop gate for claude and codex.\n";
const INIT_LINE_NEW = "init: Stop gate and SessionStart hook for claude; Stop gate for codex.\n";

/** @tests Cli
 * @covers compatible-1-0 */
test("the hooks 1.0.1's init wrote run this build's gate with the same exit code and feedback, and this build adds SessionStart, the edit hooks and cage-change", async (t) => {
  const tmp = temporary(t);
  const AGENTS = ["init", "--agent", "claude", "--agent", "codex"];
  const [byOld, byNew] = [uninitialised(t, OLD), uninitialised(t, NEW)];
  const [oldInit, newInit] = await Promise.all([cage(OLD, byOld, AGENTS, tmp), cage(NEW, byNew, AGENTS, tmp)]);
  assert.equal(oldInit.status, 0, oldInit.stdout);
  // Every new skill file must be reported and byte-identical to the packaged source.
  const additions: Record<string, string> = {};
  const expectedInit = (stdout: string, action: "created" | "kept") => {
    let expected = stdout.replace(INIT_LINE_OLD, INIT_LINE_NEW);
    for (const agent of [".claude", ".agents"]) {
      const last = `${action.padEnd(10)}${agent}/skills/cage-review/SKILL.md\n`;
      let lines = last;
      for (const file of ["SKILL.md"]) {
        const target = `${agent}/skills/cage-change/${file}`;
        additions[target] = fs.readFileSync(path.resolve(import.meta.dirname, "../plugin/skills/cage-change", file), "utf8");
        lines += `created   ${target}\n`;
      }
      expected = expected.replace(last, lines);
    }
    return expected;
  };
  assert.deepEqual([newInit.status, newInit.stdout, newInit.stderr], [oldInit.status, expectedInit(oldInit.stdout, "created"), oldInit.stderr]);
  const written = files(byOld);
  const { [".claude/settings.json"]: newSettings, ...newRest } = files(byNew);
  const { [".claude/settings.json"]: oldSettings, ...oldRest } = written;
  assert.deepEqual(newRest, { ...withNewRules(oldRest), ...additions });
  assert.deepEqual(JSON.parse(newSettings), withSessionStart(oldSettings));
  assert.deepEqual(Object.keys(written).filter((file) => !file.startsWith("src/")).sort(), [
    ".agents/skills/cage-design/SKILL.md", ".agents/skills/cage-review/SKILL.md", ".cage/config.json", ".claude/settings.json",
    ".claude/skills/cage-design/SKILL.md", ".claude/skills/cage-review/SKILL.md", ".codex/config.toml", "AGENTS.md", "CLAUDE.md", "package.json", "tsconfig.json",
  ]);

  // The commands 1.0.1 wrote, run as each environment runs them, with 1.0.1 installed and then this build.
  const { claude, codex } = hookCommands(byOld);
  const stop = async (cli: string) => {
    install(byOld, cli);
    const env = { CLAUDE_PROJECT_DIR: byOld, TMPDIR: tmp };
    return [
      await exec("/bin/sh", ["-c", claude], { cwd: byOld, env, stdin: stopInput(session()) }),
      await exec("/bin/sh", ["-c", codex], { cwd: byOld, env: { TMPDIR: tmp }, stdin: stopInput(session()) }),
    ];
  };
  const passing = [await stop(OLD), await stop(NEW)];
  assert.deepEqual(passing[1], passing[0]);
  assert.deepEqual(passing[0].map(({ status }) => status), [0, 0]);
  fs.rmSync(path.join(byOld, "src/memory-quota.ts"));
  const blocking = [await stop(OLD), await stop(NEW)];
  // Blocked alike, byte for byte: the inputs have a session id, and no session-start record of the project is there.
  assert.deepEqual(blocking[1], blocking[0]);
  assert.deepEqual(blocking[0].map(({ status }) => status), [2, 2]);
  assert.ok(blocking[0][0].stderr.startsWith("cage gate: blocked"), blocking[0][0].stderr);

  // The SessionStart command this build's init wrote: run by this build it records and prints nothing; run by 1.0.1 it
  // is refused at once as a usage error — no check, no counter, nothing on stdout (the agent's context).
  const sessionStart = (JSON.parse(newSettings) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } }).hooks.SessionStart[0].hooks[0].command;
  const startInput = JSON.stringify({ session_id: session(), hook_event_name: "SessionStart", source: "startup", cwd: byNew });
  const startTmp = scratchDirectory(t, "compat-start-tmp");
  for (const cli of [OLD, NEW]) {
    install(byNew, cli);
    // What starting the installed CLI and parsing its arguments costs on this machine now: the same command, asking
    // only for the version. A refusal at once costs about as much, a check much more, however loaded the machine is.
    const reference = Date.now();
    assert.equal((await exec("/bin/sh", ["-c", sessionStart.replace(/ --session-start$/, " --version")], { cwd: byNew, env: { CLAUDE_PROJECT_DIR: byNew, TMPDIR: startTmp } })).status, 0);
    const startup = Date.now() - reference;
    const began = Date.now();
    const run = await exec("/bin/sh", ["-c", sessionStart], { cwd: byNew, env: { CLAUDE_PROJECT_DIR: byNew, TMPDIR: startTmp }, stdin: startInput });
    const took = Date.now() - began;
    if (cli === OLD) {
      assert.equal(run.status, 2);
      assert.equal(run.stdout, "");
      assert.match(run.stderr, /^cage: Unknown option '--session-start'/);
      assert.deepEqual(fs.readdirSync(startTmp).filter((name) => name.startsWith("cage-")), []);
      assert.ok(took < 2 * startup + 2_000, `refused in ${took} ms, the CLI starts in ${startup} ms`);
    } else {
      assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""]);
      assert.ok(fs.readdirSync(startTmp).some((name) => /^cage-session-[0-9a-f]+-[0-9a-f]+\.json$/.test(name)));
    }
  }

  // This build's init over the project 1.0.1 initialised adds SessionStart and the new skill, then keeps everything.
  install(byNew, OLD);
  const before = files(byOld);
  const [again, over] = await Promise.all([cage(OLD, byNew, AGENTS, tmp), cage(NEW, byOld, AGENTS, tmp)]);
  assert.equal(over.status, 0, over.stdout);
  assert.deepEqual([over.status, over.stdout, over.stderr], [again.status, expectedInit(again.stdout, "kept").replace("kept      .claude/settings.json", "updated   .claude/settings.json"), again.stderr]);
  // The rules already in CLAUDE.md and AGENTS.md are kept as 1.0.1 wrote them.
  const { [".claude/settings.json"]: updated, ...rest } = files(byOld);
  const { [".claude/settings.json"]: original, ...restBefore } = before;
  assert.deepEqual(rest, { ...restBefore, ...additions });
  assert.deepEqual(JSON.parse(updated), withSessionStart(original));
  for (const agents of [AGENTS, ["init", "--agent", "none"]]) {
    const kept = files(byOld);
    const run = await cage(NEW, byOld, agents, tmp);
    assert.equal(run.status, 0, run.stdout);
    assert.doesNotMatch(run.stdout, /^(created|updated) /m);
    assert.deepEqual(files(byOld), kept);
  }
});

/** @tests Cli
 * @covers compatible-1-0 */
test("the gate's block counter of a session is one file that either version reads and carries on", async (t) => {
  const tmp = temporary(t);
  // Under "review": "require" a contract without a review blocks the gate.
  const root = copyFixture(t, "quota-gherkin");
  const counter = (id: string) => path.join(tmp, `cage-gate-${id}-${crypto.createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 12)}`);
  const releases: string[] = [];
  for (const order of [[OLD, NEW, OLD, NEW], [NEW, OLD, NEW, OLD]]) {
    const id = session();
    const seen: [number | null, string | null][] = [];
    for (const [at, cli] of order.entries()) {
      const run = await cage(cli, root, ["gate"], tmp, stopInput(id, at > 0));
      seen.push([run.status, fs.existsSync(counter(id)) ? fs.readFileSync(counter(id), "utf8") : null]);
      if (at === 3) releases.push(run.stderr);
    }
    // Three blocks counted in one file whichever version counted, and the fourth stop is let go.
    assert.deepEqual(seen, [[2, "1"], [2, "2"], [2, "3"], [0, "3"]]);
    assert.deepEqual(fs.readdirSync(tmp).filter((name) => name.startsWith("cage-gate-")), [path.basename(counter(id))]);
    fs.rmSync(counter(id));
  }
  // Released alike, byte for byte: no session-start record of the project is there.
  assert.equal(releases[1], releases[0]);
  assert.ok(releases[0].startsWith("cage gate: `cage check` still fails after 3 attempts; letting the agent stop.\n"), releases[0]);

  // A stop the agent's environment does not mark as a repeat (`stop_hook_active: false`) after three blocks counted
  // by both versions blocks again with either, and counts on.
  for (const [blockers, last] of [[[OLD, NEW, OLD], NEW], [[NEW, OLD, NEW], OLD]] as const) {
    const id = session();
    for (const [at, cli] of blockers.entries()) assert.equal((await cage(cli, root, ["gate"], tmp, stopInput(id, at > 0))).status, 2);
    const fresh = await cage(last, root, ["gate"], tmp, stopInput(id, false));
    assert.equal(fresh.status, 2);
    assert.match(fresh.stderr, /^cage gate: blocked/);
    assert.equal(fs.readFileSync(counter(id), "utf8"), "4");
    fs.rmSync(counter(id));
  }

  // A stop that passes removes the counter, whichever version counted the blocks.
  for (const [blocker, passer] of [[OLD, NEW], [NEW, OLD]]) {
    const id = session();
    const project = copyFixture(t, "quota-gherkin");
    const blocked = await cage(blocker, project, ["gate"], tmp, stopInput(id));
    assert.equal(blocked.status, 2);
    const name = `cage-gate-${id}-${crypto.createHash("sha256").update(path.resolve(project)).digest("hex").slice(0, 12)}`;
    assert.ok(fs.existsSync(path.join(tmp, name)));
    const recorded = await cage(passer, project, ["review", "--record", await verdictFile(passer, project, tmp)], tmp);
    assert.equal(recorded.status, 0, recorded.stderr);
    assert.equal((await cage(passer, project, ["gate"], tmp, stopInput(id, true))).status, 0);
    assert.ok(!fs.existsSync(path.join(tmp, name)));
  }
});

/** @tests Cli
 * @covers compatible-1-0 */
test("after a design error in a project of Gherkin rules, 1.0.1 says their contracts have no invariants and counts none, and this build does neither", async (t) => {
  const tmp = temporary(t);
  const root = scratchDirectory(t, "compat-design-error");
  const made = spawnSync(process.execPath, [generator, "--contracts", "8", "--out", root], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  // An import without `import type` in the second module's design: E_DESIGN_IMPORT, before the rules are bound.
  editFile(root, "src/m002/m002.cage.mdx", (text) => text.replace("```ts design\n", '```ts design\nimport { Unit0001 } from "../m001/m001.cage.mdx";\n'));
  const [oldJson, newJson] = await both(root, ["check", "--format", "json", "--max-diagnostics", "all"], tmp);
  assert.deepEqual([oldJson.status, newJson.status], [1, 1]);
  const [before, after] = [oldJson, newJson].map((run) => JSON.parse(run.stdout) as { counts: Record<string, number | null>; invariants: unknown[] | null; diagnostics: { code: string }[] });
  assert.deepEqual(before.diagnostics.map(({ code }) => code).sort(), ["E_DESIGN_IMPORT", ...Array(8).fill("W_NO_INVARIANTS")]);
  assert.deepEqual([before.counts.invariants, before.invariants], [0, []]);
  assert.deepEqual(after.diagnostics.map(({ code }) => code), ["E_DESIGN_IMPORT"]);
  assert.deepEqual([after.counts.invariants, after.invariants], [null, null]);
  // Every other key and count is 1.0.1's.
  const rest = ({ counts: { invariants: _, ...counts }, invariants: __, diagnostics: ___, ...report }: typeof before) => ({ ...report, counts });
  assert.deepEqual(rest(after), rest(before));
  const [oldText, newText] = await both(root, ["check", "--phase", "design"], tmp);
  assert.match(oldText.stdout, /^check --phase design: 2 designs, 8 contracts, 0 data types, 0 invariants; 1 error, 8 warnings\./m);
  assert.match(newText.stdout, /^check --phase design: 2 designs, 8 contracts, 0 data types, invariants not checked; 1 error, 0 warnings\./m);
  // The gate shows errors only: the same.
  await same(root, ["gate"], tmp, stopInput(session()));
});

/** @tests Cli
 * @covers compatible-1-0 */
test("for a changed project file that package types reach, 1.0.1 names a package declaration file and this build a project source or declaration file", async (t) => {
  const tmp = temporary(t);
  const root = designProject(t, { reader: mdx('import type { Page } from "browser-api";', contract("Reader", "read(page: Page): void;")) }, {
    ".cage/config.json": JSON.stringify({ version: 1, review: "require", coverage: "off" }),
    "src/globals.ts": 'import type { State } from "./state.ts";\nexport {};\ndeclare global { interface Window { cageState: State } }\n',
    "src/state.ts": 'export function makeState() {\n  return { kind: "text" as const };\n}\nexport type State = ReturnType<typeof makeState>;\n',
    "src/ambient.d.ts": "interface Window { extra: string }\n",
    "src/reader/impl.ts": 'import type { Page } from "browser-api";\n/** @implements Reader */\nexport class Reader { read(page: Page): void {} }\n',
    "node_modules/browser-api/package.json": JSON.stringify({ name: "browser-api", version: "1.0.0", types: "index.d.ts" }),
    "node_modules/browser-api/index.d.ts": "export interface Page { window: Window }\n",
  });
  const packet = await cage(OLD, root, ["review", "Reader", "--format", "json"], tmp);
  const { fingerprint } = (JSON.parse(packet.stdout) as { contracts: { fingerprint: string }[] }).contracts[0];
  const verdicts = path.join(tmp, "reader-verdict.json");
  fs.writeFileSync(verdicts, JSON.stringify({ version: 1, verdicts: [{ contract: "Reader", fingerprint, findings: [{ invariant: null, assessment: "adequate", reason: "Checked.", evidence: "src/reader/impl.ts:1", suggestedChange: null }] }] }));
  assert.equal((await cage(OLD, root, ["review", "--record", verdicts], tmp)).status, 0);
  await same(root, ["check"], tmp);
  // A function body in the project's source and the project's ambient declarations change; neither is a package's.
  editFile(root, "src/state.ts", (s) => s.replace('  return { kind: "text" as const };', '  const kind = "text" as const;\n  return { kind };'));
  editFile(root, "src/ambient.d.ts", (s) => s.replace("extra: string", "extra: string; more: number"));
  const [oldCheck, newCheck] = await both(root, ["check"], tmp);
  assert.deepEqual([oldCheck.status, newCheck.status], [1, 1]);
  const [oldGate, newGate] = await both(root, ["gate"], tmp, stopInput(session()));
  const [oldIndex, newIndex] = await both(root, ["review"], tmp);
  const before = { check: oldCheck.stdout, gate: oldGate.stderr, index: oldIndex.stdout };
  assert.match(before.check, /^ {2}- declaration file project\/src\/ambient\.d\.ts changed\n {2}- declaration file project\/src\/state\.ts changed$/m);
  assert.match(before.gate, /^ {2}Changed: 1 package declaration file in project\/src\/ambient\.d\.ts\.\n {2}Changed: 1 package declaration file in project\/src\/state\.ts\.$/m);
  // The same reports with the files named as what they are, by their project paths.
  const renamed = (text: string) => text
    .replaceAll("package declaration file in project/src/ambient.d.ts", "project declaration file in src/ambient.d.ts").replaceAll("package declaration file in project/src/state.ts", "project source file in src/state.ts")
    .replaceAll("declaration file project/src/ambient.d.ts", "project declaration file src/ambient.d.ts").replaceAll("declaration file project/src/state.ts", "project source file src/state.ts");
  assert.deepEqual({ check: newCheck.stdout, gate: newGate.stderr, index: newIndex.stdout }, { check: renamed(before.check), gate: renamed(before.gate), index: renamed(before.index) });
  assert.deepEqual([newGate.status, newIndex.status], [oldGate.status, oldIndex.status]);
  // JSON: the same report, the message worded alike; the parts' keys in `review.changes` are 1.0.1's.
  const [oldJson, newJson] = await both(root, ["check", "--format", "json", "--max-diagnostics", "all"], tmp);
  assert.equal(newJson.stdout, renamed(oldJson.stdout));
  assert.match(newJson.stdout, /"part": "declaration project\/src\/state\.ts"/);
});

/** The diagnostic lines of a text report, `CODE: …`. */
const diagnosticLines = (text: string) => text.split("\n").filter((line) => /^[EW]_[A-Z_]+: /.test(line));

/** @tests Cli
 * @covers compatible-1-0 */
test("under review require, 1.0.1 lists the error that made the reviews outdated after them and a limit leaves it out, and this build lists it first and leaves out reviews first", async (t) => {
  const tmp = temporary(t);
  // Every review outdated by one implementation that no longer fits its contract; in the order of the check the
  // reviews, found in the designs, come before the error, found in the implementation.
  const root = outdatedReviewProject(t, ["unit0008"]);
  const [oldOne, newOne] = await both(root, ["check", "--max-diagnostics", "1"], tmp);
  assert.deepEqual([oldOne.status, newOne.status], [1, 1]);
  assert.match(diagnosticLines(oldOne.stdout).join("\n"), /^E_REVIEW_STALE: Unit0001 [^\n]*$/);
  assert.match(oldOne.stdout, /^8 more not shown \(7 E_REVIEW_STALE, 1 E_TYPE_MISMATCH\); --max-diagnostics all shows every one$/m);
  assert.match(diagnosticLines(newOne.stdout).join("\n"), /^E_TYPE_MISMATCH: Unit0008Impl does not fit Unit0008 [^\n]*$/);
  assert.match(newOne.stdout, /^8 more not shown \(8 E_REVIEW_STALE\); --max-diagnostics all shows every one$/m);
  // The summary is the same.
  assert.equal(newOne.stdout.split("\n").at(-2), oldOne.stdout.split("\n").at(-2));
  // At 3: 1.0.1 shows three reviews; this build the error and two reviews.
  const [oldThree, newThree] = await both(root, ["check", "--max-diagnostics", "3"], tmp);
  assert.deepEqual(diagnosticLines(oldThree.stdout).map((line) => line.split(":")[0]), ["E_REVIEW_STALE", "E_REVIEW_STALE", "E_REVIEW_STALE"]);
  assert.deepEqual(diagnosticLines(newThree.stdout).map((line) => line.split(":")[0]), ["E_TYPE_MISMATCH", "E_REVIEW_STALE", "E_REVIEW_STALE"]);
  assert.deepEqual(diagnosticLines(newThree.stdout).slice(1), diagnosticLines(oldThree.stdout).slice(0, 2));
  // The gate alike.
  const [oldGate, newGate] = await both(root, ["gate", "--max-diagnostics", "1"], tmp);
  assert.deepEqual([oldGate.status, newGate.status], [2, 2]);
  assert.equal(newGate.stderr.split("\n")[0], oldGate.stderr.split("\n")[0]);
  assert.match(diagnosticLines(oldGate.stderr)[0], /^E_REVIEW_STALE: /);
  assert.match(diagnosticLines(newGate.stderr)[0], /^E_TYPE_MISMATCH: /);
  assert.match(oldGate.stderr, /^8 more not shown \(7 E_REVIEW_STALE, 1 E_TYPE_MISMATCH\)/m);
  assert.match(newGate.stderr, /^8 more not shown \(8 E_REVIEW_STALE\)/m);
  // With nothing left out, the same diagnostics: 1.0.1 lists the error last, in the order of the check, this build first.
  const [oldAll, newAll] = await both(root, ["check", "--max-diagnostics", "all"], tmp);
  assert.match(diagnosticLines(oldAll.stdout).at(-1)!, /^E_TYPE_MISMATCH: /);
  assert.match(diagnosticLines(newAll.stdout)[0], /^E_TYPE_MISMATCH: /);
  await sameButReviewOrder(root, ["check", "--max-diagnostics", "all"], tmp, true);
  await sameButReviewOrder(root, ["check", "--format", "json", "--max-diagnostics", "all"], tmp, true);

  // Warnings keep their places among the other diagnostics: an export no design describes, a warning under coverage
  // "warn" in a file that comes between the reviews of the two designs, and the lint's module sizes, after everything.
  const mixed = outdatedReviewProject(t, ["unit0008"]);
  writeFile(mixed, "src/m002/extra.ts", "export function extra(): number {\n  return 1;\n}\n");
  writeFile(mixed, ".cage/config.json", JSON.stringify({ version: 1, coverage: "warn", examples: "require", review: "require", lint: { limits: { contractsPerModule: 1 } } }));
  const [oldMixed, newMixed] = await both(mixed, ["check", "--format", "json", "--max-diagnostics", "all"], tmp);
  const mixedCodes = (run: Run) => (JSON.parse(run.stdout) as { diagnostics: Severe[] }).diagnostics.map(({ code }) => code);
  const stale = Array<string>(8).fill("E_REVIEW_STALE");
  assert.deepEqual(mixedCodes(oldMixed), [...stale.slice(4), "W_NOT_DESIGNED", ...stale.slice(4), "E_TYPE_MISMATCH", "W_MODULE_SIZE", "W_MODULE_SIZE"]);
  assert.deepEqual(mixedCodes(newMixed), ["W_NOT_DESIGNED", "E_TYPE_MISMATCH", ...stale, "W_MODULE_SIZE", "W_MODULE_SIZE"]);
  for (const args of [["check", "--max-diagnostics", "all"], ["check", "--format", "json", "--max-diagnostics", "all"], ["gate"]]) await sameButReviewOrder(mixed, args, tmp, true);

  // A weak finding and a missing review alike: an exported function no design describes is the other error, under
  // coverage "require", in a file after the designs.
  const weak = outdatedReviewProject(t, [], "require", ["Unit0001"]);
  const missing = scratchDirectory(t, "compat-missing");
  const made = spawnSync(process.execPath, [generator, "--contracts", "8", "--out", missing], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  writeFile(missing, ".cage/config.json", JSON.stringify({ version: 1, coverage: "require", examples: "require", review: "require" }));
  for (const [root2, review, count] of [[weak, "E_REVIEW_WEAK", 2], [missing, "E_REVIEW_MISSING", 8]] as const) {
    writeFile(root2, "src/m002/extra.ts", "export function extra(): number {\n  return 1;\n}\n");
    const [oldLimited, newLimited] = await both(root2, ["check", "--max-diagnostics", "1"], tmp);
    assert.deepEqual([oldLimited.status, newLimited.status], [1, 1]);
    assert.deepEqual(diagnosticLines(oldLimited.stdout).map((line) => line.split(":")[0]), [review]);
    assert.ok(oldLimited.stdout.includes(`\n${count} more not shown (${count - 1 > 1 ? `${count - 1} ${review}, 1 E_NOT_DESIGNED` : `1 E_NOT_DESIGNED, 1 ${review}`}); `), oldLimited.stdout);
    assert.deepEqual(diagnosticLines(newLimited.stdout).map((line) => line.split(":")[0]), ["E_NOT_DESIGNED"]);
    assert.ok(newLimited.stdout.includes(`\n${count} more not shown (${count} ${review}); `), newLimited.stdout);
    const [oldAll2, newAll2] = await both(root2, ["check", "--format", "json", "--max-diagnostics", "all"], tmp);
    const codes = (run: Run) => (JSON.parse(run.stdout) as { diagnostics: Severe[] }).diagnostics.map(({ code }) => code);
    // 1.0.1 in the order of the check: the file of the other error comes after a design with a review error.
    assert.equal(codes(oldAll2)[0], review);
    assert.deepEqual([...codes(oldAll2)].sort(), [...codes(newAll2)].sort());
    assert.deepEqual(codes(newAll2), ["E_NOT_DESIGNED", ...Array(count).fill(review)]);
    await sameButReviewOrder(root2, ["check", "--format", "json", "--max-diagnostics", "all"], tmp, true);
  }
});
