import path from "node:path";
import type ts from "typescript";
import { resolveInheritance } from "./contract-inheritance.ts";
import { indexDesigns, type DesignSourceFile, type ImportTarget } from "./design-index.ts";
import { bindGherkinRules } from "./gherkin-index.ts";
import type { GherkinDesign } from "./gherkin.ts";
import type { DesignIndex, SourceLocation } from "./design-model.ts";
import { compareDiagnostics, isError, type Diagnostic } from "./diagnostic.ts";
import { DESIGN_SUFFIX, type DesignSource } from "./discovery.ts";
import { blockAt, buildGeneratedModule, CAGE_DIRECTORY, extractBlock, toSourceOffset, VIRTUAL_FILE_NAME, type ExtractedText, type GeneratedModule, type Replacement } from "./extraction.ts";
import { lineStarts, positionAt, stripBom, toProjectPath, type Position } from "./location.ts";
import { parseDesignMdx, type DesignBlock } from "./mdx.ts";
import { capturePackageLocks, createPackageTypesResolver, namedDeclarations } from "./package-types.ts";
import { packageDeclarationFiles, packageInstanceChecker } from "./package-instance.ts";
import {
  createOverlayProgram,
  loadTypeScript,
  readCompilerOptions,
  requireSourceFile,
  syntaxOnlyOptions,
  type Overlay,
  type TypeScript,
  type TypeScriptInfo,
} from "./typescript.ts";
import { count, span } from "./profile.ts";
import { readTextFile } from "./file-view.ts";

/** One `*.cage.mdx` document of a module. */
export interface DesignDocument {
  /** Relative to the project root. */
  file: string;
  /** Text without a byte order mark. */
  source: string;
  sourceLines: readonly number[];
  blocks: DesignBlock[];
  gherkin?: GherkinDesign;
}

/** A module's design: its documents, and the virtual module assembled from all their blocks. */
export interface DesignModule extends DesignSource {
  documents: DesignDocument[];
  /** The virtual design file, relative to the project root. */
  virtualPath: string;
  generated: GeneratedModule;
}

export interface DesignPhaseOptions {
  root: string;
  /** Relative to `root`. */
  tsconfig: string;
  designImportableTypes?: readonly string[];
  designs: readonly DesignSource[];
  /** The `designs` patterns the sources were found with; named when there are none. */
  designPatterns?: readonly string[];
  /** Errors found before the phase, in the configuration. With any, nothing is checked and only they are reported. */
  problems?: readonly Diagnostic[];
  /** Texts of design documents given from memory, by absolute path, read instead of the disk: a draft checked in place of its target. */
  documents?: ReadonlyMap<string, string>;
}

export interface DesignPhaseResult {
  modules: DesignModule[];
  /**
   * Contracts, data types, invariants and declared dependencies. Null when an
   * earlier layer failed and the designs were not indexed, which is not the
   * same as a scope without contracts.
   */
  index: DesignIndex | null;
  typescript: TypeScriptInfo;
  /** The compiler, the project's options and files, and the overlay that holds the generated modules; absent when the tsconfig could not be used. */
  compiler?: { ts: TypeScript; options: ts.CompilerOptions; fileNames: string[]; overlay: Overlay };
  diagnostics: Diagnostic[];
  /**
   * The designs were indexed, but an error stopped the phase before every invariant was known: a Gherkin rule adds its
   * invariant to its contract, and a contract inherits its bases' invariants, only once the types are sound. The
   * invariants of `index` are then a part of them, and their count is not checked.
   */
  invariantsIncomplete?: true;
}

/**
 * Design phase: extracts every design in memory, indexes its contracts and
 * type-checks the extracted modules through a compiler overlay at their
 * generated paths. Nothing is written; generated files on disk are neither
 * required nor read.
 *
 * The checks run in layers: documents, each block on its own, the compiler
 * setup, declarations and tags, types. A layer runs only if the earlier ones
 * left nothing in the whole scope that would make its results consequences
 * of their errors.
 */
