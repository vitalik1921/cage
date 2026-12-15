import path from "node:path";
import type { Heading, Nodes, Root } from "mdast";
import remarkMdx from "remark-mdx";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { DesignIndex, SourceLocation } from "./design-model.ts";
import type { Diagnostic } from "./diagnostic.ts";
import { readTextFile } from "./file-view.ts";
import { insideRoot, lineStarts, positionAt, stripBom } from "./location.ts";

/**
 * The navigation document: one opt-in Markdown file at this path under the project root. It is outside every design
 * pattern (`**` does not enter dot directories), it is no configuration key, and nothing in it is review or lock
 * material: it says where to look for contracts, it promises nothing.
 */
export const CONTEXT_FILE = ".cage/context.md";

/** A `[text](cage:Name)` link: its text, the name after `cage:` as written (decoded), and where the link starts. */
export interface ContextLink {
  text: string;
  target: string;
  location: SourceLocation;
}

/**
 * A part of the document under one heading, up to the next heading of any level: its title, its level (`#` is 1), the
 * titles of the headings of lower level above it from level 2 on, its text as written (trimmed, `\n` line endings) and
 * its links in document order.
 */
export interface ContextSection {
  title: string;
  level: number;
  path: string[];
  text: string;
  location: SourceLocation;
  links: ContextLink[];
}

/**
 * The parsed document. `overview`: the first heading when it is a level-1 heading, with its text, together with any text
 * before it; or, without a leading level-1 heading, the text before the first heading (title and location null); null
 * when there is neither. Every other heading is a section, in document order.
 */
export interface NavigationDocument {
  file: string;
  overview: { title: string | null; text: string; location: SourceLocation | null; links: ContextLink[] } | null;
  sections: ContextSection[];
  /** The `[text](term:Id)` links of the whole document, in document order: names of `.cage/glossary.md`, checked only when it exists. */
  termLinks: ContextLink[];
}

// Plain CommonMark: the document is Markdown, not MDX, so `<` and `{` in prose are text. Parsed, never rendered.
const processor = unified().use(remarkParse);

/** The text of a node as a reader sees it: text, inline code and the text of its children. */
export const plainText = (node: Nodes): string =>
  node.type === "text" || node.type === "inlineCode" ? node.value : "children" in node ? (node.children as Nodes[]).map(plainText).join("") : "";

/**
 * Parses the navigation document. Links are taken from the document's syntax tree: an inline link, an autolink
 * (`<cage:Name>`) or a reference link whose definition is a `cage:` destination. Code blocks, inline code and HTML have
 * no links in that tree, so an example inside code is never a link. `source` may start with a byte order mark.
 */
export function parseNavigation(text: string, file = CONTEXT_FILE): NavigationDocument {
  const source = stripBom(text);
  const starts = lineStarts(source);
  const at = (offset: number): SourceLocation => ({ file, ...positionAt(starts, offset) });
  const tree: Root = processor.parse(source);

  const linksOf = linkCollector(tree, "cage:", at);
  const body = (from: number, to: number) => source.slice(from, to).replace(/\r\n?/g, "\n").trim();

  // The document split at its top-level headings; a heading inside a list or a quote is part of the text around it.
  const headings = tree.children.filter((node): node is Heading => node.type === "heading");
  const nodesBetween = (from: number, to: number) => tree.children.filter((node) => node.type !== "heading" && node.position!.start.offset! >= from && node.position!.start.offset! < to);
  const firstStart = headings[0]?.position!.start.offset! ?? source.length;
  const preamble = { text: body(0, firstStart), links: [] as ContextLink[] };
  for (const node of nodesBetween(0, firstStart)) linksOf(node, preamble.links);

  const parts = headings.map((heading, index) => {
    const start = heading.position!.start.offset!;
    const end = heading.position!.end.offset!;
    const next = headings[index + 1]?.position!.start.offset! ?? source.length;
    const links: ContextLink[] = [];
    linksOf(heading, links);
    for (const node of nodesBetween(end, next)) linksOf(node, links);
    return { title: plainText(heading).replace(/\s+/g, " ").trim(), level: heading.depth, text: body(end, next), location: at(start), links };
  });

  const leading = parts[0]?.level === 1 ? parts.shift()! : undefined;
  const overviewText = [preamble.text, leading?.text ?? ""].filter((piece) => piece !== "").join("\n\n");
  const overview = leading || preamble.text !== "" || preamble.links.length > 0
    ? { title: leading?.title ?? null, text: overviewText, location: leading?.location ?? null, links: [...preamble.links, ...(leading?.links ?? [])] }
    : null;

  const above: { level: number; title: string }[] = [];
  const sections = parts.map((part): ContextSection => {
    while (above.length > 0 && above.at(-1)!.level >= part.level) above.pop();
    const section = { ...part, path: above.filter((heading) => heading.level >= 2).map((heading) => heading.title) };
    above.push({ level: part.level, title: part.title });
    return section;
  });
  const termLinks: ContextLink[] = [];
  linkCollector(tree, "term:", at)(tree, termLinks);
  return { file, overview, sections, termLinks };
}

