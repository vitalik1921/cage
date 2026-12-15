import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { ContextReport } from "../src/context-command.ts";
import { parseGlossary, resolveTerm, validateGlossary } from "../src/glossary.ts";
import { MAIL, QUOTA as VERTICAL_QUOTA, cli, cliWithStdin, contract, copyFixture, designFile, designProject, editFile, find, readFile, scratchDirectory, snapshot, writeFile } from "./helpers.ts";

const GLOSSARY = ".cage/glossary.md";
const NAV = ".cage/context.md";
const QUOTA = designFile("quota");

/** A Quota design whose prose is the given lines, with an optional module Glossary. */
const quotaDesign = (prose: readonly string[], glossary: readonly string[] = []) => [
  "# Quota",
  "",
  ...prose,
  "",
  ...(glossary.length > 0 ? ["## Glossary", "", ...glossary, ""] : []),
  "```ts design",
  contract("Quota", "take(account: string): boolean;", "@invariant empty An empty quota refuses."),
  "```",
  "",
].join("\n");

const FILES: Record<string, string> = {
  "src/quota/memory-quota.ts": ["/** @implements Quota */", "export class MemoryQuota {", "  take(account: string): boolean {", '    return account !== "";', "  }", "}", ""].join("\n"),
  "src/quota/quota.test.ts": ['import assert from "node:assert/strict";', 'import { describe, it } from "node:test";', 'import { MemoryQuota } from "./memory-quota.ts";', "", "/** @tests Quota */", 'describe("MemoryQuota", () => {', "  /** @covers empty */", '  it("refuses an empty account", () => {', '    assert.equal(new MemoryQuota().take(""), false);', "  });", "});", ""].join("\n"),
};

const QUIET = JSON.stringify({ version: 1, review: "off", coverage: "off" });

/** A Quota project: its prose, and the glossary, navigation document and configuration when given. */
function project(t: TestContext, { prose = ["Teams take quota."], localGlossary = [], glossary, navigation, config = QUIET }: { prose?: readonly string[]; localGlossary?: readonly string[]; glossary?: string; navigation?: string; config?: string | null } = {}): string {
  return designProject(t, { quota: quotaDesign(prose, localGlossary) }, {
    ...FILES,
    ...(glossary === undefined ? {} : { [GLOSSARY]: glossary }),
    ...(navigation === undefined ? {} : { [NAV]: navigation }),
    ...(config === null ? {} : { ".cage/config.json": config }),
  });
}

type Located = { code: string; message: string; file?: string; line?: number; column?: number; related?: { message: string; file?: string; line?: number; column?: number }[] };
const json = <T>(run: { stdout: string }) => JSON.parse(run.stdout) as T;
const diagnostics = (root: string, ...args: string[]) => json<{ diagnostics: Located[] }>(cli(root, "check", ...args, "--format", "json")).diagnostics;
const brief = ({ code, message, file, line, column }: Located) => ({ code, message, file, line, column });
/** The place of `needle` in a project file, `offset` UTF-16 units further. */
const place = (root: string, file: string, needle: string, offset = 0) => {
  const position = find(readFile(root, file), needle);
  return { file, line: position.line, column: position.column + offset };
};

