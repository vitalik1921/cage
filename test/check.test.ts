import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { CheckReport } from "../src/check.ts";
import { assertSameOutput } from "./baseline-compare.ts";
import { loadTypeScript } from "../src/typescript.ts";
import { at, CAMPAIGNS, cli, contract, copyFixture, data, designProject, editFile, find, inFixture, isError, MAIL, mdx, QUOTA, senderWarning, snapshot, summary, writeFile } from "./helpers.ts";

function check(root: string, ...args: string[]): { code: number; report: CheckReport } {
  const { code, stdout, stderr } = cli(root, "check", "--phase", "design", "--format", "json", ...args);
  assert.equal(stderr, "");
  return { code, report: JSON.parse(stdout) };
}

const repository = path.join(import.meta.dirname, "..");

/** Gives a project its own `typescript` package: the TypeScript 5 that the repository installs for these tests. */
function installTypeScript5(root: string): void {
  fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
  fs.symlinkSync(path.join(repository, "node_modules/typescript-5"), path.join(root, "node_modules/typescript"));
}

test("check --phase design reports the plan fixture: 3 contracts, 1 data type, 8 invariants, one warning", (t) => {
  const root = copyFixture(t, "vertical");
  const before = snapshot(root);

  const { code, report } = check(root);
  assert.equal(code, 0);
  assert.deepEqual(report, {
    schemaVersion: 1,
    command: "check",
    phase: "design",
    ok: true,
    scope: {
      tsconfig: "tsconfig.json",
      designFiles: [CAMPAIGNS, MAIL, QUOTA],
      typescript: { version: "6.0.3", source: "project" },
      compilerOptions: { strictNullChecks: true, strictFunctionTypes: true, noImplicitAny: true },
      lockBase: null,
    },
    counts: { contracts: 3, data: 1, invariants: 8, implementations: null, testDeclarations: null, activeTestDeclarations: null, linkedInvariants: null, activeInvariants: null, executedTests: null, uncheckedInvariants: null, reviewedInvariants: null, weakInvariants: null, weakContracts: null, acceptedInvariants: null, acceptedContracts: null },
    invariants: [
      { contract: "Send", id: "quota", member: "run", linkedTestCount: null, activeTestCount: null, review: null },
      { contract: "Send", id: "limit", member: "run", linkedTestCount: null, activeTestCount: null, review: null },
      { contract: "Send", id: "quota-error", member: "run", linkedTestCount: null, activeTestCount: null, review: null },
      { contract: "Send", id: "sender-error", member: "run", linkedTestCount: null, activeTestCount: null, review: null },
      { contract: "Quota", id: "accounts", member: null, linkedTestCount: null, activeTestCount: null, review: null },
      { contract: "Quota", id: "empty", member: "take", linkedTestCount: null, activeTestCount: null, review: null },
      { contract: "Quota", id: "consume", member: "take", linkedTestCount: null, activeTestCount: null, review: null },
      { contract: "Quota", id: "race", member: "take", linkedTestCount: null, activeTestCount: null, review: null },
    ],
    index: {
      contracts: [
        {
          name: "Send",
          module: "src/modules/campaigns",
          description: "Виконує одну спробу відправлення за наявності квоти.",
          shape: "object",
          lock: null,
          members: [{ name: "run", description: "Отримує квоту та передає повідомлення відправнику.", location: inFixture(CAMPAIGNS, "run(") }],
          implementations: null,
          location: inFixture(CAMPAIGNS, "Send {"),
        },
        {
          name: "Sender",
          module: "src/modules/mail",
          description: "Порт передачі текстового повідомлення обраному транспорту.",
          shape: "object",
          lock: null,
          members: [{ name: "send", description: null, location: inFixture(MAIL, "send(") }],
          implementations: null,
          location: inFixture(MAIL, "Sender {"),
        },
        {
          name: "Quota",
          module: "src/modules/quota",
          description: "Обліковує доступні спроби окремо для кожного акаунта.",
          shape: "object",
          lock: null,
          members: [{ name: "take", description: "Намагається використати одну одиницю доступної квоти.", location: inFixture(QUOTA, "take(") }],
          implementations: null,
          location: inFixture(QUOTA, "Quota {"),
        },
      ],
      data: [{ name: "AccountId", module: "src/modules/quota", description: "Ідентифікатор акаунта для обліку квоти.", lock: null, location: inFixture(QUOTA, "AccountId =") }],
      edges: [
        { kind: "type-import", fromModule: "src/modules/campaigns", toModule: "src/modules/quota", location: inFixture(CAMPAIGNS, "import type") },
        { kind: "uses", from: "Send", to: "Quota", fromModule: "src/modules/campaigns", toModule: "src/modules/quota", location: inFixture(CAMPAIGNS, "@uses") },
        { kind: "uses", from: "Send", to: "Sender", fromModule: "src/modules/campaigns", toModule: "src/modules/mail", location: inFixture(CAMPAIGNS, "@uses") },
      ],
    },
    omitted: { limit: 50, count: 0, errors: 0, warnings: 0, byCode: {} },
    diagnostics: [
      {
        code: "W_NO_INVARIANTS",
        severity: "warning",
        message: "Sender",
        ...inFixture(MAIL, "Sender {"),
        contract: "Sender",
      },
    ],
  });
  assert.deepEqual(snapshot(root), before);

  assert.equal(
    cli(root, "check", "--phase", "design").stdout,
    [
      senderWarning(),
      "check --phase design: 3 designs, 3 contracts, 1 data type, 8 invariants; 0 errors, 1 warning. TypeScript 6.0.3 (project).",
      "",
    ].join("\n"),
  );
});

