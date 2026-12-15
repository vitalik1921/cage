import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { runContext, type ContextReport } from "../src/context-command.ts";
import { parseNavigation } from "../src/context.ts";
import type { GraphReport } from "../src/graph-command.ts";
import { discoverDesigns, discoverSources } from "../src/discovery.ts";
import { cli, cliWithStdin, contract, copyFixture, data, designFile, designProject, find, mdx, readFile, snapshot, writeFile } from "./helpers.ts";

const NAV = ".cage/context.md";

/** The navigation document of the brief's example, with a contract in two sections and a link only inside code. */
const NAVIGATION = [
  "# Platform",
  "",
  "Teams schedule campaigns and track deliveries.",
  "",
  "## Campaign execution",
  "",
  "Send campaign messages within account limits.",
  "",
  "- [Quota](cage:Quota)",
  "- [Runner](cage:Runner)",
  "",
  "## Billing",
  "",
  "Accounts pay for what they send: see [the quota](cage:Quota).",
  "",
  "```text",
  "[not a link](cage:Nowhere)",
  "```",
  "",
].join("\n");

const QUOTA_DESIGN = mdx(contract("Quota", "take(account: string): boolean;", "@invariant empty An empty quota refuses."));
const RUNNER_DESIGN = mdx(contract("Runner", "run(account: string): boolean;", "@uses Quota", "@invariant once Runs once per account."));
const FILES: Record<string, string> = {
  "src/quota/memory-quota.ts": ["/** @implements Quota */", "export class MemoryQuota {", "  take(account: string): boolean {", '    return account !== "";', "  }", "}", ""].join("\n"),
  "src/runner/runner.ts": ["/** @implements Runner */", "export class SimpleRunner {", "  run(account: string): boolean {", '    return account !== "";', "  }", "}", ""].join("\n"),
  "src/quota/quota.test.ts": ['import assert from "node:assert/strict";', 'import { describe, it } from "node:test";', 'import { MemoryQuota } from "./memory-quota.ts";', "", "/** @tests Quota */", 'describe("MemoryQuota", () => {', "  /** @covers empty */", '  it("refuses an empty account", () => {', '    assert.equal(new MemoryQuota().take(""), false);', "  });", "});", ""].join("\n"),
  "src/runner/runner.test.ts": ['import assert from "node:assert/strict";', 'import { describe, it } from "node:test";', 'import { SimpleRunner } from "./runner.ts";', "", "/** @tests Runner */", 'describe("SimpleRunner", () => {', "  /** @covers once */", '  it("runs once", () => {', '    assert.equal(new SimpleRunner().run("a"), true);', "  });", "});", ""].join("\n"),
};

/** Two modules, Runner using Quota, each with an implementation and a linked test; the navigation document when asked. */
function project(t: TestContext, navigation: string | null = NAVIGATION, reversed = false): string {
  const designs: [string, string][] = [["quota", QUOTA_DESIGN], ["runner", RUNNER_DESIGN]];
  const files = Object.entries({ ...FILES, ...(navigation === null ? {} : { [NAV]: navigation }) });
  // Another creation order of the same files: the order a directory lists them in is the file system's.
  return designProject(t, Object.fromEntries(reversed ? designs.reverse() : designs), Object.fromEntries(reversed ? files.reverse() : files));
}

const json = <T>(run: { stdout: string }) => JSON.parse(run.stdout) as T;
const navAt = (root: string, needle: string) => ({ file: NAV, ...find(readFile(root, NAV), needle) });
const inFile = (root: string, file: string, needle: string, offset = 0) => {
  const position = find(readFile(root, file), needle);
  return { file, line: position.line, column: position.column + offset };
};

