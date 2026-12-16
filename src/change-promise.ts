import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type ts from "typescript";
import type { Config } from "./config.ts";
import { findFiles, isDesignInScope } from "./discovery.ts";
import { parseDesignMdx } from "./mdx.ts";
import type { TypeScript } from "./typescript.ts";

/**
 * One promise of the active design, as the text of the designs states it: a Gherkin rule with its Examples or a legacy
 * `@invariant` (`rule`), or a declaration of a `ts design` block without its invariants (`signature`). Module prose,
 * a Feature's description and background, glossaries and drafts are business context, not promises here.
 */
export interface PromiseItem {
  key: string;
  kind: "rule" | "signature";
  contract: string | null;
  file: string;
  line: number;
  title: string;
  digest: string;
  examples: string[];
}

export type PromiseMap = Map<string, PromiseItem>;
export type DesignTexts = Record<string, string>;
export interface PromiseChange {
  key: string;
  change: "added" | "changed" | "removed";
  item: PromiseItem;
}

export const sha = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/** The active designs of the working tree: project-relative path → text. */
export function workingDesigns(root: string, config: Pick<Config, "designs" | "exclude">): DesignTexts {
  const texts: DesignTexts = {};
  for (const file of findFiles(root, config.designs, config.exclude).filter((file) => isDesignInScope(file, config)).sort()) {
    try {
      texts[file] = fs.readFileSync(path.join(root, file), "utf8").replace(/^﻿/, "");
    } catch {
      // Gone between the walk and the read: not a design now.
    }
  }
  return texts;
}

const git = (root: string, args: readonly string[]): string | undefined => {
  try {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 });
  } catch {
    return undefined;
  }
};

/** The commit of HEAD, or null outside Git or before the first commit. */
export const headCommit = (root: string): string | null => git(root, ["rev-parse", "--verify", "-q", "HEAD"])?.trim() || null;

/** The active designs as HEAD holds them, or undefined without a commit or without any committed design. */
export function headDesigns(root: string, config: Pick<Config, "designs" | "exclude">): DesignTexts | undefined {
  if (headCommit(root) === null) return undefined;
  const listed = git(root, ["ls-tree", "-r", "-z", "--name-only", "--full-name", "HEAD", "--", "."]);
  const prefix = git(root, ["rev-parse", "--show-prefix"])?.trim() ?? "";
  if (listed === undefined) return undefined;
  const texts: DesignTexts = {};
  for (const full of listed.split("\0").filter(Boolean).sort()) {
    const file = full.startsWith(prefix) ? full.slice(prefix.length) : full;
    if (!isDesignInScope(file, config)) continue;
    const text = git(root, ["show", `HEAD:./${file}`]);
    if (text !== undefined) texts[file] = text.replace(/^﻿/, "");
  }
  // No committed design: the project is not under Git yet (or only its enclosing repository is); HEAD says nothing.
  return Object.keys(texts).length === 0 ? undefined : texts;
}

/**
 * The files Git sees as changed under the root (tracked or not), each with the digest of its content, or `deleted`;
 * `.cage/changes/` is the workflow's own record and left out. Undefined outside Git.
 */