/** @tests Cli
 * @covers exit-codes diagnostic-line */
test("errors are exit 1 and warnings exit 0; a diagnostic names its contract and invariant", (t) => {
  const root = copyFixture(t, "vertical");
  const original = inFixture(QUOTA, "@invariant empty");
  const duplicate = inFixture(QUOTA, "@invariant consume");
  editFile(root, QUOTA, (s) => s.replace("@invariant consume", "@invariant empty"));

  const { code, report } = check(root);
  assert.equal(code, 1);
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.diagnostics.filter(isError).map(({ code, contract, invariant, line }) => ({ code, contract, invariant, line })),
    [{ code: "E_INVARIANT_DUPLICATE", contract: "Quota", invariant: "empty", line: duplicate.line }],
  );
  assert.equal(report.counts.invariants, 7);

  const text = cli(root, "check", "--phase", "design");
  assert.equal(text.code, 1);
  assert.ok(
    text.stdout.includes(
      `E_INVARIANT_DUPLICATE: Quota.empty declared twice (${QUOTA}:${duplicate.line}:${duplicate.column})\n` +
        `  the other invariant (${QUOTA}:${original.line}:${original.column})\n`,
    ),
  );
  assert.match(text.stdout, /7 invariants; 1 error, 1 warning\./);
});

/** @tests Cli
 * @covers exit-codes */
test("configuration and environment problems are exit 2, an empty scope exit 1", (t) => {
  const root = copyFixture(t, "vertical");
  const codes = (args: string[] = []) => {
    const { code, report } = check(root, ...args);
    return { code, ok: report.ok, diagnostics: report.diagnostics.map((diagnostic) => diagnostic.code), counts: report.counts, invariants: report.invariants };
  };
  // Nothing was indexed: the counts are unknown, which is not zero.
  const unknown = { counts: { contracts: null, data: null, invariants: null, implementations: null, testDeclarations: null, activeTestDeclarations: null, linkedInvariants: null, activeInvariants: null, executedTests: null, uncheckedInvariants: null, reviewedInvariants: null, weakInvariants: null, weakContracts: null, acceptedInvariants: null, acceptedContracts: null }, invariants: null };

  assert.deepEqual(codes(["--config", "nope.json"]), { code: 2, ok: false, diagnostics: ["E_CONFIG"], ...unknown });
  writeFile(root, ".cage/config.json", '{ "version": 1, "tsconfig": "missing.json" }');
  assert.deepEqual(codes(), { code: 2, ok: false, diagnostics: ["E_ENVIRONMENT"], ...unknown });
  assert.match(cli(root, "check", "--phase", "design").stdout, /check --phase design: 3 designs, contracts not indexed; 1 error, 0 warnings\./);
  writeFile(root, ".cage/config.json", '{ "version": 1, "designs": ["lib/**/*.cage.mdx"] }');
  assert.deepEqual(codes(), { code: 1, ok: false, diagnostics: ["E_NO_DESIGNS"], ...unknown });
});

test("reports are deterministic", (t) => {
  const root = copyFixture(t, "vertical");
  editFile(root, MAIL, (s) => s.replace("send(text: string)", "send(text: Txt)"));
  const run = () => cli(root, "check", "--phase", "design", "--format", "json").stdout;
  assert.equal(run(), run());
});

test("the project's own TypeScript checks its designs", (t) => {
  // Without `types`, TypeScript 5 loads every @types package and TypeScript 6 loads none.
  const designs = { a: mdx(data("Bytes", "Buffer"), contract("Thing")) };

  // This project has no TypeScript of its own; the nearest one is the repository's TypeScript 6.
  const newer = check(designProject(t, designs));
  assert.deepEqual(newer.report.scope.typescript, { version: "6.0.3", source: "project" });
  assert.deepEqual(
    newer.report.diagnostics.filter(isError).map(({ code, tsCode }) => ({ code, tsCode })),
    [{ code: "E_TYPESCRIPT", tsCode: 2591 }],
  );

  const root = designProject(t, designs);
  installTypeScript5(root);
  const own = check(root);
  assert.deepEqual(own.report.scope.typescript, { version: "5.9.3", source: "project" });
  assert.deepEqual(own.report.diagnostics.filter(isError), []);
  assert.equal(own.code, 0);
});

test("TypeScript 5 accepts what it does not deprecate, and the plan fixture", (t) => {
  const root = copyFixture(t, "vertical");
  installTypeScript5(root);
  editFile(root, "tsconfig.json", (s) => s.replace('"strict": true,', '"strict": true,\n    "baseUrl": ".",'));

  const { code, report } = check(root);
  assert.equal(code, 0);
  assert.deepEqual(report.scope.typescript, { version: "5.9.3", source: "project" });
  assert.deepEqual(report.counts, { contracts: 3, data: 1, invariants: 8, implementations: null, testDeclarations: null, activeTestDeclarations: null, linkedInvariants: null, activeInvariants: null, executedTests: null, uncheckedInvariants: null, reviewedInvariants: null, weakInvariants: null, weakContracts: null, acceptedInvariants: null, acceptedContracts: null });

  const text = editFile(root, QUOTA, (s) => s.replace("take(accountId: AccountId)", "take(accountId: AccountIdd)"));
  assert.deepEqual(
    check(root).report.diagnostics.filter(isError).map(summary),
    [{ code: "E_TYPESCRIPT", tsCode: 2552, file: QUOTA, ...find(text, "AccountIdd") }],
  );
});