export function checkDesignPhase(options: DesignPhaseOptions): DesignPhaseResult {
  const root = path.resolve(options.root);
  const { ts, info } = loadTypeScript(root);
  const modules: DesignModule[] = [];
  const diagnostics: Diagnostic[] = [];
  const result: DesignPhaseResult = { modules, index: null, typescript: info, diagnostics };
  const failed = (...codes: string[]) => diagnostics.some((diagnostic) => isError(diagnostic) && (codes.length === 0 || codes.includes(diagnostic.code)));
  const done = () => {
    diagnostics.sort(compareDiagnostics);
    return result;
  };

  diagnostics.push(...(options.problems ?? []));
  if (failed()) return done();

  span("read-documents", () => readDocuments(ts, root, options.designs, options.designPatterns ?? [], options.documents, modules, diagnostics));
  if (failed()) return done();

  diagnostics.push(...span("check-blocks", () => checkBlocks(ts, root, modules)));
  if (failed()) return done();

  // With an unreadable tsconfig, invalid options or missing global types every other result is unreliable.
  const tsconfig = path.resolve(root, options.tsconfig);
  const environment = (convert: Converter, found: readonly ts.Diagnostic[]) => diagnostics.push(...environmentDiagnostics(convert, toProjectPath(root, tsconfig), found));
  const setup = readCompilerOptions(ts, tsconfig);
  environment(createConverter(ts, root, undefined, new Map()), setup.errors);
  if (failed()) return done();

  const overlay = span("program.designs", () => createOverlayProgram(ts, setup.options, new Map(modules.map((module) => [module.virtualFile, module.generated.text]))));
  // Package types see the same ambient declarations as the implementation comparison. This matters even
  // without designated imports: otherwise skipLibCheck could recover a missing global as any here while
  // the full program resolves it to unfingerprinted project declarations later. Only the selected graph
  // is diagnosed and fingerprinted, never unrelated project implementation errors.
  const importsExternalTypes = span("find-external-imports", () => modules.some(module => requireSourceFile(overlay.program, module.virtualFile).statements.some(statement => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) return false;
    const resolved = overlay.resolveModule(statement.moduleSpecifier, statement.getSourceFile());
    return resolved !== undefined && !modules.some(target => overlay.sameFile(target.virtualFile, resolved));
  })));
  if (options.designImportableTypes?.length || importsExternalTypes) overlay.program = span("program.designs-and-project", () => overlay.createProgram([...overlay.program.getRootFileNames(), ...setup.fileNames]));
  const origins = new Map(
    modules.map((module): [ts.SourceFile, Origin] => [requireSourceFile(overlay.program, module.virtualFile), { module, extracted: module.generated }]),
  );
  const convert = createConverter(ts, root, overlay.program, origins);
  environment(convert, span("global-diagnostics", () => [...overlay.program.getOptionsDiagnostics(), ...overlay.program.getGlobalDiagnostics()]));
  if (failed()) return done();
  result.compiler = { ts, options: setup.options, fileNames: setup.fileNames, overlay };

  const designs = [...origins].map(([sourceFile, origin]): DesignSourceFile => ({
    moduleId: origin.module.moduleId,
    sourceFile,
    locate: (offset) => {
      // What the index reports are tokens and comments of the blocks, so every offset has an authored position.
      const position = authoredPosition(origin, offset);
      if (!position) throw new Error(`Offset ${offset} of ${origin.module.virtualPath} was not copied from a design document.`);
      return position;
    },
    blockOf: (offset) => blockAt(origin.module.generated, offset),
    writtenSpecifier: (specifier) => origin.module.generated.writtenSpecifiers.get(specifier.getStart(sourceFile)) ?? specifier.text,
  }));
  const packages = span("package-resolver-setup", () => createPackageTypesResolver(ts, root, overlay, overlay.program, setup.options, options.designImportableTypes));
  const packageSpecifiers: { specifier: ts.StringLiteralLike; from: ts.SourceFile }[] = [];
  const indexed = span("index-designs", () => indexDesigns(
    ts,
    designs,
    (specifier, from): ImportTarget => {
      const resolved = overlay.resolveModule(specifier, from);
      const target = resolved === undefined ? undefined : modules.find((module) => overlay.sameFile(module.virtualFile, resolved));
      if (target) return { moduleId: target.moduleId, documents: target.documents.map((document) => path.posix.basename(document.file)) };
      // A design document is named as such in the document; it resolved to nothing when its module is not in the scope.
      const written = origins.get(from)?.module.generated.writtenSpecifiers.get(specifier.getStart(from)) ?? specifier.text;
      if (written.endsWith(DESIGN_SUFFIX)) return "out-of-scope";
      // A package is resolved as the program resolves it, so a path alias cannot pass a project file off as one.
      const found = packages.resolve(specifier.text, from.fileName, ts.getModeForUsageLocation(from, specifier, setup.options));
      if (found === undefined) return "other";
      if ("problem" in found) return found;
      packageSpecifiers.push({ specifier, from });
      return { package: found.entry };
    },
  ));
  result.index = indexed.index;
  diagnostics.push(...indexed.diagnostics);
  // An import that is not allowed would show up again as an unresolved module or as types read from the disk.
  // The index has now collected the actual imported names, including members used through namespace imports.
  // Select their declaration graph before checking types or recording review material.
  span("package-select", () => { for (const { specifier, from } of packageSpecifiers) {
    const origin = origins.get(from)!;
    const written = origin.module.generated.writtenSpecifiers.get(specifier.getStart(from)) ?? specifier.text;
    const entry = indexed.index.packages.find((candidate) => candidate.module === origin.module.moduleId && candidate.specifier === written);
    if (!entry) continue;
    count("package-select.import", () => `${origin.module.moduleId}\0${written}\0${entry.names.join(",")}`);
    const found = packages.select(specifier.text, from.fileName, ts.getModeForUsageLocation(from, specifier, setup.options), entry.names);
    if ("problem" in found) diagnostics.push({ code: "E_DESIGN_IMPORT", severity: "error", message: `"${written}" ${found.problem}`, ...designs.find((design) => design.sourceFile === from)!.locate(specifier.getStart(from)) });
    else entry.files = found.entry.files;
  } });
  /**
   * An error stopped the phase after the designs were indexed and before every invariant was known (`bound`: the Gherkin
   * rules were bound). What was not examined is not reported: a contract that a Gherkin rule of its module names is not
   * said to have no invariants before the rule was bound. The invariants are counted only when the count is provably
   * complete; it is not when some may still come:
   * - from a rule, before the rules were bound, that names a contract of its module or a declaration of its module's
   *   designs that the index does not hold;
   * - from a base that a contract extends, directly or through `@data` interfaces, before inheritance was resolved:
   *   a contract, a declaration of a design the index does not hold, or a base the compiler cannot resolve;
   * - from a declaration of a design the index does not hold (no marker, a rejected marker, declared twice, a contract
   *   that is no interface) that has `@invariant` in its text or would inherit as above, once it is a contract.
   * A declaration the index does not hold may be a contract once the error is fixed. Only what is provably no contract
   * lets the number stand: an indexed `@data` declaration with no contract above it, a type of a package or of the
   * project's source, a rule naming nothing declared in its module's designs.
   */
  const stopped = (bound: boolean) => {
    const designOf = new Map(designs.map((design) => [design.sourceFile, design]));
    const same = (entry: { module: string; name: string; location: SourceLocation }, design: DesignSourceFile, name: ts.Identifier | ts.StringLiteral) => {
      const at = design.locate(name.getStart(design.sourceFile));
      return entry.module === design.moduleId && entry.name === name.text && entry.location.file === at.file && entry.location.line === at.line && entry.location.column === at.column;
    };
    /** What the index holds of a name a design declares at its top level: a contract, a data type, or nothing. */
    const indexedAs = (design: DesignSourceFile, name: ts.Identifier | ts.StringLiteral): "contract" | "data" | undefined =>
      indexed.index.contracts.some((contract) => same(contract, design, name)) ? "contract" : indexed.index.data.some((data) => same(data, design, name)) ? "data" : undefined;
    const isContract = (module: string, name: string) => indexed.index.contracts.some((contract) => contract.module === module && contract.name === name);
    /** The names a binding pattern of a variable declares. */
    const boundNames = (name: ts.BindingName): ts.Identifier[] =>
      ts.isIdentifier(name) ? [name] : name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : boundNames(element.name)));
    /**
     * Every name a design declares or re-exports at its top level, with the statement that does: whatever
     * `isDeclarationStatement` covers (interface, type alias, class, enum, function, namespace, `import … =`, an export
     * declaration's names, `export as namespace`), and the variables of a variable statement. Imports only bring names in;
     * `export default` and `export =` name a declaration made elsewhere.
     */
    const declarationsOf = (design: DesignSourceFile): { name: ts.Identifier | ts.StringLiteral; node: ts.Statement }[] =>
      design.sourceFile.statements.flatMap((node): { name: ts.Identifier | ts.StringLiteral; node: ts.Statement }[] => {
        if (ts.isVariableStatement(node)) return node.declarationList.declarations.flatMap((declaration) => boundNames(declaration.name)).map((name) => ({ name, node }));
        if (ts.isExportDeclaration(node)) {
          const clause = node.exportClause;
          const names = !clause ? [] : ts.isNamedExports(clause) ? clause.elements.map((element) => element.name) : [clause.name];
          return names.flatMap((name) => (ts.isIdentifier(name) || ts.isStringLiteral(name) ? [{ name, node }] : []));
        }
        // `export default X` and `export = X` name what is declared elsewhere.
        if (!ts.isDeclarationStatement(node) || ts.isExportAssignment(node)) return [];
        const name = ts.getNameOfDeclaration(node);
        return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? [{ name, node }] : [];
      });
    const checker = overlay.program.getTypeChecker();
    /**
     * Whether a base may bring invariants: a contract, a declaration of a design the index does not hold, or one the
     * compiler cannot resolve; through an indexed `@data` interface, whether one of its bases may.
     */
    const mayBring = (declaration: ts.Declaration, seen: Set<ts.Node>): boolean => {
      // A package's or the project's own types carry no invariants.
      const design = designOf.get(declaration.getSourceFile());
      if (!design) return false;
      if (!((ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration)) && declaration.parent === design.sourceFile)) return true;
      const kind = indexedAs(design, declaration.name);
      if (kind !== "data") return true;
      // A `@data` alias hands on no invariants, whatever it names.
      if (!ts.isInterfaceDeclaration(declaration) || seen.has(declaration)) return false;
      seen.add(declaration);
      return basesMayBring(declaration, seen);
    };
    /** An interface's bases; of a class, which may be meant as an interface, what it extends and implements alike. */
    const basesMayBring = (node: ts.InterfaceDeclaration | ts.ClassLikeDeclaration, seen: Set<ts.Node>): boolean =>
      (node.heritageClauses ?? []).filter((clause) => ts.isClassLike(node) || clause.token === ts.SyntaxKind.ExtendsKeyword).flatMap((clause) => clause.types).some((type) => {
        let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(type.expression) ? type.expression.name : type.expression);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        const declarations = symbol?.declarations ?? [];
        // What a base the compiler cannot resolve would bring is not known.
        if (declarations.length === 0) return true;
        return declarations.some((declaration) => mayBring(declaration, seen));
      });
    // A rule's carrier: a contract of its module (`named`), or a declaration of its module's designs the index does not hold.
    const named = new Set<string>();
    let unknownCarrier = false;
    for (const module of modules) {
      for (const rule of module.documents.flatMap((document) => document.gherkin?.rules ?? [])) {
        if (rule.assumption || !rule.carrier) continue;
        const carrier = rule.carrier.contract;
        if (isContract(module.moduleId, carrier)) named.add(`${module.moduleId}\n${carrier}`);
        else if (designs.some((design) => design.moduleId === module.moduleId && declarationsOf(design).some(({ name }) => name.text === carrier && indexedAs(design, name) === undefined))) unknownCarrier = true;
      }
    }
    const moduleOf = (diagnostic: Diagnostic) => indexed.index.contracts.find((contract) => contract.name === diagnostic.contract && contract.location.file === diagnostic.file)?.module;
    if (!bound) for (let i = diagnostics.length - 1; i >= 0; i--) {
      if (diagnostics[i].code === "W_NO_INVARIANTS" && named.has(`${moduleOf(diagnostics[i])}\n${diagnostics[i].contract}`)) diagnostics.splice(i, 1);
    }
    const open = designs.some((design) => declarationsOf(design).some(({ name, node }) => {
      const kind = indexedAs(design, name);
      if (kind === "data") return false;
      if (kind === undefined && /@invariant\b/.test(node.getFullText(design.sourceFile))) return true;
      return (ts.isInterfaceDeclaration(node) || (kind === undefined && ts.isClassDeclaration(node))) && basesMayBring(node, new Set([node]));
    }));
    if ((!bound && (named.size > 0 || unknownCarrier)) || open) result.invariantsIncomplete = true;
    return done();
  };
  if (failed("E_DESIGN_IMPORT", "E_DESIGN_OUT_OF_SCOPE")) return stopped(false);

  for (const sourceFile of origins.keys()) {
    const found = span("ts.design-diagnostics", () => [...overlay.program.getSyntacticDiagnostics(sourceFile), ...overlay.program.getSemanticDiagnostics(sourceFile)], sourceFile.fileName);
    diagnostics.push(...found.map((diagnostic) => convert("E_TYPESCRIPT", diagnostic)));
  }
  // What a contract inherits is known from the resolved types only, and only types without errors can be relied on.
  if (failed()) return stopped(false);
  const bound = span("gherkin-bind", () => bindGherkinRules(modules, indexed.index, (contract, member) => {
    const design = designs.find(design => design.moduleId === contract.module)!;
    const node = design.sourceFile.statements.find((node): node is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(node) && node.name.text === contract.name);
    return node !== undefined && overlay.program.getTypeChecker().getPropertyOfType(overlay.program.getTypeChecker().getTypeAtLocation(node), member) !== undefined;
  }));
  // A Gherkin promise is an invariant even though no JSDoc tag supplied it.
  for (let i = diagnostics.length - 1; i >= 0; i--) {
    if (diagnostics[i].code === "W_NO_INVARIANTS" && bound.carriers.has(diagnostics[i].contract!)) diagnostics.splice(i, 1);
  }
  diagnostics.push(...bound.diagnostics);
  if (failed()) return stopped(true);
  diagnostics.push(...span("inheritance", () => resolveInheritance(ts, overlay.program.getTypeChecker(), designs, indexed.index, (file) => {
    const id = packages.idOf(file);
    const entry = indexed.index.packages.find((entry) => entry.files.some((selected) => selected.id === id));
    if (!entry || !id) return undefined;
    const packageName = /^((?:@[^/]+\/)?[^@/]+)@[^/]+\//.exec(id)?.[1];
    return packageName ? { kind: "package", module: packageName } : { kind: "project", module: entry.name };
  })));
  const instanceChecker = packageInstanceChecker(ts, overlay.program.getTypeChecker(), packageDeclarationFiles(root, indexed.index));
  for (const contract of indexed.index.contracts.filter(contract => contract.packageInstance)) {
    const file = designs.find(design => design.moduleId === contract.module)!.sourceFile;
    const node = file.statements.find((node): node is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(node) && node.name.text === contract.name)!;
    const type = overlay.program.getTypeChecker().getTypeAtLocation(node);
    const scope = instanceChecker.scope(type);
    if (!scope || overlay.program.getTypeChecker().getSignaturesOfType(type, ts.SignatureKind.Call).length) {
      diagnostics.push({ code: "E_UNSUPPORTED_DECLARATION", severity: "error", message: `${contract.name}: \`@package-instance\` requires one inherited installed-package class type and no call signature`, ...contract.location, contract: contract.name });
    } else contract.packageInstanceMembers = scope.members;
  }
  // A lock holds the package types its declaration depends on, behind design aliases and bases too.
  span("package-locks", () => capturePackageLocks(ts, overlay.program.getTypeChecker(), indexed.index, new Map([...origins].map(([sourceFile, origin]) => [sourceFile, origin.module.moduleId])), (specifier, from) => origins.get(from)?.module.generated.writtenSpecifiers.get(specifier.getStart(from)) ?? specifier.text));

  // The declarations each design names from a package, for its reviewers; the type check has bound them.
  const checker = overlay.program.getTypeChecker();
  span("named-declarations", () => { for (const { specifier, from } of packageSpecifiers) {
    const origin = origins.get(from)!;
    const written = origin.module.generated.writtenSpecifiers.get(specifier.getStart(from)) ?? specifier.text;
    const entry = indexed.index.packages.find((candidate) => candidate.module === origin.module.moduleId && candidate.specifier === written);
    if (!entry) continue;
    const known = new Set(entry.declarations.map((declaration) => `${declaration.id}:${declaration.line}`));
    for (const declaration of namedDeclarations(ts, checker, specifier, entry.names, packages.idOf)) {
      if (!known.has(`${declaration.id}:${declaration.line}`)) entry.declarations.push(declaration);
    }
  } });
  return done();
}

