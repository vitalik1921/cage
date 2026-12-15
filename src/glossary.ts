import path from "node:path";
import type { ListItem, Nodes, Paragraph, Root } from "mdast";
import remarkMdx from "remark-mdx";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { decoded, linkCollector, plainText, type ContextLink, type NavigationDocument } from "./context.ts";
import type { SourceLocation } from "./design-model.ts";
import type { DesignDocument } from "./design-phase.ts";
import type { Diagnostic } from "./diagnostic.ts";
import { readTextFile } from "./file-view.ts";
import { insideRoot, lineStarts, positionAt, stripBom } from "./location.ts";

/**
 * The shared glossary: one opt-in Markdown file at this path under the project root, beside the navigation document.
 * It is no configuration key and no review or lock material: it defines names that several modules share, and it is
 * checked only for what its structure states explicitly.
 */
export const GLOSSARY_FILE = ".cage/glossary.md";

/** A name of the glossary: a letter or `_`, then letters, combining marks, digits, `_` or `-`. */
const NAME = /^[\p{L}_][\p{L}\p{M}\p{N}_-]*$/u;

/** An entry's ID split into its namespace (null: global) and its name; null when the text is no ID (`Name` or `Namespace.Name`). */
export function splitId(id: string): { namespace: string | null; name: string } | null {
  const parts = id.split(".");
  if (parts.length > 2 || !parts.every((part) => NAME.test(part))) return null;
  return parts.length === 2 ? { namespace: parts[0], name: parts[1] } : { namespace: null, name: parts[0] };
}

/** A recorded decision that an entry means something other than another: the other's ID or alias as written, the reason, the place. */
export interface Distinction {
  target: string;
  reason: string;
  location: SourceLocation;
}

/**
 * One entry: a `##` heading whose text is its canonical ID, the text under it up to the next heading of level 1 or 2 as
 * its definition (field items taken out), and the field items `Aliases: A, B` and `Distinct from: Id — reason`.
 */
export interface GlossaryEntry {
  id: string;
  namespace: string | null;
  name: string;
  definition: string;
  aliases: { name: string; location: SourceLocation }[];
  distinctFrom: Distinction[];
  location: SourceLocation;
}

export interface Glossary {
  file: string;
  entries: GlossaryEntry[];
  /** What the text itself gets wrong: a heading that is no ID, an alias that is no name, a field out of place, and the like. */
  problems: Diagnostic[];
  /** The `term:` links of the glossary's own text, in document order, but those that are a distinction's target. */
  links: ContextLink[];
}

const processor = unified().use(remarkParse);
const mdxProcessor = unified().use(remarkParse).use(remarkMdx);

const problem = (message: string, location: SourceLocation, related?: Diagnostic["related"]): Diagnostic => ({ code: "E_GLOSSARY", severity: "error", message, ...location, ...(related ? { related } : {}) });

/**
 * A field's label at the start of a paragraph, in any case, plain or bold: `Aliases:` (or `Alias:`), `Distinct from:`,
 * `**Aliases:**`, `**Aliases**:`.
 */
const LABEL = /^(\*\*|__)?(alias(?:es)?|distinct[ \t]+from)[ \t]*(?::[ \t]*\1|\1[ \t]*:)/i;

/**
 * Parses the glossary: plain Markdown (`remark-parse`, not MDX), in one pass over the top-level blocks. Every top-level
 * `##` heading starts an entry; a `#` heading and its text are a title, no entry; a heading of level 3 or more is part
 * of the entry's definition. Text before the first `##` is not read. A field is an item of a top-level list of the entry
 * whose paragraph starts with a field's label; the item is no part of the definition and holds that one paragraph. A
 * paragraph that starts with a label anywhere else in an entry is reported, never silently taken as text. Code holds no
 * field and no link. `text` may start with a byte order mark.
 */