test("without a usable TypeScript in the project the bundled one is used", (t) => {
  // Outside the repository, so that no `typescript` package is found above the project.
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "design-harness-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(loadTypeScript(root).info, { version: "6.0.3", source: "bundled" });

  // TypeScript 7 ships no compiler API under its main entry, only a version.
  writeFile(root, "node_modules/typescript/package.json", JSON.stringify({ name: "typescript", version: "7.0.2", main: "index.js" }));
  writeFile(root, "node_modules/typescript/index.js", 'module.exports = { version: "7.0.2" };\n');
  assert.deepEqual(loadTypeScript(root).info, { version: "6.0.3", source: "bundled", fallbackReason: "the project's TypeScript 7.0.2 has no usable compiler API" });

  writeFile(root, "package.json", JSON.stringify({ private: true, type: "module" }));
  writeFile(root, "tsconfig.json", JSON.stringify({ compilerOptions: { module: "NodeNext", strict: true, noEmit: true } }));
  writeFile(root, "src/a/a.cage.mdx", mdx(contract("Thing", "run(): void;", "@invariant ok Працює.")));
  const text = cli(root, "check", "--phase", "design");
  assert.equal(text.code, 0);
  assert.equal(
    text.stdout,
    "check --phase design: 1 design, 1 contract, 0 data types, 1 invariant; 0 errors, 0 warnings. TypeScript 6.0.3 (bundled; the project's TypeScript 7.0.2 has no usable compiler API).\n",
  );
});