/** @tests Cli */
describe("the shared glossary", () => {
  /** @covers glossary-format */
  test("parses entries, their definitions, aliases and distinctions with their places, and nothing inside code", () => {
    const text = [
      "# Glossary",
      "",
      "Names several modules share. [Intro](term:Workspace)",
      "",
      "## Workspace",
      "",
      "The unit a customer pays for; it holds projects and members.",
      "",
      "### Lifecycle",
      "",
      "Created by an owner, closed by an owner.",
      "",
      "- Aliases: Tenant, Organisation",
      "- Distinct from: Billing.Account — an account pays; a workspace is what is paid for",
      "",
      "## Billing.Account",
      "",
      "Who pays: see [the workspace](TERM:Tenant).",
      "",
      "- alias: Payer",
      "- Distinct from: Workspace (the payer, not the paid)",
      "- An ordinary item stays in the text.",
      "",
      "```md",
      "## Not.An.Entry",
      "- Aliases: Ghost",
      "[Code](term:Coded)",
      "```",
      "",
      "# Appendix",
      "",
      "- Aliases: Nobody",
      "",
    ].join("\n");
    const glossary = parseGlossary(`﻿${text}`);
    const at = (needle: string, offset = 0) => {
      const position = find(text, needle);
      return { file: GLOSSARY, line: position.line, column: position.column + offset };
    };
    assert.deepEqual(glossary.problems, []);
    assert.deepEqual(glossary.entries, [
      {
        id: "Workspace", namespace: null, name: "Workspace",
        definition: "The unit a customer pays for; it holds projects and members.\n\n### Lifecycle\n\nCreated by an owner, closed by an owner.",
        aliases: [{ name: "Tenant", location: at("Tenant, Organisation") }, { name: "Organisation", location: at("Organisation") }],
        distinctFrom: [{ target: "Billing.Account", reason: "an account pays; a workspace is what is paid for", location: at("Billing.Account —") }],
        location: at("## Workspace"),
      },
      {
        id: "Billing.Account", namespace: "Billing", name: "Account",
        definition: "Who pays: see [the workspace](TERM:Tenant).\n\n- An ordinary item stays in the text.\n\n```md\n## Not.An.Entry\n- Aliases: Ghost\n[Code](term:Coded)\n```",
        aliases: [{ name: "Payer", location: at("Payer") }],
        distinctFrom: [{ target: "Workspace", reason: "the payer, not the paid", location: at("Workspace (the payer") }],
        location: at("## Billing.Account"),
      },
    ]);
    assert.deepEqual(glossary.links, [
      { text: "Intro", target: "Workspace", location: at("[Intro]") },
      { text: "the workspace", target: "Tenant", location: at("[the workspace]") },
    ]);
  });

  /** @covers glossary-format */
  test("Billing.Account and Mail.Account are both allowed, and a name resolves only in its own namespace", (t) => {
    const text = [
      "## Billing.Account", "", "Who pays.", "", "- Aliases: Payer", "",
      "## Mail.Account", "", "A mailbox.", "", "- Aliases: Payer", "",
      "## Account", "", "Anyone with a login.", "", "- Aliases: Payer", "",
      "## Billing.Invoice", "", "What is paid.", "",
    ].join("\n");
    const glossary = parseGlossary(text);
    const ids = (reference: string) => resolveTerm(glossary, reference).map((entry) => entry.id);
    assert.deepEqual(ids("Billing.Account"), ["Billing.Account"]);
    assert.deepEqual(ids("Mail.Account"), ["Mail.Account"]);
    assert.deepEqual(ids("Billing.Payer"), ["Billing.Account"]);
    assert.deepEqual(ids("Payer"), ["Account"]);
    assert.deepEqual(ids("Account"), ["Account"]);
    // A bare name never reaches into a namespace, and a qualified one never falls back to the global namespace.
    assert.deepEqual(ids("Invoice"), []);
    assert.deepEqual(ids("Mail.Invoice"), []);
    const root = project(t, {
      prose: ["Quota is per [payer](term:Billing.Payer) and [mailbox](term:Mail.Account), not per [login](term:Payer)."],
      glossary: text,
    });
    assert.deepEqual(diagnostics(root), []);
    assert.deepEqual(diagnostics(root, "--phase", "design"), []);
  });

  /** @covers glossary-structure */
  test("two global Workspace entries are one E_GLOSSARY with both positions", (t) => {
    const text = ["# Shared names", "", "## Workspace", "", "What a customer pays for.", "", "## Workspace", "", "Where members work.", ""].join("\n");
    const root = project(t, { glossary: text });
    const found = diagnostics(root);
    const second = { file: GLOSSARY, line: 7, column: 1 };
    assert.equal(find(text, "Where members").line - 2, second.line);
    assert.deepEqual(found.map(brief), [{ code: "E_GLOSSARY", message: "duplicate term ID `Workspace`: defined at .cage/glossary.md:3:1 too", ...second }]);
    assert.deepEqual(found[0].related, [{ message: "entry Workspace", ...place(root, GLOSSARY, "## Workspace") }]);
    assert.equal(cli(root, "check").code, 1);
  });

  /** @covers glossary-structure */
  test("Tenant owned by two entries of one namespace is an alias collision, and an alias that is another entry's ID is one too", (t) => {
    const text = [
      "## Workspace", "", "What a customer pays for.", "", "- Aliases: Tenant, Organisation", "",
      "## Customer", "", "Who signs the contract.", "", "- Aliases: Client, Tenant", "",
      "## Member", "", "A person in a workspace.", "", "- Aliases: Customer", "",
      "## Billing.Tenant", "", "A tenant of the billing system.", "", "- Aliases: Organisation", "",
    ].join("\n");
    const root = project(t, { glossary: text });
    const found = diagnostics(root);
    assert.deepEqual(found.map(brief), [
      { code: "E_GLOSSARY", message: "alias `Tenant` of `Customer` is an alias of `Workspace` too, in the global namespace", ...place(root, GLOSSARY, "Client, Tenant", "Client, ".length) },
      { code: "E_GLOSSARY", message: "alias `Customer` of `Member` is the ID of `Customer`", ...place(root, GLOSSARY, "- Aliases: Customer", "- Aliases: ".length) },
    ]);
    assert.deepEqual(found.map(({ related }) => related), [
      [{ message: "alias Tenant of Workspace", ...place(root, GLOSSARY, "Tenant, Organisation") }],
      [{ message: "entry Customer", ...place(root, GLOSSARY, "## Customer") }],
    ]);
  });

  /** @covers glossary-structure */
  test("identical definitions under different names and different definitions of one name are no finding", (t) => {
    const definition = "The unit a customer pays for; it holds projects and members.";
    const root = project(t, {
      prose: ["Each [workspace](term:Workspace) and each [tenant](term:Tenant) has a quota."],
      localGlossary: ["- **Workspace**: where the members of one team send from, whoever pays for it."],
      glossary: ["## Workspace", "", definition, "", "## Tenant", "", definition, ""].join("\n"),
    });
    assert.deepEqual(diagnostics(root), []);
    const report = json<ContextReport>(cli(root, "context", "Quota", "--format", "json"));
    assert.deepEqual(report.diagnostics, []);
    assert.deepEqual(report.contracts[0].terms, [
      { term: "Workspace", definition: "where the members of one team send from, whoever pays for it.", location: place(root, QUOTA, "- **Workspace**"), scope: "module" },
      { term: "Tenant", definition, aliases: [], distinctFrom: [], scope: "shared", namespace: null, location: place(root, GLOSSARY, "## Tenant") },
      { term: "Workspace", definition, aliases: [], distinctFrom: [], scope: "shared", namespace: null, location: place(root, GLOSSARY, "## Workspace") },
    ]);
  });

  /** @covers glossary-structure */
  test("a heading that is no ID, an alias that is no name and a distinction that names nothing are E_GLOSSARY at their places", (t) => {
    const text = [
      "## Billing account", "", "Spaces are not allowed.", "",
      "## Workspace", "", "What a customer pays for.", "", "- Aliases: Billing.Tenant, , Team", "- Distinct from: Nowhere — no such entry", "- Distinct from: Workspace", "- Distinct from:", "",
    ].join("\n");
    const root = project(t, { glossary: text });
    assert.deepEqual(diagnostics(root).map(brief), [
      { code: "E_GLOSSARY", message: "`## Billing account`: not a term ID; write Name or Namespace.Name, letters, digits, _ and -", ...place(root, GLOSSARY, "## Billing account") },
      { code: "E_GLOSSARY", message: "`Workspace`: alias `Billing.Tenant` is not a name; an alias is a bare name in its entry's namespace", ...place(root, GLOSSARY, "Billing.Tenant") },
      { code: "E_GLOSSARY", message: "`Workspace`: an empty alias", ...place(root, GLOSSARY, ", , Team", 1) },
      { code: "E_GLOSSARY", message: "`Workspace`: `Distinct from: Nowhere` names no entry", ...place(root, GLOSSARY, "Nowhere") },
      { code: "E_GLOSSARY", message: "`Workspace`: `Distinct from: Workspace` names the entry itself", ...place(root, GLOSSARY, "- Distinct from: Workspace", "- Distinct from: ".length) },
      { code: "E_GLOSSARY", message: "`Workspace`: `Distinct from:` names no entry", file: GLOSSARY, line: text.split("\n").indexOf("- Distinct from:") + 1, column: "- Distinct from:".length + 1 },
    ]);
  });
});

