import { ruleKey, gherkinSegments, type GherkinDigests } from "./gherkin-review.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type ts from "typescript";
import type { Contract, Edge, Implementation, PackageImport, SourceLocation, TestDeclaration } from "./design-model.ts";
import type { DesignModule } from "./design-phase.ts";
import { compareText, type Diagnostic } from "./diagnostic.ts";
import type { ImplementationPhaseResult } from "./implementation-phase.ts";
import { insideRoot, stripBom, toProjectPath } from "./location.ts";
import type { Overlay, TypeScript } from "./typescript.ts";
import { dependencySlices, sliceNodes } from "./review-slice.ts";
import { codeFingerprintText } from "./review-fingerprint.ts";
import { packageMaterial } from "./package-types.ts";
import { count, span } from "./profile.ts";

/** A file the reviewer reads, once, whatever number of contracts it serves. Its text has `\n` line endings whatever the disk has. */
export interface PacketFile {
  path: string;
  /**
   * "helper": a project file a test file imports, loaded because a reviewer has to see what a stub stands in for.
   * "dependency": the full snapshot behind a dependency fingerprint or excerpt.
   * "package": a declaration file of an installed package that the designs reach, as the compiler read it; or the
   * metadata of a `package <name>` part, at the package's directory.
   */
  role: "design" | "implementation" | "test" | "helper" | "dependency" | "package";
  text: string;
  /** Of the normalized text, so that the line endings of a checkout do not count as a change. */
  digest: string;
}

/**
 * One piece of what a review of a contract is about. `contract`: its declaration with its doc comment.
 * `design <file>`: the prose of a document of its module, its `ts design` blocks left out. `implementation
 * <file>#<name>` and `test <file>:<title>`: the statement, with the declarations of the same file it refers
 * to and, for a test, the setup of its suites. `dependency <file>`: a local file that an implementation or
 * test file imports, within the bounds of the review scope. `package <name>`: what the contract's design, or a design
 * it imports types from, imports from an installed package, with its version and the declaration files reached.
 * `declaration <name@version/path>`: each of those files, with its text; its tokens are the fingerprint.
 */
export interface MaterialPart {
  key: string;
  text: string;
  /** Code without ordinary comment/spacing trivia; source text stays available to reviewers and legacy records. */
  fingerprintText?: string;
  /** The file the part comes from, project-relative; every part but `contract`'s declaration text has one. */
  file: string;
  /** Where the part starts in its file: the declaration's line, for an implementation or a test. */
  line?: number;
  /** The name of an implementation or the title of a test. */
  name?: string;
  /** The invariants a test part covers. */
  covers?: string[];
  /** The line ranges of the file the part's text was taken from, in the order of the text; absent when the part is a whole file or document. */
  pieces?: { startLine: number; endLine: number }[];
}

// Compatibility data is private: it must not leak into packets or their equality checks.
const previousFingerprints = new WeakMap<MaterialPart, () => Pick<MaterialPart, "text" | "fingerprintText" | "pieces">>();

/** Packets must show both the current scope and material that made an older record stale. */
export function partsForReview(parts: readonly MaterialPart[], recordedFingerprint?: string): readonly MaterialPart[] {
  if (!recordedFingerprint || recordedFingerprint.startsWith("sha256:code-v2:")) return parts;
  return parts.map((part) => {
    const previous = previousFingerprints.get(part)?.();
    if (!previous) return part;
    return { ...part, pieces: part.pieces && previous.pieces ? [...part.pieces, ...previous.pieces] : undefined };
  });
}

export interface Material {
  contract: Contract;
  own: DesignModule;
  dependencyDesigns: string[];
  uses: { contract: string; module: string }[];
  usedBy: { contract: string; module: string }[];
  implementations: Implementation[];
  declarations: TestDeclaration[];
  testFiles: string[];
  files: PacketFile[];
  /** What the fingerprint is made of; see `MaterialPart`. */
  parts: MaterialPart[];
  /** Optional comparison hints; the whole design remains fingerprinted. */
  gherkin?: GherkinDigests;
  gherkinRules?: Record<string, string>;
  /** The local files fingerprinted as dependencies, project-relative, in the order they were reached. */
  dependencies: string[];
  /** Local files that the bounds of the review scope left out of the fingerprint: a change in them does not make the review outdated. */
  beyond: { file: string; why: Beyond }[];
  /** Dependency files that could not be read. */
  unreadable: { file: string; message: string }[];
  /** The installed packages whose declarations are parts, with the directory each is installed in. */
  packages: { name: string; versions: string[]; directory: string }[];
}

