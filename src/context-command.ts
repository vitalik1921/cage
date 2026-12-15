import path from "node:path";
import { CONTEXT_FILE, glossaryOf, readNavigation, validateLinks, type ContextLink, type ContextSection, type ContextTerm, type NavigationDocument, type SharedTerm } from "./context.ts";
import { designTermLinks, glossaryDiagnostics, readGlossary, resolveTerm, type Glossary, type GlossaryEntry } from "./glossary.ts";
import type { Contract, SourceLocation, TestStatus } from "./design-model.ts";
import { compareText, isError, type Diagnostic } from "./diagnostic.ts";
import { lstatKind, pathExists } from "./file-view.ts";
import { DESIGN_SUFFIX } from "./discovery.ts";
import type { DesignDocument } from "./design-phase.ts";
import { rulePacket } from "./gherkin-review.ts";
import { designGraph, type GraphEdge, type GraphNode } from "./graph-command.ts";
import { checkImplementationPhase, testsLinkedTo, type ImplementationPhaseOptions } from "./implementation-phase.ts";
import { proseOf } from "./review-material.ts";
import { moduleHeader } from "./extraction.ts";
import { formatDiagnostic } from "./report.ts";

/** What `cage context` is asked about: contracts or families by name, or the project files whose contracts are meant. */
export type ContextQuery = { names: readonly string[] } | { files: readonly string[] };

/** A test declaration linked to an invariant or an example: its file, place, title and what its text shows. */
export interface ContextTest {
  file: string;
  line: number;
  column: number;
  title: string;
  status: TestStatus;
}

/** A graph edge with the labels of its ends, for a reader that does not hold the graph's nodes. */
export interface ContextEdge extends GraphEdge {
  fromLabel: string;
  toLabel: string;
}

/**
 * One selected contract or family: its declaration and description, the navigation sections that link it, its rules
 * with their examples and linked tests, its direct dependencies and consumers (graph edges of depth one, from the
 * contract and from its module), its implementations and test files. The prose of its module is in `modules`, once per
 * module. `selectedBy`: for `--files`, the given files that implement or test it. `terms`: the terms of its module's
 * `## Glossary`, in document order, each with `scope: "module"`, then the entries of `.cage/glossary.md` that a `term:`
 * link names alone in its module's prose, the overview or a section that links it, sorted by ID, `scope: "shared"`;
 * null when there are none. `invariants`, `dependencies` and `consumers` are null when the designs have errors:
 * a Gherkin rule is bound and a dependency resolved only once they are sound, so what there is would be a part.
 */
export interface ContextContract {
  name: string;
  kind: "contract" | "family";
  module: string;
  description: string | null;
  location: SourceLocation;
  selectedBy?: { file: string; as: "implementation" | "test" }[];
  declaration: string;
  sections: { title: string; location: SourceLocation }[];
  invariants: null | {
    id: string;
    text: string;
    member: string | null;
    location: SourceLocation;
    inheritedFrom?: { contract: string; module: string };
    examples?: { title: string; location: SourceLocation; tests: ContextTest[] }[];
    tests: ContextTest[] | null;
  }[];
  dependencies: ContextEdge[] | null;
  consumers: ContextEdge[] | null;
  implementations: { name: string; kind: "class" | "function" | "const"; location: SourceLocation }[] | null;
  testFiles: string[] | null;
  terms: ContextTerm[] | null;
}

/**
 * The report of `cage context`. `ok`: the context could be made — every name or file is known and the designs were
 * indexed. `navigation`: null without `.cage/context.md`; with it, the overview and the sections that link a selected
 * contract, in document order, each once and with all its links. `modules`: the prose of the selected contracts'
 * modules, `ts design` blocks replaced by markers, sorted by module. `contracts`: sorted by name, each once.
 * `complete`: false when the designs have errors; they are then in `diagnostics`, and rules, dependencies, consumers,
 * implementations and tests are null ("not checked"). `diagnostics`: what kept the context from being made, the design
 * errors of an incomplete context, and the navigation document's problems. Writes nothing.
 */
export interface ContextReport {
  schemaVersion: 1;
  command: "context";
  ok: boolean;
  complete: boolean;
  query: { names: string[] } | { files: string[] };
  navigation: { file: string; overview: NavigationDocument["overview"]; sections: ContextSection[] } | null;
  modules: { module: string; designs: { file: string; prose: string }[] }[];
  contracts: ContextContract[];
  diagnostics: Diagnostic[];
}