/** @tests Cli */
describe("term links", () => {
  /** @covers term-links */
  test("an unknown term link is an error at its place in design prose, in the navigation document and in the glossary", (t) => {
    const root = project(t, {
      prose: ["Each [workspace](term:Workspace) has a quota; see [gone](term:Unknown).", "", "```text", "[in code](term:Coded)", "```"],
      glossary: ["## Workspace", "", "What a customer pays for, unlike an [account](Term:Unknown).", ""].join("\n"),
      navigation: ["# Platform", "", "## Sending", "", "- [Quota](cage:Quota) per [team](term:Unknown)", "- [empty](term:)", "- [dotted](term:A.B.C)", ""].join("\n"),
    });
    const expected = [
      { code: "E_TERM_LINK", message: "`term:Unknown`: no such term in .cage/glossary.md", ...place(root, GLOSSARY, "[account]") },
      { code: "E_TERM_LINK", message: "`term:Unknown`: no such term in .cage/glossary.md", ...place(root, NAV, "[team]") },
      { code: "E_TERM_LINK", message: "`term:` names no term", ...place(root, NAV, "[empty]") },
      { code: "E_TERM_LINK", message: "`term:A.B.C`: not a term ID (Name or Namespace.Name)", ...place(root, NAV, "[dotted]") },
      { code: "E_TERM_LINK", message: "`term:Unknown`: no such term in .cage/glossary.md", ...place(root, QUOTA, "[gone]") },
    ];
    for (const phase of [[], ["--phase", "design"]]) {
      const found = diagnostics(root, ...phase).map(brief);
      assert.deepEqual([...found].sort(order), [...expected].sort(order), phase.join(" "));
    }
    // The lint phase does not read the glossary.
    assert.ok(!cli(root, "check", "--phase", "lint").stdout.includes("E_TERM_LINK"));
  });

  /** @covers term-links */
  test("a link to an alias two entries own is ambiguous and names both", (t) => {
    const root = project(t, {
      glossary: ["## Workspace", "", "What a customer pays for.", "", "- Aliases: Tenant", "", "## Customer", "", "Who signs.", "", "- Aliases: Tenant", ""].join("\n"),
      navigation: ["# Platform", "", "Every [tenant](term:Tenant) has a [Quota](cage:Quota).", ""].join("\n"),
    });
    const found = diagnostics(root);
    assert.deepEqual(found.map(({ code }) => code).sort(), ["E_GLOSSARY", "E_TERM_LINK"]);
    const link = found.find(({ code }) => code === "E_TERM_LINK")!;
    assert.deepEqual(brief(link), { code: "E_TERM_LINK", message: "`term:Tenant`: 2 entries have this name", ...place(root, NAV, "[tenant]") });
    assert.deepEqual(link.related, [{ message: "entry Workspace", ...place(root, GLOSSARY, "## Workspace") }, { message: "entry Customer", ...place(root, GLOSSARY, "## Customer") }]);
  });
});