export type FileReader = (file: string, role: PacketFile["role"], text?: string) => PacketFile | undefined;

// A reader owns one command's immutable texts. Share syntax across its contracts,
// but never carry a snapshot into another command or another compiler instance.
const reviewSources = new WeakMap<FileReader, WeakMap<TypeScript, Map<string, ts.SourceFile>>>();
function sourceReader(read: FileReader, ts: TypeScript): (file: string, text: string) => ts.SourceFile {
  let compilers = reviewSources.get(read);
  if (!compilers) reviewSources.set(read, compilers = new WeakMap());
  let sources = compilers.get(ts);
  if (!sources) compilers.set(ts, sources = new Map());
  return (file, text) => {
    let source = sources.get(file);
    if (!source || source.text !== text) {
      count("review.parse-source", file);
      source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      sources.set(file, source);
    }
    return source;
  };
}

/** Why a local file is left out of a fingerprint: past the depth, past the file limit, or a link out of the project. */
export type Beyond = "depth" | "maxFiles" | "outside";

/**
 * A reader that loads each file once and reports what cannot be read. A file among `sources` (the texts the
 * check read, see `linking.sources`) is taken from there and not from the disk: the locations of implementations,
 * tests and hooks are positions in that text, and a file edited during the run would no longer match them.
 */
export function createFileReader(root: string, diagnostics: Diagnostic[], sources?: ReadonlyMap<string, string>): { read: FileReader; files: Map<string, PacketFile> } {
  const files = new Map<string, PacketFile>();
  const outside = new Set<string>();
  const read: FileReader = (file, role, text) => {
    const known = files.get(file);
    if (known) {
      // A dependency snapshot cached for slicing can later be requested as an implementation or test context.
      if (known.role === "dependency" && role !== "dependency") known.role = role;
      return known;
    }
    // A link out of the project is not followed: what lies outside is not the project's to hand to a reviewer.
    if (text === undefined && !insideRoot(root, file)) {
      if (!outside.has(file)) {
        outside.add(file);
        diagnostics.push({ code: "W_OUTSIDE_ROOT", severity: "warning", message: `${file}: symbolic link out of the project`, file });
      }
      return undefined;
    }
    try {
      if (sources?.get(file) === undefined && text === undefined) count("file.read", path.join(root, file));
      const normalized = (sources?.get(file) ?? text ?? stripBom(fs.readFileSync(path.join(root, file), "utf8"))).replace(/\r\n?/g, "\n");
      const loaded = { path: file, role, text: normalized, digest: digestOf(normalized) };
      files.set(file, loaded);
      return loaded;
    } catch (cause) {
      diagnostics.push({ code: "E_ENVIRONMENT", severity: "error", message: `cannot read a file of the review: ${(cause as Error).message}`, file });
      return undefined;
    }
  };
  return { read, files };
}

/**
 * Collects what a reviewer of a contract reads: the module's design, the
 * designs of the contracts it uses and of the modules its own imports
 * types from (transitively), the tagged implementations and the files of
 * the linked test declarations.
 */