export function parseGlossary(text: string, file = GLOSSARY_FILE): Glossary {
  const source = stripBom(text);
  const starts = lineStarts(source);
  const at = (offset: number): SourceLocation => ({ file, ...positionAt(starts, offset) });
  const tree: Root = processor.parse(source);
  const entries: GlossaryEntry[] = [];
  const problems: Diagnostic[] = [];
  const links: ContextLink[] = [];
  linkCollector(tree, "term:", at)(tree, links);
  const targetLinks = new Set<number>();
  const frontMatter = /^---[ \t]*\r?\n/.test(source);

  let current: { entry: GlossaryEntry; from: number; definition: string } | null = null;
  const close = (to: number) => {
    if (!current) return;
    current.definition += source.slice(current.from, to);
    current.entry.definition = current.definition.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
    entries.push(current.entry);
    current = null;
  };
  /** Reports every paragraph in the node that starts with a field's label: it is no field where it stands. */
  const misplaced = (node: Nodes) => {
    if (node.type === "paragraph" && LABEL.test(raw(node))) problems.push(problem(`\`${current!.entry.id}\`: \`${LABEL.exec(raw(node))![0].replace(/[*_]/g, "").trim()}\` is no field here: a field must be a top-level list item of the entry`, at(node.position!.start.offset!)));
    else if ("children" in node) for (const child of node.children as Nodes[]) misplaced(child);
  };
  const raw = (node: Nodes) => source.slice(node.position!.start.offset!, node.position!.end.offset!);

  for (const [index, node] of tree.children.entries()) {
    const start = node.position!.start.offset!;
    if (node.type === "heading" && node.depth <= 2) {
      close(start);
      if (node.depth !== 2) continue;
      const id = plainText(node).replace(/\s+/g, " ").trim();
      const split = splitId(id);
      if (!split) {
        const setext = source[start] !== "#";
        const hint = !setext ? "" : frontMatter && tree.children.slice(0, index).every((before) => before.type === "thematicBreak")
          ? "; front matter is not supported: a `---` line under text makes the text a heading"
          : "; a line of `---` under text makes the text a heading: leave a blank line before it";
        problems.push(problem(`\`## ${id}\`: not a term ID; write Name or Namespace.Name, letters, digits, _ and -${hint}`, at(start)));
        continue;
      }
      current = { entry: { id, ...split, definition: "", aliases: [], distinctFrom: [], location: at(start) }, from: node.position!.end.offset!, definition: "" };
      continue;
    }
    if (!current) continue;
    const open: { entry: GlossaryEntry; from: number; definition: string } = current;
    if (node.type !== "list") {
      misplaced(node);
      continue;
    }
    for (const item of node.children) {
      if (!readField(item, source, at, open.entry, problems, targetLinks)) {
        for (const child of item.children) misplaced(child);
        continue;
      }
      // A field item is cut out of the definition.
      open.definition += source.slice(open.from, item.position!.start.offset!);
      open.from = item.position!.end.offset!;
    }
  }
  close(source.length);
  return { file, entries, problems, links: links.filter((link) => !targetLinks.has(offsetKey(link.location))) };
}

const offsetKey = (location: SourceLocation) => location.line * 1_000_000 + location.column;

/** Reads one list item as a field into the entry; false when the item is no field. */
function readField(item: ListItem, source: string, at: (offset: number) => SourceLocation, entry: GlossaryEntry, problems: Diagnostic[], targetLinks: Set<number>): boolean {
  const paragraph = item.children[0];
  if (paragraph?.type !== "paragraph") return false;
  const from = paragraph.position!.start.offset!;
  const raw = source.slice(from, paragraph.position!.end.offset!);
  const label = LABEL.exec(raw);
  if (!label) return false;
  const name = label[2].toLowerCase().startsWith("alias") ? "Aliases:" : "Distinct from:";
  // A field is one paragraph: what follows it in the item would be neither definition nor field.
  if (item.children.length > 1) problems.push(problem(`\`${entry.id}\`: \`${name}\` holds one paragraph; write the rest on its line, or in the definition`, at(item.children[1].position!.start.offset!)));
  readValue(paragraph, label[0].length, name, source, at, entry, problems, targetLinks);
  return true;
}

