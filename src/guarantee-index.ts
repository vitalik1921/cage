import path from "node:path";
import type ts from "typescript";
import { configFrom, DEFAULT_CONFIG_FILE } from "./config.ts";
import { indexDesigns } from "./design-index.ts";
import { discoverInFiles, inScope, isDesignInScope, mayEnter } from "./discovery.ts";
import { blockAt, buildGeneratedModule, toSourceOffset } from "./extraction.ts";
import { lineStarts, positionAt, stripBom } from "./location.ts";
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
  /** Gherkin rules with a carrier tag; assumptions are not promises and are left out. */
  rules: IndexedRule[];
}

export interface IndexedContract {
  name: string;
  family: boolean;
  /** What its `extends` clause names, through the document's own import aliases: the declared names. */
  bases: string[];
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
  examples: { title: string; line: number }[];
}

export interface IndexedTestFile {
  file: string;
  key: string | null;
  problems: string[];
  /** Test declarations under a `@tests` tag, linked or not; none when the file mentions no binding tag. */
  tests: IndexedTest[];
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
  /** Example titles of a Gherkin rule, in order. */
  examples: string[];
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

/**
 * Builds the guarantee index of a project state. A configuration the state holds but that cannot be used is a
 * problem of the whole index; a document or test file that cannot be read or parsed is an entry with `problems`.
 *
 * `reuse` is an index of another state (of this project): an entry whose file has the same path and key there is
 * taken from it without reading the file again when the source knows the key from its listing (a revision), or
 * without parsing it otherwise (the working tree hashes what it reads). So building the second index of two costs
 * what differs between them.
 */
export function buildGuaranteeIndex(ts: TypeScript, source: ProjectSource, options: { reuse?: GuaranteeIndex; stats?: IndexStats } = {}): GuaranteeIndex | { problem: string; file: string } {
  const stats = options.stats ?? { read: 0, parsed: 0, reused: 0 };
  const configRead = source.read(DEFAULT_CONFIG_FILE);
  const loaded = configFrom(typeof configRead === "object" && "bytes" in configRead ? { text: Buffer.from(configRead.bytes).toString("utf8") } : configRead, DEFAULT_CONFIG_FILE);
  if (loaded.diagnostics.length > 0) return { problem: loaded.diagnostics.map((diagnostic) => diagnostic.message).join("; "), file: DEFAULT_CONFIG_FILE };
  const { config } = loaded;

  const listed = source.files((directory) => mayEnter(directory, config.designs, config.exclude) || mayEnter(directory, config.tests, config.exclude));
  if ("problem" in listed) return { problem: listed.problem, file: "." };
  // Discovery takes regular files only: a link is never followed, a submodule is not read.
  const files = listed.entries.filter((entry) => entry.kind === "file");
  const found = discoverInFiles(files.map((entry) => entry.path), config);
  const keyOf = new Map(files.flatMap((entry) => (entry.id && /^git:[0-9a-f]{40}$/.test(entry.id) ? [[entry.path, entry.id.slice(4)] as const] : [])));
  const index: GuaranteeIndex = {
    version: 1,
    config: { file: configRead === "missing" ? null : DEFAULT_CONFIG_FILE, designs: config.designs, tests: config.tests, exclude: config.exclude, testAdapter: config.testAdapter },
    documents: [],
    testFiles: [],
    unusable: listed.unusable.filter((file) => isDesignInScope(file, config) || (file.endsWith(".ts") && !file.endsWith(".d.ts") && inScope(file, config.tests, config.exclude))),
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
      index.documents.push({ file, module, key: content?.key ?? null, problems: [`${UNREADABLE} design document: ${content?.problem ?? "unknown"}`], contracts: [], rules: [] });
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
      index.testFiles.push({ file, key: content?.key ?? null, problems: [`${UNREADABLE} source file: ${content?.problem ?? "unknown"}`], tests: [] });
      continue;
    }
    if (!toParse.has(file)) {
      index.testFiles.push({ file, key: content.key, problems: [], tests: [] });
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
  if (adapter === "vitest") files.set(VITEST_GLOBALS, ["suite", "describe", "it", "test", "beforeAll", "afterAll", "beforeEach", "afterEach"].map((name) => `declare const ${name}: any;`).join("\n"));
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext, allowJs: false };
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
const DOCUMENT_PROBLEMS = new Set(["E_MDX_SYNTAX", "E_GHERKIN_SYNTAX"]);
const describe = (diagnostic: { code: string; message: string; line?: number; column?: number }) =>
  `${diagnostic.code}: ${diagnostic.message}${diagnostic.line === undefined ? "" : ` (${diagnostic.line}:${diagnostic.column ?? 1})`}`;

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
          examples: rule.examples.map((example) => ({ title: example.name, line: example.location.line })),
        }],
  );
  const contracts: IndexedContract[] = [];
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
  return { file, module, key, problems, contracts, rules };
}