/**
 * What to read before changing a contract, read-only: the implementation phase of the check (designs, implementations,
 * test links), nothing of reviews, locks or lint. An unknown name or file refuses the whole query.
 */
export function runContext(options: ImplementationPhaseOptions, query: ContextQuery): ContextReport {
  const root = path.resolve(options.root);
  const report: ContextReport = {
    schemaVersion: 1, command: "context", ok: false, complete: false,
    query: "names" in query ? { names: [...query.names] } : { files: [...query.files] },
    navigation: null, modules: [], contracts: [], diagnostics: [],
  };
  if ((options.problems?.length ?? 0) > 0) {
    report.diagnostics.push(...options.problems!);
    return report;
  }
  const result = checkImplementationPhase(options);
  const { index, linking, modules } = result;
  // Only what keeps the context from being made: an unusable environment, or designs that could not be indexed.
  const blocking = index === null ? result.diagnostics.filter(isError) : result.diagnostics.filter((diagnostic) => diagnostic.code === "E_ENVIRONMENT" || diagnostic.code === "E_CONFIG");
  report.diagnostics.push(...blocking);
  if (index === null || blocking.length > 0) return report;

  // The selection: each contract once, with the files that brought it in.
  const selected = new Map<string, Contract>();
  const selectedBy = new Map<string, { file: string; as: "implementation" | "test" }[]>();
  const unknown = (message: string) => report.diagnostics.push({ code: "E_REFERENCE_UNKNOWN", severity: "error", message });
  if ("names" in query) {
    for (const name of query.names) {
      const contract = index.contracts.find((candidate) => candidate.name === name);
      if (contract) selected.set(name, contract);
      else unknown(`context: no contract or family named ${name}`);
    }
  } else if (linking === null) {
    // Without sound designs the implementations and tests were not read: which contract a file serves is not known.
    report.diagnostics.push(...result.diagnostics.filter(isError));
    return report;
  } else {
    for (const file of query.files) {
      const by = [
        ...linking.implementations.filter((implementation) => implementation.location.file === file).map((implementation) => ({ contract: implementation.contract, as: "implementation" as const })),
        ...linking.tests.filter((test) => test.location.file === file).map((test) => ({ contract: test.contract, as: "test" as const })),
      ];
      if (by.length === 0) {
        const absolute = path.join(root, file);
        const declared = index.contracts.filter((contract) => contract.location.file === file).map((contract) => contract.name).sort(compareText);
        unknown(!pathExists(absolute) ? `context: no file ${file}`
          : lstatKind(absolute).isDirectory() ? `context: ${file} is a directory; name files`
          : file.endsWith(DESIGN_SUFFIX) ? `context: ${file} is a design document; name its contracts${declared.length > 0 ? `: ${declared.join(", ")}` : ""}`
          : `context: ${file} implements no contract and tests none`);
        continue;
      }
      for (const { contract: name, as } of by) {
        const contract = index.contracts.find((candidate) => candidate.name === name);
        if (!contract) continue;
        selected.set(name, contract);
        const list = selectedBy.get(name) ?? [];
        if (!list.some((entry) => entry.file === file && entry.as === as)) list.push({ file, as });
        selectedBy.set(name, list);
      }
    }
  }
  if (report.diagnostics.some(isError)) return report;

  // An incomplete context says why: the design errors, which `cage check` lists too.
  const sound = result.designSound;
  if (!sound) report.diagnostics.push(...result.diagnostics.filter(isError));
  const { navigation, diagnostics: unreadable } = readNavigation(root);
  report.diagnostics.push(...unreadable);
  if (unreadable.some(isError)) return report;
  if (navigation && sound) report.diagnostics.push(...validateLinks(navigation, index));
  const { glossary, diagnostics: glossaryUnreadable } = readGlossary(root);
  report.diagnostics.push(...glossaryUnreadable);
  if (glossaryUnreadable.some(isError)) return report;
  if (glossary && sound) report.diagnostics.push(...glossaryDiagnostics(glossary, navigation, modules.flatMap((module) => module.documents)));

  const names = new Set(selected.keys());
  const linksTo = (links: readonly ContextLink[], name: string) => links.some((link) => link.target === name);
  if (navigation) {
    report.navigation = { file: CONTEXT_FILE, overview: navigation.overview, sections: navigation.sections.filter((section) => [...names].some((name) => linksTo(section.links, name))) };
  }

  const graph = designGraph(index, modules.map((module) => module.moduleId));
  const label = labeller(graph.nodes);
  const withLabels = (edge: GraphEdge): ContextEdge => ({ ...edge, fromLabel: label(edge.from), toLabel: label(edge.to) });
  const documents = modules.flatMap((module) => module.documents);
  const testRef = ({ location, title, status }: { location: SourceLocation; title: string; status: TestStatus }): ContextTest => ({ file: location.file, line: location.line, column: location.column, title, status });

  for (const contract of [...selected.values()].sort((a, b) => compareText(a.name, b.name))) {
    const ids = [`contract:${contract.name}`, `module:${contract.module}`];
    const declarations = linking ? linking.tests.filter((test) => test.contract === contract.name) : null;
    report.contracts.push({
      name: contract.name,
      kind: contract.family ? "family" : "contract",
      module: contract.module,
      description: contract.description,
      location: contract.location,
      ...(selectedBy.has(contract.name) ? { selectedBy: [...selectedBy.get(contract.name)!].sort((a, b) => compareText(a.file, b.file) || compareText(a.as, b.as)) } : {}),
      // The first declaration of a module carries the virtual module's header line in its leading trivia; it is no text of the design.
      declaration: contract.source.startsWith(HEADER) ? contract.source.slice(contract.source.indexOf("\n") + 1).trimStart() : contract.source,
      sections: navigation ? navigation.sections.filter((section) => linksTo(section.links, contract.name)).map(({ title, location }) => ({ title, location })) : [],
      invariants: !sound ? null : index.invariants.filter((invariant) => invariant.contract === contract.name).map((invariant) => {
        const { id, text, member, location, inheritedFrom } = invariant;
        const design = invariant.gherkin ? documents.find((document) => document.file === location.file)?.gherkin : undefined;
        const examples = design && declarations ? rulePacket(invariant, declarations, design).examples.map((example) => ({ title: example.title, location: example.location, tests: example.tests.map(({ file, line, column, title, status }) => ({ file, line, column, title, status })) })) : undefined;
        return {
          id, text, member, location,
          ...(inheritedFrom ? { inheritedFrom } : {}),
          ...(examples ? { examples } : {}),
          tests: declarations ? testsLinkedTo(declarations, contract.name, id).map(testRef) : null,
        };
      }),
      dependencies: sound ? graph.edges.filter((edge) => ids.includes(edge.from)).map(withLabels) : null,
      consumers: sound ? graph.edges.filter((edge) => ids.includes(edge.to)).map(withLabels) : null,
      implementations: linking ? linking.implementations.filter((implementation) => implementation.contract === contract.name).map(({ name, kind, location }) => ({ name, kind, location })) : null,
      testFiles: declarations ? [...new Set(declarations.map((test) => test.location.file))].sort(compareText) : null,
      terms: (() => {
        const own = modules.find((module) => module.moduleId === contract.module)!.documents;
        const terms: ContextTerm[] = own.flatMap((document) => glossaryOf(document.file, document.source));
        if (glossary) {
          // The shared entries the text this context prints links: the module's prose, the overview and the sections that link the contract.
          const linked = [...own.flatMap((document) => designTermLinks(document)), ...(navigation ? navigationTermLinks(navigation, contract.name) : [])];
          terms.push(...sharedTerms(glossary, linked));
        }
        return terms.length > 0 ? terms : null;
      })(),
    });
  }
  const moduleIds = [...new Set(report.contracts.map((contract) => contract.module))].sort(compareText);
  report.modules = moduleIds.map((id) => ({
    module: id,
    designs: modules.find((module) => module.moduleId === id)!.documents.map((document) => ({ file: document.file, prose: contextProse(document) })),
  }));
  report.ok = true;
  report.complete = sound;
  return report;
}