export function workspaceState(root: string): Record<string, string> | undefined {
  const listed = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--", "."]);
  const prefix = git(root, ["rev-parse", "--show-prefix"])?.trim() ?? "";
  if (listed === undefined) return undefined;
  const state: Record<string, string> = {};
  for (const entry of listed.split("\0").filter(Boolean)) {
    const full = entry.slice(3);
    const file = full.startsWith(prefix) ? full.slice(prefix.length) : full;
    if (file.startsWith(".cage/changes/")) continue;
    try {
      state[file] = sha(fs.readFileSync(path.join(root, file)).toString("latin1"));
    } catch {
      state[file] = "deleted";
    }
  }
  return Object.fromEntries(Object.entries(state).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The paths whose state differs between two workspace states. */
export const workspaceDifference = (before: Record<string, string>, after: Record<string, string>): string[] =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((file) => before[file] !== after[file]).sort();

/** Every promise the texts state, by key; a document that does not parse adds none and keeps the others. */
export function promiseOf(ts: TypeScript, texts: DesignTexts): PromiseMap {
  const items: PromiseMap = new Map();
  const add = (item: PromiseItem) => {
    // A key stated twice is ambiguous for its owner's check; here both count, under distinct keys.
    let key = item.key;
    for (let n = 2; items.has(key); n++) key = `${item.key}#${n}`;
    items.set(key, { ...item, key });
  };
  for (const [file, text] of Object.entries(texts)) {
    let parsed;
    try {
      parsed = parseDesignMdx(text, file);
    } catch {
      continue;
    }
    const gherkin = parsed.gherkin;
    if (gherkin) {
      const featureDefault = gherkin.feature.tags.map((tag) => /^@([A-Z][\p{ID_Continue}$]*)$/u.exec(tag.name)?.[1]).find(Boolean) ?? null;
      const plain = (value: unknown) => JSON.stringify(value, (name, inner) => (name === "location" || name === "id" ? undefined : inner));
      // The Feature's title, description and background are business context, read like the module's prose.
      for (const rule of gherkin.rules) {
        const contract = rule.carrier?.contract ?? (rule.assumption ? null : featureDefault);
        add({
          key: contract === null ? `${file}#${rule.id}` : `${contract}.${rule.id}`, kind: "rule", contract, file, line: rule.location.line,
          title: collapse(rule.text), digest: sha(plain([rule.carrier ? `${rule.carrier.contract}.${rule.carrier.member ?? ""}` : null, rule.property, rule.assumption, rule.node])),
          examples: rule.examples.map((example) => collapse(example.name)),
        });
      }
    }
    for (const block of parsed.blocks) {
      const blockText = block.lines.map((line) => line.text).join("\n");
      const firstLine = text.slice(0, block.lines[0]?.sourceStart ?? block.sourceStart).split("\n").length;
      const source = ts.createSourceFile(`${file}.ts`, blockText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      for (const statement of source.statements) {
        const names = ts.isVariableStatement(statement)
          ? statement.declarationList.declarations.map((declaration) => declaration.name.getText(source))
          : "name" in statement && statement.name && ts.isIdentifier(statement.name as ts.Node) ? [(statement.name as ts.Identifier).text] : [];
        if (names.length === 0) continue;
        const full = statement.getFullText(source);
        const line = firstLine + source.getLineAndCharacterOfPosition(statement.getStart(source)).line;
        // `@invariant id text`: the text runs to the next tag or the end of the comment.
        const invariants = [...full.matchAll(/@invariant\s+([\w-]+)\s+((?:(?!\n\s*\*\s*@|\*\/)[\s\S])*)/g)];
        const withoutInvariants = invariants.reduce((rest, match) => rest.replace(match[0], ""), full).replace(/^\s*\*\s*$/gm, "");
        for (const name of names) {
          add({ key: name, kind: "signature", contract: name, file, line, title: name, digest: sha(collapse(withoutInvariants)), examples: [] });
          for (const [, id, sentence] of invariants) {
            const cleaned = collapse(sentence!.replace(/^\s*\*\s?/gm, " "));
            add({ key: `${name}.${id}`, kind: "rule", contract: name, file, line, title: cleaned, digest: sha(cleaned), examples: [] });
          }
        }
      }
    }
  }
  return items;
}

/** What differs from `base` in `now`, by key, in key order. */
export function promiseDifference(base: PromiseMap, now: PromiseMap): PromiseChange[] {
  const changes: PromiseChange[] = [];
  for (const [key, item] of now) {
    const before = base.get(key);
    if (!before) changes.push({ key, change: "added", item });
    else if (before.digest !== item.digest) changes.push({ key, change: "changed", item });
  }
  for (const [key, item] of base) if (!now.has(key)) changes.push({ key, change: "removed", item });
  return changes.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
