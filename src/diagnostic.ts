export type Severity = "error" | "warning";

export interface RelatedLocation {
  message: string;
  file?: string;
  line?: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
}

/**
 * Locations are project-relative POSIX paths with 1-based line/column;
 * columns count UTF-16 code units. A diagnostic without `line` refers to the
 * whole file (or to nothing, without `file`).
 */
export interface Diagnostic {
  code: string;
  severity: Severity;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  /** Original TypeScript code for E_TYPESCRIPT / E_ENVIRONMENT diagnostics. */
  tsCode?: number;
  /** The contract, and its invariant, that the diagnostic is about. */
  contract?: string;
  invariant?: string;
  related?: RelatedLocation[];
  /** Structured review evidence for compact gate feedback; message retains the full check explanation. */
  review?: {
    changes?: { part: string; change: "changed" | "new" | "gone" }[];
    finding?: { assessment: string; reason: string };
  };
  /**
   * A cause the checker proved from declarations, not from text: diagnostics of one code and severity with the same
   * `id` share it, and human output prints `summary` once, then each `subject` (the member or implementation) with
   * its `contracts`, whose places are `related` in the same order. Ids are opaque and comparable within one run only.
   */
  cause?: { id: string; summary: string; subject: string; contracts: string[] };
}

/** The review codes whose identity is the contract's material rather than the words of the message. */
const REVIEW_MATERIAL = /^[EW]_REVIEW_(STALE|MISSING|WEAK)$/;

/**
 * The subject of a message without its places: `(path:L:C)` and `path:L[:C]` become the path, `(line L, column C)`
 * and a parser's `(L:C)` or `(L:C-L:C)` go, `line L` becomes `line`, and runs of whitespace become one space. What stays is what the diagnostic says
 * about the thing, not where the thing is.
 */
export function messageSubject(message: string): string {
  return message
    .replace(/\(\s*line \d+, column \d+\s*\)/g, "")
    .replace(/\(\s*\d+:\d+(?:-\d+:\d+)?\s*\)/g, "")
    .replace(/([^\s():,]*[./][^\s():,]*):\d+(?::\d+)?(?=[\s),;]|$)/g, "$1")
    .replace(/\(([^\s()]+)\)/g, "$1")
    .replace(/\bline \d+\b/g, "line")
    .replace(/\s+/g, " ")
    .trim();
}

/** What the identity of a diagnostic takes from outside the diagnostic itself. */
export interface IdentityContext {
  /** A contract's material fingerprint as it is now, for its review diagnostics. */
  fingerprint?: (contract: string) => string | undefined;
  /** The current text of what the diagnostic is about, where its message does not hold it (a changed locked declaration). */
  material?: string;
  /** The text of the source line the diagnostic points at, as the file is now. */
  line?: string;
}

/** A source line as the identity holds it: trimmed, whitespace collapsed. */
export const lineSubject = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * The identity of a diagnostic across runs and edits: the same thing wrong in the same place of the design,
 * wherever its line moved. The JSON array `[code, file, contract, invariant, tsCode, subject, line, material]`:
 * `subject` is the message reduced by `messageSubject`, never a line or column; for the review codes
 * (`*_REVIEW_STALE`, `*_REVIEW_MISSING`, `*_REVIEW_WEAK`) of a contract it is the contract's material fingerprint as
 * it is now, with the assessment for a weak finding — a pre-existing outdated review whose material changes again
 * is another diagnostic. `line` is the text of the source line the diagnostic points at (`lineSubject`), so the
 * same error on another statement is another one and an edit of the erroring line makes it new; null for a
 * diagnostic without a line. `material` is the current text of a changed locked declaration. Without a
 * fingerprint, or for a review diagnostic of no contract, the message decides. Equal diagnostics have equal
 * identities, so a set of them is a multiset.
 */
export function diagnosticIdentity(diagnostic: Diagnostic, context: IdentityContext = {}): string {
  const { code, file, contract, invariant, tsCode } = diagnostic;
  const fingerprint = contract !== undefined && REVIEW_MATERIAL.test(code) ? context.fingerprint?.(contract) : undefined;
  const subject = fingerprint === undefined ? messageSubject(diagnostic.message) : /_WEAK$/.test(code) ? `${fingerprint} ${diagnostic.review?.finding?.assessment ?? ""}`.trim() : fingerprint;
  const line = file !== undefined && diagnostic.line !== undefined ? lineSubject(context.line ?? "") : null;
  return JSON.stringify([code, file ?? null, contract ?? null, invariant ?? null, tsCode ?? null, subject, line, context.material ?? null]);
}

export const isError = (diagnostic: Diagnostic) => diagnostic.severity === "error";

export const hasErrors = (diagnostics: readonly Diagnostic[]) => diagnostics.some(isError);

export const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
  return (
    compareText(a.file ?? "", b.file ?? "") ||
    (a.line ?? 0) - (b.line ?? 0) ||
    (a.column ?? 0) - (b.column ?? 0) ||
    compareText(a.code, b.code)
  );
}
