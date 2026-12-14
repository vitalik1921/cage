import path from "node:path";
import type ts from "typescript";
import { configFrom, DEFAULT_CONFIG_FILE, type Config } from "./config.ts";
import { indexDesigns } from "./design-index.ts";
import { designAncestors } from "./contract-inheritance.ts";
import { DESIGN_SUFFIX, discoverInFiles, inScope, isDesignInScope, mayEnter } from "./discovery.ts";
import { blockAt, buildGeneratedModule, toSourceOffset } from "./extraction.ts";
import { lineStarts, positionAt, stripBom } from "./location.ts";
import type { GherkinExample } from "./gherkin.ts";
import { parseDesignMdx } from "./mdx.ts";
import { BINDING_TAGS } from "./metadata.ts";
import { gitBlobId, type ProjectSource, type SourceRead } from "./project-source.ts";
import { readTestDeclarations, type TestAdapter } from "./test-declarations.ts";
import type { TestStatus } from "./design-model.ts";
import type { TypeScript } from "./typescript.ts";

/**
 * What a state of a project promises and which tests are tied to it, read at the level of syntax only: its
 * design documents and test files as discovered with the configuration that state holds. Every entry is a
 * function of the file's path and bytes (and, for a test file, of the test adapter): an entry whose file has the
 * same `key` on another side is that side's entry, whatever source it came from. Serializable and
 * deterministic: entries are sorted by path, text has `\n` line endings.
 */
export interface GuaranteeIndex {
  version: 1;
  /** The configuration it was discovered with; `file` is null when the state has none and the defaults apply. */
  config: { file: string | null; designs: string[]; tests: string[]; exclude: string[]; testAdapter: TestAdapter };
  documents: IndexedDocument[];
  testFiles: IndexedTestFile[];
  /** Paths discovery would take but whose names no project path can spell (a backslash, a line break): not read. */
  unusable: string[];
  /** Submodules (a checked-out one in the working tree) where designs or tests could be: what they hold is not read. */
  submodules: string[];
}

/** A design document. `problems` says why some or all of it could not be read: then what is listed is what could. */
export interface IndexedDocument {
  file: string;
  /** The module: the document's directory. */
  module: string;
  /** Git blob id (SHA-1) of the file's bytes as the state holds them; null when they could not be read. */
  key: string | null;
  problems: string[];
  contracts: IndexedContract[];
  /** `@data` declarations: a contract's `extends` reaches its ancestors through them as well. */
  data: { name: string; bases: string[][] }[];
  /**
   * The document's named and namespace imports (`imported` is "*" for `* as local`). The names a module's documents
   * import are seen by all of them: `check` compiles a module's documents as one.
   */
  imports: { local: string; imported: string; specifier: string }[];
  /** Gherkin rules with a carrier tag; assumptions are not promises and are left out. */
  rules: IndexedRule[];
  /**
   * For an entry with `problems`: the words (identifiers) its bytes hold, sorted, so that a reader can tell which
   * names it could declare or name; null when its bytes could not be read. Empty for an entry without problems.
   */
  words: string[] | null;
}

export interface IndexedContract {
  name: string;
  family: boolean;
  /** What its `extends` clause names, as written: `["A"]`, or `["ns", "A"]` for `ns.A`; resolved per module. */
  bases: string[][];
  line: number;
  column: number;
  /** `@invariant` tags of the declaration and its members. */
  invariants: { id: string; text: string; member: string | null; line: number; column: number }[];
}

export interface IndexedRule {
  id: string;
  text: string;
  /** The carrier tag: `@Contract` or `@Contract.member`. */
  contract: string;
  member: string | null;
  line: number;
  column: number;
  /** Each Example's title, line and steps (keyword and text, doc strings and tables, one per line). */
  examples: { title: string; line: number; steps: string }[];
}

export interface IndexedTestFile {
  file: string;
  key: string | null;
  problems: string[];
  /** Test declarations under a `@tests` tag, linked or not; none when the file mentions no binding tag. */
  tests: IndexedTest[];
  /** As for a document: the words of an entry with `problems`, null when its bytes could not be read. */
  words: string[] | null;
}

