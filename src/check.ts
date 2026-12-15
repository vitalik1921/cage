import { checkLint } from "./lint.ts";
import path from "node:path";
import { checkDesignPhase } from "./design-phase.ts";
import { readNavigation, validateLinks } from "./context.ts";
import { glossaryDiagnostics, readGlossary } from "./glossary.ts";
import type { Edge, LockLevel, SourceLocation } from "./design-model.ts";
import { compareDiagnostics, hasErrors, type Diagnostic } from "./diagnostic.ts";
import { DEFAULT_REVIEW_SCOPE, checkImplementationPhase, testsLinkedTo, type ImplementationPhaseOptions, type ImplementationPhaseResult } from "./implementation-phase.ts";
import { toProjectPath } from "./location.ts";
import { compareLocks, compareWithBase, readBaseLocks, readLockFile, type LockBase } from "./locks.ts";
import { checkReviews, type ReviewStatus } from "./review-record.ts";
import { loadTypeScript, readStrictOptions, type StrictOptions, type TypeScriptInfo } from "./typescript.ts";
import { span } from "./profile.ts";
import { compareGuaranteesWithBase, emptyBaseReport, type BaseReport } from "./base-comparison.ts";
import type { CheckGroup, Config } from "./config.ts";

export type Phase = "design" | "implementation" | "lint";

/**
 * The report of `cage check`. What was not looked at is `null` or
 * "not-checked", never 0 or "current": "not checked" is not "not found". The
 * design phase never looks at generated files, implementations and tests,
 * and the implementation phase does not get to them when a design has
 * errors; contracts are not counted when an error stopped the check before
 * the designs were indexed.
 *
 * A linked test declaration says that a test tagged with the invariant
 * exists. It does not say that the test ran, passed or checks the right thing.
 */
export interface CheckReport {
  schemaVersion: 1;
  command: "check";
  phase: Phase;
  ok: boolean;
  /**
   * `lockBase`: the Git revision whose locks the lock file was compared with, or null when it was not. `staged`: present,
   * and true, only when the Git index was checked instead of the working tree (`--staged`). `excluded`: present only when
   * an entry point's `hooks` block left groups of checks out: which block, and the groups not run.
   */
  scope: { tsconfig: string; designFiles: string[]; typescript: TypeScriptInfo; compilerOptions: StrictOptions | null; lockBase: string | null; staged?: true; excluded?: Excluded };
  counts: {
    contracts: number | null;
    data: number | null;
    invariants: number | null;
    implementations: number | null;
    testDeclarations: number | null;
    /** Declarations that, as their text shows, would run: not skipped or todo (themselves or by a suite), not empty. */
    activeTestDeclarations: number | null;
    linkedInvariants: number | null;
    /** Invariants with at least one active linked declaration. */
    activeInvariants: number | null;
    /** Always null: cage reads tests and never runs them; whether they pass is the test runner's to say. */
    executedTests: null;
    /** Invariants not checked for a test because a rejected tag names their contract. */
    uncheckedInvariants: number | null;
    /** Invariants whose contract has a fresh recorded review that finds them adequate. Null when reviews are not checked. */
    reviewedInvariants: number | null;
    /** Invariants a fresh review finds weak, unrelated or lacking context. */
    weakInvariants: number | null;
    /** Contracts whose fresh review has a finding about the contract as a whole that is not adequate. */
    weakContracts: number | null;
    /** Invariants of contracts whose material as it is now was accepted without a review (`cage review --accept`): nothing attests them. */
    acceptedInvariants: number | null;
    /** Contracts accepted without a review for their material as it is now. */
    acceptedContracts: number | null;
  };
  /**
   * `review`: what a fresh recorded review says about the invariant — `adequate`, `weak`, `unrelated`, `insufficient-context` —
   * `accepted` when its contract's material was accepted without a review, or null when there is no fresh record of its
   * contract (or reviews are not checked).
   */
  invariants: { contract: string; id: string; member: string | null; linkedTestCount: number | null; activeTestCount: number | null; review: string | null }[] | null;
  /**
   * What the designs declare, for a tool or an agent that needs the index
   * rather than the documents: contracts with their members, locks and
   * implementations, data types, and the declared dependencies between
   * modules. `implementations` is null when they were not checked. Null as a
   * whole when the designs were not indexed.
   */
  index: {
    contracts: {
      name: string;
      module: string;
      description: string | null;
      shape: "object" | "callable";
      family?: true;
      lock: LockLevel | null;
      members: { name: string; description: string | null; location: SourceLocation }[];
      implementations: { name: string; kind: "class" | "function" | "const"; compatible: boolean; location: SourceLocation }[] | null;
      location: SourceLocation;
    }[];
    data: { name: string; module: string; description: string | null; lock: LockLevel | null; location: SourceLocation }[];
    edges: Edge[];
  } | null;
  /**
   * What `maxDiagnostics` left out of `diagnostics`: how many, of which severity and of which code. `limit` is null when
   * no limit was applied, and then nothing is left out. The counts and `ok` are of every diagnostic, shown or not.
   */
  omitted: { limit: number | null; count: number; errors: number; warnings: number; byCode: Record<string, number> };
  diagnostics: Diagnostic[];
  /** Present with `--base`: what the branch lost or changed against that revision. Facts, not diagnostics: they do not change `ok`. */
  base?: BaseReport;
}