/**
 * A function that adds the links of a node and its descendants whose destination has the scheme (given in lower case,
 * with its colon; matched in any case, as a URI scheme is): inline links, autolinks, and reference links whose
 * definition, anywhere in the tree, has that destination. Code and HTML hold no link nodes, so an example in code is
 * never a link. `at` turns an offset of the parsed text into a location.
 */
export function linkCollector(tree: Root, scheme: string, at: (offset: number) => SourceLocation): (node: Nodes, into: ContextLink[]) => void {
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: Nodes) => {
    if (node.type === "definition") {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    } else if ("children" in node) for (const child of node.children as Nodes[]) collectDefinitions(child);
  };
  collectDefinitions(tree);
  const linksOf = (node: Nodes, into: ContextLink[]) => {
    const url = node.type === "link" ? node.url : node.type === "linkReference" ? definitions.get(node.identifier) : undefined;
    if (url !== undefined && url.slice(0, scheme.length).toLowerCase() === scheme) {
      into.push({ text: plainText(node).trim(), target: decoded(url.slice(scheme.length)), location: at(node.position!.start.offset!) });
    }
    if ("children" in node) for (const child of node.children as Nodes[]) linksOf(child, into);
  };
  return linksOf;
}

/** A destination is percent-encoded by the parser where it is not ASCII; the name is what the author wrote. */
export function decoded(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * Reads `.cage/context.md` under the root, through the check's file layer (so the gate records it as an input and
 * `--staged` reads the index's copy). Null when there is no such file; a file that is there and cannot be read is an
 * `E_ENVIRONMENT`.
 */
export function readNavigation(root: string): { navigation: NavigationDocument | null; diagnostics: Diagnostic[] } {
  // The project's boundary is its real path, as for review material: a link out of the project is never read.
  if (!insideRoot(root, CONTEXT_FILE)) {
    return { navigation: null, diagnostics: [{ code: "W_OUTSIDE_ROOT", severity: "warning", message: `${CONTEXT_FILE}: symbolic link out of the project`, file: CONTEXT_FILE }] };
  }
  let text: string;
  try {
    text = readTextFile(path.join(root, CONTEXT_FILE));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { navigation: null, diagnostics: [] };
    return { navigation: null, diagnostics: [{ code: "E_ENVIRONMENT", severity: "error", message: `cannot read ${CONTEXT_FILE}: ${(cause as Error).message}`, file: CONTEXT_FILE }] };
  }
  return { navigation: parseNavigation(text), diagnostics: [] };
}

/** Every link of the document, in document order: the overview's, then each section's. */
export const allLinks = (navigation: NavigationDocument): ContextLink[] => [...(navigation.overview?.links ?? []), ...navigation.sections.flatMap((section) => section.links)];

/** What a well-formed link may name: a TypeScript identifier, as a contract, family or data type is named. */
const NAME = /^[\p{ID_Start}$_][\p{ID_Continue}$‌‍]*$/u;

/** A declaration a link can name. */
export interface LinkTarget {
  kind: "contract" | "family" | "data";
  name: string;
  module: string;
  location: SourceLocation;
}

/** The declarations of the designs a name can stand for: contracts and families (unique by name) and data types (unique per module). */
export function targetsNamed(index: DesignIndex, name: string): LinkTarget[] {
  return [
    ...index.contracts.filter((contract) => contract.name === name).map((contract) => ({ kind: contract.family ? "family" as const : "contract" as const, name, module: contract.module, location: contract.location })),
    ...index.data.filter((data) => data.name === name).map((data) => ({ kind: "data" as const, name, module: data.module, location: data.location })),
  ];
}

/**
 * The links that do not name exactly one declaration of the designs: `E_CONTEXT_LINK` at the link's start, one per
 * link, in document order. A link with no name or a name that is not an identifier is malformed; a name no contract,
 * family or data type has is unknown; a name several declarations have (data types of one name in several modules, a
 * contract and a data type) is ambiguous, with the declarations as related locations. Call it only with designs that
 * were indexed without errors: a rejected declaration would make a sound link look unknown.
 */
export function validateLinks(navigation: NavigationDocument, index: DesignIndex): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const link of allLinks(navigation)) {
    const problem = (message: string, related?: Diagnostic["related"]): Diagnostic => ({ code: "E_CONTEXT_LINK", severity: "error", message, ...link.location, ...(related ? { related } : {}) });
    if (link.target === "") diagnostics.push(problem("`cage:` names no declaration"));
    else if (!NAME.test(link.target)) diagnostics.push(problem(`\`cage:${link.target}\`: not a contract or data type name`));
    else {
      const targets = targetsNamed(index, link.target);
      if (targets.length === 0) diagnostics.push(problem(`\`cage:${link.target}\`: no such contract or data type`));
      else if (targets.length > 1) diagnostics.push(problem(`\`cage:${link.target}\`: ${targets.length} declarations have this name`, targets.map((target) => ({ message: `${target.kind} ${target.name} in ${target.module}`, ...target.location }))));
    }
  }
  return diagnostics;
}