/**
 * Reads the documents of every module. The documents of one module are one
 * design: their blocks make one generated module, in the order of their
 * names, and prose in any of them is the business context of all.
 */
function readDocuments(ts: TypeScript, root: string, designs: readonly DesignSource[], patterns: readonly string[], given: ReadonlyMap<string, string> | undefined, modules: DesignModule[], diagnostics: Diagnostic[]): void {
  if (designs.length === 0) {
    diagnostics.push({
      code: "E_NO_DESIGNS",
      severity: "error",
      message: `no *.cage.mdx matches ${patterns.length > 0 ? patterns.join(", ") : "the designs patterns"}`,
    });
  }
  for (const design of designs) {
    const documents: DesignDocument[] = [];
    let readable = true;
    let hasBusinessContext = false;
    let hasProblems = false;
    for (const sourceFile of design.sourceFiles) {
      const file = toProjectPath(root, sourceFile);
      let source: string;
      try {
        count("file.read", sourceFile);
        source = stripBom(given?.get(sourceFile) ?? readTextFile(sourceFile));
      } catch (cause) {
        diagnostics.push({ code: "E_ENVIRONMENT", severity: "error", message: `cannot read the design document: ${(cause as Error).message}`, file });
        readable = false;
        continue;
      }
      const parsed = parseDesignMdx(source, file);
      diagnostics.push(...parsed.diagnostics);
      hasProblems ||= parsed.diagnostics.length > 0;
      hasBusinessContext ||= parsed.hasBusinessContext;
      documents.push({ file, source, sourceLines: lineStarts(source), blocks: parsed.blocks, ...(parsed.gherkin ? { gherkin: parsed.gherkin } : {}) });
    }
    if (!readable) continue;
    const names = documents.map((document) => document.file);
    // Misplaced or empty blocks are already reported; do not cascade into "missing".
    if (documents.every((document) => document.blocks.length === 0) && !hasProblems) {
      diagnostics.push({
        code: "E_DESIGN_BLOCK_MISSING",
        severity: "error",
        message: `${design.moduleId}: no ts design block in ${names.join(", ")}`,
        file: names[0],
      });
    } else if (!hasBusinessContext && documents.some((document) => document.blocks.length > 0)) {
      diagnostics.push({
        code: "W_BUSINESS_CONTEXT_MISSING",
        severity: "warning",
        message: `${design.moduleId}: no prose outside the code blocks`,
        file: names[0],
      });
    }
    modules.push({
      ...design,
      documents,
      virtualPath: toProjectPath(root, design.virtualFile),
      generated: buildGeneratedModule(
        documents.map((document) => ({ name: path.posix.basename(document.file), blocks: document.blocks, replacements: specifierReplacements(ts, document.blocks) })),
      ),
    });
  }
}