export function collectMaterial(result: ImplementationPhaseResult, name: string, read: FileReader): Material {
  const { modules, index, linking, compiler } = result;
  const contract = index!.contracts.find((candidate) => candidate.name === name)!;
  const moduleOf = (moduleId: string) => modules.find((module) => module.moduleId === moduleId)!;
  const own = moduleOf(contract.module);
  const files: PacketFile[] = [];
  const include = (file: PacketFile | undefined) => {
    if (file && !files.includes(file)) files.push(file);
  };
  for (const document of own.documents) include(read(document.file, "design", document.source));

  const usesEdges = index!.edges.filter((edge): edge is Edge & { kind: "uses" } => edge.kind === "uses");
  const uses = usesEdges.filter((edge) => edge.from === name).map((edge) => ({ contract: edge.to, module: edge.toModule }));
  const usedBy = usesEdges.filter((edge) => edge.to === name).map((edge) => ({ contract: edge.from, module: edge.fromModule }));
  const reached = new Set<string>([contract.module]);
  const queue = [contract.module];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const edge of index!.edges) {
      if (edge.kind === "type-import" && edge.fromModule === next && !reached.has(edge.toModule)) {
        reached.add(edge.toModule);
        queue.push(edge.toModule);
      }
    }
  }
  // The types of the contract are those of its design and of the designs it imports from, packages' among them.
  const typeModules = new Set(reached);
  for (const { module } of uses) reached.add(module);
  reached.delete(contract.module);
  const dependencyModules = [...reached].sort(compareText);
  for (const moduleId of dependencyModules) for (const document of moduleOf(moduleId).documents) include(read(document.file, "design", document.source));

  const implementations = (linking?.implementations ?? []).filter((implementation) => implementation.contract === name);
  for (const implementation of implementations) include(read(implementation.location.file, "implementation"));
  const declarations = (linking?.tests ?? []).filter((test) => test.contract === name);
  const testFiles = [...new Set(declarations.map((test) => test.location.file))].sort(compareText);
  for (const file of testFiles) include(read(file, "test"));

  // A review is about the contract, the rules its module states in prose, its implementations, the tests declared for it,
  // and the local code they rely on. A change elsewhere in those files is not a change of the material.
  const parts: MaterialPart[] = [{ key: "contract", text: contract.source, file: contract.location.file, line: contract.location.line, name: contract.name }];
  const inheritedFiles = new Set(index!.invariants.filter(invariant => invariant.contract === name && invariant.gherkin).map(invariant => invariant.location.file));
  const documents = [...own.documents, ...modules.flatMap(module => module.documents).filter(document => inheritedFiles.has(document.file) && !own.documents.includes(document))];
  const gherkin: GherkinDigests = {};
  for (const document of documents) {
    include(read(document.file, "design", document.source));
    const key = `design ${document.file}`;
    const text = proseOf(document.source, document.blocks);
    parts.push({ key, text, file: document.file });
    if (document.gherkin) {
      const segments = gherkinSegments(document.gherkin);
      const source = document.gherkin.source.replace(/\r\n?/g, "\n");
      gherkin[key] = { context: digestOf(text.replace(source, () => segments.context)), rules: Object.fromEntries(Object.entries(segments.rules).map(([id, rule]) => [id, digestOf(rule)])) };
    }
  }
  const packageImports = new Map<string, PackageImport[]>();
  for (const entry of index!.packages) if (typeModules.has(entry.module)) packageImports.set(entry.name, [...(packageImports.get(entry.name) ?? []), entry]);
  const declarationFiles = new Map<string, PackageImport["files"][number]>();
  const packages = [...packageImports].sort(([a], [b]) => compareText(a, b)).map(([name, imports]) => {
    // The directory of the first import names the part's place; the material names packages by name and version, never by path.
    const directory = [...imports].sort((a, b) => compareText(a.module, b.module) || compareText(a.specifier, b.specifier))[0].directory;
    const { files: reached, ...material } = packageMaterial(imports);
    parts.push({ key: `package ${name}`, file: directory, name, ...material });
    for (const file of reached) declarationFiles.set(`${file.id}\n${file.file}`, file);
    return { name, versions: [...new Set(imports.map((entry) => entry.version))].sort(compareText), directory };
  });
  // Each declaration file once, whatever number of packages reach it; a reviewer reads its text, the fingerprint holds its tokens.
  const declarationCounts = new Map<string, number>();
  for (const file of declarationFiles.values()) declarationCounts.set(file.id, (declarationCounts.get(file.id) ?? 0) + 1);
  for (const file of [...declarationFiles.values()].sort((a, b) => compareText(a.id, b.id) || compareText(a.file, b.file))) {
    const identity = declarationCounts.get(file.id)! > 1 ? `${file.id} (${file.file})` : file.id;
    parts.push({ key: `declaration ${identity}`, file: file.file, name: file.id, text: file.text, fingerprintText: file.digest });
  }
  const textOf = (file: string) => files.find((candidate) => candidate.path === file)?.text;
  const parsed = new Map<string, ts.SourceFile>();
  const snapshot = compiler ? sourceReader(read, compiler.ts) : undefined;
  const roots: { file: string; nodes: ts.Node[]; part: MaterialPart }[] = [];
  const parse = (file: string, text: string) => {
    if (!snapshot) return undefined;
    if (!parsed.has(file)) parsed.set(file, snapshot(file, text));
    return parsed.get(file)!;
  };
  for (const implementation of implementations.slice().sort((a, b) => compareText(a.location.file, b.location.file) || compareText(a.name, b.name))) {
    const text = textOf(implementation.location.file);
    const sourceFile = text !== undefined ? parse(implementation.location.file, text) : undefined;
    const material = compiler && sourceFile ? materialAt(compiler.ts, sourceFile, implementation.location, false) : undefined;
    parts.push({ key: `implementation ${implementation.location.file}#${implementation.name}`, text: material?.text ?? text ?? "", file: implementation.location.file, line: implementation.location.line, name: implementation.name, ...(material ? { pieces: material.pieces } : {}) });
    if (material) roots.push({ file: implementation.location.file, nodes: material.nodes, part: parts[parts.length - 1] });
  }
  const titles = new Map<string, number>();
  for (const declaration of declarations.slice().sort((a, b) => compareText(a.location.file, b.location.file) || a.location.line - b.location.line)) {
    const text = textOf(declaration.location.file);
    const sourceFile = text !== undefined ? parse(declaration.location.file, text) : undefined;
    const material = compiler && sourceFile ? materialAt(compiler.ts, sourceFile, declaration.location, true, declaration.setup) : undefined;
    const title = `${declaration.location.file}:${declaration.title}`;
    const seen = titles.get(title) ?? 0;
    titles.set(title, seen + 1);
    parts.push({ key: `test ${title}${seen > 0 ? ` (${seen + 1})` : ""}`, text: material?.text ?? text ?? "", file: declaration.location.file, line: declaration.location.line, name: declaration.title, covers: declaration.covers, ...(material ? { pieces: material.pieces } : {}) });
    if (material) roots.push({ file: declaration.location.file, nodes: material.nodes, part: parts[parts.length - 1] });
  }

  // The local files the implementations and the tests import, within the bounds of the review scope.
  const ownFiles = new Set([...implementations.map((implementation) => implementation.location.file), ...testFiles]);
  const otherImplementations = new Set((linking?.implementations ?? []).map((implementation) => implementation.location.file).filter((file) => !ownFiles.has(file)));
  const closure = compiler
    ? span("review.dependency-closure", () => dependencyClosure(result.root, compiler.ts, compiler.overlay, [...ownFiles].sort(compareText).map((file) => ({ file, text: textOf(file) ?? "" })), ownFiles, otherImplementations, result.reviewScope, (file) => read(file, "dependency")?.text, snapshot), name)
    : { files: [], beyond: [], unreadable: [] };
  for (const dependency of closure.files) {
    parse(dependency.file, dependency.text);
    // Cache the full snapshot for excerpts and --files all. Never substitute sliced text for a file.
    read(dependency.file, "dependency", dependency.text);
  }
  const slice = (members: boolean) => compiler ? dependencySlices(compiler.ts, parsed, roots, closure.files.map(({ file }) => file), otherImplementations, (specifier, file) => {
    const resolved = compiler.overlay.resolveFrom(specifier, path.join(result.root, file));
    return resolved ? toProjectPath(result.root, resolved) : undefined;
  }, members) : undefined;
  const slices = span("review.dependency-slices", () => slice(true), name);
  let previous: ReturnType<typeof slice>;
  const old = () => previous ??= slice(false);
  roots.forEach(({ part }, i) => { if (slices) Object.assign(part, slices.roots[i]); });
  roots.forEach(({ part }, i) => { if (slices) previousFingerprints.set(part, () => old()!.roots[i]); });
  for (const dependency of closure.files) parts.push({ key: `dependency ${dependency.file}`, file: dependency.file, ...(slices?.dependencies.get(dependency.file) ?? {
    text: dependency.text,
    ...(compiler && parsed.has(dependency.file) ? { fingerprintText: codeFingerprintText(compiler.ts, parsed.get(dependency.file)!) } : {}),
  }) });
  for (const part of parts) if (part.key.startsWith("dependency ")) previousFingerprints.set(part, () => old()?.dependencies.get(part.file) ?? {
    text: closure.files.find((file) => file.file === part.file)!.text,
    ...(compiler && parsed.has(part.file) ? { fingerprintText: codeFingerprintText(compiler.ts, parsed.get(part.file)!) } : {}),
  });
  return {
    contract,
    own,
    dependencyDesigns: dependencyModules.flatMap((moduleId) => moduleOf(moduleId).documents.map((document) => document.file)),
    uses,
    usedBy,
    implementations,
    declarations,
    testFiles,
    files,
    parts,
    ...(Object.keys(gherkin).length > 0 ? { gherkin, gherkinRules: Object.fromEntries(index!.invariants.filter(invariant => invariant.contract === name && invariant.gherkin).map(invariant => [`design ${invariant.location.file}\n${ruleKey(invariant.gherkin!)}`, invariant.id])) } : {}),
    dependencies: closure.files.map((dependency) => dependency.file),
    beyond: closure.beyond,
    unreadable: closure.unreadable,
    packages,
  };
}