const order = (a: { file?: string; line?: number; column?: number }, b: { file?: string; line?: number; column?: number }) =>
  (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0);

/** The glossary of the context tests: a namespaced entry, a global one with an alias and a distinction, and one linked only elsewhere. */
const CONTEXT_GLOSSARY = [
  "# Glossary",
  "",
  "## Workspace",
  "",
  "The unit a customer pays for.",
  "It holds projects and members.",
  "",
  "- Aliases: Tenant",
  "- Distinct from: Billing.Account — an account pays; a workspace is what is paid for",
  "",
  "## Billing.Account",
  "",
  "Who pays.",
  "",
  "## Mail.Account",
  "",
  "A mailbox credential.",
  "",
].join("\n");

const CONTEXT_NAVIGATION = [
  "# Platform",
  "",
  "## Sending",
  "",
  "- [Quota](cage:Quota), charged to the [account](term:Billing.Account)",
  "",
  "## Mail",
  "",
  "Mail goes out through a [mailbox](term:Mail.Account).",
  "",
].join("\n");

/** @tests Cli */
describe("the shared glossary in context", () => {
  /** @covers glossary-context */
  test("context gives the linked shared terms with their aliases and recorded distinctions", (t) => {
    const root = project(t, {
      prose: ["Each [tenant](term:Tenant) has a quota; a [workspace](term:Workspace) is linked twice."],
      localGlossary: ["- **Send**: one message to one recipient."],
      glossary: CONTEXT_GLOSSARY,
      navigation: CONTEXT_NAVIGATION,
    });
    const before = snapshot(root);
    const run = cli(root, "context", "Quota", "--format", "json");
    assert.equal(run.code, 0, run.stdout);
    const report = json<ContextReport>(run);
    assert.deepEqual(report.diagnostics, []);
    assert.deepEqual(report.contracts[0].terms, [
      { term: "Send", definition: "one message to one recipient.", location: place(root, QUOTA, "- **Send**"), scope: "module" },
      { term: "Billing.Account", definition: "Who pays.", aliases: [], distinctFrom: [], scope: "shared", namespace: "Billing", location: place(root, GLOSSARY, "## Billing.Account") },
      {
        term: "Workspace", definition: "The unit a customer pays for.\nIt holds projects and members.", aliases: ["Tenant"],
        distinctFrom: [{ term: "Billing.Account", reason: "an account pays; a workspace is what is paid for" }],
        scope: "shared", namespace: null, location: place(root, GLOSSARY, "## Workspace"),
      },
    ]);
    const text = cli(root, "context", "Quota").stdout;
    const terms = text.slice(text.indexOf("### Terms\n"), text.indexOf("\n## Module"));
    assert.equal(terms, [
      "### Terms",
      "",
      `- Send: one message to one recipient. (${QUOTA}:${place(root, QUOTA, "- **Send**").line}:1)`,
      `- Billing.Account (shared, ${GLOSSARY}:11:1):`,
      "  > Who pays.",
      `- Workspace (shared, ${GLOSSARY}:3:1):`,
      "  > The unit a customer pays for.",
      "  > It holds projects and members.",
      "  - aliases: Tenant",
      "  - distinct from Billing.Account: an account pays; a workspace is what is paid for",
      "",
    ].join("\n"));
    assert.equal(find(CONTEXT_GLOSSARY, "## Billing.Account").line, 11);
    assert.equal(find(CONTEXT_GLOSSARY, "## Workspace").line, 3);
    assert.deepEqual(snapshot(root), before);
  });
});