/** The names an interface's `extends` clause gives, through the file's `import { A as B }` aliases; `ns.A` is `A`. */
function basesOf(ts: TypeScript, sourceFile: ts.SourceFile): Map<string, string[]> {
  const aliases = new Map<string, string>();
  for (const statement of sourceFile.statements) {
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) aliases.set(element.name.text, (element.propertyName ?? element.name).text);
  }
  const bases = new Map<string, string[]>();
  for (const statement of sourceFile.statements) {
    if (!ts.isInterfaceDeclaration(statement)) continue;
    const names = (statement.heritageClauses ?? []).flatMap((clause) =>
      clause.types.flatMap(({ expression }) =>
        ts.isIdentifier(expression) ? [aliases.get(expression.text) ?? expression.text] : ts.isPropertyAccessExpression(expression) ? [expression.name.text] : [],
      ),
    );
    bases.set(statement.name.text, names);
  }
  return bases;
}

function indexTestFile(ts: TypeScript, program: ts.Program, file: string, key: string | null, text: string, adapter: TestAdapter): IndexedTestFile {
  const sourceFile = program.getSourceFile(file)!;
  const syntax = program.getSyntacticDiagnostics(sourceFile);
  if (syntax.length > 0) {
    const starts = lineStarts(text);
    return { file, key, problems: syntax.map((diagnostic) => describe({ code: "E_TYPESCRIPT", message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"), ...(diagnostic.start === undefined ? {} : positionAt(starts, diagnostic.start)) })), tests: [] };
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
    })),
  };
}

/**
 * The promises and links of an index, resolved as `check` resolves them: a Gherkin rule binds to a contract of its
 * module named by its carrier; a contract inherits the promises of the design contracts its `extends` names,
 * transitively, its own coming first; families are abstract and listed only through their children. A test links
 * an invariant when every contract its `@tests` names exists and exactly one of them has the id.
 */
export function resolveGuarantees(index: GuaranteeIndex): { guarantees: Guarantee[]; links: GuaranteeLink[] } {
  const contracts = new Map<string, { contract: IndexedContract; module: string; own: Guarantee[] }>();
  for (const document of index.documents) {
    for (const contract of document.contracts) {
      if (contracts.has(contract.name)) continue;
      const own = contract.invariants.map((invariant): Guarantee => ({ contract: contract.name, id: invariant.id, text: invariant.text, member: invariant.member, kind: "invariant", inheritedFrom: null, file: document.file, line: invariant.line, examples: [] }));
      contracts.set(contract.name, { contract, module: document.module, own });
    }
  }
  for (const document of index.documents) {
    for (const rule of document.rules) {
      const carrier = contracts.get(rule.contract);
      if (!carrier || carrier.module !== document.module || carrier.own.some((guarantee) => guarantee.id === rule.id)) continue;
      carrier.own.push({ contract: rule.contract, id: rule.id, text: rule.text, member: rule.member, kind: "rule", inheritedFrom: null, file: document.file, line: rule.line, examples: rule.examples.map((example) => example.title) });
    }
  }
  const all = new Map<string, Guarantee[]>();
  const promisesOf = (name: string, seen: Set<string>): Guarantee[] => {
    const known = all.get(name);
    if (known) return known;
    const entry = contracts.get(name);
    if (!entry || seen.has(name)) return [];
    seen.add(name);
    const result = [...entry.own];
    for (const base of entry.contract.bases) {
      for (const inherited of promisesOf(base, seen)) {
        if (result.some((guarantee) => guarantee.id === inherited.id)) continue;
        result.push({ ...inherited, contract: name, inheritedFrom: inherited.inheritedFrom ?? inherited.contract });
      }
    }
    all.set(name, result);
    return result;
  };
  const guarantees = [...contracts.keys()].sort().flatMap((name) => (contracts.get(name)!.contract.family ? [] : promisesOf(name, new Set())));
  const has = (contract: string, id: string) => promisesOf(contract, new Set()).some((guarantee) => guarantee.id === id);

  const links: GuaranteeLink[] = [];
  for (const testFile of index.testFiles) {
    for (const test of testFile.tests) {
      if (test.contracts.some((name) => !contracts.has(name))) continue;
      for (const id of new Set(test.covers)) {
        const owners = test.contracts.filter((name) => has(name, id));
        if (owners.length !== 1) continue;
        links.push({ contract: owners[0], invariant: id, file: testFile.file, title: test.title, line: test.line, column: test.column, status: test.status });
      }
    }
  }
  return { guarantees, links };
}