/**
 * The prose of a design document: its text with each `ts design` block replaced by a marker. The
 * declarations are parts of their own; the prose is the business context a reviewer judges against,
 * and a change in it is a change of what every contract of the module promises.
 */
function proseOf(source: string, blocks: readonly { sourceStart: number; sourceEnd: number; order: number }[]): string {
  let prose = "";
  let at = 0;
  for (const block of [...blocks].sort((a, b) => a.sourceStart - b.sourceStart)) {
    prose += `${source.slice(at, block.sourceStart)}[ts design block ${block.order + 1}]`;
    at = block.sourceEnd;
  }
  return (prose + source.slice(at)).replace(/\r\n?/g, "\n");
}

/** The names a top-level statement declares, for a lookup of what a statement refers to. Imports declare none: their files are dependencies. */
function declaredNames(ts: TypeScript, statement: ts.Statement): string[] {
  const names: string[] = [];
  const bind = (name: ts.BindingName) => {
    if (ts.isIdentifier(name)) names.push(name.text);
    else for (const element of name.elements) if (!ts.isOmittedExpression(element)) bind(element.name);
  };
  if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name) names.push(statement.name.text);
  else if (ts.isModuleDeclaration(statement) && ts.isIdentifier(statement.name)) names.push(statement.name.text);
  else if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) bind(declaration.name);
  return names;
}