/** @tests Cli */
describe("the shared glossary is not material", () => {
  /** @covers glossary-not-material */
  test("with a sound glossary every command prints what it prints without one, but context's shared terms, and without one a term link is no finding", (t) => {
    const options = { prose: ["Each [tenant](term:Tenant) has a quota."], navigation: CONTEXT_NAVIGATION, config: null };
    const without = project(t, options), withGlossary = project(t, { ...options, glossary: CONTEXT_GLOSSARY });
    const commands = [
      ["check"], ["check", "--format", "json"], ["check", "--phase", "design", "--format", "json"], ["check", "--phase", "lint", "--format", "json"],
      ["review", "--format", "json"], ["review", "Quota", "--format", "json"], ["review", "--all"], ["lock", "--format", "json"], ["codes"],
      ["graph", "--format", "json"], ["graph", "Quota"],
    ];
    for (const args of commands) assert.deepEqual(cli(withGlossary, ...args), cli(without, ...args), args.join(" "));
    const stop = JSON.stringify({ session_id: "glossary-test", transcript_path: "/nonexistent", cwd: "/", hook_event_name: "Stop", stop_hook_active: false });
    assert.deepEqual(cliWithStdin(withGlossary, stop, "gate"), cliWithStdin(without, stop, "gate"));
    const contextOf = (root: string) => json<ContextReport>(cli(root, "context", "Quota", "--format", "json"));
    const { contracts: [{ terms, ...quota }], ...rest } = contextOf(withGlossary);
    const { contracts: [{ terms: none, ...plain }], ...restWithout } = contextOf(without);
    assert.deepEqual([rest, quota], [restWithout, plain]);
    assert.equal(none, null);
    assert.deepEqual(terms!.map((term) => term.term), ["Billing.Account", "Workspace"]);
    // Without the glossary a `term:` link names nothing cage reads, an unknown one included.
    fs.writeFileSync(path.join(without, QUOTA), readFile(without, QUOTA).replace("term:Tenant", "term:Nowhere"));
    assert.ok(!cli(without, "check").stdout.includes("E_TERM_LINK"));
  });

  /** @covers glossary-not-material */
  test("a changed shared definition is in the context at once, and recorded reviews and fingerprints stay as they were", (t) => {
    const root = project(t, { prose: ["Each [tenant](term:Tenant) has a quota."], config: null });
    const fingerprint = () => json<{ contracts: { fingerprint: string }[] }>(cli(root, "review", "Quota", "--format", "json")).contracts[0].fingerprint;
    const before = fingerprint();
    assert.equal(cli(root, "review", "--accept").code, 0);
    const reviews = readFile(root, ".cage/review.json");
    const definition = (root: string) => (json<ContextReport>(cli(root, "context", "Quota", "--format", "json")).contracts[0].terms ?? []).map((term) => term.definition);
    for (const [glossary, expected, codes] of [
      [CONTEXT_GLOSSARY, ["The unit a customer pays for.\nIt holds projects and members."], []],
      [CONTEXT_GLOSSARY.replace("The unit a customer pays for.", "The unit a team pays for."), ["The unit a team pays for.\nIt holds projects and members."], []],
      [`${CONTEXT_GLOSSARY}\n## Workspace\n\nAgain.\n`, ["The unit a customer pays for.\nIt holds projects and members."], ["E_GLOSSARY"]],
    ] as const) {
      writeFile(root, GLOSSARY, glossary);
      assert.deepEqual(definition(root), expected);
      assert.equal(fingerprint(), before);
      assert.deepEqual(diagnostics(root).map(({ code }) => code), codes);
    }
    // The packet holds the design's link as prose; the glossary's text is no part of it.
    assert.ok(!cli(root, "review", "Quota").stdout.includes("It holds projects"));
    assert.equal(readFile(root, ".cage/review.json"), reviews);
  });

  /** @covers glossary-not-material */
  test("a glossary that is a link out of the project is not read, and a directory in its place is E_ENVIRONMENT", (t) => {
    const root = project(t, { prose: ["Each [tenant](term:Nowhere) has a quota."] });
    const outside = scratchDirectory(t, "outside");
    writeFile(outside, "glossary.md", CONTEXT_GLOSSARY);
    fs.mkdirSync(path.join(root, ".cage"), { recursive: true });
    fs.symlinkSync(path.join(outside, "glossary.md"), path.join(root, GLOSSARY));
    const warning = { code: "W_OUTSIDE_ROOT", message: `${GLOSSARY}: symbolic link out of the project`, file: GLOSSARY, line: undefined, column: undefined };
    assert.deepEqual(diagnostics(root).map(brief), [warning]);
    const context = json<ContextReport>(cli(root, "context", "Quota", "--format", "json"));
    assert.deepEqual(context.diagnostics.map(({ code }) => code), ["W_OUTSIDE_ROOT"]);
    assert.equal(context.contracts[0].terms, null);

    fs.rmSync(path.join(root, GLOSSARY));
    fs.mkdirSync(path.join(root, GLOSSARY));
    for (const args of [["check"], ["context", "Quota"]]) {
      const run = cli(root, ...args, "--format", "json");
      assert.equal(run.code, 2, args.join(" "));
      assert.deepEqual(json<{ diagnostics: Located[] }>(run).diagnostics.filter(({ code }) => code === "E_ENVIRONMENT").map(({ file }) => file), [GLOSSARY]);
    }
    // context stops there: no context is made, and nothing but the error is said.
    const report = json<ContextReport>(cli(root, "context", "Quota", "--format", "json"));
    assert.deepEqual({ ...report, diagnostics: report.diagnostics.map(({ code, file }) => ({ code, file })) }, {
      schemaVersion: 1, command: "context", ok: false, complete: false, query: { names: ["Quota"] }, navigation: null, modules: [], contracts: [],
      diagnostics: [{ code: "E_ENVIRONMENT", file: GLOSSARY }],
    });
    const text = cli(root, "context", "Quota");
    assert.equal(text.code, 2);
    assert.match(text.stdout, /^E_ENVIRONMENT: cannot read \.cage\/glossary\.md: [^\n]+\ncontext: Quota: not available\n$/);
  });
});