export interface IndexedTest {
  /** Titles of the enclosing suites, then the test's own. */
  title: string[];
  /** As its `@tests` (on the test or the nearest suite) names them. */
  contracts: string[];
  /** As its `@covers` names them, in order. */
  covers: string[];
  /** As far as the text shows; never "broken-import", which needs module resolution. */
  status: Exclude<TestStatus, "broken-import">;
  line: number;
  column: number;
  /** The declaring statement, without its doc comment. */
  source: string;
  /** Offsets in `source` of the test's own title argument; null when the call has none the index can find. */
  titleSpan: { start: number; end: number } | null;
  /** Whether that title is written as a plain string: otherwise the title is computed and `title` is what check makes of it. */
  titleLiteral: boolean;
  /**
   * For each enclosing suite (as `title` lists them, outermost first), the source of its title when that title is
   * computed, else null; empty when no suite title is computed or the suites cannot be told apart from other calls.
   */
  suiteExpressions: (string | null)[];
}

/** A promise of a concrete contract, its own or inherited, as `check` counts invariants. */
export interface Guarantee {
  contract: string;
  id: string;
  text: string;
  member: string | null;
  kind: "invariant" | "rule";
  /** The contract that declares it, when it is inherited. */
  inheritedFrom: string | null;
  file: string;
  line: number;
  /** The Examples of a Gherkin rule, in order. */
  examples: { title: string; line: number; steps: string }[];
}

/** A test declaration linked to a promise: inside a `@tests` of the contract, with the id in `@covers`. */
export interface GuaranteeLink {
  contract: string;
  invariant: string;
  file: string;
  title: string[];
  line: number;
  column: number;
  status: IndexedTest["status"];
  /** The declaring statement, as in the index. */
  source: string;
  /** The contracts its `@tests` names. */
  contracts: string[];
}

/** A contract as resolved: where it is declared, what it declares itself, and the contracts above it. */
export interface ResolvedContract {
  name: string;
  module: string;
  file: string;
  /** The line of its declaration, from 1. */
  line: number;
  family: boolean;
  /** Its own promises: invariants and the Gherkin rules it carries. */
  own: Guarantee[];
  /** The contracts above it, breadth first (`@data` declarations between them are walked, not listed). */
  ancestors: string[];
  /** The contracts its own `extends` clause reaches directly (through `@data` declarations between them), sorted. */
  parents: string[];
  /** For each of `parents`: the `@data` declaration whose clause names it, or null when the contract's own clause does. */
  via: Record<string, string | null>;
  /** The `@data` declarations its own clause reaches on the way to `parents`. */
  throughData: string[];
  /** Its promises, own first and then inherited, as `check` counts them; for a family as well. */
  promises: Guarantee[];
  /** Whether a base it or one of its ancestors writes resolves to nothing: what it inherits may then be incomplete. */
  unresolved: boolean;
  /** The names written in those bases that resolve to nothing (each part of `ns.A`), sorted. */
  unresolvedNames: string[];
}

export interface IndexStats {
  /** Files whose bytes were read. */
  read: number;
  /** Files parsed. */
  parsed: number;
  /** Entries taken from `reuse` because the file's key was the same there. */
  reused: number;
}

const mentionsTag = new RegExp(`@(${[...BINDING_TAGS].join("|")})(?![A-Za-z0-9-])`);
/** Text as the index reads it: no byte order mark, `\n` line endings, so a CRLF checkout of a blob reads as the blob. */
const textOf = (bytes: Uint8Array) => stripBom(Buffer.from(bytes).toString("utf8")).replace(/\r\n/g, "\n");
const byFile = <T extends { file: string }>(a: T, b: T) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
/** The identifiers a text holds: what an unreadable entry could declare or name. */
const wordsOf = (text: string) => [...new Set(text.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? [])].sort();

/**
 * Builds the guarantee index of a project state. A configuration the state holds but that cannot be used is a
 * problem of the whole index; a document or test file that cannot be read or parsed is an entry with `problems`.
 *
 * `reuse` is an index of another state (of this project): an entry whose file has the same path and key there is
 * taken from it without reading the file again when the source knows the key from its listing (a revision), or
 * without parsing it otherwise (the working tree hashes what it reads). So building the second index of two costs
 * what differs between them.
 */