test("a TypeScript that Node finds outside the project's node_modules is not the project's", (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "design-harness-"));
  const elsewhere = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "design-harness-global-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  fs.symlinkSync(path.join(repository, "node_modules/typescript-5"), path.join(elsewhere, "typescript"));

  // NODE_PATH is read when Node starts, so this needs a process of its own.
  const script = `import { loadTypeScript } from ${JSON.stringify(path.join(repository, "src/typescript.ts"))}; console.log(JSON.stringify(loadTypeScript(${JSON.stringify(root)}).info));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, NODE_PATH: elsewhere } });
  assert.equal(run.stderr, "");
  assert.deepEqual(JSON.parse(run.stdout), { version: "6.0.3", source: "bundled" });
});

test("a project TypeScript that cannot be loaded does not stop the check", (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "design-harness-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFile(root, "node_modules/typescript/package.json", JSON.stringify({ name: "typescript", version: "5.9.3", main: "index.js" }));
  writeFile(root, "node_modules/typescript/index.js", 'throw new Error("corrupted install");\n');

  assert.deepEqual(loadTypeScript(root).info, { version: "6.0.3", source: "bundled", fallbackReason: "the project's TypeScript cannot be loaded: corrupted install" });

  // An interrupted install: the package is there, its entry file is not. That is not "no TypeScript".
  const partial = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "design-harness-"));
  t.after(() => fs.rmSync(partial, { recursive: true, force: true }));
  writeFile(partial, "node_modules/typescript/package.json", JSON.stringify({ name: "typescript", version: "5.9.3", main: "lib/typescript.js" }));
  assert.match(loadTypeScript(partial).info.fallbackReason ?? "", /^the project's TypeScript cannot be loaded: Cannot find module/);

  const odd = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "design-harness-"));
  t.after(() => fs.rmSync(odd, { recursive: true, force: true }));
  writeFile(odd, "node_modules/typescript/package.json", JSON.stringify({ name: "typescript", version: "5.9.3", main: "index.js" }));
  writeFile(odd, "node_modules/typescript/index.js", 'throw "boom";\n');
  assert.equal(loadTypeScript(odd).info.fallbackReason, "the project's TypeScript cannot be loaded: boom");
  // A configuration error is still reported as one, in the requested format.
  const { code, stdout, stderr } = cli(root, "check", "--phase", "design", "--format", "json", "--config", "nope.json");
  assert.equal(code, 2);
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout).diagnostics.map((diagnostic: { code: string }) => diagnostic.code), ["E_CONFIG"]);
});

/** The warning for a contract that nobody has reviewed yet, as the text report prints it. */
function reviewMissing(design: string, name: string): string {
  const { line, column } = inFixture(design, `${name} {`);
  return `W_REVIEW_MISSING: ${name} (${design}:${line}:${column})`;
}

function fullCheck(root: string, ...args: string[]): { code: number; report: CheckReport } {
  const { code, stdout, stderr } = cli(root, "check", "--format", "json", ...args);
  assert.equal(stderr, "");
  return { code, report: JSON.parse(stdout) };
}

const linked = (report: CheckReport) => Object.fromEntries((report.invariants ?? []).map(({ contract, id, linkedTestCount }) => [`${contract}: ${id}`, linkedTestCount]));

/** @tests Cli
 * @covers diagnostic-line exit-codes */
test("check reports the whole plan fixture: 3 implementations, 8 linked invariants", (t) => {
  const root = copyFixture(t, "vertical");
  const before = snapshot(root);

  const { code, report } = fullCheck(root);
  assert.equal(code, 0);
  assert.equal(report.phase, "implementation");
  assert.equal(report.ok, true);
  assert.deepEqual(report.counts, { contracts: 3, data: 1, invariants: 8, implementations: 3, testDeclarations: 8, activeTestDeclarations: 8, linkedInvariants: 8, activeInvariants: 8, executedTests: null, uncheckedInvariants: 0, reviewedInvariants: 0, weakInvariants: 0, weakContracts: 0, acceptedInvariants: 0, acceptedContracts: 0 });
  assert.deepEqual(linked(report), {
    "Send: quota": 1,
    "Send: limit": 1,
    "Send: quota-error": 1,
    "Send: sender-error": 1,
    "Quota: accounts": 1,
    "Quota: empty": 1,
    "Quota: consume": 1,
    "Quota: race": 1,
  });
  assert.deepEqual(report.scope.compilerOptions, { strictNullChecks: true, strictFunctionTypes: true, noImplicitAny: true });
  // Nothing has been reviewed yet: by default that is a warning per contract, in the order of the documents.
  assert.deepEqual(report.diagnostics.map((diagnostic) => diagnostic.code), ["W_REVIEW_MISSING", "W_NO_INVARIANTS", "W_REVIEW_MISSING", "W_REVIEW_MISSING"]);
  // Nothing in the report claims that a test ran or passed.
  assert.doesNotMatch(JSON.stringify(report), /passed|failed|proven|testRunStatus/);
  assert.deepEqual(snapshot(root), before);

  assert.equal(
    cli(root, "check").stdout,
    [
      reviewMissing(CAMPAIGNS, "Send"),
      senderWarning(),
      reviewMissing(MAIL, "Sender"),
      reviewMissing(QUOTA, "Quota"),
      "check: 3 designs, 3 contracts, 1 data type, 8 invariants, 3 implementations; tests: 8 declarations (8 active), 8 of 8 invariants linked, 8 to an active test, not run by cage; reviews: 0 attested adequate, 0 found weak, 8 unreviewed; 0 errors, 4 warnings. TypeScript 6.0.3 (project).",
      "",
    ].join("\n"),
  );
  assert.equal(cli(root, "check", "--phase", "implementation").stdout, cli(root, "check").stdout);
});

test("an invariant without a test and a contract without an implementation are errors of check, not of the design phase", (t) => {
  const root = copyFixture(t, "vertical");
  editFile(root, "src/modules/quota/quota.test.ts", (s) => s.replace("/** @covers race */", ""));
  editFile(root, "src/modules/mail/callback-sender.ts", (s) => s.replace("/** @implements Sender */", ""));

  assert.equal(check(root).code, 0);
  const { code, report } = fullCheck(root);
  assert.equal(code, 1);
  assert.deepEqual(
    report.diagnostics.filter(isError).map(({ code, contract, invariant, ...rest }) => ({ code, contract, invariant, file: rest.file, line: rest.line, column: rest.column })),
    [
      { code: "E_IMPLEMENTATION_MISSING", contract: "Sender", invariant: undefined, ...inFixture(MAIL, "Sender {") },
      { code: "E_TEST_MISSING", contract: "Quota", invariant: "race", ...inFixture(QUOTA, "@invariant race") },
    ],
  );
  assert.equal(linked(report)["Quota: race"], 0);
  assert.deepEqual(report.counts, { contracts: 3, data: 1, invariants: 8, implementations: 2, testDeclarations: 8, activeTestDeclarations: 8, linkedInvariants: 7, activeInvariants: 7, executedTests: null, uncheckedInvariants: 0, reviewedInvariants: 0, weakInvariants: 0, weakContracts: 0, acceptedInvariants: 0, acceptedContracts: 0 });
  // The class that lost its tag is now also code that no design covers.
  const sender = inFixture("src/modules/mail/callback-sender.ts", "CallbackSender");
  assert.ok(cli(root, "check").stdout.includes(`W_NOT_DESIGNED: class CallbackSender in src/modules/mail (${sender.file}:${sender.line}:${sender.column})`));
  assert.match(cli(root, "check").stdout, /2 implementations; tests: 8 declarations \(8 active\), 7 of 8 invariants linked, 7 to an active test, not run by cage; reviews: 0 attested adequate, 0 found weak, 8 unreviewed; 2 errors, 5 warnings\./);
});

test("with an error in a design nothing beyond the designs is checked, and the report says so", (t) => {
  const root = copyFixture(t, "vertical");
  editFile(root, MAIL, (s) => s.replace("send(text: string)", "send(text: Txt)"));

  const { code, report } = fullCheck(root);
  assert.equal(code, 1);
  assert.deepEqual(report.diagnostics.filter(isError).map((diagnostic) => diagnostic.code), ["E_TYPESCRIPT"]);
  assert.deepEqual(report.counts, { contracts: 3, data: 1, invariants: 8, implementations: null, testDeclarations: null, activeTestDeclarations: null, linkedInvariants: null, activeInvariants: null, executedTests: null, uncheckedInvariants: null, reviewedInvariants: null, weakInvariants: null, weakContracts: null, acceptedInvariants: null, acceptedContracts: null });
  assert.deepEqual([...new Set(Object.values(linked(report)))], [null]);
  assert.match(cli(root, "check").stdout, /8 invariants, implementations and tests not checked; 1 error, 1 warning\./);
});

/**
 * Modules `a` and `b` whose contracts `A` and `B` have their invariants from Gherkin rules only, `Plain` in `a` with
 * none at all, and `z` whose design has `error` in a block of its own; `z` comes last in the order of the check.
 */
function gherkinProject(t: TestContext, error: string): string {
  const gherkin = (name: string) => ["```gherkin design", `Feature: ${name}`, `  What ${name} does.`, "", `  @${name}`, `  Rule: first — ${name} does the first thing`, "", `  @${name}`, `  Rule: second — ${name} does the second thing`, "```", ""].join("\n");
  return designProject(t, {
    a: `${mdx(contract("A"), contract("Plain"))}\n${gherkin("A")}`,
    b: `${mdx(contract("B"))}\n${gherkin("B")}`,
    z: mdx(contract("Z", "run(): void;", "@invariant once Z runs once."), error),
  });
}

const designCodes = (report: CheckReport) => report.diagnostics.map(({ code, file, line, column }) => `${code} ${file}:${line}:${column}`);

/** @tests Cli
 * @covers not-examined */
test("a design import error reports no contract without invariants that a Gherkin rule names, and does not count the invariants", (t) => {
  const root = gherkinProject(t, 'import { A } from "../a/a.cage.mdx";');
  const error = at(root, "z", "import { A }");
  const plain = at(root, "a", "Plain {");
  const expected = [`E_DESIGN_IMPORT ${error.file}:${error.line}:${error.column}`, `W_NO_INVARIANTS ${plain.file}:${plain.line}:${plain.column}`];
  for (const phase of [["--phase", "design"], []]) {
    const { code, stdout } = cli(root, "check", ...phase, "--format", "json", "--max-diagnostics", "all");
    assert.equal(code, 1);
    const report = JSON.parse(stdout) as CheckReport;
    // A and B are not said to have no invariants: their rules were never bound. Plain has none, in a document that parsed.
    assert.deepEqual(designCodes(report).sort(), [...expected].sort());
    // Contracts were indexed; the invariants were not all known, so they are not counted, not 0 and not 1.
    assert.deepEqual([report.counts.contracts, report.counts.data, report.counts.invariants, report.invariants], [4, 0, null, null]);
  }
  assert.match(cli(root, "check", "--phase", "design").stdout, /^check --phase design: 3 designs, 4 contracts, 0 data types, invariants not checked; 1 error, 1 warning\./m);
  assert.match(cli(root, "check").stdout, /^check: 3 designs, 4 contracts, 0 data types, invariants not checked, implementations and tests not checked; 1 error, 1 warning\./m);
  // Under a limit of one the error is what is shown.
  const one = cli(root, "check", "--max-diagnostics", "1").stdout;
  assert.match(one, new RegExp(`^E_DESIGN_IMPORT: import without \`import type\` \\(${error.file}:${error.line}:${error.column}\\)$`, "m"));
  assert.match(one, /^1 more not shown \(1 W_NO_INVARIANTS\); --max-diagnostics all shows every one$/m);

  // Without the error the rules are bound: Plain is the one contract without invariants, and five are counted.
  editFile(root, "src/z/z.cage.mdx", (text) => text.replace('import { A } from "../a/a.cage.mdx";', 'import type { A } from "../a/a.cage.mdx";'));
  const { report } = check(root);
  assert.deepEqual(report.diagnostics.filter((diagnostic) => diagnostic.code === "W_NO_INVARIANTS" || isError(diagnostic)).map(({ code, contract: name }) => `${code} ${name}`), ["W_NO_INVARIANTS Plain"]);
  assert.equal(report.counts.invariants, 5);
});