/** The groups of checks an entry point's `hooks` block left out of a run: `by` names the block (`hooks.gate`, `hooks.preCommit`). */
export interface Excluded {
  by: string;
  groups: CheckGroup[];
}

export interface CheckOptions {
  /** A Git revision, opened when the run began: the lock file is then also compared with the one recorded there, so that a lock cannot be lifted by editing the file. */
  lockBase?: LockBase;
  /** Whether a contract without a fresh recorded review is reported, and how; the full check only. */
  review?: "off" | "warn" | "require";
  /** With `lockBase`: also compare the guarantees with the base's and report what the branch lost (`base`). `check` does; the gate does not. */
  compareGuarantees?: boolean;
  /** The configuration the check runs with, for discovering the working tree's guarantees as the check does. */
  config?: Config;
  /** Whether the files were read from the Git index (`check --staged`): the report says so, and nothing else changes. */
  staged?: boolean;
  /** The groups the options already have turned off for an entry point's `hooks`: the report says so, and nothing else changes. */
  excluded?: Excluded;
  /**
   * Filled, when given, with the material fingerprint as it is now of each contract with a recorded review, and under
   * `review: "require"` of each contract without one: the identity of a review diagnostic for the gate. Not part of the report.
   */
  fingerprints?: Map<string, string>;
  /** Filled, when given, with the current text of each changed locked declaration, by its `E_LOCK_VIOLATION`: the gate's identity of it. */
  lockMaterial?: Map<Diagnostic, string>;
}