export function buildGuaranteeIndex(
  ts: TypeScript,
  source: ProjectSource,
  options: { reuse?: GuaranteeIndex; stats?: IndexStats; config?: { config: Config; file: string | null } } = {},
): GuaranteeIndex | { problem: string; file: string } {
  const stats = options.stats ?? { read: 0, parsed: 0, reused: 0 };
  // A configuration given is the one the caller already uses for this state (`check --config`); otherwise the state's own.
  let config: Config;
  let configFile: string | null;
  if (options.config) ({ config, file: configFile } = options.config);
  else {
    // A shared configuration may be a link: followed as opening the file follows it.
    const configRead = source.readFollowing(DEFAULT_CONFIG_FILE);
    const loaded = configFrom(typeof configRead === "object" && "bytes" in configRead ? { text: Buffer.from(configRead.bytes).toString("utf8") } : configRead, DEFAULT_CONFIG_FILE);
    if (loaded.diagnostics.length > 0) return { problem: loaded.diagnostics.map((diagnostic) => diagnostic.message).join("; "), file: DEFAULT_CONFIG_FILE };
    config = loaded.config;
    configFile = configRead === "missing" ? null : DEFAULT_CONFIG_FILE;
  }

  const listed = source.files((directory) => mayEnter(directory, config.designs, config.exclude) || mayEnter(directory, config.tests, config.exclude));
  if ("problem" in listed) return { problem: listed.problem, file: "." };
  // Discovery takes regular files only: a link is never followed, a submodule is not read.
  const files = listed.entries.filter((entry) => entry.kind === "file");
  const found = discoverInFiles(files.map((entry) => entry.path), config);
  const keyOf = new Map(files.flatMap((entry) => (entry.id && /^git:[0-9a-f]{40}$/.test(entry.id) ? [[entry.path, entry.id.slice(4)] as const] : [])));
  const index: GuaranteeIndex = {
    version: 1,
    config: { file: configFile, designs: config.designs, tests: config.tests, exclude: config.exclude, testAdapter: config.testAdapter },
    documents: [],
    testFiles: [],
    // An unusable directory could hold anything discovery takes; an unusable file only what its name says.
    unusable: listed.unusable.filter((file) => mayEnter(file, config.designs, config.exclude) || mayEnter(file, config.tests, config.exclude) || isDesignInScope(file, config) || (file.endsWith(".ts") && !file.endsWith(".d.ts") && inScope(file, config.tests, config.exclude))),
    submodules: listed.entries.filter((entry) => entry.kind === "submodule" && (mayEnter(entry.path, config.designs, config.exclude) || mayEnter(entry.path, config.tests, config.exclude))).map((entry) => entry.path),
  };

  const reuse = options.reuse;
  const reusedDocuments = new Map((reuse?.documents ?? []).map((entry) => [entry.file, entry]));
  const sameAdapter = reuse?.config.testAdapter === config.testAdapter;
  const reusedTests = new Map(sameAdapter ? (reuse?.testFiles ?? []).map((entry) => [entry.file, entry]) : []);
  // An entry whose file could not be read there says nothing about the bytes here.
  const reusable = <T extends { key: string | null; problems: string[] }>(entries: Map<string, T>, file: string, key: string | undefined) => {
    const entry = key === undefined ? undefined : entries.get(file);
    return entry && entry.key === key && !entry.problems.some((problem) => problem.startsWith(UNREADABLE)) ? entry : undefined;
  };

  // A file is read when its key is not known, or known and not reusable.
  const wanted = [...found.designs.filter((file) => !reusable(reusedDocuments, file, keyOf.get(file))), ...found.tests.filter((file) => !reusable(reusedTests, file, keyOf.get(file)))];
  const reads = wanted.length > 0 ? source.readMany(wanted) : new Map<string, SourceRead>();
  stats.read += reads.size;
  const contents = new Map<string, { key: string | null; text: string } | { key: string | null; problem: string }>();
  for (const file of wanted) {
    const read = reads.get(file) ?? "missing";
    if (read === "missing") contents.set(file, { key: keyOf.get(file) ?? null, problem: "the file disappeared while it was read" });
    else if ("problem" in read) contents.set(file, { key: keyOf.get(file) ?? null, problem: read.problem });
    else contents.set(file, { key: keyOf.get(file) ?? gitBlobId(read.bytes), text: textOf(read.bytes) });
  }
  // Which entries the other side gives: same path, same key, whether the key came from the listing or the bytes.
  const keyNow = (file: string) => { const content = contents.get(file); return content ? (content.key ?? undefined) : keyOf.get(file); };
  const takenDocuments = new Map(found.designs.flatMap((file) => { const entry = reusable(reusedDocuments, file, keyNow(file)); return entry ? [[file, entry] as const] : []; }));
  const takenTests = new Map(found.tests.flatMap((file) => { const entry = reusable(reusedTests, file, keyNow(file)); return entry ? [[file, entry] as const] : []; }));
  stats.reused += takenDocuments.size + takenTests.size;

  // Everything still to parse goes into one program without libraries or module resolution: syntax and the
  // bindings within each file, which is what reading declarations and tags needs.
  const toParse = new Map<string, string>();
  const designTexts = new Map<string, ReturnType<typeof prepareDocument>>();
  for (const file of found.designs) {
    const content = contents.get(file);
    if (takenDocuments.has(file) || !content || !("text" in content)) continue;
    const prepared = prepareDocument(file, content.text);
    designTexts.set(file, prepared);
    if (prepared.generated) toParse.set(virtualName(file), prepared.generated.text);
  }
  for (const file of found.tests) {
    const content = contents.get(file);
    if (takenTests.has(file) || !content || !("text" in content) || !mentionsTag.test(content.text)) continue;
    toParse.set(file, content.text);
  }
  const program = toParse.size > 0 ? syntaxProgram(ts, toParse, config.testAdapter) : undefined;

  for (const file of found.designs) {
    const content = contents.get(file);
    const previous = takenDocuments.get(file);
    if (previous) {
      index.documents.push(previous);
      continue;
    }
    const module = path.posix.dirname(file);
    if (!content || !("text" in content)) {
      index.documents.push({ file, module, key: content?.key ?? null, problems: [`${UNREADABLE} design document: ${content?.problem ?? "unknown"}`], contracts: [], data: [], imports: [], rules: [], words: null });
      continue;
    }
    stats.parsed++;
    index.documents.push(indexDocument(ts, program, file, content.key, designTexts.get(file)!));
  }
  for (const file of found.tests) {
    const content = contents.get(file);
    const previous = takenTests.get(file);
    if (previous) {
      index.testFiles.push(previous);
      continue;
    }
    if (!content || !("text" in content)) {
      index.testFiles.push({ file, key: content?.key ?? null, problems: [`${UNREADABLE} source file: ${content?.problem ?? "unknown"}`], tests: [], words: null });
      continue;
    }
    if (!toParse.has(file)) {
      index.testFiles.push({ file, key: content.key, problems: [], tests: [], words: [] });
      continue;
    }
    stats.parsed++;
    index.testFiles.push(indexTestFile(ts, program!, file, content.key, content.text, config.testAdapter));
  }
  index.documents.sort(byFile);
  index.testFiles.sort(byFile);
  return index;
}