/** @tests Cli
 * @covers not-examined */
test("a type error in a design reports no contract without invariants that a Gherkin rule names, and does not count the invariants", (t) => {
  const root = gherkinProject(t, contract("Broken", "run(): Missing;"));
  const error = at(root, "z", "Missing");
  const { code, report } = check(root, "--max-diagnostics", "all");
  assert.equal(code, 1);
  assert.deepEqual(report.diagnostics.filter(isError).map(({ code: name, file, line, column }) => `${name} ${file}:${line}:${column}`), [`E_TYPESCRIPT ${error.file}:${error.line}:${error.column}`]);
  assert.deepEqual(report.diagnostics.filter((diagnostic) => diagnostic.code === "W_NO_INVARIANTS").map(({ contract: name }) => name), ["Plain", "Broken"]);
  assert.deepEqual([report.counts.contracts, report.counts.invariants, report.invariants], [5, null, null]);
});

/** @tests Cli
 * @covers not-examined */
test("a design error with contracts that inherit leaves the invariants uncounted, and without Gherkin or inheritance counts them", (t) => {
  const base = contract("Base", "run(): void;", "@invariant once Base runs once.");
  const child = ["/**", " * @contract", " * @description Child.", " */", "export interface Child extends Base {", "  stop(): void;", "}"].join("\n");
  const broken = contract("Broken", "run(): Missing;");
  const inherits = designProject(t, { a: mdx(base, child, broken) });
  assert.deepEqual([check(inherits).report.counts.invariants, check(inherits).report.invariants], [null, null]);
  assert.match(cli(inherits, "check", "--phase", "design").stdout, /1 design, 3 contracts, 0 data types, invariants not checked; 1 error, 1 warning\./);
  // Only JSDoc invariants and no inheritance: every invariant is known from the index, and counted.
  const plain = designProject(t, { a: mdx(base, broken) });
  assert.equal(check(plain).report.counts.invariants, 1);
  assert.match(cli(plain, "check", "--phase", "design").stdout, /1 design, 2 contracts, 0 data types, 1 invariant; 1 error, 1 warning\./);
});

/** The commands whose counts a design error can leave incomplete, compared with 1.0.1 byte for byte. */
const sameCountsAsBaseline = (root: string) => {
  for (const args of [["check", "--phase", "design"], ["check", "--phase", "design", "--format", "json"], ["check"], ["check", "--format", "json", "--max-diagnostics", "all"]]) assertSameOutput(root, args);
};

/** @tests Cli
 * @covers not-examined */