/**
 * How the virtual module spells the module specifiers of a document. A design
 * imports another design by one of its documents: `../quota/quota.cage.mdx`,
 * or through a path alias. The compiler is given the other module's virtual
 * file instead, `../quota/.cage/design.ts`. And a relative specifier is
 * written for the document's directory while the virtual file lives in
 * `.cage/` below it, so it gets a `../` in front. What is not relative (bare
 * names, path aliases) is the same from anywhere.
 */
function specifierReplacements(ts: TypeScript, blocks: readonly DesignBlock[]): Map<number, Replacement[]> {
  const replacements = new Map<number, Replacement[]>();
  blocks.forEach((block, order) => {
    const text = block.lines.map((line) => line.text).join("\n");
    const sourceFile = ts.createSourceFile("block.ts", text, ts.ScriptTarget.Latest, false);
    for (const statement of sourceFile.statements) {
      const specifier = (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier)) continue;
      const relative = /^\.\.?\//.test(specifier.text);
      const isDocument = specifier.text.endsWith(DESIGN_SUFFIX);
      if (!relative && !isDocument) continue;
      const toModule = isDocument ? `${path.posix.dirname(specifier.text)}/${CAGE_DIRECTORY}/${VIRTUAL_FILE_NAME}` : specifier.text;
      const rewritten = relative ? `../${toModule}` : toModule;
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(specifier.getStart(sourceFile) + 1);
      replacements.set(order, [...(replacements.get(order) ?? []), { line, column: character, length: specifier.text.length, text: rewritten, original: specifier.text }]);
    }
  });
  return replacements;
}