/** @tests Cli */
describe("the navigation document", () => {
  /** @covers context-navigation */
  test("parses the overview and the sections by heading, takes links from lists, prose and references, and none from code", () => {
    const text = [
      "Before any heading: [Intro](cage:Intro).",
      "",
      "# Platform",
      "",
      "Overview with <b>html</b> and {braces}.",
      "",
      "## Execution",
      "",
      "Prose [Quota](cage:Quota) and an [ordinary link](https://example.com).",
      "",
      "### Limits",
      "",
      "- [Again](cage:Quota)",
      "- Reference: [quota][q]",
      "- Autolink: <cage:Sender>",
      "",
      "[q]: cage:Quota",
      "",
      "```md",
      "[Fenced](cage:Fenced)",
      "```",
      "",
      "    [Indented](cage:Indented)",
      "",
      'Inline `[Code](cage:Code)` and <a href="cage:Html">html</a>.',
      "",
      "## Delivery",
      "Text [Квота](cage:Квота).",
      "",
    ].join("\n");
    const navigation = parseNavigation(`﻿${text}`);
    const at = (needle: string) => ({ file: NAV, ...find(text, needle) });
    assert.deepEqual(navigation.overview, {
      title: "Platform",
      text: "Before any heading: [Intro](cage:Intro).\n\nOverview with <b>html</b> and {braces}.",
      location: at("# Platform"),
      links: [{ text: "Intro", target: "Intro", location: at("[Intro]") }],
    });
    assert.deepEqual(navigation.sections.map(({ title, level, path, location }) => ({ title, level, path, location })), [
      { title: "Execution", level: 2, path: [], location: at("## Execution") },
      { title: "Limits", level: 3, path: ["Execution"], location: at("### Limits") },
      { title: "Delivery", level: 2, path: [], location: at("## Delivery") },
    ]);
    assert.deepEqual(navigation.sections.map((section) => section.links.map(({ text: label, target, location }) => [label, target, location])), [
      [["Quota", "Quota", at("[Quota](cage:Quota)")]],
      [["Again", "Quota", at("[Again]")], ["quota", "Quota", at("[quota][q]")], ["cage:Sender", "Sender", at("<cage:Sender>")]],
      [["Квота", "Квота", at("[Квота]")]],
    ]);
    assert.ok(navigation.sections[1].text.includes("[Fenced](cage:Fenced)"), "the text keeps the example in code as written");
  });

  /** @covers context-links */
  test("check reports an unknown, an ambiguous and a malformed link at its place, and nothing for a sound one", (t) => {
    const root = designProject(t, {
      quota: mdx(contract("Quota", "take(account: string): boolean;"), data("Payload")),
      mail: mdx(data("Payload")),
    }, {
      [NAV]: ["# Platform", "", "- [Quota](cage:Quota)", "- [Unknown](cage:Missing)", "- [Payload](cage:Payload)", "- [Empty](cage:)", "- [Member](cage:Quota.take)", "", "`[Code](cage:Coded)`", ""].join("\n"),
      ".cage/config.json": JSON.stringify({ version: 1, review: "off", coverage: "off" }),
    });
    for (const phase of [[], ["--phase", "design"]]) {
      const run = cli(root, "check", ...phase, "--format", "json");
      assert.equal(run.code, 1, run.stdout);
      const report = json<{ diagnostics: { code: string; message: string; file?: string; line?: number; column?: number; related?: { message: string; file?: string; line?: number }[] }[] }>(run);
      const links = report.diagnostics.filter(({ code }) => code === "E_CONTEXT_LINK");
      assert.deepEqual(links.map(({ message, file, line, column }) => ({ message, file, line, column })), [
        { message: "`cage:Missing`: no such contract or data type", ...navAt(root, "[Unknown]") },
        { message: "`cage:Payload`: 2 declarations have this name", ...navAt(root, "[Payload]") },
        { message: "`cage:` names no declaration", ...navAt(root, "[Empty]") },
        { message: "`cage:Quota.take`: not a contract or data type name", ...navAt(root, "[Member]") },
      ]);
      assert.deepEqual(links[1].related!.map(({ message, file, line }) => ({ message, file, line })).sort((a, b) => a.file!.localeCompare(b.file!)), [
        { message: "data Payload in src/mail", file: designFile("mail"), line: find(readFile(root, designFile("mail")), "export type Payload").line },
        { message: "data Payload in src/quota", file: designFile("quota"), line: find(readFile(root, designFile("quota")), "export type Payload").line },
      ]);
    }
    // The lint phase reads no tsconfig and indexes no design: it does not look at the navigation document.
    assert.ok(!cli(root, "check", "--phase", "lint").stdout.includes("E_CONTEXT_LINK"));
  });

  /** @covers context-links context-not-material */
  test("a broken link is an error of check that stops nothing after it: implementations, tests and reviews are still checked", (t) => {
    const root = project(t, `${NAVIGATION}\n[Gone](cage:Gone)\n`);
    const report = json<{ counts: { implementations: number | null; linkedInvariants: number | null }; diagnostics: { code: string }[] }>(cli(root, "check", "--format", "json"));
    assert.equal(report.counts.implementations, 2);
    assert.equal(report.counts.linkedInvariants, 2);
    assert.deepEqual(report.diagnostics.map(({ code }) => code), ["E_CONTEXT_LINK", "W_REVIEW_MISSING", "W_REVIEW_MISSING"]);
  });
});