test("a design error leaves 1.0.1's invariant count where nothing was still to come: a contract extending only a data type, a rule naming no contract", (t) => {
  const broken = contract("Broken", "run(): Missing;");
  // Only a `@data` interface as a base: it brings no invariant.
  const shape = ["/**", " * @data", " * @description Shape.", " */", "export interface Shape {", "  size: number;", "}"].join("\n");
  const sized = ["/**", " * @contract", " * @description Sized.", " * @invariant fits Sized fits.", " */", "export interface Sized extends Shape {", "  run(): void;", "}"].join("\n");
  const data = designProject(t, { a: mdx(shape, sized, broken) });
  assert.equal(check(data).report.counts.invariants, 1);
  sameCountsAsBaseline(data);
  // A Gherkin rule that names a contract its module does not have binds to nothing.
  const rule = ["```gherkin design", "Feature: Ghost", "  What Ghost does.", "", "  @Ghost", "  Rule: first — Ghost does the first thing", "```", ""].join("\n");
  const ghost = designProject(t, { a: `${mdx(contract("A", "run(): void;", "@invariant once A runs once."), broken)}\n${rule}` });
  assert.equal(check(ghost).report.counts.invariants, 1);
  sameCountsAsBaseline(ghost);
  // A contract extending a contract of another design, imported: its invariants were still to come.
  const base = contract("Base", "run(): void;", "@invariant once Base runs once.");
  const child = ['import type { Base } from "../a/a.cage.mdx";', "/**", " * @contract", " * @description Child.", " */", "export interface Child extends Base {", "  stop(): void;", "}"].join("\n");
  const across = designProject(t, { a: mdx(base), b: mdx(child, broken) });
  assert.deepEqual([check(across).report.counts.invariants, check(across).report.invariants], [null, null]);
});

/** The invariant count of a project and the summary of its design phase. */
const invariantCount = (root: string) => {
  const { report } = check(root, "--max-diagnostics", "all");
  return { count: report.counts.invariants, errors: report.diagnostics.filter(isError).map(({ code }) => code), text: cli(root, "check", "--phase", "design").stdout };
};

/** @tests Cli
 * @covers not-examined */
test("a declaration the index does not hold leaves the invariants uncounted: a base without a marker or with two, an interface a rule names or with invariants of its own; once fixed, the true number is counted", (t) => {
  const base = (markers: string[]) => ["/**", ...markers.map((marker) => ` * ${marker}`), " * @description Base.", " * @invariant once Base runs once.", " */", "export interface Base {", "  run(): void;", "}"].join("\n");
  const child = ["/**", " * @contract", " * @description Child.", " * @invariant stops Child stops.", " */", "export interface Child extends Base {", "  stop(): void;", "}"].join("\n");
  const rule = ["```gherkin design", "Feature: Ghost", "  What Ghost does.", "", "  @Ghost.run", "  Rule: first — Ghost does the first thing", "```", ""].join("\n");
  const ghost = (tags: string[]) => ["/**", ...tags.map((tag) => ` * ${tag}`), " * @description Ghost.", " */", "export interface Ghost {", "  run(): void;", "}"].join("\n");
  const cases: [string, string, string, string, string, number][] = [
    // Base has no marker: once it is a contract, Child has its own invariant and Base's, and Base its own.
    ["no marker", mdx(base([]), child), "E_UNSUPPORTED_DECLARATION", " * @description Base.", " * @contract\n * @description Base.", 3],
    ["two markers", mdx(base(["@contract", "@data"]), child), "E_TAG_FORMAT", " * @data\n", "", 3],
    // A base without a marker is not known to be no contract, even with no invariant written in it.
    ["no marker, no invariant", mdx(base([]).replace(" * @invariant once Base runs once.\n", ""), child), "E_UNSUPPORTED_DECLARATION", " * @description Base.", " * @contract\n * @description Base.", 1],
    // A rule names Ghost, which has no marker: once it is a contract, the rule is its invariant.
    ["named by a rule", `${mdx(ghost([]))}\n${rule}`, "E_UNSUPPORTED_DECLARATION", " * @description Ghost.", " * @contract\n * @description Ghost.", 1],
    ["invariants of its own", mdx(ghost(["@invariant once Ghost runs once."]), contract("A", "run(): void;", "@invariant once A runs once.")), "E_UNSUPPORTED_DECLARATION", " * @description Ghost.", " * @contract\n * @description Ghost.", 2],
  ];
  for (const [name, design, code, from, to, fixed] of cases) {
    const root = designProject(t, { a: design });
    const broken = invariantCount(root);
    assert.deepEqual(broken.errors, [code], name);
    assert.equal(broken.count, null, name);
    assert.match(broken.text, /, invariants not checked; 1 error/, name);
    editFile(root, "src/a/a.cage.mdx", (text) => text.replace(from, to));
    const whole = invariantCount(root);
    assert.deepEqual(whole.errors, [], name);
    assert.equal(whole.count, fixed, name);
  }
  // Without a marker but with nothing that could bring an invariant once it is a contract — no invariant of its own,
  // nothing it extends, no rule naming it — the count stands, as 1.0.1 gives it.
  const plain = designProject(t, { a: mdx(ghost([]), contract("A", "run(): void;", "@invariant once A runs once.")) });
  assert.deepEqual([invariantCount(plain).errors, invariantCount(plain).count], [["E_UNSUPPORTED_DECLARATION"], 1]);
  sameCountsAsBaseline(plain);
});

/** @tests Cli
 * @covers not-examined */