/** The name of a document's design module in the syntax program: one module per document, never a project path. */
const virtualName = (file: string) => `/cage-guarantees/designs/${file}.ts`;
const VITEST_GLOBALS = "/cage-guarantees/node_modules/vitest/globals.d.ts";

/** A program over in-memory texts: no library, no module resolution, no project file. */
function syntaxProgram(ts: TypeScript, texts: ReadonlyMap<string, string>, adapter: TestAdapter): ts.Program {
  const files = new Map(texts);
  // The runner's globals, declared where the test reader looks for them: `describe` and `it` without an import.
  if (adapter === "vitest") files.set(VITEST_GLOBALS, ["suite", "describe", "it", "test", "beforeAll", "afterAll", "beforeEach", "afterEach"].map((name) => `  const ${name}: any;`).join("\n").replace(/^/, "export {};\ndeclare global {\n").concat("\n}\n"));
  // Every file a module of its own: a test file without imports would otherwise be a script whose declarations bind
  // in every other script of the program, and what one file links would depend on which others were parsed with it.
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext, allowJs: false, moduleDetection: ts.ModuleDetectionKind.Force };
  const host: ts.CompilerHost = {
    getSourceFile: (name, version) => {
      const text = files.get(name);
      return text === undefined ? undefined : ts.createSourceFile(name, text, version, true, ts.ScriptKind.TS);
    },
    getDefaultLibFileName: () => "/cage-guarantees/lib.d.ts",
    writeFile: () => undefined,
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => files.has(name),
    readFile: (name) => files.get(name),
  };
  return ts.createProgram({ rootNames: [...files.keys()], options, host });
}

