import path from "node:path";
import type { Heading, ListItem, Nodes, Root } from "mdast";
import remarkMdx from "remark-mdx";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { linkCollector, plainText, type ContextLink, type NavigationDocument } from "./context.ts";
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

/** A name of the glossary: a letter or `_`, then letters, digits, `_` or `-`. */
const NAME = /^[\p{L}_][\p{L}\p{N}_-]*$/u;

/** An entry's ID split into its namespace (null: global) and its name; null when the text is no ID (`Name` or `Namespace.Name`). */
export function splitId(id: string): { namespace: string | null; name: string } | null {
  const parts = id.split(".");
  if (parts.length > 2 || !parts.every((part) => NAME.test(part))) return null;
  return parts.length === 2 ? { namespace: parts[0], name: parts[1] } : { namespace: null, name: parts[0] };
}

/** A recorded decision that an entry means something other than another: the other's ID as written, the reason, the place. */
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
  /** What the text itself gets wrong: a heading that is no ID, an alias that is no name, a distinction without a target. */
  problems: Diagnostic[];
  /** The `term:` links of the glossary's own text, in document order. */
  links: ContextLink[];
}

const processor = unified().use(remarkParse);
const mdxProcessor = unified().use(remarkParse).use(remarkMdx);

const problem = (message: string, location: SourceLocation, related?: Diagnostic["related"]): Diagnostic => ({ code: "E_GLOSSARY", severity: "error", message, ...location, ...(related ? { related } : {}) });

/** `Aliases:` (or `Alias:`) and `Distinct from:` at the start of a list item's first paragraph, in any case. */
const FIELD = /^(alias(?:es)?|distinct\s+from)[ \t]*:/i;