const before = (a: SourceLocation, b: SourceLocation) => a.line < b.line || (a.line === b.line && a.column < b.column);

/** The navigation document's `term:` links in the overview and in the sections that link the contract. */
function navigationTermLinks(navigation: NavigationDocument, name: string): ContextLink[] {
  const { sections } = navigation;
  return navigation.termLinks.filter((link) => {
    // The section a link is in: the last one that starts before it; before every section is the overview.
    let index = -1;
    for (const [i, section] of sections.entries()) if (!before(link.location, section.location)) index = i;
    return index === -1 || sections[index].links.some((other) => other.target === name);
  });
}

/** The entries the links name, each named by a link that names it alone, once, sorted by ID. */
function sharedTerms(glossary: Glossary, links: readonly ContextLink[]): SharedTerm[] {
  const entries = new Set<GlossaryEntry>();
  for (const link of links) {
    const targets = resolveTerm(glossary, link.target);
    if (targets.length === 1) entries.add(targets[0]);
  }
  return [...entries].sort((a, b) => compareText(a.id, b.id)).map((entry) => ({
    term: entry.id,
    definition: entry.definition,
    aliases: entry.aliases.map((alias) => alias.name),
    distinctFrom: entry.distinctFrom.map((distinction) => {
      const targets = resolveTerm(glossary, distinction.target);
      return { term: targets.length === 1 ? targets[0].id : distinction.target, reason: distinction.reason };
    }),
    scope: "shared",
    namespace: entry.namespace,
    location: entry.location,
  }));
}