test("a declaration of any kind the index does not hold leaves the invariants uncounted: a class with an invariant, a declared class or an enum a rule names, a function with an invariant, a variable a rule names; once fixed, the true number is counted", (t) => {
  const real = contract("Real", "run(): void;", "@invariant once Real runs once.");
  const rule = (name: string) => ["```gherkin design", `Feature: ${name}`, `  What ${name} does.`, "", `  @${name}.run`, `  Rule: first — ${name} does the first thing`, "```", ""].join("\n");
  const doc = (tags: string[]) => ["/**", ...tags.map((tag) => ` * ${tag}`), " */"].join("\n");
  const asInterface = (name: string) => `${doc(["@contract", `@description ${name}.`])}\nexport interface ${name} {\n  run(): void;\n}`;
  const cases: [string, string, string, string, number][] = [
    // Once K is an interface, its invariant is the second.
    ["class with an invariant", mdx(real, `${doc(["@contract", "@description K.", "@invariant base-one K runs."])}\nexport class K {\n  run(): void {}\n}`), `${doc(["@contract", "@description K.", "@invariant base-one K runs."])}\nexport class K {\n  run(): void {}\n}`, `${doc(["@contract", "@description K.", "@invariant base-one K runs."])}\nexport interface K {\n  run(): void;\n}`, 2],
    // Once the rule's carrier is an interface, the rule is the second.
    ["declared class a rule names", `${mdx(real, `${doc(["@contract", "@description K."])}\nexport declare class K {\n  run(): void;\n}`)}\n${rule("K")}`, `${doc(["@contract", "@description K."])}\nexport declare class K {\n  run(): void;\n}`, asInterface("K"), 2],
    ["enum a rule names", `${mdx(real, "export enum Ghost {\n  A,\n}")}\n${rule("Ghost")}`, "export enum Ghost {\n  A,\n}", asInterface("Ghost"), 2],
    // Kinds beyond class and enum: a function, a variable.
    ["function with an invariant", mdx(real, `${doc(["@contract", "@description F.", "@invariant once F runs once."])}\nexport declare function F(): void;`), "export declare function F(): void;", "export interface F {\n  run(): void;\n}", 2],
    ["variable a rule names", `${mdx(real, "export declare const Ghost: number;")}\n${rule("Ghost")}`, "export declare const Ghost: number;", asInterface("Ghost"), 2],
  ];
  for (const [name, design, from, to, fixed] of cases) {
    const root = designProject(t, { a: design });
    const broken = invariantCount(root);
    assert.ok(broken.errors.length > 0, name);
    assert.equal(broken.count, null, name);
    assert.match(broken.text, /, invariants not checked; \d+ errors?/, name);
    const { stdout } = cli(root, "check", "--format", "json", "--phase", "design");
    assert.equal((JSON.parse(stdout) as CheckReport).counts.invariants, null, name);
    editFile(root, "src/a/a.cage.mdx", (text) => text.replace(from, to));
    const whole = invariantCount(root);
    assert.deepEqual(whole.errors, [], name);
    assert.equal(whole.count, fixed, name);
  }
});

/** @tests Cli
 * @covers not-examined */
test("a design error leaves the invariants uncounted for a contract reaching a contract through a data interface, or extending a base the compiler cannot resolve", (t) => {
  const broken = contract("Broken", "run(): Missing;");
  const base = contract("Base", "run(): void;", "@invariant once Base runs once.");
  const middle = ["/**", " * @data", " * @description Middle.", " */", "export interface Middle extends Base {", "  size: number;", "}"].join("\n");
  const child = (parent: string) => ["/**", " * @contract", " * @description Child.", " * @invariant stops Child stops.", " */", `export interface Child extends ${parent} {`, "  stop(): void;", "}"].join("\n");
  const through = designProject(t, { a: mdx(base, middle, child("Middle"), broken) });
  assert.deepEqual(invariantCount(through).errors, ["E_TYPESCRIPT"]);
  assert.equal(invariantCount(through).count, null);
  // The base the compiler cannot resolve is the error itself: what it would bring is not known.
  const unresolved = designProject(t, { a: mdx(child("Elsewhere")) });
  assert.deepEqual(invariantCount(unresolved).errors, ["E_TYPESCRIPT"]);
  assert.equal(invariantCount(unresolved).count, null);
  assert.match(invariantCount(unresolved).text, /, invariants not checked; 1 error/);
});

/** @tests Cli
 * @covers not-examined */
test("a design cycle reports no contract without invariants that a Gherkin rule names, keeps the real one, and does not count the invariants", (t) => {
  const gherkin = (name: string) => ["```gherkin design", `Feature: ${name}`, `  What ${name} does.`, "", `  @${name}`, `  Rule: first — ${name} does the first thing`, "```", ""].join("\n");
  const root = designProject(t, {
    a: `${mdx('import type { B } from "../b/b.cage.mdx";', contract("A", "run(b: B): void;"), contract("Plain"))}\n${gherkin("A")}`,
    b: `${mdx('import type { A } from "../a/a.cage.mdx";', contract("B", "run(a: A): void;"))}\n${gherkin("B")}`,
  });
  const { code, report } = check(root, "--max-diagnostics", "all");
  assert.equal(code, 1);
  const cycle = at(root, "a", 'import type { B }');
  assert.deepEqual(report.diagnostics.filter(isError).map(({ code: name, file, line, column }) => `${name} ${file}:${line}:${column}`), [`E_DESIGN_CYCLE ${cycle.file}:${cycle.line}:${cycle.column}`]);
  const plain = at(root, "a", "Plain {");
  assert.deepEqual(report.diagnostics.filter((diagnostic) => diagnostic.code === "W_NO_INVARIANTS").map(({ contract: name, file, line, column }) => `${name} ${file}:${line}:${column}`), [`Plain ${plain.file}:${plain.line}:${plain.column}`]);
  assert.deepEqual([report.counts.contracts, report.counts.invariants, report.invariants], [3, null, null]);
});

/** @tests Cli
 * @covers not-examined */