/** Every identifier written in a node. Over-inclusive on purpose: a property name that matches a declaration only adds that declaration. */
const referencedNames = new WeakMap<ts.Node, ReadonlySet<string>>();
const fileDeclarations = new WeakMap<ts.SourceFile, Map<string, ts.Statement[]>>();
function identifiersIn(ts: TypeScript, node: ts.Node): ReadonlySet<string> {
  const known = referencedNames.get(node);
  if (known) return known;
  const into = new Set<string>();
  const walk = (child: ts.Node): void => {
    if (ts.isIdentifier(child)) into.add(child.text);
    ts.forEachChild(child, walk);
  };
  walk(node);
  referencedNames.set(node, into);
  return into;
}

/** The expression statement that starts at a location: a test declaration or a hook, wherever it is nested. */
function expressionStatementAt(ts: TypeScript, sourceFile: ts.SourceFile, location: SourceLocation): ts.ExpressionStatement | undefined {
  const position = sourceFile.getPositionOfLineAndCharacter(location.line - 1, location.column - 1);
  let found: ts.ExpressionStatement | undefined;
  const visit = (node: ts.Node) => {
    if (found || position < node.pos || position >= node.end) return;
    if (ts.isExpressionStatement(node) && node.getStart() === position) found = node;
    else ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/**
 * The text a review of an implementation or a test is about: its statement — the top-level one holding the
 * implementation, or the expression statement of the test — then, for a test, its setup: the runner hooks
 * in effect for it (`setup`, found by their binding to the runner when the declarations were read: the
 * file's top-level ones and those of its suites, aliased, namespaced or global alike) and the variables,
 * functions and classes its enclosing suites declare; then the top-level declarations of the same file
 * that any of these refer to, followed transitively, in source order. `pieces` are the line ranges the text
 * was taken from, in the same order, so that a reader can be shown exactly those lines of the file.
 */
function materialAt(ts: TypeScript, sourceFile: ts.SourceFile, location: SourceLocation, nested: boolean, hooks: readonly SourceLocation[] = []): { text: string; pieces: { startLine: number; endLine: number }[]; nodes: ts.Node[] } | undefined {
  const position = sourceFile.getPositionOfLineAndCharacter(location.line - 1, location.column - 1);
  const start: ts.Node | undefined = nested ? expressionStatementAt(ts, sourceFile, location) : sourceFile.statements.find((statement) => statement.getStart() <= position && position < statement.end);
  if (!start) return undefined;

  const setup: ts.Node[] = [];
  if (nested) {
    for (const hook of hooks) {
      const statement = expressionStatementAt(ts, sourceFile, hook);
      if (statement && !setup.includes(statement)) setup.push(statement);
    }
    // The lexical surroundings of the test: what its suites' callbacks, the plain blocks and the loop bodies around
    // it declare, and the headers of those loops. Declarations and headers only, read as text: what a test observes
    // through them is the reviewer's to judge, and an edit to them is a change of the test.
    for (let node: ts.Node | undefined = start.parent; node && node !== sourceFile; node = node.parent) {
      if (ts.isForOfStatement(node) || ts.isForInStatement(node)) setup.push(node.initializer, node.expression);
      else if (ts.isForStatement(node)) setup.push(...[node.initializer, node.condition, node.incrementor].filter((part): part is ts.ForInitializer | ts.Expression => part !== undefined));
      if (!ts.isBlock(node)) continue;
      const suite = (ts.isArrowFunction(node.parent) || ts.isFunctionExpression(node.parent)) && ts.isCallExpression(node.parent.parent);
      if (!suite && ts.isFunctionLike(node.parent)) continue;
      for (const statement of node.statements) {
        if (ts.isVariableStatement(statement) || ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) setup.push(statement);
      }
    }
  }

  let declarations = fileDeclarations.get(sourceFile);
  if (!declarations) {
    declarations = new Map<string, ts.Statement[]>();
    for (const statement of sourceFile.statements) for (const name of declaredNames(ts, statement)) declarations.set(name, [...(declarations.get(name) ?? []), statement]);
    fileDeclarations.set(sourceFile, declarations);
  }
  const own = sourceFile.statements.find((statement) => statement.getStart() <= start!.getStart() && start!.end <= statement.end);
  const included = new Set<ts.Statement>(own ? [own] : []);
  const referenced: ts.Statement[] = [];
  const queue: ts.Node[] = [start, ...setup];
  for (let next = 0; next < queue.length; next++) {
    for (const name of identifiersIn(ts, queue[next])) {
      for (const statement of declarations.get(name) ?? []) {
        if (included.has(statement)) continue;
        included.add(statement);
        referenced.push(statement);
        queue.push(statement);
      }
    }
  }
  const nodes = [start, ...setup.sort((a, b) => a.pos - b.pos), ...referenced.sort((a, b) => a.pos - b.pos)];
  return { ...sliceNodes(ts, nodes), nodes };
}

/** The local files a file imports for their values: type-only imports and exports, and dynamic `import()` and `require()` calls, are not followed. */
const importedValues = new WeakMap<ts.SourceFile, string[]>();
function valueImports(ts: TypeScript, sourceFile: ts.SourceFile): string[] {
  const known = importedValues.get(sourceFile);
  if (known) return known;
  const specifiers: string[] = [];
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const clause = statement.importClause;
      const bindings = clause?.namedBindings;
      const typesOnly = clause !== undefined && (clause.isTypeOnly || (!clause.name && bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly)));
      if (!typesOnly) specifiers.push(statement.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) && !statement.isTypeOnly) {
      const typesOnly = statement.exportClause && ts.isNamedExports(statement.exportClause) && statement.exportClause.elements.length > 0 && statement.exportClause.elements.every((element) => element.isTypeOnly);
      if (!typesOnly) specifiers.push(statement.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference) && ts.isStringLiteral(statement.moduleReference.expression) && !statement.isTypeOnly) {
      specifiers.push(statement.moduleReference.expression.text);
    }
  }
  importedValues.set(sourceFile, specifiers);
  return specifiers;
}