/** @tests Cli */
describe("cage context", () => {
  /** @covers context-command */
  test("context <Name> gives the overview, the sections that link it, its rules, dependencies, consumers and tests, each with its source", (t) => {
    const root = project(t);
    const before = snapshot(root);
    const run = cli(root, "context", "Quota", "--format", "json");
    assert.equal(run.code, 0, run.stdout);
    const quota = designFile("quota"), runner = designFile("runner");
    const test1 = "src/quota/quota.test.ts";
    const expected: ContextReport = {
      schemaVersion: 1,
      command: "context",
      ok: true,
      query: { names: ["Quota"] },
      navigation: {
        file: NAV,
        overview: { title: "Platform", text: "Teams schedule campaigns and track deliveries.", location: navAt(root, "# Platform"), links: [] },
        sections: [
          {
            title: "Campaign execution", level: 2, path: [], location: navAt(root, "## Campaign execution"),
            text: "Send campaign messages within account limits.\n\n- [Quota](cage:Quota)\n- [Runner](cage:Runner)",
            links: [{ text: "Quota", target: "Quota", location: navAt(root, "[Quota]") }, { text: "Runner", target: "Runner", location: navAt(root, "[Runner]") }],
          },
          {
            title: "Billing", level: 2, path: [], location: navAt(root, "## Billing"),
            text: "Accounts pay for what they send: see [the quota](cage:Quota).\n\n```text\n[not a link](cage:Nowhere)\n```",
            links: [{ text: "the quota", target: "Quota", location: navAt(root, "[the quota]") }],
          },
        ],
      },
      modules: [{ module: "src/quota", designs: [{ file: quota, prose: "# Module\n\nWhat the module is for.\n\n[ts design block 1]\n" }] }],
      contracts: [{
        name: "Quota",
        kind: "contract",
        module: "src/quota",
        description: "Quota.",
        location: inFile(root, quota, "interface Quota", "interface ".length),
        declaration: contract("Quota", "take(account: string): boolean;", "@invariant empty An empty quota refuses."),
        sections: [{ title: "Campaign execution", location: navAt(root, "## Campaign execution") }, { title: "Billing", location: navAt(root, "## Billing") }],
        invariants: [{
          id: "empty", text: "An empty quota refuses.", member: null, location: inFile(root, quota, "@invariant empty"),
          tests: [{ ...inFile(root, test1, 'it("refuses'), title: "refuses an empty account", status: "active" }],
        }],
        dependencies: [],
        consumers: [{ kind: "uses", from: "contract:Runner", to: "contract:Quota", location: inFile(root, runner, "@uses Quota"), fromLabel: "contract Runner", toLabel: "contract Quota" }],
        implementations: [{ name: "MemoryQuota", kind: "class", location: inFile(root, "src/quota/memory-quota.ts", "class MemoryQuota", "class ".length) }],
        testFiles: [test1],
        terms: null,
      }],
      diagnostics: [],
    };
    assert.deepEqual(json<ContextReport>(run), expected);

    const at = ({ file, line, column }: { file: string; line: number; column: number }) => `${file}:${line}:${column}`;
    const c = expected.contracts[0];
    const text = cli(root, "context", "Quota");
    assert.equal(text.code, 0);
    assert.equal(text.stdout, [
      "# Context: Quota",
      "",
      `## Navigation (${NAV})`,
      "",
      `### Platform (${at(navAt(root, "# Platform"))})`,
      "",
      "Teams schedule campaigns and track deliveries.",
      "",
      `### Campaign execution (${at(navAt(root, "## Campaign execution"))})`,
      "",
      "Send campaign messages within account limits.",
      "",
      "- [Quota](cage:Quota)",
      "- [Runner](cage:Runner)",
      "",
      `Links: cage:Quota (${at(navAt(root, "[Quota]"))}), cage:Runner (${at(navAt(root, "[Runner]"))})`,
      "",
      `### Billing (${at(navAt(root, "## Billing"))})`,
      "",
      "Accounts pay for what they send: see [the quota](cage:Quota).",
      "",
      "```text",
      "[not a link](cage:Nowhere)",
      "```",
      "",
      `Links: cage:Quota (${at(navAt(root, "[the quota]"))})`,
      "",
      `## contract Quota (${at(c.location)})`,
      "",
      "Quota.",
      "",
      `Sections: Campaign execution (${at(navAt(root, "## Campaign execution"))}), Billing (${at(navAt(root, "## Billing"))})`,
      "",
      "```ts",
      c.declaration,
      "```",
      "",
      "### Rules",
      "",
      `- empty: An empty quota refuses. (${at(c.invariants[0].location)})`,
      `  - test "refuses an empty account" (${at(inFile(root, test1, 'it("refuses'))})`,
      "",
      "### Dependencies",
      "",
      "none",
      "",
      "### Consumers",
      "",
      `- contract Runner --uses--> contract Quota (${at(inFile(root, runner, "@uses Quota"))})`,
      "",
      "### Implementations",
      "",
      `- class MemoryQuota (${at(c.implementations![0].location)})`,
      "",
      "### Test files",
      "",
      `- ${test1}`,
      "",
      "### Terms",
      "",
      "no glossary",
      "",
      "## Module src/quota",
      "",
      `### ${quota}`,
      "",
      "```mdx",
      "# Module",
      "",
      "What the module is for.",
      "",
      "[ts design block 1]",
      "```",
      "",
    ].join("\n"));
    assert.deepEqual(snapshot(root), before, "context writes nothing");
  });

  /** @covers context-command */
  test("a Gherkin rule comes with its Examples and the tests linked to each, and a test shown under its Example is not listed again", (t) => {
    const root = copyFixture(t, "quota-gherkin");
    const design = "src/quota.cage.mdx", tests = "src/quota.test.ts";
    const report = json<ContextReport>(cli(root, "context", "Quota", "--format", "json"));
    const test = (title: string, needle: string) => ({ ...inFile(root, tests, needle), title, status: "active" });
    assert.deepEqual(report.contracts[0].invariants.map(({ id, location, examples, tests: linked }) => ({ id, location, examples, tests: linked })), [
      {
        id: "empty", location: inFile(root, design, "Rule: empty"),
        examples: [{ title: "refuses when nothing is left", location: inFile(root, design, "Example: refuses"), tests: [test("refuses when nothing is left", 'it("refuses')] }],
        tests: [test("refuses when nothing is left", 'it("refuses')],
      },
      {
        id: "consume", location: inFile(root, design, "Rule: consume"),
        examples: [{ title: "takes exactly one send", location: inFile(root, design, "Example: takes"), tests: [test("takes exactly one send", 'it("takes')] }],
        tests: [test("takes exactly one send", 'it("takes')],
      },
    ]);
    const text = cli(root, "context", "Quota").stdout;
    assert.equal(text.split('test "takes exactly one send"').length - 1, 1);
    assert.ok(text.includes(`  - example "takes exactly one send" (${design}:${find(readFile(root, design), "Example: takes").line}:`));
  });

  /** @covers context-command */
  test("context --files takes the contracts an implementation file implements and a test file tests", (t) => {
    const root = project(t);
    const byImplementation = json<ContextReport>(cli(root, "context", "--files", "src/runner/runner.ts", "--format", "json"));
    assert.deepEqual(byImplementation.contracts.map(({ name, selectedBy }) => ({ name, selectedBy })), [{ name: "Runner", selectedBy: [{ file: "src/runner/runner.ts", as: "implementation" }] }]);
    assert.deepEqual(byImplementation.query, { files: ["src/runner/runner.ts"] });
    // Runner uses Quota: a dependency, named with its place, not a second contract's text.
    assert.deepEqual(byImplementation.contracts[0].dependencies.map(({ kind, toLabel }) => `${kind} ${toLabel}`), ["uses contract Quota"]);
    assert.deepEqual(byImplementation.modules.map(({ module }) => module), ["src/runner"]);
    const byTest = json<ContextReport>(cli(root, "context", "--files", "./src/quota/quota.test.ts", "src/quota/memory-quota.ts", "--format", "json"));
    assert.deepEqual(byTest.contracts.map(({ name, selectedBy }) => ({ name, selectedBy })), [{ name: "Quota", selectedBy: [{ file: "src/quota/memory-quota.ts", as: "implementation" }, { file: "src/quota/quota.test.ts", as: "test" }] }]);
    assert.deepEqual(byTest.contracts[0], { ...json<ContextReport>(cli(root, "context", "Quota", "--format", "json")).contracts[0], selectedBy: byTest.contracts[0].selectedBy });
  });

  /** @covers context-command */
  test("two paths to one contract keep every link and print its text once", (t) => {
    const root = project(t);
    // Quota is linked by two sections; and Runner, which uses it, is in one of them.
    const both = cli(root, "context", "--files", "src/runner/runner.ts", "src/quota/quota.test.ts");
    const report = json<ContextReport>(cli(root, "context", "--files", "src/runner/runner.ts", "src/quota/quota.test.ts", "--format", "json"));
    assert.deepEqual(report.contracts.map(({ name }) => name), ["Quota", "Runner"]);
    assert.deepEqual(report.navigation!.sections.map(({ title }) => title), ["Campaign execution", "Billing"]);
    assert.deepEqual(report.navigation!.sections[0].links.map(({ target }) => target), ["Quota", "Runner"]);
    assert.deepEqual(report.contracts[0].sections.map(({ title }) => title), ["Campaign execution", "Billing"]);
    assert.deepEqual(report.contracts[1].sections.map(({ title }) => title), ["Campaign execution"]);
    assert.deepEqual(report.contracts[1].dependencies.map(({ to }) => to), ["contract:Quota"]);
    assert.deepEqual(report.modules.map(({ module }) => module), ["src/quota", "src/runner"]);
    const occurrences = (text: string, needle: string) => text.split(needle).length - 1;
    assert.equal(occurrences(both.stdout, "export interface Quota {"), 1);
    assert.equal(occurrences(both.stdout, "### Campaign execution"), 1);
    assert.equal(occurrences(both.stdout, "## contract Quota"), 1);
    // Named twice, or by name and through a dependency: the same report.
    const named = json<ContextReport>(cli(root, "context", "Runner", "Quota", "Runner", "--format", "json"));
    assert.deepEqual(named.contracts.map(({ selectedBy, ...rest }) => rest), report.contracts.map(({ selectedBy, ...rest }) => rest));
  });

  /** @covers context-command */
  test("an unknown name or file refuses the query; a malformed path is a usage error; nothing is written", (t) => {
    const root = project(t);
    const before = snapshot(root);
    const refused = (args: string[], message: string) => {
      const run = cli(root, "context", ...args);
      assert.deepEqual(run, { code: 1, stdout: `E_REFERENCE_UNKNOWN: ${message}\ncontext: ${args.join(" ")}: not available\n`, stderr: "" });
      const report = json<ContextReport>(cli(root, "context", ...args, "--format", "json"));
      assert.equal(report.ok, false);
      assert.deepEqual(report.contracts, []);
      assert.deepEqual(report.diagnostics.map(({ code, message: text }) => [code, text]), [["E_REFERENCE_UNKNOWN", message]]);
    };
    refused(["Missing"], "context: no contract or family named Missing");
    refused(["Quota", "Missing"], "context: no contract or family named Missing");
    refused(["--files", "src/nowhere.ts"], "context: no file src/nowhere.ts");
    refused(["--files", "package.json"], "context: package.json implements no contract and tests none");
    for (const args of [[], ["--files", "../outside.ts"], ["--files", "/abs/file.ts"], ["--files", "."], ["Quota", "--format", "mermaid"]]) {
      const run = cli(root, "context", ...args);
      assert.equal(run.code, 2, `${args.join(" ")}: ${run.stdout}`);
      assert.equal(run.stdout, "");
    }
    assert.deepEqual(snapshot(root), before);
  });

  /** @covers context-command */
  test("the report is the same bytes whatever order the files were created or discovered in", (t) => {
    const root = project(t), other = project(t, NAVIGATION, true);
    const files = (where: string) => cli(where, "context", "--files", "src/runner/runner.ts", "src/quota/quota.test.ts", "--format", "json").stdout;
    assert.equal(files(other), files(root));
    assert.equal(cli(other, "context", "Quota", "Runner").stdout, cli(root, "context", "Quota", "Runner").stdout);
    // The same project with its designs, implementations and tests handed over in reverse order, and the names reversed.
    const designs = discoverDesigns(root, defaultConfig);
    const sources = discoverSources(root, defaultConfig);
    const options = { root, tsconfig: defaultConfig.tsconfig, testAdapter: defaultConfig.testAdapter };
    const straight = runContext({ ...options, designs, sources }, { names: ["Quota", "Runner"] });
    const reversed = runContext({
      ...options,
      designs: [...designs].reverse().map((design) => ({ ...design, sourceFiles: [...design.sourceFiles].reverse() })),
      sources: { implementations: [...sources.implementations].reverse(), tests: [...sources.tests].reverse() },
    }, { names: ["Runner", "Quota"] });
    assert.equal(JSON.stringify({ ...reversed, query: null }), JSON.stringify({ ...straight, query: null }));
  });

  /** @covers context-command */
  test("without the navigation document the context has no navigation and says so", (t) => {
    const root = project(t, null);
    const report = json<ContextReport>(cli(root, "context", "Quota", "--format", "json"));
    assert.equal(report.ok, true);
    assert.equal(report.navigation, null);
    assert.deepEqual(report.contracts[0].sections, []);
    assert.ok(cli(root, "context", "Quota").stdout.includes(`## Navigation: no ${NAV}\n`));
  });
});