/**
 * A module document's prose for a reader: as a review's `design` part has it (`ts design` blocks replaced by markers),
 * and the `gherkin design` block replaced too, by its Feature's name and description: its rules are the contracts', and
 * a selected contract's are under its Rules. Not review material: the fingerprint keeps `proseOf` as it is.
 */
function contextProse(document: DesignDocument): string {
  const prose = proseOf(document.source, document.blocks);
  const gherkin = document.gherkin;
  if (!gherkin) return prose;
  const block = gherkin.source.replace(/\r\n?/g, "\n");
  const description = gherkin.feature.description.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const marker = [`[gherkin design block: Feature: ${gherkin.feature.name.trim()}`, ...description, "rules of the selected contracts are under their Rules]"].join("\n");
  return prose.includes(block) ? prose.replace(block, () => marker) : prose;
}

/** The start of the line `moduleHeader` writes at the top of a virtual design module. */
const HEADER = moduleHeader([]).replace(/ \n$/, "");

/** The label `graph` prints for a node: `contract Quota`, `family Base`, `data AccountId`, `module "src/quota"`. */
function labeller(nodes: readonly GraphNode[]): (id: string) => string {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return (id) => {
    const node = byId.get(id);
    return !node ? id : node.kind === "module" ? `module ${JSON.stringify(node.name)}` : `${node.kind} ${node.name}`;
  };
}

const at = (location: SourceLocation) => `${location.file}:${location.line}:${location.column}`;

/** A fence longer than any run of backticks in the text, so that the text cannot close it. */
function fenced(text: string, language: string): string[] {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  return [`${fence}${language}`, text.replace(/\n+$/, ""), fence];
}