/**
 * The local files reached from `starts` through value imports, breadth first, in a fixed order: each
 * level sorted by path. Not followed and not fingerprinted: files outside the root, in `node_modules`,
 * declaration files, files matching `scope.exclude`, and unresolved specifiers. Files of `own` are
 * material already. A file of another contract's implementation is fingerprinted but not followed: what
 * it imports is that contract's material. Files past `scope.depth` levels, past `scope.maxFiles`, or
 * whose real path leaves the project through a symbolic link (checked before anything is read) are
 * returned as `beyond` for context packets to describe their omitted dependencies.
 */
export function dependencyClosure(
  root: string,
  ts: TypeScript,
  overlay: Pick<Overlay, "resolveFrom">,
  starts: readonly { file: string; text: string }[],
  own: ReadonlySet<string>,
  stopAt: ReadonlySet<string>,
  scope: { depth: number; maxFiles: number; exclude: readonly string[] },
  readDependency?: (file: string) => string | undefined,
  snapshot?: (file: string, text: string) => ts.SourceFile,
): { files: { file: string; text: string }[]; beyond: { file: string; why: Beyond }[]; unreadable: { file: string; message: string }[] } {
  const files: { file: string; text: string }[] = [];
  const beyond: { file: string; why: Beyond }[] = [];
  const unreadable: { file: string; message: string }[] = [];
  const seen = new Set<string>(own);
  const local = (resolved: string): string | undefined => {
    const file = toProjectPath(root, resolved);
    if (file.startsWith("../") || path.isAbsolute(file) || file.split("/").includes("node_modules") || /\.d\.[cm]?ts$/.test(file)) return undefined;
    if (scope.exclude.some((pattern) => path.matchesGlob(file, pattern))) return undefined;
    return file;
  };
  const importsOf = (file: string, text: string) => {
    const fileName = path.join(root, file);
    const sourceFile = snapshot?.(file, text) ?? ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
    const found = new Set<string>();
    for (const specifier of valueImports(ts, sourceFile)) {
      const resolved = overlay.resolveFrom(specifier, fileName);
      const reached = resolved && local(resolved);
      if (reached) found.add(reached);
    }
    return [...found].sort(compareText);
  };
  let level = starts.map(({ file, text }) => ({ file, text }));
  for (let depth = 1; level.length > 0; depth++) {
    const next: { file: string; text: string }[] = [];
    for (const { file, text } of level) {
      for (const imported of importsOf(file, text)) {
        if (seen.has(imported)) continue;
        seen.add(imported);
        if (depth > scope.depth) {
          beyond.push({ file: imported, why: "depth" });
          continue;
        }
        if (files.length >= scope.maxFiles) {
          beyond.push({ file: imported, why: "maxFiles" });
          continue;
        }
        // Checked before reading: a link out of the project is a hole in the fingerprint, said and not followed.
        if (!insideRoot(root, imported)) {
          beyond.push({ file: imported, why: "outside" });
          continue;
        }
        let content: string;
        try {
          const snapshot = readDependency ? readDependency(imported) : stripBom(fs.readFileSync(path.join(root, imported), "utf8"));
          if (snapshot === undefined) throw new Error(`cannot read ${imported}`);
          content = snapshot.replace(/\r\n?/g, "\n");
        } catch (cause) {
          // The system's message names the file by its full path; the report names it from the project.
          unreadable.push({ file: imported, message: (cause as Error).message.replaceAll(path.join(root, imported), imported) });
          continue;
        }
        files.push({ file: imported, text: content });
        if (!stopAt.has(imported)) next.push({ file: imported, text: content });
      }
    }
    // Past the depth only the next level is looked at, to name what the bound leaves out.
    level = depth > scope.depth ? [] : next;
  }
  return { files, beyond, unreadable };
}