test("a rule that does not bind stops the phase after binding: with inheritance the invariants are not counted, without it they are 1.0.1's", (t) => {
  const rules = ["```gherkin design", "Feature: A", "  What A does.", "", "  @A", "  Rule: first — A does the first thing", "", "  @A.missing", "  Rule: second — A does what it has no member for", "```", ""].join("\n");
  const base = contract("Base", "run(): void;", "@invariant once Base runs once.");
  const child = ["/**", " * @contract", " * @description Child.", " */", "export interface Child extends Base {", "  stop(): void;", "}"].join("\n");
  const unbound = (inheritance: boolean) => designProject(t, { a: `${mdx(contract("A"), contract("Plain"), ...(inheritance ? [base, child] : []))}\n${rules}` });
  for (const inheritance of [true, false]) {
    const root = unbound(inheritance);
    const { code, report } = check(root, "--max-diagnostics", "all");
    assert.equal(code, 1);
    const rule = at(root, "a", "@A.missing");
    assert.deepEqual(report.diagnostics.filter(isError).map(({ code: name, file, line, column }) => `${name} ${file}:${line}:${column}`), [`E_RULE_UNBOUND ${rule.file}:${rule.line}:${rule.column}`]);
    // A is bound by its first rule and has an invariant; Plain has none.
    assert.deepEqual(report.diagnostics.filter((diagnostic) => diagnostic.code === "W_NO_INVARIANTS").map(({ contract: name }) => name), ["Plain"]);
    if (inheritance) assert.deepEqual([report.counts.invariants, report.invariants], [null, null]);
    else {
      assert.equal(report.counts.invariants, 1);
      sameCountsAsBaseline(root);
    }
  }
});

test("weakened compiler options are a warning, with the effective values in the report", (t) => {
  const root = copyFixture(t, "vertical");
  editFile(root, "tsconfig.json", (s) => s.replace('"strict": true,', '"strict": true,\n    "strictNullChecks": false,\n    "noImplicitAny": false,'));
  // However the configuration spells the path, the report names the file from the project root.
  writeFile(root, ".cage/config.json", '{ "version": 1, "tsconfig": "./src/../tsconfig.json" }');

  const { code, report } = fullCheck(root);
  assert.equal(code, 0);
  assert.deepEqual(report.scope.compilerOptions, { strictNullChecks: false, strictFunctionTypes: true, noImplicitAny: false });
  assert.deepEqual(
    report.diagnostics.filter((diagnostic) => diagnostic.code === "W_WEAK_TYPECHECK"),
    [
      {
        code: "W_WEAK_TYPECHECK",
        severity: "warning",
        message: "strictNullChecks, noImplicitAny off",
        file: "tsconfig.json",
      },
    ],
  );
  // The design phase compares no implementations, so it does not warn; it still reports the values.
  assert.deepEqual(check(root).report.diagnostics.map((diagnostic) => diagnostic.code), ["W_NO_INVARIANTS"]);
  assert.deepEqual(check(root).report.scope.compilerOptions, report.scope.compilerOptions);
});

test("under TypeScript 5 `strict` is off unless the project turns it on", (t) => {
  const root = copyFixture(t, "vertical");
  installTypeScript5(root);

  const strict = fullCheck(root);
  assert.equal(strict.code, 0);
  assert.deepEqual(strict.report.scope.typescript, { version: "5.9.3", source: "project" });
  assert.deepEqual(strict.report.counts, { contracts: 3, data: 1, invariants: 8, implementations: 3, testDeclarations: 8, activeTestDeclarations: 8, linkedInvariants: 8, activeInvariants: 8, executedTests: null, uncheckedInvariants: 0, reviewedInvariants: 0, weakInvariants: 0, weakContracts: 0, acceptedInvariants: 0, acceptedContracts: 0 });
  assert.deepEqual(strict.report.diagnostics.map((diagnostic) => diagnostic.code).filter((code) => code !== "W_REVIEW_MISSING"), ["W_NO_INVARIANTS"]);

  editFile(root, "tsconfig.json", (s) => s.replace('"strict": true,', ""));
  const loose = fullCheck(root);
  assert.deepEqual(loose.report.scope.compilerOptions, { strictNullChecks: false, strictFunctionTypes: false, noImplicitAny: false });
  assert.deepEqual(loose.report.diagnostics.map((diagnostic) => diagnostic.code).filter((code) => code !== "W_REVIEW_MISSING"), ["W_NO_INVARIANTS", "W_WEAK_TYPECHECK"]);
});

test("files that cannot be read are environment errors in the report, not a crash", { skip: process.getuid?.() === 0 }, (t) => {
  const root = copyFixture(t, "vertical");
  const locked = ["src/modules/quota/quota.test.ts"];
  for (const file of locked) fs.chmodSync(path.join(root, file), 0o000);
  try {
    const { code, report } = fullCheck(root);
    assert.equal(code, 2);
    // The test file is also one of the project's files, so the compiler reports it as well, through the tsconfig.
    assert.deepEqual(
      report.diagnostics.filter((diagnostic) => diagnostic.code === "E_ENVIRONMENT").map((diagnostic) => diagnostic.file),
      [...locked, "tsconfig.json"],
    );
  } finally {
    for (const file of locked) fs.chmodSync(path.join(root, file), 0o644);
  }
});

test("a tsconfig problem that shows only with the project's files is an environment error", (t) => {
  const root = copyFixture(t, "vertical");
  editFile(root, "tsconfig.json", (s) => s.replace('"include": ["src/**/*.ts"]', '"files": ["src/missing.ts"]'));

  // The design phase compiles the designs alone and does not see it.
  assert.equal(check(root).code, 0);
  const { code, report } = fullCheck(root);
  assert.equal(code, 2);
  assert.deepEqual(report.diagnostics.filter(isError).map(({ code, tsCode, file }) => ({ code, tsCode, file })), [{ code: "E_ENVIRONMENT", tsCode: 6053, file: "tsconfig.json" }]);
  assert.deepEqual(report.counts.implementations, null);
});