/** How a problem of an entry whose bytes could not be read starts, as check words it. */
const UNREADABLE = "cannot read the";
// A rule with no carrier or more than one is not a promise `check` keeps: listing it under one would be a guess.
const DOCUMENT_PROBLEMS = new Set(["E_MDX_SYNTAX", "E_GHERKIN_SYNTAX", "E_RULE_UNBOUND"]);
/** What a problem means, as a sentence: a reason is no diagnostic, and carries no code. */
const PROBLEM_SENTENCES: Readonly<Record<string, string>> = {
  E_MDX_SYNTAX: "the MDX does not parse",
  E_GHERKIN_SYNTAX: "the Gherkin does not parse",
  E_RULE_UNBOUND: "a Gherkin rule is not bound to exactly one carrier",
  E_TYPESCRIPT: "the TypeScript does not parse",
};
const describe = (diagnostic: { code: string; message: string; line?: number; column?: number }) =>
  `${PROBLEM_SENTENCES[diagnostic.code] ?? "the file cannot be indexed"}: ${diagnostic.message}${diagnostic.line === undefined ? "" : ` (line ${diagnostic.line}, column ${diagnostic.column ?? 1})`}`;

/** An Example's steps as text, one per line with their arguments and data, the way the document writes them. */
function stepsOf(example: GherkinExample): string {
  const rows = (table: { rows: readonly { cells: readonly { value: string }[] }[] } | undefined) => (table?.rows ?? []).map((row) => `| ${row.cells.map((cell) => cell.value).join(" | ")} |`);
  const lines = example.steps.flatMap((step) => [`${step.keyword.trim()} ${step.text}`, ...(step.docString ? ['"""', ...step.docString.content.split("\n"), '"""'] : []), ...rows(step.dataTable)]);
  for (const table of example.examples) lines.push(`${table.keyword}: ${table.name}`.trim(), ...rows(table.tableHeader ? { rows: [table.tableHeader, ...table.tableBody] } : { rows: table.tableBody }));
  return lines.join("\n");
}

/** The parse of a document that does not need the program: its MDX, Gherkin and the TypeScript of its blocks. */
function prepareDocument(file: string, text: string) {
  const parsed = parseDesignMdx(text, file);
  const generated = parsed.blocks.length > 0 ? buildGeneratedModule([{ name: path.posix.basename(file), blocks: parsed.blocks }]) : undefined;
  return { text, parsed, generated };
}