/** A file outside the module that imports an implementation of the contract: who depends on the contract from the code's side. */
export interface ExternalUse {
  file: string;
  line: number;
  /** The implementations it imports, by name. */
  names: string[];
  /** The contract's members the file calls on them, as far as the syntax shows: `this.accounts.findById(…)` on a property or parameter declared with the implementation's type. */
  members: string[];
}

/** The members, among `members`, that the file calls on something declared with one of the `names` as its type. */
function membersCalled(ts: TypeScript, sourceFile: ts.SourceFile, names: ReadonlySet<string>, members: ReadonlySet<string>): string[] {
  const holders = new Set<string>();
  const declared = (node: ts.Node): void => {
    if ((ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) && node.type && ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName) && names.has(node.type.typeName.text) && ts.isIdentifier(node.name)) {
      holders.add(node.name.text);
    }
    ts.forEachChild(node, declared);
  };
  declared(sourceFile);
  const called = new Set<string>();
  const calls = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && members.has(node.name.text)) {
      const target = node.expression;
      const holder = ts.isPropertyAccessExpression(target) ? target.name.text : ts.isIdentifier(target) ? target.text : undefined;
      if (holder !== undefined && holders.has(holder)) called.add(node.name.text);
    }
    ts.forEachChild(node, calls);
  };
  calls(sourceFile);
  return [...called].sort(compareText);
}