/** The text form: Markdown, every item with its source; the same facts as JSON. */
export function formatContext(report: ContextReport): string {
  const query = "names" in report.query ? report.query.names.join(" ") : `--files ${report.query.files.join(" ")}`;
  const lines: string[] = [...report.diagnostics.map(formatDiagnostic)];
  if (!report.ok) {
    lines.push(`context: ${query}: not available`, "");
    return lines.join("\n");
  }
  lines.unshift(`# Context: ${query}`, "");
  if (!report.complete) lines.push("The designs have errors: rules, dependencies, consumers, implementations and tests are not checked; `cage check` lists the errors.");
  if (report.diagnostics.length > 0 || !report.complete) lines.push("");
  const linkList = (links: readonly ContextLink[]) => links.map((link) => `cage:${link.target} (${at(link.location)})`).join(", ");
  if (report.navigation) {
    const { overview, sections } = report.navigation;
    lines.push(`## Navigation (${report.navigation.file})`, "");
    if (overview) {
      lines.push(`### ${overview.title ?? "(before the first heading)"}${overview.location ? ` (${at(overview.location)})` : ""}`, "");
      if (overview.text !== "") lines.push(overview.text, "");
    }
    for (const section of sections) {
      lines.push(`### ${[...section.path, section.title].join(" › ")} (${at(section.location)})`, "");
      if (section.text !== "") lines.push(section.text, "");
      lines.push(`Links: ${linkList(section.links)}`, "");
    }
  } else lines.push(`## Navigation: no ${CONTEXT_FILE}`, "");
  for (const contract of report.contracts) {
    lines.push(`## ${contract.kind} ${contract.name} (${at(contract.location)})`, "");
    if (contract.description !== null) lines.push(contract.description, "");
    if (contract.selectedBy) lines.push(`Selected by: ${contract.selectedBy.map((entry) => `${entry.file} (${entry.as})`).join(", ")}`, "");
    lines.push(`Sections: ${contract.sections.length > 0 ? contract.sections.map((section) => `${section.title} (${at(section.location)})`).join(", ") : "none"}`, "");
    lines.push(...fenced(contract.declaration, "ts"), "");
    lines.push("### Rules", "");
    if (contract.invariants === null) lines.push("not checked", "");
    else if (contract.invariants.length === 0) lines.push("none", "");
    for (const invariant of contract.invariants ?? []) {
      lines.push(`- ${invariant.id}${invariant.member ? ` (${invariant.member})` : ""}: ${invariant.text} (${at(invariant.location)})${invariant.inheritedFrom ? `, from ${invariant.inheritedFrom.contract}` : ""}`);
      for (const example of invariant.examples ?? []) {
        lines.push(`  - example "${example.title}" (${at(example.location)})`);
        for (const test of example.tests) lines.push(`    - test "${test.title}" (${test.file}:${test.line}:${test.column})${test.status === "active" ? "" : ` ${test.status}`}`);
      }
      // A test shown under its Example is not shown again.
      const underExamples = new Set((invariant.examples ?? []).flatMap((example) => example.tests.map((test) => `${test.file}:${test.line}:${test.column}`)));
      const rest = invariant.tests?.filter((test) => !underExamples.has(`${test.file}:${test.line}:${test.column}`)) ?? null;
      if (rest === null) lines.push("  - tests: not checked");
      else if (invariant.tests!.length === 0) lines.push("  - tests: none");
      else for (const test of rest) lines.push(`  - test "${test.title}" (${test.file}:${test.line}:${test.column})${test.status === "active" ? "" : ` ${test.status}`}`);
    }
    if ((contract.invariants?.length ?? 0) > 0) lines.push("");
    const edges = (title: string, list: readonly ContextEdge[] | null) => {
      lines.push(`### ${title}`, "", ...(list === null ? ["not checked"] : list.length > 0 ? list.map((edge) => `- ${edge.fromLabel} --${edge.kind}--> ${edge.toLabel} (${at(edge.location)})`) : ["none"]), "");
    };
    edges("Dependencies", contract.dependencies);
    edges("Consumers", contract.consumers);
    lines.push("### Implementations", "", ...(contract.implementations === null ? ["not checked"] : contract.implementations.length > 0 ? contract.implementations.map((implementation) => `- ${implementation.kind} ${implementation.name} (${at(implementation.location)})`) : ["none"]), "");
    lines.push("### Test files", "", ...(contract.testFiles === null ? ["not checked"] : contract.testFiles.length > 0 ? contract.testFiles.map((file) => `- ${file}`) : ["none"]), "");
    lines.push("### Terms", "", ...(contract.terms === null ? ["no glossary"] : contract.terms.flatMap((term) => term.scope === "module" ? [`- ${term.term}: ${term.definition} (${at(term.location)})`] : [
      `- ${term.term} (shared, ${at(term.location)})${term.definition === "" ? "" : ":"}`,
      // The definition as a quote, so that its own list items are never read as the entry's fields below it.
      ...(term.definition === "" ? [] : term.definition.split("\n").map((line) => line === "" ? "  >" : `  > ${line}`)),
      ...(term.aliases.length > 0 ? [`  - aliases: ${term.aliases.join(", ")}`] : []),
      ...term.distinctFrom.map((distinction) => `  - distinct from ${distinction.term}${distinction.reason === "" ? "" : `: ${distinction.reason}`}`),
    ])), "");
  }
  for (const module of report.modules) {
    lines.push(`## Module ${module.module}`, "");
    for (const design of module.designs) lines.push(`### ${design.file}`, "", ...fenced(design.prose, "mdx"), "");
  }
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