function readValue(paragraph: Paragraph, labelLength: number, name: string, source: string, at: (offset: number) => SourceLocation, entry: GlossaryEntry, problems: Diagnostic[], targetLinks: Set<number>): void {
  const from = paragraph.position!.start.offset!;
  const restAt = from + labelLength;
  const rest = source.slice(restAt, paragraph.position!.end.offset!);
  if (name === "Aliases:") {
    // Comma-separated names, each at its own place.
    let offset = 0;
    for (const piece of rest.split(",")) {
      const lead = piece.length - piece.trimStart().length;
      const alias = piece.trim();
      const location = at(restAt + offset + (alias === "" ? 0 : lead));
      offset += piece.length + 1;
      if (!NAME.test(alias)) problems.push(problem(alias === "" ? `\`${entry.id}\`: an empty alias` : `\`${entry.id}\`: alias \`${alias}\` is not a name; an alias is a bare name in its entry's namespace`, location));
      // An alias that is the entry's own name, or listed twice, says nothing more: taken once, or not at all.
      else if (alias !== entry.name && !entry.aliases.some((other) => other.name === alias)) entry.aliases.push({ name: alias, location });
    }
    return;
  }
  const lead = rest.length - rest.trimStart().length;
  const body = rest.trimStart();
  const location = at(restAt + lead);
  // The target: an ID as written, or a `[text](term:Id)` link to it.
  const link = /^\[[^\]\n]*\]\(\s*<?term:([^)\s>]*)>?\s*\)/i.exec(body);
  const target = link ? decoded(link[1]) : /^[^\s(,;:—–]+/u.exec(body)?.[0] ?? "";
  if (link) targetLinks.add(offsetKey(location));
  const after = body.slice(link ? link[0].length : target.length);
  if (target === "") {
    problems.push(problem(`\`${entry.id}\`: \`Distinct from:\` names no entry`, location));
    return;
  }
  if (/^\s*,/.test(after)) {
    problems.push(problem(`\`${entry.id}\`: \`Distinct from:\` names one entry per item; write one item for each`, location));
    return;
  }
  let reason = after.replace(/\s+/g, " ").trim().replace(/^[—–:-]\s*/u, "");
  if (reason.startsWith("(") && reason.endsWith(")")) reason = reason.slice(1, -1).trim();
  entry.distinctFrom.push({ target, reason, location });
}

/**
 * Reads `.cage/glossary.md` under the root through the check's file layer, as the navigation document is read. Null
 * when there is no such file; a file that is there and cannot be read is `E_ENVIRONMENT`; a link out of the project is
 * not read (`W_OUTSIDE_ROOT`).
 */
export function readGlossary(root: string): { glossary: Glossary | null; diagnostics: Diagnostic[] } {
  if (!insideRoot(root, GLOSSARY_FILE)) {
    return { glossary: null, diagnostics: [{ code: "W_OUTSIDE_ROOT", severity: "warning", message: `${GLOSSARY_FILE}: symbolic link out of the project`, file: GLOSSARY_FILE }] };
  }
  let text: string;
  try {
    text = readTextFile(path.join(root, GLOSSARY_FILE));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { glossary: null, diagnostics: [] };
    return { glossary: null, diagnostics: [{ code: "E_ENVIRONMENT", severity: "error", message: `cannot read ${GLOSSARY_FILE}: ${(cause as Error).message}`, file: GLOSSARY_FILE }] };
  }
  return { glossary: parseGlossary(text), diagnostics: [] };
}