/**
 * The project files outside the module that import an implementation of the
 * contract. Only imports: not calls, not what they do with it. Files are
 * read only when their text mentions an implementation's name.
 */
export function externalUses(
  root: string,
  ts: TypeScript,
  overlay: Pick<Overlay, "resolveFrom">,
  implementations: readonly Implementation[],
  moduleId: string,
  members: readonly string[],
  candidates: readonly string[],
): ExternalUse[] {
  if (implementations.length === 0) return [];
  const names = new Set(implementations.map((implementation) => implementation.name));
  const memberNames = new Set(members);
  const implementationFiles = new Set(implementations.map((implementation) => implementation.location.file));
  const mentions = new RegExp(`\\b(${[...names].map((name) => name.replace(/[$]/g, "\\$&")).join("|")})\\b`);
  const found: ExternalUse[] = [];
  for (const file of candidates) {
    if (moduleId === "." || file.startsWith(`${moduleId}/`) || implementationFiles.has(file)) continue;
    let text: string;
    try {
      count("file.read", path.join(root, file));
      text = stripBom(fs.readFileSync(path.join(root, file), "utf8"));
    } catch {
      continue;
    }
    if (!mentions.test(text)) continue;
    const fileName = path.join(root, file);
    count("review.external-uses.parse", file);
    const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const bindings = statement.importClause?.namedBindings;
      const imported = bindings && ts.isNamedImports(bindings) ? bindings.elements.map((element) => (element.propertyName ?? element.name).text).filter((name) => names.has(name)) : [];
      if (imported.length === 0) continue;
      const resolved = overlay.resolveFrom(statement.moduleSpecifier.text, fileName);
      if (!resolved || !implementationFiles.has(toProjectPath(root, resolved))) continue;
      found.push({ file, line: sourceFile.getLineAndCharacterOfPosition(statement.getStart(sourceFile)).line + 1, names: imported.sort(compareText), members: membersCalled(ts, sourceFile, names, memberNames) });
    }
  }
  return found.sort((a, b) => compareText(a.file, b.file) || a.line - b.line);
}

export const digestOf = (text: string) => `sha256:${crypto.createHash("sha256").update(text).digest("hex")}`;

/** New fingerprints identify their algorithm; existing unversioned records retain exact source-text checking. */
export function fingerprintOf(parts: readonly MaterialPart[], recordedFingerprint?: string): { fingerprint: string; digests: Record<string, string> } {
  const prefix = recordedFingerprint?.startsWith("sha256:code-v1:") ? "sha256:code-v1:" : "sha256:code-v2:";
  const legacy = recordedFingerprint !== undefined && !recordedFingerprint.startsWith("sha256:code-v1:") && !recordedFingerprint.startsWith("sha256:code-v2:");
  const digests = parts.map((part) => {
    const material = legacy || prefix === "sha256:code-v1:" ? previousFingerprints.get(part)?.() ?? part : part;
    return [part.key, digestOf(legacy ? material.text : material.fingerprintText ?? material.text)] as const;
  });
  const hash = crypto.createHash("sha256");
  for (const [key, digest] of digests) hash.update(`${key}\n${digest}\0`);
  return { fingerprint: `${legacy ? "sha256:" : prefix}${hash.digest("hex")}`, digests: Object.fromEntries(digests) };
}