/** Problems of the compiler setup, as diagnostics of the project's tsconfig unless the compiler names another file. */
export function environmentDiagnostics(convert: Converter, tsconfig: string, found: readonly ts.Diagnostic[]): Diagnostic[] {
  return found.map((diagnostic) => {
    const converted = convert("E_ENVIRONMENT", diagnostic);
    return { ...converted, file: converted.file ?? tsconfig, message: `TypeScript configuration: ${converted.message}` };
  });
}

/** Text given to the compiler and the design it was extracted from. */
export interface Origin {
  module: DesignModule;
  extracted: ExtractedText;
}

/** The document and position of an offset of extracted text; undefined for text that was not copied from a block. */
function authoredPosition({ module, extracted }: Origin, offset: number): (Position & { file: string }) | undefined {
  const source = toSourceOffset(extracted, offset);
  if (source === undefined) return undefined;
  const document = module.documents[source.document];
  return { file: document.file, ...positionAt(document.sourceLines, source.offset) };
}

type Location = Pick<Diagnostic, "file" | "line" | "column" | "endLine" | "endColumn">;
export type Converter = (code: string, diagnostic: ts.Diagnostic) => Diagnostic;

/**
 * Converts compiler diagnostics. Positions in extracted text are mapped to
 * the authored MDX; positions that were not copied from a block (header,
 * separators) keep only the document and are marked in the message.
 */