/** @tests Cli */
describe("the shared glossary, its edges", () => {
  /** @covers glossary-format */
  test("fields are read in any case, plain or bold, a distinction may be a link, an alias listed twice or as the entry's own name is taken once, and a CRLF definition gets LF", () => {
    const cafe = "Café";
    const text = [
      "## Workspace", "", "Line one.", "Line two.", "",
      "- ALIASES: Tenant, Tenant, Workspace",
      "- **Distinct from:** [Billing.Account](term:Billing.Account) — pays",
      "",
      "## Billing.Account", "", "Who pays.", "",
      "- **Aliases**: Payer",
      "- distinct FROM: Tenant (an alias)",
      "",
      `## ${cafe}`, "", "A place, its name with a combining mark.", "",
    ].join("\r\n");
    const glossary = parseGlossary(text);
    const at = (needle: string, offset = 0) => {
      const position = find(text, needle);
      return { file: GLOSSARY, line: position.line, column: position.column + offset };
    };
    assert.deepEqual(glossary.problems, []);
    assert.deepEqual(glossary.entries.map(({ id, definition, aliases, distinctFrom }) => ({ id, definition, aliases, distinctFrom })), [
      {
        id: "Workspace", definition: "Line one.\nLine two.",
        aliases: [{ name: "Tenant", location: at("Tenant, Tenant") }],
        distinctFrom: [{ target: "Billing.Account", reason: "pays", location: at("[Billing.Account]") }],
      },
      {
        id: "Billing.Account", definition: "Who pays.",
        aliases: [{ name: "Payer", location: at("Payer") }],
        distinctFrom: [{ target: "Tenant", reason: "an alias", location: at("Tenant (an alias)") }],
      },
      { id: cafe, definition: "A place, its name with a combining mark.", aliases: [], distinctFrom: [] },
    ]);
    // The distinction's link is its target, checked as one: not a second time as a link.
    assert.deepEqual(glossary.links, []);
    assert.deepEqual(validateGlossary(glossary), []);
    assert.deepEqual(resolveTerm(glossary, "Tenant").map((entry) => entry.id), ["Workspace"]);
  });

  /** @covers glossary-structure */
  test("a field out of place, a field item of more than one paragraph and a distinction of several entries are E_GLOSSARY at their places", (t) => {
    const text = [
      "## Workspace", "", "What a customer pays for.", "",
      "Aliases: Tenant", "",
      "- An ordinary item", "  - **Aliases:** Org",
      "- Aliases: Team", "", "  More text.", "",
      "- Distinct from: Customer, Member",
      "- Distinct from: Shared",
      "",
      "## Customer", "", "Who signs.", "", "- Aliases: Shared", "",
      "## Member", "", "A person.", "", "- Aliases: Shared", "",
    ].join("\n");
    const root = project(t, { glossary: text });
    assert.deepEqual(diagnostics(root).map(brief), [
      { code: "E_GLOSSARY", message: "`Workspace`: `Aliases:` is no field here: a field must be a top-level list item of the entry", ...place(root, GLOSSARY, "Aliases: Tenant") },
      { code: "E_GLOSSARY", message: "`Workspace`: `Aliases:` is no field here: a field must be a top-level list item of the entry", ...place(root, GLOSSARY, "**Aliases:** Org") },
      { code: "E_GLOSSARY", message: "`Workspace`: `Aliases:` holds one paragraph; write the rest on its line, or in the definition", ...place(root, GLOSSARY, "More text.") },
      { code: "E_GLOSSARY", message: "`Workspace`: `Distinct from:` names one entry per item; write one item for each", ...place(root, GLOSSARY, "Customer, Member") },
      { code: "E_GLOSSARY", message: "`Workspace`: `Distinct from: Shared` names 2 entries", ...place(root, GLOSSARY, "- Distinct from: Shared", "- Distinct from: ".length) },
      { code: "E_GLOSSARY", message: "alias `Shared` of `Member` is an alias of `Customer` too, in the global namespace", file: GLOSSARY, line: text.split("\n").lastIndexOf("- Aliases: Shared") + 1, column: "- Aliases: ".length + 1 },
    ]);
  });

  /** @covers glossary-structure */
  test("a third claim of a name relates every earlier one, names that differ only in case are E_GLOSSARY, and a link's case counts", (t) => {
    const text = [
      "## Workspace", "", "Paid for.", "", "- Aliases: Tenant", "",
      "## Customer", "", "Signs.", "", "- Aliases: Tenant", "",
      "## Member", "", "Works.", "", "- Aliases: Tenant", "",
      "## workspace", "", "Lower case.", "",
    ].join("\n");
    const lines = text.split("\n");
    const alias = (n: number) => ({ file: GLOSSARY, line: lines.map((line, i) => [line, i] as const).filter(([line]) => line === "- Aliases: Tenant")[n][1] + 1, column: "- Aliases: ".length + 1 });
    const root = project(t, { glossary: text, navigation: "# Platform\n\nSee the [workspace](term:WORKSPACE) of the [Quota](cage:Quota).\n" });
    const found = diagnostics(root);
    assert.deepEqual(found.map(brief), [
      { code: "E_TERM_LINK", message: "`term:WORKSPACE`: no such term in .cage/glossary.md", ...place(root, NAV, "[workspace]") },
      { code: "E_GLOSSARY", message: "alias `Tenant` of `Customer` is an alias of `Workspace` too, in the global namespace", ...alias(1) },
      { code: "E_GLOSSARY", message: "alias `Tenant` of `Member` is an alias of `Workspace` too, in the global namespace", ...alias(2) },
      { code: "E_GLOSSARY", message: "term ID `workspace` differs only in case from `Workspace`", ...place(root, GLOSSARY, "## workspace") },
    ]);
    assert.deepEqual(found[2].related, [{ message: "alias Tenant of Workspace", ...alias(0) }, { message: "alias Tenant of Customer", ...alias(1) }]);
    assert.deepEqual(found[3].related, [{ message: "entry Workspace", ...place(root, GLOSSARY, "## Workspace") }]);
  });

  /** @covers glossary-structure */
  test("a heading made by a line of dashes and front matter are E_GLOSSARY that say why", () => {
    const frontMatter = parseGlossary("---\ntitle: Glossary\n---\n\n## Workspace\n\nPaid for.\n");
    assert.deepEqual(frontMatter.problems.map(({ message, line, column }) => ({ message, line, column })), [
      { message: "`## title: Glossary`: not a term ID; write Name or Namespace.Name, letters, digits, _ and -; front matter is not supported: a `---` line under text makes the text a heading", line: 2, column: 1 },
    ]);
    assert.deepEqual(frontMatter.entries.map(({ id }) => id), ["Workspace"]);
    const setext = parseGlossary("## Workspace\n\nWhat is paid for\n---\n");
    assert.deepEqual(setext.problems.map(({ message, line, column }) => ({ message, line, column })), [
      { message: "`## What is paid for`: not a term ID; write Name or Namespace.Name, letters, digits, _ and -; a line of `---` under text makes the text a heading: leave a blank line before it", line: 3, column: 1 },
    ]);
  });

  /** @covers term-links */
  test("a percent-encoded non-ASCII link resolves in design prose and in the navigation document", (t) => {
    const root = project(t, {
      prose: ["Every [port](term:Порт) has a quota."],
      glossary: "## Порт\n\nWhere a message leaves.\n",
      navigation: "# Platform\n\n## Sending\n\n- [Quota](cage:Quota) per [port](term:%D0%9F%D0%BE%D1%80%D1%82)\n",
    });
    assert.deepEqual(diagnostics(root), []);
    const report = json<ContextReport>(cli(root, "context", "Quota", "--format", "json"));
    assert.deepEqual(report.diagnostics, []);
    assert.deepEqual(report.contracts[0].terms!.map(({ term }) => term), ["Порт"]);
  });

  /** @covers term-links */
  test("term links are checked in the prose of every module's design", (t) => {
    const root = copyFixture(t, "vertical");
    writeFile(root, GLOSSARY, "## Workspace\n\nPaid for.\n");
    for (const file of [VERTICAL_QUOTA, MAIL]) editFile(root, file, (text) => text.replace(/\n\n/, "\n\nSee [gone](term:Gone).\n\n"));
    const found = diagnostics(root).filter(({ code }) => code === "E_TERM_LINK").map(brief).sort(order);
    assert.deepEqual(found, [
      { code: "E_TERM_LINK", message: "`term:Gone`: no such term in .cage/glossary.md", ...place(root, MAIL, "[gone]") },
      { code: "E_TERM_LINK", message: "`term:Gone`: no such term in .cage/glossary.md", ...place(root, VERTICAL_QUOTA, "[gone]") },
    ].sort(order));
  });

  /** @covers term-links */
  test("an autolink to a term in a design is MDX, not a link: E_MDX_SYNTAX", (t) => {
    const root = project(t, { prose: ["Every <term:Workspace> has a quota."], glossary: "## Workspace\n\nPaid for.\n" });
    assert.deepEqual(diagnostics(root, "--phase", "design").map(({ code, file }) => ({ code, file })), [{ code: "E_MDX_SYNTAX", file: QUOTA }]);
  });

  /** @covers glossary-context */
  test("context takes the overview's term links, leaves out an ambiguous one, gives a distinction by alias as the entry's ID, and carries the glossary's errors in JSON and text", (t) => {
    const glossary = [
      "## Workspace", "", "The unit.", "", "- Aliases: Tenant, Workspace", "",
      "## Billing.Account", "", "- Distinct from: Tenant — an alias of Workspace", "",
      "## Customer", "", "Signs.", "", "- Aliases: Shared", "",
      "## Member", "", "Works.", "", "- Aliases: Shared", "",
    ].join("\n");
    const root = project(t, {
      prose: ["Each [tenant](term:Tenant) has a quota."],
      glossary,
      navigation: "# Platform\n\nThe [account](term:Billing.Account) pays.\n\n## Sending\n\n- [Quota](cage:Quota) for every [shared one](term:Shared)\n",
    });
    const report = json<ContextReport>(cli(root, "context", "Quota", "--format", "json"));
    assert.deepEqual(report.diagnostics.map(({ code, message }) => ({ code, message })), [
      { code: "E_GLOSSARY", message: "alias `Shared` of `Member` is an alias of `Customer` too, in the global namespace" },
      { code: "E_TERM_LINK", message: "`term:Shared`: 2 entries have this name" },
    ]);
    assert.deepEqual(report.contracts[0].terms, [
      { term: "Billing.Account", definition: "", aliases: [], distinctFrom: [{ term: "Workspace", reason: "an alias of Workspace" }], scope: "shared", namespace: "Billing", location: place(root, GLOSSARY, "## Billing.Account") },
      { term: "Workspace", definition: "The unit.", aliases: ["Tenant"], distinctFrom: [], scope: "shared", namespace: null, location: place(root, GLOSSARY, "## Workspace") },
    ]);
    const text = cli(root, "context", "Quota").stdout;
    const shared = place(root, NAV, "[shared one]");
    const memberAlias = glossary.split("\n").lastIndexOf("- Aliases: Shared") + 1;
    assert.ok(text.startsWith(["# Context: Quota", "",
      `E_GLOSSARY: alias \`Shared\` of \`Member\` is an alias of \`Customer\` too, in the global namespace (${GLOSSARY}:${memberAlias}:12)`,
      `  alias Shared of Customer (${GLOSSARY}:${glossary.split("\n").indexOf("- Aliases: Shared") + 1}:12)`,
      `E_TERM_LINK: \`term:Shared\`: 2 entries have this name (${NAV}:${shared.line}:${shared.column})`,
      `  entry Customer (${GLOSSARY}:${place(root, GLOSSARY, "## Customer").line}:1)`,
      `  entry Member (${GLOSSARY}:${place(root, GLOSSARY, "## Member").line}:1)`,
      "",
    ].join("\n")), text);
    assert.ok(text.includes([
      "### Terms", "",
      `- Billing.Account (shared, ${GLOSSARY}:${place(root, GLOSSARY, "## Billing.Account").line}:1)`,
      "  - distinct from Workspace: an alias of Workspace",
      `- Workspace (shared, ${GLOSSARY}:1:1):`,
      "  > The unit.",
      "  - aliases: Tenant",
      "",
    ].join("\n")), text);
  });
});