/**
 * Parses the glossary: plain Markdown (`remark-parse`, not MDX). Every top-level `##` heading starts an entry; a `#`
 * heading and its text are a title, no entry; a heading of level 3 or more is part of the entry's definition. Text
 * before the first `##` is not read. A field is an item of a top-level list of the entry whose first paragraph starts
 * with its label; its item is no part of the definition. Code holds no field and no link. `text` may start with a byte
 * order mark.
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

  const headings = tree.children.filter((node): node is Heading => node.type === "heading" && node.depth <= 2);
  for (const [index, heading] of headings.entries()) {
    if (heading.depth !== 2) continue;
    const start = heading.position!.start.offset!;
    const end = heading.position!.end.offset!;
    const next = headings[index + 1]?.position!.start.offset! ?? source.length;
    const id = plainText(heading).replace(/\s+/g, " ").trim();
    const split = splitId(id);
    if (!split) {
      problems.push(problem(`\`## ${id}\`: not a term ID; write Name or Namespace.Name, letters, digits, _ and -`, at(start)));
      continue;
    }
    const entry: GlossaryEntry = { id, ...split, definition: "", aliases: [], distinctFrom: [], location: at(start) };
    const cut: [number, number][] = [];
    for (const node of tree.children) {
      const offset = node.position!.start.offset!;
      if (node.type !== "list" || offset < end || offset >= next) continue;
      for (const item of node.children) {
        if (readField(item, source, at, entry, problems)) cut.push([item.position!.start.offset!, item.position!.end.offset!]);
      }
    }
    let definition = "";
    let from = end;
    for (const [a, b] of cut) {
      definition += source.slice(from, a);
      from = b;
    }
    definition += source.slice(from, next);
    entry.definition = definition.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
    entries.push(entry);
  }
  return { file, entries, problems, links };
}

/** Reads one list item as a field into the entry; false when the item is no field. */
function readField(item: ListItem, source: string, at: (offset: number) => SourceLocation, entry: GlossaryEntry, problems: Diagnostic[]): boolean {
  const paragraph = item.children[0];
  if (paragraph?.type !== "paragraph") return false;
  const from = paragraph.position!.start.offset!;
  const raw = source.slice(from, paragraph.position!.end.offset!);
  const label = FIELD.exec(raw);
  if (!label) return false;
  const restAt = from + label[0].length;
  const rest = raw.slice(label[0].length);
  if (label[1].toLowerCase().startsWith("alias")) {
    // Comma-separated names, each at its own place.
    let offset = 0;
    for (const piece of rest.split(",")) {
      const lead = piece.length - piece.trimStart().length;
      const name = piece.trim();
      const location = at(restAt + offset + (name === "" ? 0 : lead));
      offset += piece.length + 1;
      if (!NAME.test(name)) problems.push(problem(name === "" ? `\`${entry.id}\`: an empty alias` : `\`${entry.id}\`: alias \`${name}\` is not a name; an alias is a bare name in its entry's namespace`, location));
      else if (!entry.aliases.some((alias) => alias.name === name)) entry.aliases.push({ name, location });
    }
  } else {
    const lead = rest.length - rest.trimStart().length;
    const body = rest.trimStart();
    const target = /^[^\s(,;:—–]+/u.exec(body)?.[0] ?? "";
    const location = at(restAt + lead);
    let reason = body.slice(target.length).replace(/\s+/g, " ").trim().replace(/^[—–:-]\s*/u, "");
    if (reason.startsWith("(") && reason.endsWith(")")) reason = reason.slice(1, -1).trim();
    if (target === "") problems.push(problem(`\`${entry.id}\`: \`Distinct from:\` names no entry`, location));
    else entry.distinctFrom.push({ target, reason, location });
  }
  return true;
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

/**
 * The entries a reference names: those whose ID is the reference, and those of the reference's namespace (global for a
 * bare name) with the reference's name as an alias. A bare name never reaches into a namespace, and a qualified one
 * never falls back to the global namespace. One entry: the reference resolves; none: unknown; several: ambiguous.
 */
export function resolveTerm(glossary: Glossary, reference: string): GlossaryEntry[] {
  const split = splitId(reference);
  if (!split) return [];
  return glossary.entries.filter((entry) => entry.namespace === split.namespace && (entry.name === split.name || entry.aliases.some((alias) => alias.name === split.name)));
}

const before = (a: SourceLocation, b: SourceLocation) => a.line < b.line || (a.line === b.line && a.column < b.column);
const place = (location: SourceLocation) => `${location.file}:${location.line}:${location.column}`;

/**
 * The glossary's structural errors, `E_GLOSSARY`, in document order: the text's own problems; a name claimed twice in
 * one namespace — an ID two entries have, an alias two entries own, an alias that is another entry's name — at the
 * later claim, with the earlier ones as related locations; and a `Distinct from:` that names no entry, several, or its
 * own. Different or identical definitions are never compared.
 */
export function validateGlossary(glossary: Glossary): Diagnostic[] {
  const diagnostics = [...glossary.problems];
  const claims = new Map<string, { entry: GlossaryEntry; as: "id" | "alias"; name: string; location: SourceLocation }[]>();
  for (const entry of glossary.entries) {
    const own = [{ as: "id" as const, name: entry.name, location: entry.location }, ...entry.aliases.filter((alias) => alias.name !== entry.name).map((alias) => ({ as: "alias" as const, ...alias }))];
    for (const claim of own) {
      const key = `${entry.namespace ?? ""}\u0000${claim.name}`;
      claims.set(key, [...(claims.get(key) ?? []), { entry, ...claim }]);
    }
  }
  const scope = (namespace: string | null) => namespace === null ? "the global namespace" : `namespace ${namespace}`;
  for (const list of claims.values()) {
    const ordered = [...list].sort((a, b) => (before(a.location, b.location) ? -1 : before(b.location, a.location) ? 1 : 0));
    for (const [index, claim] of ordered.entries()) {
      if (index === 0) continue;
      const earlier = ordered.slice(0, index);
      const first = earlier[0];
      const related = earlier.map((other) => ({ message: other.as === "id" ? `entry ${other.entry.id}` : `alias ${other.name} of ${other.entry.id}`, ...other.location }));
      const message = claim.as === "id"
        ? first.as === "id"
          ? `duplicate term ID \`${claim.entry.id}\`: defined at ${place(first.location)} too`
          : `term ID \`${claim.entry.id}\` is an alias of \`${first.entry.id}\` in ${scope(claim.entry.namespace)}`
        : first.as === "id"
          ? `alias \`${claim.name}\` of \`${claim.entry.id}\` is the ID of \`${first.entry.id}\``
          : `alias \`${claim.name}\` of \`${claim.entry.id}\` is an alias of \`${first.entry.id}\` too, in ${scope(claim.entry.namespace)}`;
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
  return diagnostics.sort((a, b) => (before(locationOf(a), locationOf(b)) ? -1 : before(locationOf(b), locationOf(a)) ? 1 : 0));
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