export function createConverter(ts: TypeScript, root: string, program: ts.Program | undefined, origins: ReadonlyMap<ts.SourceFile, Origin>): Converter {
  const locate = (file: ts.SourceFile | undefined, start: number | undefined, length = 0): Location & { unmapped?: boolean } => {
    if (!file) return {};
    const origin = origins.get(file);
    if (!origin) {
      // The compiler's library lives wherever it is installed; keep reports machine-independent.
      const name = program?.isSourceFileDefaultLibrary(file) ? `typescript/lib/${path.basename(file.fileName)}` : toProjectPath(root, file.fileName);
      if (start === undefined) return { file: name };
      const from = ts.getLineAndCharacterOfPosition(file, start);
      const to = ts.getLineAndCharacterOfPosition(file, start + length);
      return { file: name, line: from.line + 1, column: from.character + 1, endLine: to.line + 1, endColumn: to.character + 1 };
    }
    const from = start === undefined ? undefined : authoredPosition(origin, start);
    // Header and separators belong to no document; the first one stands for the module.
    if (start === undefined || !from) return { file: origin.module.documents[0].file, unmapped: start !== undefined };
    const to = authoredPosition(origin, start + length);
    return to ? { ...from, endLine: to.line, endColumn: to.column } : from;
  };

  // The compiler names a type that is ambiguous by the absolute path of its module; the report keeps paths from the project root.
  // Only where a path starts: the same characters in the middle of another path are not the project root.
  const rootPath = new RegExp(`(?<![\\w./-])${`${root.split(path.sep).join("/")}/`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g");
  const text = (message: string | ts.DiagnosticMessageChain) => ts.flattenDiagnosticMessageText(message, "\n").replace(rootPath, "");

  return (code, diagnostic) => {
    const { unmapped, ...location } = locate(diagnostic.file, diagnostic.start, diagnostic.length);
    const message = text(diagnostic.messageText);
    const related = diagnostic.relatedInformation?.map((info) => {
      const { unmapped: _, ...at } = locate(info.file, info.start, info.length);
      return { message: text(info.messageText), ...at };
    });
    return {
      code,
      severity: diagnostic.category === ts.DiagnosticCategory.Error ? "error" : "warning",
      message: unmapped ? `${message} (outside the authored ts design blocks)` : message,
      ...location,
      tsCode: diagnostic.code,
      ...(related?.length ? { related } : {}),
    };
  };
}

/**
 * Every block is checked on its own, before anything is compiled together.
 * It must be complete TypeScript: a declaration or comment left open would
 * otherwise silently absorb the next block. And it must not start with a
 * `/// <reference>` directive, which would add files, packages or libraries
 * to the program, or take the default library out of it, past the import rules.
 */
function checkBlocks(ts: TypeScript, root: string, modules: readonly DesignModule[]): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const files = new Map<string, Origin>();
  for (const module of modules) {
    let order = 0;
    for (const [index, document] of module.documents.entries()) {
      for (const block of document.blocks) {
        const origin: Origin = { module, extracted: extractBlock(block, index) };
        order += 1;
        files.set(path.join(path.dirname(module.virtualFile), `block-${order}.ts`), origin);
        const { text } = origin.extracted;
        for (const comment of ts.getLeadingCommentRanges(text, 0) ?? []) {
          if (!/^\/\/\/\s*<reference\b/.test(text.slice(comment.pos, comment.end))) continue;
          diagnostics.push({
            code: "E_DESIGN_IMPORT",
            severity: "error",
            message: "`/// <reference>` in a ts design block",
            ...authoredPosition(origin, comment.pos),
          });
        }
      }
    }
  }
  const { program } = createOverlayProgram(ts, syntaxOnlyOptions, new Map([...files].map(([fileName, origin]) => [fileName, origin.extracted.text])));
  const origins = new Map([...files].map(([fileName, origin]) => [requireSourceFile(program, fileName), origin]));
  const convert = createConverter(ts, root, program, origins);
  for (const sourceFile of origins.keys()) diagnostics.push(...program.getSyntacticDiagnostics(sourceFile).map((diagnostic) => convert("E_TYPESCRIPT", diagnostic)));
  return diagnostics;
}