export function runCheck(options: ImplementationPhaseOptions, phase: Phase, { lockBase, review = "off", compareGuarantees = false, config, staged = false, excluded, fingerprints, lockMaterial }: CheckOptions = {}): CheckReport {
  const root = path.resolve(options.root);
  const design = phase === "lint" ? span("lint", () => checkLint(options, options.lint)) : phase === "design" ? span("design-phase", () => checkDesignPhase(options)) : undefined;
  const result: ImplementationPhaseResult = design ? { ...design, root, reviewScope: options.reviewScope ?? DEFAULT_REVIEW_SCOPE, designSound: !hasErrors(design.diagnostics), linking: null } : span("implementation-phase", () => checkImplementationPhase(options));
  const { index, linking, typescript, compiler, diagnostics } = result;
  // Locks are compared with designs that are sound: a rejected declaration would look like a lock that was lifted.
  const designsAreSound = index !== null && result.designSound;
  const configured = (options.problems?.length ?? 0) === 0;
  // The navigation document's links name declarations of sound designs only: a rejected declaration would look unknown.
  // Without the document nothing is added; with it, it is never material of a review or a lock.
  if (phase !== "lint" && configured && designsAreSound) span("navigation", () => {
    const { navigation, diagnostics: unreadable } = readNavigation(root);
    // The shared glossary, when it exists: its structure and the `term:` links of the glossary, the navigation document
    // and the designs' prose. Without it a `term:` link is an ordinary link, as before; it is never review or lock material either.
    const { glossary, diagnostics: glossaryUnreadable } = readGlossary(root);
    const documents = result.modules.flatMap((module) => module.documents);
    const found = [...unreadable, ...(navigation ? validateLinks(navigation, index!) : []), ...glossaryUnreadable, ...(glossary ? glossaryDiagnostics(glossary, navigation, documents) : [])];
    if (found.length === 0) return;
    diagnostics.push(...found);
    diagnostics.sort(compareDiagnostics);
  });
  if (phase !== "lint" && configured && (designsAreSound || lockBase !== undefined)) span("locks", () => {
    const lockFile = readLockFile(root);
    diagnostics.push(...lockFile.diagnostics);
    if (lockFile.diagnostics.length === 0 && designsAreSound) {
      const { violations, unrecorded } = compareLocks(index, lockFile.entries, lockMaterial);
      diagnostics.push(...violations, ...unrecorded);
    }
    if (lockFile.diagnostics.length === 0 && lockBase !== undefined) {
      const base = readBaseLocks(lockBase);
      diagnostics.push(...base.diagnostics, ...compareWithBase(base.entries, lockFile.entries, lockBase.ref));
    }
    diagnostics.sort(compareDiagnostics);
  });
  // What the branch lost against the base: facts beside the diagnostics, never among them, and no part of `ok`.
  const baseReport = lockBase !== undefined && compareGuarantees
    ? span("base-compare", () => (configured ? compareGuaranteesWithBase(() => result.compiler?.ts ?? loadTypeScript(root).ts, root, lockBase, config) : emptyBaseReport(lockBase.ref, "sha" in lockBase.revision ? lockBase.revision.sha : null, [{ side: "branch", file: options.problems?.[0]?.file ?? ".cage/config.json", reason: "the configuration is not usable; nothing was compared" }])))
    : undefined;
  // Reviews are about material that only the full check establishes: implementations and tests.
  let reviewStatus: Map<string, ReviewStatus> | null = null;
  if (configured && review !== "off" && phase === "implementation" && result.linking) {
    const reviews = span("reviews", () => checkReviews(root, result, review, options.sources.implementations, fingerprints));
    diagnostics.push(...reviews.diagnostics);
    diagnostics.sort(compareDiagnostics);
    reviewStatus = reviews.status;
  }
  if (configured && phase === "implementation" && options.lint !== false) {
    const existing = new Set(diagnostics.map(diagnostic => JSON.stringify([diagnostic.code, diagnostic.file, diagnostic.line, diagnostic.column])));
    diagnostics.push(...span("lint", () => checkLint(options, options.lint)).diagnostics.filter(diagnostic => !existing.has(JSON.stringify([diagnostic.code, diagnostic.file, diagnostic.line, diagnostic.column]))));
  }
  const linkedTestCount = (contract: string, id: string) => (linking ? testsLinkedTo(linking.tests, contract, id).length : null);
  const reviewOf = (contract: string, id: string): string | null => {
    const status = reviewStatus?.get(contract);
    if (status?.accepted) return "accepted";
    const findings = status?.findings ?? null;
    if (!findings) return null;
    // The worst finding about the invariant counts; a finding about the contract as a whole does not stand in for one.
    const about = findings.filter((finding) => finding.invariant === id).map((finding) => finding.assessment);
    return about.find((assessment) => assessment !== "adequate") ?? about[0] ?? null;
  };
  const activeTestCount = (contract: string, id: string) => (linking ? testsLinkedTo(linking.tests, contract, id).filter((test) => test.status === "active").length : null);
  const families = new Set(index?.contracts.filter((contract) => contract.family).map((contract) => contract.name));
  // Invariants that a design error kept from being known are not counted: a part of them is not their number.
  const invariants = result.invariantsIncomplete ? null : index?.invariants.filter((invariant) => !families.has(invariant.contract)).map(({ contract, id, member }) => ({ contract, id, member, linkedTestCount: linkedTestCount(contract, id), activeTestCount: activeTestCount(contract, id), review: reviewOf(contract, id) })) ?? null;
  const declarationKey = (test: { location: { file: string; line: number; column: number } }) => `${test.location.file}:${test.location.line}:${test.location.column}`;
  return {
    schemaVersion: 1,
    command: "check",
    phase,
    ok: !hasErrors(diagnostics),
    scope: {
      tsconfig: options.tsconfig,
      designFiles: options.designs.flatMap((design) => design.sourceFiles.map((file) => toProjectPath(root, file))),
      typescript,
      compilerOptions: compiler ? readStrictOptions(compiler.ts, compiler.options) : null,
      lockBase: configured && lockBase !== undefined ? lockBase.ref : null,
      ...(staged ? { staged: true as const } : {}),
      ...(excluded && excluded.groups.length > 0 ? { excluded: { by: excluded.by, groups: [...excluded.groups] } } : {}),
    },
    counts: {
      contracts: index?.contracts.length ?? null,
      data: index?.data.length ?? null,
      invariants: invariants?.length ?? null,
      implementations: linking?.implementations.length ?? null,
      // One `it` tagged for two contracts is one declaration.
      testDeclarations: linking ? new Set(linking.tests.map(declarationKey)).size : null,
      activeTestDeclarations: linking ? new Set(linking.tests.filter((test) => test.status === "active").map(declarationKey)).size : null,
      linkedInvariants: linking && invariants ? invariants.filter((invariant) => invariant.linkedTestCount !== 0).length : null,
      activeInvariants: linking && invariants ? invariants.filter((invariant) => invariant.activeTestCount !== 0).length : null,
      executedTests: null,
      uncheckedInvariants: linking?.uncheckedInvariants ?? null,
      // A linked test is a tag; whether it proves anything is what the review says. Null when reviews are not checked.
      reviewedInvariants: reviewStatus && invariants ? invariants.filter((invariant) => invariant.review === "adequate").length : null,
      weakInvariants: reviewStatus && invariants ? invariants.filter((invariant) => invariant.review !== null && invariant.review !== "adequate" && invariant.review !== "accepted").length : null,
      weakContracts: reviewStatus ? [...reviewStatus.values()].filter(({ findings }) => findings?.some((finding) => finding.invariant === null && finding.assessment !== "adequate")).length : null,
      // An acceptance is a record, not an attestation: it is counted apart from what a reviewer found adequate.
      acceptedInvariants: reviewStatus && invariants ? invariants.filter((invariant) => invariant.review === "accepted").length : null,
      acceptedContracts: reviewStatus ? [...reviewStatus.values()].filter(({ accepted }) => accepted).length : null,
    },
    invariants,
    index: index
      ? {
          contracts: index.contracts.map(({ name, module, description, shape, lock, members, location, family }) => ({
            ...(family ? { family } : {}),
            name,
            module,
            description,
            shape,
            lock,
            members,
            implementations: linking ? linking.implementations.filter((implementation) => implementation.contract === name).map(({ name: implementation, kind, compatible, location: at }) => ({ name: implementation, kind, compatible, location: at })) : null,
            location,
          })),
          data: index.data.map(({ name, module, description, lock, location }) => ({ name, module, description, lock, location })),
          edges: index.edges,
        }
      : null,
    omitted: { limit: null, count: 0, errors: 0, warnings: 0, byCode: {} },
    diagnostics,
    ...(baseReport ? { base: baseReport } : {}),
  };
}