/** @tests Cli */
describe("the shared glossary, after its review", () => {
  /** @covers glossary-structure */
  test("an alias listed before the entry whose ID it is is one E_GLOSSARY at the later heading", (t) => {
    const text = ["## Member", "", "A person.", "", "- Aliases: Customer", "", "## Customer", "", "Who signs.", ""].join("\n");
    const root = project(t, { glossary: text });
    const found = diagnostics(root);
    assert.deepEqual(found.map(brief), [{ code: "E_GLOSSARY", message: "term ID `Customer` is an alias of `Member` in the global namespace", ...place(root, GLOSSARY, "## Customer") }]);
    assert.deepEqual(found[0].related, [{ message: "alias Customer of Member", ...place(root, GLOSSARY, "- Aliases: Customer", "- Aliases: ".length) }]);
  });

  /** @covers glossary-structure term-links */
  test("with a design error the glossary and its links are not checked, and once the design is sound they are", (t) => {
    const root = copyFixture(t, "quota-gherkin");
    const design = "src/quota.cage.mdx";
    editFile(root, design, (text) => text.replace(" * @description Keeps the remaining sends of each account.\n", " * @description Keeps the remaining sends of each account.\n * @uses Nope\n").replace("# Quota\n", "# Quota\n\nEach [account](term:Unknown) has a quota.\n"));
    writeFile(root, GLOSSARY, "## Workspace\n\nPaid for.\n\n## Workspace\n\nAgain.\n");
    const codes = () => diagnostics(root).map(({ code }) => code).filter((code) => ["E_REFERENCE_UNKNOWN", "E_GLOSSARY", "E_TERM_LINK"].includes(code));
    assert.deepEqual(codes(), ["E_REFERENCE_UNKNOWN"]);
    editFile(root, design, (text) => text.replace(" * @uses Nope\n", ""));
    assert.deepEqual(codes().sort(), ["E_GLOSSARY", "E_TERM_LINK"]);
  });

  /** @covers term-links */
  test("an autolink in the glossary and in the navigation document is a term link", (t) => {
    const root = project(t, {
      glossary: "## Workspace\n\nPaid for, unlike <term:Gone>.\n",
      navigation: "# Platform\n\nThe [Quota](cage:Quota) of every <term:Missing>.\n",
    });
    assert.deepEqual(diagnostics(root).map(brief).sort(order), [
      { code: "E_TERM_LINK", message: "`term:Gone`: no such term in .cage/glossary.md", ...place(root, GLOSSARY, "<term:Gone>") },
      { code: "E_TERM_LINK", message: "`term:Missing`: no such term in .cage/glossary.md", ...place(root, NAV, "<term:Missing>") },
    ].sort(order));
  });
});