/** The entries of each name of each namespace, by ID and by alias: built once per glossary. */
const indexes = new WeakMap<Glossary, Map<string, GlossaryEntry[]>>();
const key = (namespace: string | null, name: string) => `${namespace ?? ""}\u0000${name}`;
function indexOf(glossary: Glossary): Map<string, GlossaryEntry[]> {
  let index = indexes.get(glossary);
  if (!index) {
    index = new Map();
    for (const entry of glossary.entries) {
      for (const name of [entry.name, ...entry.aliases.map((alias) => alias.name)]) {
        const list = index.get(key(entry.namespace, name));
        if (!list) index.set(key(entry.namespace, name), [entry]);
        else if (!list.includes(entry)) list.push(entry);
      }
    }
    indexes.set(glossary, index);
  }
  return index;
}

/**
 * The entries a reference names: those whose ID is the reference, and those of the reference's namespace (global for a
 * bare name) with the reference's name as an alias, in document order. A bare name never reaches into a namespace, a
 * qualified one never falls back to the global namespace, and case counts. One entry: the reference resolves; none:
 * unknown; several: ambiguous.
 */
export function resolveTerm(glossary: Glossary, reference: string): GlossaryEntry[] {
  const split = splitId(reference);
  if (!split) return [];
  return indexOf(glossary).get(key(split.namespace, split.name)) ?? [];
}

const before = (a: SourceLocation, b: SourceLocation) => a.line < b.line || (a.line === b.line && a.column < b.column);
const byPlace = (a: SourceLocation, b: SourceLocation) => (before(a, b) ? -1 : before(b, a) ? 1 : 0);
const place = (location: SourceLocation) => `${location.file}:${location.line}:${location.column}`;

/**
 * The glossary's structural errors, `E_GLOSSARY`, in document order: the text's own problems; a name claimed twice in
 * one namespace — an ID two entries have, an alias two entries own, an alias that is another entry's name — at the
 * later claim, with the earlier ones as related locations, also where the two differ only in case; and a `Distinct
 * from:` that names no entry, several, or its own. Different or identical definitions are never compared.
 */
export function validateGlossary(glossary: Glossary): Diagnostic[] {
  const diagnostics = [...glossary.problems];
  type Claim = { entry: GlossaryEntry; as: "id" | "alias"; text: string; location: SourceLocation };
  // Claims by name, case folded: a name that differs from another only in case is almost certainly the same name.
  const claims = new Map<string, Claim[]>();
  for (const entry of glossary.entries) {
    const own: Claim[] = [{ entry, as: "id", text: entry.name, location: entry.location }, ...entry.aliases.map((alias) => ({ entry, as: "alias" as const, text: alias.name, location: alias.location }))];
    for (const claim of own) {
      const folded = key(entry.namespace?.toLowerCase() ?? null, claim.text.toLowerCase());
      const list = claims.get(folded);
      if (list) list.push(claim);
      else claims.set(folded, [claim]);
    }
  }
  const scope = (namespace: string | null) => namespace === null ? "the global namespace" : `namespace ${namespace}`;
  const named = (claim: Claim) => claim.as === "id" ? `\`${claim.entry.id}\`` : `alias \`${claim.text}\` of \`${claim.entry.id}\``;
  for (const list of claims.values()) {
    if (list.length < 2) continue;
    const ordered = [...list].sort((a, b) => byPlace(a.location, b.location));
    for (const [index, claim] of ordered.entries()) {
      const earlier = ordered.slice(0, index).filter((other) => other.entry !== claim.entry);
      if (earlier.length === 0) continue;
      const first = earlier.find((other) => other.text === claim.text && other.entry.namespace === claim.entry.namespace) ?? earlier[0];
      const related = earlier.map((other) => ({ message: other.as === "id" ? `entry ${other.entry.id}` : `alias ${other.text} of ${other.entry.id}`, ...other.location }));
      const message = first.text !== claim.text || first.entry.namespace !== claim.entry.namespace
        ? `${claim.as === "id" ? `term ID \`${claim.entry.id}\`` : `alias \`${claim.text}\` of \`${claim.entry.id}\``} differs only in case from ${named(first)}`
        : claim.as === "id"
          ? first.as === "id"
            ? `duplicate term ID \`${claim.entry.id}\`: defined at ${place(first.location)} too`
            : `term ID \`${claim.entry.id}\` is an alias of \`${first.entry.id}\` in ${scope(claim.entry.namespace)}`
          : first.as === "id"
            ? `alias \`${claim.text}\` of \`${claim.entry.id}\` is the ID of \`${first.entry.id}\``
            : `alias \`${claim.text}\` of \`${claim.entry.id}\` is an alias of \`${first.entry.id}\` too, in ${scope(claim.entry.namespace)}`;
      diagnostics.push(problem(message, claim.location, related));
    }
  }
  for (const entry of glossary.entries) {
    for (const distinction of entry.distinctFrom) {
      const targets = resolveTerm(glossary, distinction.target);
      const what = `\`${entry.id}\`: \`Distinct from: ${distinction.target}\``;
      if (!splitId(distinction.target)) diagnostics.push(problem(`${what} is not a term ID`, distinction.location));
      else if (targets.length === 0) diagnostics.push(problem(`${what} names no entry`, distinction.location));
      else if (targets.length > 1) diagnostics.push(problem(`${what} names ${targets.length} entries`, distinction.location, targets.map((target) => ({ message: `entry ${target.id}`, ...target.location }))));
      else if (targets[0] === entry) diagnostics.push(problem(`${what} names the entry itself`, distinction.location));
    }
  }
  return diagnostics.sort((a, b) => byPlace(locationOf(a), locationOf(b)));
}