/** @tests Cli */
describe("navigation is not material", () => {
  /** @covers context-not-material */
  test("with a sound navigation document every command prints what it prints without one, and graph adds only its navigation", (t) => {
    const without = project(t, null), withNavigation = project(t);
    const commands = [
      ["check"], ["check", "--format", "json"], ["check", "--phase", "design", "--format", "json"], ["review", "--format", "json"], ["review", "Quota", "--format", "json"],
      ["review", "--all"], ["lock", "--format", "json"], ["codes"],
    ];
    for (const args of commands) {
      const [a, b] = [cli(without, ...args), cli(withNavigation, ...args)];
      assert.deepEqual(b, a, args.join(" "));
    }
    const stop = JSON.stringify({ session_id: "context-test", transcript_path: "/nonexistent", cwd: "/", hook_event_name: "Stop", stop_hook_active: false });
    assert.deepEqual(cliWithStdin(withNavigation, stop, "gate"), cliWithStdin(without, stop, "gate"));
    const graphOf = (root: string) => json<GraphReport>(cli(root, "graph", "--format", "json"));
    const { navigation, ...rest } = graphOf(withNavigation);
    assert.deepEqual(rest, graphOf(without));
    assert.deepEqual(navigation, {
      file: NAV,
      overview: { title: "Platform", location: navAt(withNavigation, "# Platform"), targets: [] },
      sections: [
        { title: "Campaign execution", level: 2, path: [], location: navAt(withNavigation, "## Campaign execution"), targets: ["contract:Quota", "contract:Runner"] },
        { title: "Billing", level: 2, path: [], location: navAt(withNavigation, "## Billing"), targets: ["contract:Quota"] },
      ],
      nodes: [{ id: "contract:Quota", kind: "contract", name: "Quota", module: "src/quota" }, { id: "contract:Runner", kind: "contract", name: "Runner", module: "src/runner" }],
    });
    assert.equal(graphOf(without).navigation, undefined);
  });

  /** @covers context-not-material */
  test("adding, changing or breaking the navigation document leaves recorded reviews fresh and fingerprints as they were", (t) => {
    const root = project(t, null);
    const fingerprints = () => json<{ contracts: { contract: string; fingerprint: string }[] }>(cli(root, "review", "Quota", "Runner", "--format", "json")).contracts.map(({ contract: name, fingerprint }) => [name, fingerprint]);
    const before = fingerprints();
    assert.equal(cli(root, "review", "--accept").code, 0);
    const reviews = readFile(root, ".cage/review.json");
    for (const navigation of [NAVIGATION, NAVIGATION.replace("Send campaign", "Deliver campaign"), `${NAVIGATION}\n[Gone](cage:Gone)\n`]) {
      writeFile(root, NAV, navigation);
      assert.deepEqual(fingerprints(), before);
      const report = json<{ diagnostics: { code: string }[] }>(cli(root, "check", "--format", "json"));
      assert.deepEqual(report.diagnostics.map(({ code }) => code), navigation.includes("cage:Gone") ? ["E_CONTEXT_LINK"] : []);
    }
    assert.equal(readFile(root, ".cage/review.json"), reviews);
  });
});