/** A term a module's design defines under its `## Glossary`: the bold term, its definition, where the item starts. */
export interface ModuleTerm {
  term: string;
  definition: string;
  location: SourceLocation;
  /** Where the term is defined: `module`, a module's own `## Glossary`. */
  scope: "module";
}

/**
 * An entry of the shared glossary `.cage/glossary.md` that a `term:` link names: its canonical ID, its definition as
 * written, its aliases and recorded distinctions (the other entry's ID, resolved where it resolves, and the reason), its
 * namespace (null: global) and the place of its heading.
 */
export interface SharedTerm {
  term: string;
  definition: string;
  aliases: string[];
  distinctFrom: { term: string; reason: string }[];
  scope: "shared";
  namespace: string | null;
  location: SourceLocation;
}

export type ContextTerm = ModuleTerm | SharedTerm;

const mdxProcessor = unified().use(remarkParse).use(remarkMdx);

/**
 * The terms of a design document's `## Glossary` (the heading matched case-insensitively, up to the next heading of level
 * 1 or 2): each list item that starts with a bold term, its definition the rest of the item's first paragraph with a
 * leading `:`, `—`, `–` or `-` taken off. A document that does not parse has none (`check` reports it).
 */
export function glossaryOf(file: string, text: string): ModuleTerm[] {
  const source = stripBom(text);
  let tree: Root;
  try {
    tree = mdxProcessor.parse(source);
  } catch {
    return [];
  }
  const starts = lineStarts(source);
  const terms: ModuleTerm[] = [];
  let inGlossary = false;
  for (const node of tree.children) {
    if (node.type === "heading" && node.depth <= 2) {
      inGlossary = node.depth === 2 && plainText(node).trim().toLowerCase() === "glossary";
      continue;
    }
    if (!inGlossary || node.type !== "list") continue;
    for (const item of node.children) {
      const paragraph = item.children[0];
      if (paragraph?.type !== "paragraph" || paragraph.children[0]?.type !== "strong") continue;
      const [strong, ...rest] = paragraph.children;
      const term = plainText(strong).replace(/\s+/g, " ").trim();
      const definition = rest.map(plainText).join("").replace(/\s+/g, " ").trim().replace(/^[:—–-]\s*/u, "");
      if (term !== "") terms.push({ term, definition, location: { file, ...positionAt(starts, item.position!.start.offset!) }, scope: "module" });
    }
  }
  return terms;
}