function indexDocument(ts: TypeScript, program: ts.Program | undefined, file: string, key: string | null, prepared: ReturnType<typeof prepareDocument>): IndexedDocument {
  const module = path.posix.dirname(file);
  const { parsed, generated, text } = prepared;
  const problems = parsed.diagnostics.filter((diagnostic) => DOCUMENT_PROBLEMS.has(diagnostic.code)).map(describe);
  const starts = lineStarts(text);
  const rules: IndexedRule[] = (parsed.gherkin?.rules ?? []).flatMap((rule) =>
    rule.assumption || !rule.carrier
      ? []
      : [{
          id: rule.id,
          text: rule.text,
          contract: rule.carrier.contract,
          member: rule.carrier.member,
          line: rule.location.line,
          column: rule.location.column,
          examples: rule.examples.map((example) => ({ title: example.name, line: example.location.line, steps: stepsOf(example) })),
        }],
  );
  const contracts: IndexedContract[] = [];
  const data: IndexedDocument["data"] = [];
  const imports: IndexedDocument["imports"] = [];
  const sourceFile = generated && program?.getSourceFile(virtualName(file));
  if (generated && sourceFile) {
    const syntax = program!.getSyntacticDiagnostics(sourceFile);
    const at = (offset: number) => {
      const mapped = toSourceOffset(generated, offset);
      return mapped ? positionAt(starts, mapped.offset) : { line: 0, column: 0 };
    };
    if (syntax.length > 0) {
      problems.push(...syntax.map((diagnostic) => describe({ code: "E_TYPESCRIPT", message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"), ...(diagnostic.start === undefined ? {} : at(diagnostic.start)) })));
    } else {
      // The index of `check`, on this document alone; what it says about other documents and modules is not asked.
      const { index } = indexDesigns(
        ts,
        [{ moduleId: module, sourceFile, locate: (offset) => ({ file, ...at(offset) }), blockOf: (offset) => blockAt(generated, offset), writtenSpecifier: (specifier) => specifier.text }],
        () => "other",
      );
      const bases = basesOf(ts, sourceFile);
      imports.push(...importsOf(ts, sourceFile));
      for (const declaration of index.data) data.push({ name: declaration.name, bases: bases.get(declaration.name) ?? [] });
      for (const contract of index.contracts) {
        contracts.push({
          name: contract.name,
          family: contract.family === true,
          bases: bases.get(contract.name) ?? [],
          line: contract.location.line,
          column: contract.location.column,
          invariants: index.invariants
            .filter((invariant) => invariant.contract === contract.name)
            .map(({ id, text: statement, member, location }) => ({ id, text: statement, member, line: location.line, column: location.column })),
        });
      }
    }
  }
  // A document with a problem declares nothing: what it would declare is not known.
  if (problems.length > 0) return { file, module, key, problems, contracts: [], data: [], imports: [], rules: [], words: wordsOf(text) };
  return { file, module, key, problems, contracts, data, imports, rules, words: [] };
}

/** What each interface's `extends` clause writes, as name paths; the first declaration of a name counts, as in `check`. */
function basesOf(ts: TypeScript, sourceFile: ts.SourceFile): Map<string, string[][]> {
  const namePath = (expression: ts.Expression): string[] | undefined =>
    ts.isIdentifier(expression) ? [expression.text] : ts.isPropertyAccessExpression(expression) ? ((head) => (head ? [...head, expression.name.text] : undefined))(namePath(expression.expression)) : undefined;
  const bases = new Map<string, string[][]>();
  for (const statement of sourceFile.statements) {
    if (!(ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) || bases.has(statement.name.text)) continue;
    const clauses = ts.isInterfaceDeclaration(statement) ? (statement.heritageClauses ?? []).filter((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword) : [];
    // A base written as something else than a name is kept as an empty path: it resolves to nothing, as in `check`.
    bases.set(statement.name.text, clauses.flatMap((clause) => clause.types.map(({ expression }) => namePath(expression) ?? [])));
  }
  return bases;
}

/** The named and namespace imports of a design module's text. */
function importsOf(ts: TypeScript, sourceFile: ts.SourceFile): IndexedDocument["imports"] {
  const found: IndexedDocument["imports"] = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) found.push({ local: element.name.text, imported: (element.propertyName ?? element.name).text, specifier });
    if (bindings && ts.isNamespaceImport(bindings)) found.push({ local: bindings.name.text, imported: "*", specifier });
  }
  return found;
}

function indexTestFile(ts: TypeScript, program: ts.Program, file: string, key: string | null, text: string, adapter: TestAdapter): IndexedTestFile {
  const sourceFile = program.getSourceFile(file)!;
  const syntax = program.getSyntacticDiagnostics(sourceFile);
  if (syntax.length > 0) {
    const starts = lineStarts(text);
    return { file, key, problems: syntax.map((diagnostic) => describe({ code: "E_TYPESCRIPT", message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"), ...(diagnostic.start === undefined ? {} : positionAt(starts, diagnostic.start)) })), tests: [], words: wordsOf(text) };
  }
  const read = readTestDeclarations(ts, program.getTypeChecker(), sourceFile, file, adapter);
  return {
    file,
    key,
    problems: [],
    tests: read.tests.map((test) => ({
      title: [...test.suitePath, test.title],
      contracts: test.context.contracts,
      covers: test.covers.map((cover) => cover.id),
      status: test.status === "broken-import" ? "active" : test.status,
      line: test.location.line,
      column: test.location.column,
      source: text.slice(test.span.start, test.span.end),
      ...titleOf(ts, sourceFile, test.span, test.suitePath.length),
    })),
    words: [],
  };
}

/**
 * Where a test's own title is in its statement (the first argument of the call the statement makes), and the titles
 * of the suites around it written as something else than a string: the calls whose inline callback holds the test.
 */
function titleOf(ts: TypeScript, sourceFile: ts.SourceFile, span: { start: number; end: number }, suites: number): Pick<IndexedTest, "titleSpan" | "titleLiteral" | "suiteExpressions"> {
  let statement: ts.Node | undefined;
  const around: ts.CallExpression[] = [];
  const holds = (node: ts.Node) => node.getStart(sourceFile) <= span.start && node.getEnd() >= span.end;
  const visit = (node: ts.Node): void => {
    if (statement || node.getEnd() < span.start || node.getStart(sourceFile) > span.end) return;
    if (node.getStart(sourceFile) === span.start && node.getEnd() === span.end && ts.isExpressionStatement(node)) {
      statement = node;
      return;
    }
    if (ts.isCallExpression(node) && node.arguments.some((argument) => (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) && ts.isBlock(argument.body) && holds(argument.body))) around.push(node);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  const literal = (node: ts.Node) => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
  // Only when the calls around it are exactly its suites can each be named; a computed one is shown by its source.
  const expressions = around.length === suites ? around.map((suite) => (suite.arguments[0] && !literal(suite.arguments[0]) ? suite.arguments[0].getText(sourceFile) : null)) : [];
  const suiteExpressions = expressions.some((expression) => expression !== null) ? expressions : [];
  const call = statement && ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression) ? statement.expression : undefined;
  const title = call?.arguments[0];
  if (!title) return { titleSpan: null, titleLiteral: false, suiteExpressions };
  return { titleSpan: { start: title.getStart(sourceFile) - span.start, end: title.getEnd() - span.start }, titleLiteral: literal(title), suiteExpressions };
}

/**
 * The promises and links of an index, resolved as `check` resolves them: a Gherkin rule binds to a contract of its
 * module named by its carrier; a contract inherits the promises of the design declarations above it (contracts and
 * `@data` interfaces alike), breadth first through `designAncestors`, its own coming first; families are abstract
 * and listed only through their children. A base name resolves in the contract's module: a declaration of one of
 * its documents, or an import of a design document (`…/x.cage.mdx`, relative) from any of them; an import of
 * anything else is a package's and contributes no promise. A contract with a base its own clause names that
 * resolves to nothing inherits nothing, as `check` stops at it. A test links an invariant when every contract its
 * `@tests` names exists and is not a family, and exactly one of them has the id.
 */
export function resolveGuarantees(index: GuaranteeIndex): { guarantees: Guarantee[]; links: GuaranteeLink[]; contracts: Map<string, ResolvedContract> } {
  type Declaration = { module: string; name: string; bases: string[][]; contract?: IndexedContract };
  const declarations = new Map<string, Declaration>();
  const declarationKey = (module: string, name: string) => `${module}\0${name}`;
  const imports = new Map<string, Map<string, { imported: string; module: string | null }>>();
  const contracts = new Map<string, { contract: IndexedContract; module: string; file: string; own: Guarantee[] }>();
  for (const document of index.documents) {
    const scope = imports.get(document.module) ?? new Map();
    imports.set(document.module, scope);
    for (const { local, imported, specifier } of document.imports) {
      if (scope.has(local)) continue;
      // A relative import of a design document names that document's module; anything else is not a design.
      const design = /^\.\.?\//.test(specifier) && specifier.endsWith(DESIGN_SUFFIX);
      scope.set(local, { imported, module: design ? path.posix.normalize(path.posix.join(path.posix.dirname(document.file), path.posix.dirname(specifier))) : null });
    }
    for (const contract of document.contracts) {
      const key = declarationKey(document.module, contract.name);
      if (!declarations.has(key)) declarations.set(key, { module: document.module, name: contract.name, bases: contract.bases, contract });
      if (contracts.has(contract.name)) continue;
      const own = contract.invariants.map((invariant): Guarantee => ({ contract: contract.name, id: invariant.id, text: invariant.text, member: invariant.member, kind: "invariant", inheritedFrom: null, file: document.file, line: invariant.line, examples: [] }));
      contracts.set(contract.name, { contract, module: document.module, file: document.file, own });
    }
    for (const data of document.data) {
      const key = declarationKey(document.module, data.name);
      if (!declarations.has(key)) declarations.set(key, { module: document.module, name: data.name, bases: data.bases });
    }
  }
  for (const document of index.documents) {
    for (const rule of document.rules) {
      const carrier = contracts.get(rule.contract);
      if (!carrier || carrier.module !== document.module || carrier.own.some((guarantee) => guarantee.id === rule.id)) continue;
      carrier.own.push({ contract: rule.contract, id: rule.id, text: rule.text, member: rule.member, kind: "rule", inheritedFrom: null, file: document.file, line: rule.line, examples: rule.examples });
    }
  }
  /** A written base, in the module that writes it: a design declaration, "package" for an import of no design, or undefined. */
  const resolve = (module: string, written: readonly string[]): Declaration | "package" | undefined => {
    if (written.length === 1) {
      const local = declarations.get(declarationKey(module, written[0]));
      if (local) return local;
    }
    const imported = imports.get(module)?.get(written[0]);
    if (!imported) return undefined;
    if (imported.module === null) return "package";
    const name = written.length === 1 && imported.imported !== "*" ? imported.imported : written.length === 2 && imported.imported === "*" ? written[1] : undefined;
    return name === undefined ? undefined : declarations.get(declarationKey(imported.module, name));
  };
  const all = new Map<string, Guarantee[]>();
  const resolved = new Map<string, ResolvedContract>();
  const promisesOf = (name: string): Guarantee[] => {
    const known = all.get(name);
    if (known) return known;
    const entry = contracts.get(name);
    if (!entry) return [];
    const result = [...entry.own];
    const self = declarations.get(declarationKey(entry.module, name));
    const written = self ? self.bases.map((base) => resolve(entry.module, base)) : [];
    const unresolvedNames = new Set<string>();
    const note = (bases: readonly string[][], found: readonly (Declaration | "package" | undefined)[]) => found.forEach((base, at) => { if (base === undefined) for (const part of bases[at]) unresolvedNames.add(part); });
    if (self) note(self.bases, written);
    const info: ResolvedContract = {
      name, module: entry.module, file: entry.file, line: entry.contract.line, family: entry.contract.family, own: entry.own, ancestors: [],
      parents: [], via: {}, throughData: [], promises: result, unresolved: written.includes(undefined), unresolvedNames: [],
    };
    ({ parents: info.parents, via: info.via, throughData: info.throughData } = parentsOf(written));
    resolved.set(name, info);
    if (self && !written.includes(undefined)) {
      const ancestors = designAncestors(self, (declaration) => declaration.bases.map((base) => {
        const found = resolve(declaration.module, base);
        // A base of an ancestor that resolves to nothing is skipped, as check skips it; the comparison needs to know.
        if (found === undefined) {
          info.unresolved = true;
          for (const part of base) unresolvedNames.add(part);
        }
        return found === "package" ? undefined : found;
      }), (declaration) => declarationKey(declaration.module, declaration.name));
      info.ancestors = ancestors.filter((ancestor) => ancestor.contract).map((ancestor) => ancestor.name);
      for (const ancestor of ancestors) {
        if (!ancestor.contract) continue;
        for (const inherited of contracts.get(ancestor.name)?.module === ancestor.module ? contracts.get(ancestor.name)!.own : []) {
          if (result.some((guarantee) => guarantee.id === inherited.id)) continue;
          result.push({ ...inherited, contract: name, inheritedFrom: ancestor.name });
        }
      }
    }
    info.unresolvedNames = [...unresolvedNames].sort();
    all.set(name, result);
    return result;
  };
  /** The contracts written bases reach directly: a `@data` declaration between them is walked through. */
  function parentsOf(written: readonly (Declaration | "package" | undefined)[]): { parents: string[]; via: Record<string, string | null>; throughData: string[] } {
    const via: Record<string, string | null> = {};
    const data = new Set<string>();
    const seen = new Set<string>();
    const walk = (declaration: Declaration | "package" | undefined, through: string | null) => {
      if (declaration === undefined || declaration === "package" || seen.has(declarationKey(declaration.module, declaration.name))) return;
      seen.add(declarationKey(declaration.module, declaration.name));
      if (declaration.contract) { if (!(declaration.name in via)) via[declaration.name] = through; }
      else {
        data.add(declaration.name);
        for (const base of declaration.bases) walk(resolve(declaration.module, base), declaration.name);
      }
    };
    for (const declaration of written) walk(declaration, null);
    return { parents: Object.keys(via).sort(), via, throughData: [...data].sort() };
  }
  for (const name of contracts.keys()) promisesOf(name);
  const guarantees = [...contracts.keys()].sort().flatMap((name) => (contracts.get(name)!.contract.family ? [] : promisesOf(name)));
  const has = (contract: string, id: string) => promisesOf(contract).some((guarantee) => guarantee.id === id);

  const links: GuaranteeLink[] = [];
  for (const testFile of index.testFiles) {
    for (const test of testFile.tests) {
      // `check` reads tests against the concrete contracts only: a family named by `@tests` drops the test.
      if (test.contracts.some((name) => !contracts.has(name) || contracts.get(name)!.contract.family)) continue;
      for (const id of new Set(test.covers)) {
        const owners = test.contracts.filter((name) => has(name, id));
        if (owners.length !== 1) continue;
        links.push({ contract: owners[0], invariant: id, file: testFile.file, title: test.title, line: test.line, column: test.column, status: test.status, source: test.source, contracts: test.contracts });
      }
    }
  }
  return { guarantees, links, contracts: resolved };
}