const locationOf = (diagnostic: Diagnostic): SourceLocation => ({ file: diagnostic.file ?? "", line: diagnostic.line ?? 0, column: diagnostic.column ?? 0 });

/** The `[text](term:Id)` links of a design document's prose (MDX), in document order; none when it does not parse. */
export function designTermLinks(document: Pick<DesignDocument, "file" | "source">): ContextLink[] {
  let tree: Root;
  try {
    tree = mdxProcessor.parse(document.source);
  } catch {
    return [];
  }
  const starts = lineStarts(document.source);
  const links: ContextLink[] = [];
  linkCollector(tree, "term:", (offset) => ({ file: document.file, ...positionAt(starts, offset) }))(tree as Nodes, links);
  return links;
}

/** The links that do not name exactly one entry: `E_TERM_LINK` at the link's start, one per link, in the order given. */
export function validateTermLinks(glossary: Glossary, links: readonly ContextLink[]): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const link of links) {
    const report = (message: string, related?: Diagnostic["related"]) => diagnostics.push({ code: "E_TERM_LINK", severity: "error", message, ...link.location, ...(related ? { related } : {}) });
    if (link.target === "") report("`term:` names no term");
    else if (!splitId(link.target)) report(`\`term:${link.target}\`: not a term ID (Name or Namespace.Name)`);
    else {
      const targets = resolveTerm(glossary, link.target);
      if (targets.length === 0) report(`\`term:${link.target}\`: no such term in ${GLOSSARY_FILE}`);
      else if (targets.length > 1) report(`\`term:${link.target}\`: ${targets.length} entries have this name`, targets.map((target) => ({ message: `entry ${target.id}`, ...target.location })));
    }
  }
  return diagnostics;
}

/**
 * Everything the check says about the shared glossary, when it exists: its structural errors, then the term links
 * that name no single entry — the glossary's own, the navigation document's, then the design documents' in the order
 * given. Without the glossary nothing: a `term:` link is then an ordinary link, as before.
 */
export function glossaryDiagnostics(glossary: Glossary, navigation: NavigationDocument | null, documents: readonly Pick<DesignDocument, "file" | "source">[]): Diagnostic[] {
  return [
    ...validateGlossary(glossary),
    ...validateTermLinks(glossary, glossary.links),
    ...validateTermLinks(glossary, navigation?.termLinks ?? []),
    ...documents.flatMap((document) => validateTermLinks(glossary, designTermLinks(document))),
  ];
}
