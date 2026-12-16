import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import type { ContextReport } from "./context-command.ts";
import { compareText, isError, type Diagnostic } from "./diagnostic.ts";
import { headCommit, headDesigns, promiseDifference, promiseOf, sha, workingDesigns, workspaceDifference, workspaceState, type DesignTexts, type PromiseChange, type PromiseItem, type PromiseMap } from "./change-promise.ts";
import { readTrusted, recordFile, writeOnce, writeWhole } from "./gate-session.ts";
import { formatDiagnostic } from "./report.ts";
import type ts from "typescript";
import type { TypeScript } from "./typescript.ts";

/**
 * `cage change`: a deterministic record of one change's workflow — Discovery, Clarify, Design, Plan, Implement, Verify,
 * Review — kept in `.cage/changes/<id>.json`. The command decides nothing a model or a person decides: it checks the
 * structure and freshness of what is recorded against the designs, the files and the answers as they are now, and
 * derives from the actual change of the active promise whether a design analysis is required, whatever the change was
 * started as.
 */

export const CHANGE_PHASES = ["discovery", "clarify", "design", "plan", "implement", "verify", "review"] as const;
export type ChangePhase = (typeof CHANGE_PHASES)[number];
export const CHANGE_KINDS = ["feature", "repair", "refactor", "migration", "read-only"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

/** What `cage change` needs of the project; the costly parts are built only when a command needs them. */
export interface ChangeProject {
  root: string;
  config: Config;
  ts: () => TypeScript;
  /** `cage context` of the named contracts: rules, examples, linked tests, consumers, implementations, terms. */
  context: (names: readonly string[]) => ContextReport;
  /** The full check's diagnostics, for `verify`. */
  check: () => Diagnostic[];
}

// ---------------------------------------------------------------------------------------------------------------
// Schemas: a small JSON Schema subset, checked strictly; property order is normalized so keys are deterministic.

type Shape =
  | { const: unknown }
  | { enum: readonly string[] }
  | { type: "string" }
  | { type: "integer"; minimum: number }
  | { type: "array"; items: Shape; minItems: number; uniqueItems?: boolean }
  | { type: "object"; properties: Record<string, Shape>; required: string[]; additionalProperties: Shape | false };

const text: Shape = { type: "string" };
const line: Shape = { type: "integer", minimum: 1 };
const list = (items: Shape, minItems = 0): Shape => ({ type: "array", items, minItems });
const names: Shape = { type: "array", items: text, minItems: 0, uniqueItems: true };
const object = (properties: Record<string, Shape>, optional: readonly string[] = []): Shape =>
  ({ type: "object", properties, required: Object.keys(properties).filter((key) => !optional.includes(key)), additionalProperties: false });
const evidence: Shape = object({ file: text, line });
const question: Shape = object({ id: text, question: text, choices: { ...names, minItems: 2 } as Shape, recommendation: text, blocks: names }, ["recommendation", "blocks"]);
const STEP_ACTIONS = ["inspect", "design", "repair", "implement", "verify", "review", "rollout"] as const;

export const SCHEMAS: Record<string, Shape> = {
  design: object({
    schemaVersion: { const: 1 },
    kind: { const: "design" },
    summary: text,
    rules: list(object({ key: text, change: { enum: ["added", "changed", "removed"] }, examples: names, reason: text }, ["examples"])),
    consumers: list(object({ name: text, impact: { enum: ["affected", "unaffected", "unknown"] }, reason: text })),
    related: list(object({ key: text, relation: { enum: ["independent", "consistent", "refines", "supersedes", "conflict"] }, reason: text, question: text }, ["question"])),
    terms: list(object({ term: text, meaning: text, source: { enum: ["module", "shared", "new"] } })),
    questions: list(question),
    decisions: list(object({ question: text, choice: text, by: { enum: ["person", "repository"] }, quote: text, evidence: list(evidence, 1) }, ["quote", "evidence"])),
    sources: list(evidence),
  }, ["questions", "decisions", "sources"]),
  answer: object({ schemaVersion: { const: 1 }, kind: { const: "answer" }, question: text, key: text, choice: text, by: { const: "person" }, quote: text }),
  plan: object({
    schemaVersion: { const: 1 },
    kind: { const: "plan" },
    questions: list(question),
    steps: list(object({ id: text, action: { enum: STEP_ACTIONS }, goal: text, requires: names, after: names, sources: names }, ["sources"]), 1),
  }, ["questions"]),
  step: object({ schemaVersion: { const: 1 }, kind: { const: "step" }, step: text, key: text, evidence: text }),
  review: object({
    schemaVersion: { const: 1 },
    kind: { const: "review" },
    verdicts: list(object({
      rule: text, fingerprint: text, assessment: { enum: ["adequate", "weak", "unrelated", "insufficient-context"] },
      reason: text, evidence: list(evidence, 1), suggestedChange: text,
    }, ["suggestedChange"]), 1),
  }),
};

class InputError extends Error {}

function parse(shape: Shape, value: unknown, at: string): unknown {
  const require = (ok: boolean, message: string) => {
    if (!ok) throw new InputError(`${at}: ${message}`);
  };
  if ("const" in shape) require(value === shape.const, `expected ${JSON.stringify(shape.const)}`);
  else if ("enum" in shape) require(typeof value === "string" && shape.enum.includes(value), `expected one of ${shape.enum.join(", ")}`);
  else if (shape.type === "string") require(typeof value === "string" && /\S/.test(value), "expected nonblank text");
  else if (shape.type === "integer") require(Number.isInteger(value) && (value as number) >= shape.minimum, `expected a whole number from ${shape.minimum}`);
  else if (shape.type === "array") {
    require(Array.isArray(value) && value.length >= shape.minItems, `expected an array with at least ${shape.minItems} entries`);
    if (shape.uniqueItems) require(new Set(value as unknown[]).size === (value as unknown[]).length, "duplicate entry");
    return (value as unknown[]).map((entry, index) => parse(shape.items, entry, `${at}[${index}]`));
  } else {
    require(typeof value === "object" && value !== null && !Array.isArray(value), "expected an object");
    const record = value as Record<string, unknown>;
    for (const key of shape.required) require(Object.hasOwn(record, key), `missing ${key}`);
    return Object.fromEntries(Object.keys(record).sort().map((key) => {
      const field = Object.hasOwn(shape.properties, key) ? shape.properties[key] : shape.additionalProperties;
      require(field !== false && field !== undefined, `unknown field ${key}`);
      return [key, parse(field as Shape, record[key], `${at}.${key}`)];
    }));
  }
  return value;
}

/** The JSON Schema of one record kind, for `cage change schema <kind>`. */
export function changeSchema(kind: string): unknown {
  const shape = SCHEMAS[kind];
  if (!shape) throw new InputError(`unknown record kind "${kind}"; expected ${Object.keys(SCHEMAS).join(", ")}`);
  return { $schema: "https://json-schema.org/draft/2020-12/schema", ...toJsonSchema(shape) };
}

function toJsonSchema(shape: Shape): object {
  if ("const" in shape || "enum" in shape) return shape;
  if (shape.type === "string") return { type: "string", pattern: "\\S" };
  if (shape.type === "integer") return shape;
  if (shape.type === "array") return { ...shape, items: toJsonSchema(shape.items) };
  return { ...shape, properties: Object.fromEntries(Object.entries(shape.properties).map(([key, inner]) => [key, toJsonSchema(inner)])) };
}

// ---------------------------------------------------------------------------------------------------------------
// The record of a change.

interface Question { id: string; question: string; choices: string[]; recommendation?: string; blocks?: string[] }
interface Evidence { file: string; line: number }
interface DesignAnalysis {
  summary: string;
  rules: { key: string; change: PromiseChange["change"]; examples?: string[]; reason: string }[];
  consumers: { name: string; impact: string; reason: string }[];
  related: { key: string; relation: string; reason: string; question?: string }[];
  terms: { term: string; meaning: string; source: string }[];
  questions?: Question[];
  decisions?: { question: string; choice: string; by: "person" | "repository"; quote?: string; evidence?: Evidence[] }[];
  sources?: Evidence[];
}
interface Plan { questions?: Question[]; steps: { id: string; action: string; goal: string; requires: string[]; after: string[]; sources?: string[] }[] }
interface Verdict { rule: string; fingerprint: string; assessment: string; reason: string; evidence: Evidence[]; suggestedChange?: string }

/** `.cage/changes/<id>.json`. */
export interface ChangeRecord {
  schemaVersion: 1;
  kind: "cage-change";
  id: string;
  contracts: string[];
  change: ChangeKind;
  createdAt: string;
  /** The promise the change is measured against: HEAD's designs when there is a commit, else the designs at the start. */
  base: { source: "head" | "start"; commit: string | null; items: Record<string, BaseItem> };
  /** The working tree at the start: the promise and the files Git saw changed, so that work already there is told apart. */
  start: { items: Record<string, string>; workspace: Record<string, string> | null; rules?: Record<string, string> };
  design?: { analysis: DesignAnalysis; recordedAt: string; bound: Binding };
  answers: Record<string, { key: string; choice: string; quote: string }>;
  plan?: { proposal: Plan; done: Record<string, { key: string; evidence: string }> };
  verify?: { at: string; digest: string; errors: number; ok: boolean };
  reviews: Record<string, Verdict & { recordedAt: string }>;
}
type BaseItem = Pick<PromiseItem, "digest" | "contract" | "file" | "line" | "title" | "kind"> & { examples: string[] };
interface Binding { items: Record<string, string | null>; glossary: string | null; evidence: Record<string, string | null>; consumers: string[] }

const CHANGES_DIRECTORY = ".cage/changes";
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const changeFile = (root: string, id: string) => path.join(root, CHANGES_DIRECTORY, `${id}.json`);

export function readChange(root: string, id: string): ChangeRecord {
  if (!ID_PATTERN.test(id)) throw new InputError(`invalid change id "${id}"; expected lowercase letters, digits and dashes`);
  let text: string;
  try {
    text = fs.readFileSync(changeFile(root, id), "utf8");
  } catch {
    throw new InputError(`no change "${id}" in ${CHANGES_DIRECTORY}; start one with cage change start <Contract>`);
  }
  const value = JSON.parse(text) as ChangeRecord;
  if (value?.kind !== "cage-change" || value.schemaVersion !== 1) throw new InputError(`${CHANGES_DIRECTORY}/${id}.json is not a change record of this version`);
  return value;
}

/** Every change record of the project; unreadable ones are left out. */
export function readChanges(root: string): ChangeRecord[] {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(root, CHANGES_DIRECTORY)).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      return [readChange(root, name.slice(0, -5))];
    } catch {
      return [];
    }
  });
}

function writeChange(root: string, record: ChangeRecord): void {
  fs.mkdirSync(path.join(root, CHANGES_DIRECTORY), { recursive: true });
  const file = changeFile(root, record.id);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(temporary, file);
}

/** The only change of the project when no id is given. */
export function resolveChangeId(root: string, id: string | undefined): string {
  if (id !== undefined) return id;
  const all = readChanges(root);
  if (all.length === 1) return all[0]!.id;
  throw new InputError(all.length === 0 ? "no change started; run cage change start <Contract>" : `several changes are open (${all.map((change) => change.id).join(", ")}); name one with --id`);
}

const digestOf = (value: unknown) => sha(JSON.stringify(value));
const fileDigest = (root: string, file: string): string | null => {
  try {
    return sha(fs.readFileSync(path.join(root, file)).toString("latin1"));
  } catch {
    return null;
  }
};
const lineDigest = (root: string, { file, line: at }: Evidence): string | null => {
  try {
    const lines = fs.readFileSync(path.join(root, file), "utf8").split(/\r?\n/);
    return at <= lines.length ? sha(lines[at - 1]!.replace(/\s+/g, " ").trim()) : null;
  } catch {
    return null;
  }
};
const GLOSSARY = ".cage/glossary.md";
const toBase = (item: PromiseItem): BaseItem => ({ digest: item.digest, contract: item.contract, file: item.file, line: item.line, title: item.title, kind: item.kind, examples: item.examples });
const fromBase = (key: string, item: BaseItem): PromiseItem => ({ key, ...item });
const asMap = (items: Record<string, BaseItem>): PromiseMap => new Map(Object.entries(items).map(([key, item]) => [key, fromBase(key, item)]));

// ---------------------------------------------------------------------------------------------------------------
// Start.

export interface StartOptions { contracts: string[]; change: ChangeKind; id?: string }

export function startChange(project: ChangeProject, options: StartOptions): ChangeStatus {
  const { root, config } = project;
  const ts = project.ts();
  const now = promiseOf(ts, workingDesigns(root, config));
  const id = options.id ?? options.contracts[0]!.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  if (!ID_PATTERN.test(id)) throw new InputError(`cannot derive a change id from "${options.contracts[0]}"; pass --id`);
  if (fs.existsSync(changeFile(root, id))) {
    // A repeated start continues the change; it never resets what was recorded.
    const existing = readChange(root, id);
    if (existing.contracts.join() !== [...options.contracts].sort().join() || existing.change !== options.change) {
      throw new InputError(`change "${id}" was started for ${existing.contracts.join(", ")} as ${existing.change}; continue it with cage change status --id ${id}, or start another with --id`);
    }
    return changeStatus(project, existing);
  }
  const head = headDesigns(root, config);
  const base = head === undefined ? now : promiseOf(ts, head);
  const record: ChangeRecord = {
    schemaVersion: 1, kind: "cage-change", id, contracts: [...options.contracts].sort(), change: options.change, createdAt: new Date().toISOString(),
    base: { source: head === undefined ? "start" : "head", commit: headCommit(root), items: Object.fromEntries([...base].map(([key, item]) => [key, toBase(item)])) },
    start: { items: Object.fromEntries([...now].map(([key, item]) => [key, item.digest])), workspace: workspaceState(root) ?? null },
    answers: {}, reviews: {},
  };
  // Per-rule material at the start, so that a review is asked for what this change touches, not for history.
  if (config.change?.review === "changed") {
    const material: Material = { now, base, changes: [], files: new Set() };
    record.start.rules = Object.fromEntries([...ruleFingerprints(project, safeContext(project, material, record), now)].map(([key, { fingerprint }]) => [key, fingerprint]));
  }
  writeChange(root, record);
  return changeStatus(project, record);
}

export function closeChange(root: string, id: string): void {
  readChange(root, id);
  fs.rmSync(changeFile(root, id));
}

// ---------------------------------------------------------------------------------------------------------------
// The routing of questions and plan steps: keys cover a definition and everything it depends on, so a changed answer,
// question, source or prerequisite reopens exactly the dependent work.

interface Routed {
  open: (Question & { key: string; source: "design" | "plan" })[];
  decisions: Map<string, string>;
  ready: { id: string; key: string; action: string; goal: string }[];
  blocked: { id: string; requires: string[]; after: string[] }[];
  completed: string[];
  stale: string[];
}

function questionsOf(record: ChangeRecord): (Question & { source: "design" | "plan" })[] {
  return [
    ...(record.design?.analysis.questions ?? []).map((question) => ({ ...question, source: "design" as const })),
    ...(record.plan?.proposal.questions ?? []).map((question) => ({ ...question, source: "plan" as const })),
  ];
}

const questionKey = (record: ChangeRecord, question: Question) => digestOf(["question", record.contracts, { ...question, source: undefined }]);

function route(root: string, record: ChangeRecord, designKey: string | null): Routed {
  const routed: Routed = { open: [], decisions: new Map(), ready: [], blocked: [], completed: [], stale: [] };
  const repository = new Map((record.design?.analysis.decisions ?? []).filter((decision) => decision.by === "repository").map((decision) => [decision.question, decision.choice]));
  const designDecisions = new Map((record.design?.analysis.decisions ?? []).filter((decision) => decision.by === "person").map((decision) => [decision.question, decision.choice]));
  for (const question of questionsOf(record)) {
    const key = questionKey(record, question);
    const answer = record.answers[question.id];
    const choice = answer?.key === key ? answer.choice : repository.get(question.id) ?? (answer === undefined ? designDecisions.get(question.id) : undefined);
    if (choice !== undefined && question.choices.includes(choice)) routed.decisions.set(question.id, choice);
    else {
      if (answer !== undefined) routed.stale.push(`question ${question.id}`);
      routed.open.push({ ...question, key });
    }
  }
  const plan = record.plan;
  if (!plan) return routed;
  const steps = new Map(plan.proposal.steps.map((step) => [step.id, step]));
  const keys = new Map<string, string>();
  const finished = new Set<string>();
  const visit = (id: string): string => {
    const known = keys.get(id);
    if (known !== undefined) return known;
    const step = steps.get(id)!;
    const parents = step.after.map(visit);
    const inputs = (step.sources ?? []).map((file) => [file, fileDigest(root, file)]);
    const key = digestOf(["step", record.contracts, step, inputs, step.requires.map((id) => routed.decisions.get(id) ?? null), parents, step.action === "inspect" ? null : designKey]);
    keys.set(id, key);
    const requires = step.requires.filter((question) => !routed.decisions.has(question));
    const after = step.after.filter((parent) => !finished.has(parent));
    const done = plan.done[id];
    if (requires.length > 0 || after.length > 0) routed.blocked.push({ id, requires, after });
    else if (done?.key === key) {
      finished.add(id);
      routed.completed.push(id);
    } else routed.ready.push({ id, key, action: step.action, goal: step.goal });
    if (done !== undefined && !finished.has(id)) routed.stale.push(`step ${id}`);
    return key;
  };
  for (const step of plan.proposal.steps) visit(step.id);
  return routed;
}

/** A plan's references, cycles and the order a migration needs: QA (a verify step) before any rollout. */
function validatePlan(record: ChangeRecord, plan: Plan): void {
  const steps = new Map<string, Plan["steps"][number]>();
  for (const step of plan.steps) {
    if (steps.has(step.id)) throw new InputError(`duplicate step id ${step.id}`);
    steps.set(step.id, step);
  }
  const questions = new Set<string>();
  for (const question of [...(record.design?.analysis.questions ?? []), ...(plan.questions ?? [])]) {
    if (questions.has(question.id)) throw new InputError(`duplicate question id ${question.id}`);
    questions.add(question.id);
  }
  const visiting = new Set<string>();
  const ancestors = new Map<string, Set<string>>();
  const visit = (id: string): Set<string> => {
    const known = ancestors.get(id);
    if (known) return known;
    const step = steps.get(id);
    if (!step) throw new InputError(`unknown prerequisite step ${id}`);
    if (visiting.has(id)) throw new InputError(`cycle at step ${id}`);
    visiting.add(id);
    for (const question of step.requires) if (!questions.has(question)) throw new InputError(`step ${id} requires an unknown question ${question}`);
    const all = new Set<string>();
    for (const parent of step.after) for (const ancestor of [parent, ...visit(parent)]) all.add(ancestor);
    visiting.delete(id);
    ancestors.set(id, all);
    return all;
  };
  for (const step of plan.steps) visit(step.id);
  if (record.change === "migration") {
    if (!plan.steps.some((step) => step.action === "verify")) throw new InputError("a migration plan needs a verify step (QA)");
    for (const step of plan.steps.filter((step) => step.action === "rollout")) {
      if (![...visit(step.id)].some((ancestor) => steps.get(ancestor)!.action === "verify")) throw new InputError(`rollout step ${step.id} must come after a verify step (QA)`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The promise of a change and its design analysis.

interface Material {
  now: PromiseMap;
  base: PromiseMap;
  /** What differs from the base in the change's scope: its contracts and the files that declare them. */
  changes: (PromiseChange & { preexisting: boolean })[];
  files: Set<string>;
}

function materialOf(project: ChangeProject, record: ChangeRecord, now = promiseOf(project.ts(), workingDesigns(project.root, project.config))): Material {
  const base = asMap(record.base.items);
  const contracts = new Set(record.contracts);
  const files = new Set<string>();
  for (const map of [base, now]) for (const item of map.values()) if (item.kind === "signature" && contracts.has(item.key)) files.add(item.file);
  const inScope = (item: PromiseItem) => (item.contract !== null && contracts.has(item.contract)) || files.has(item.file);
  const changes = promiseDifference(base, now)
    .filter((change) => inScope(change.item))
    .map((change) => {
      const before = base.get(change.key)?.digest;
      const atStart = Object.hasOwn(record.start.items, change.key) ? record.start.items[change.key] : undefined;
      return { ...change, preexisting: atStart !== before && atStart === now.get(change.key)?.digest };
    });
  return { now, base, changes, files };
}

/** The other rules of the files a changed rule is declared in: each needs a stated relation in the analysis. */
function neighboursOf(material: Material, keys: ReadonlySet<string>): string[] {
  const files = new Set(material.changes.map((change) => change.item.file));
  return [...material.now.values()].filter((item) => item.kind === "rule" && files.has(item.file) && !keys.has(item.key)).map((item) => item.key).sort(compareText);
}

function bindingOf(root: string, material: Material, analysis: DesignAnalysis, consumers: string[]): Binding {
  const keys = [...analysis.rules.map((rule) => rule.key), ...analysis.related.map((related) => related.key)];
  const evidence = [...(analysis.sources ?? []), ...(analysis.decisions ?? []).flatMap((decision) => decision.evidence ?? [])];
  return {
    items: Object.fromEntries(keys.sort(compareText).map((key) => [key, material.now.get(key)?.digest ?? null])),
    glossary: fileDigest(root, GLOSSARY),
    evidence: Object.fromEntries(evidence.map((at) => [`${at.file}:${at.line}`, lineDigest(root, at)])),
    consumers,
  };
}

/** What changed since the analysis was recorded: the rules it compared, the shared glossary, the evidence it cites. */
function staleParts(root: string, now: PromiseMap, bound: Binding): string[] {
  const parts: string[] = [];
  for (const [key, digest] of Object.entries(bound.items)) if ((now.get(key)?.digest ?? null) !== digest) parts.push(`rule ${key} changed`);
  if (fileDigest(root, GLOSSARY) !== bound.glossary) parts.push(`${GLOSSARY} changed`);
  for (const [at, digest] of Object.entries(bound.evidence)) {
    const [file, number] = [at.slice(0, at.lastIndexOf(":")), Number(at.slice(at.lastIndexOf(":") + 1))];
    if (lineDigest(root, { file, line: number }) !== digest) parts.push(`evidence ${at} changed`);
  }
  return parts;
}

/** What the analysis leaves out of the actual change: rules, their Examples, consumers, neighbouring rules and terms. */
function gapsOf(material: Material, analysis: DesignAnalysis, context: ContextReport | undefined): string[] {
  const gaps: string[] = [];
  const stated = new Map(analysis.rules.map((rule) => [rule.key, rule]));
  for (const change of material.changes) {
    const rule = stated.get(change.key);
    if (!rule) gaps.push(`${change.key} was ${change.change} but the analysis does not cover it`);
    else if (rule.change !== change.change) gaps.push(`${change.key} was ${change.change}, the analysis says ${rule.change}`);
    else if (change.change !== "removed" && change.item.kind === "rule") {
      const listed = new Set((rule.examples ?? []).map((title) => title.replace(/\s+/g, " ").trim().toLowerCase()));
      for (const example of change.item.examples) if (!listed.has(example.toLowerCase())) gaps.push(`${change.key}: Example "${example}" is not in the analysis`);
    }
  }
  const actual = new Set(material.changes.map((change) => change.key));
  for (const rule of analysis.rules) if (!actual.has(rule.key)) gaps.push(`${rule.key} is in the analysis as ${rule.change} but did not change`);
  const related = new Map(analysis.related.map((entry) => [entry.key, entry]));
  for (const key of neighboursOf(material, actual)) if (!related.has(key)) gaps.push(`related rule ${key} is not compared`);
  for (const entry of analysis.related) {
    if (entry.relation === "conflict" && entry.question === undefined) gaps.push(`conflict with ${entry.key} names no question for the person`);
    if (entry.question !== undefined && !(analysis.questions ?? []).some((question) => question.id === entry.question)) gaps.push(`related ${entry.key} names an unknown question ${entry.question}`);
  }
  const consumers = new Set(analysis.consumers.map((consumer) => consumer.name));
  for (const consumer of consumersOf(context)) if (!consumers.has(consumer)) gaps.push(`consumer ${consumer} is not assessed`);
  const terms = new Set(analysis.terms.map((term) => term.term.toLowerCase()));
  const changedText = material.changes.map((change) => change.item.title.toLowerCase()).join("\n");
  for (const contract of context?.contracts ?? []) {
    for (const term of contract.terms ?? []) {
      if (changedText.includes(term.term.toLowerCase()) && !terms.has(term.term.toLowerCase())) gaps.push(`term "${term.term}" used by a changed rule is not in the analysis`);
    }
  }
  const questionIds = new Set((analysis.questions ?? []).map((question) => question.id));
  for (const decision of analysis.decisions ?? []) {
    if (!questionIds.has(decision.question)) gaps.push(`decision for an unknown question ${decision.question}`);
    if (decision.by === "person" && decision.quote === undefined) gaps.push(`decision ${decision.question} by the person needs their words as quote`);
    if (decision.by === "repository" && decision.evidence === undefined) gaps.push(`decision ${decision.question} from the repository needs evidence`);
  }
  return gaps;
}

/** The declared consumers of the selected contracts, by name, sorted: what `cage graph <Name> --used-by` lists at depth one. */
function consumersOf(context: ContextReport | undefined): string[] {
  const selected = new Set(context?.contracts.map((contract) => contract.name) ?? []);
  // A contract or family is named as in the designs; a module importing types keeps its label (`module src/x`).
  return [...new Set((context?.contracts ?? []).flatMap((contract) => (contract.consumers ?? []).map((edge) => edge.fromLabel.replace(/^(contract|family) /, ""))))].filter((name) => !selected.has(name)).sort(compareText);
}

// ---------------------------------------------------------------------------------------------------------------
// Per-rule review (`change.review: "changed"`): a verdict covers one rule and the material it rests on, never the contract.

interface RuleReview { key: string; fingerprint: string; files: string[]; status: "missing" | "stale" | "weak" | "adequate"; why: string }

/**
 * The material of each own rule of the contracts: the rule's text, the files of the contract's implementations whole,
 * and the call of each linked test (found by its line in the file's syntax tree; the whole file when it is not found).
 */
function ruleFingerprints(project: ChangeProject, context: ContextReport | undefined, now: PromiseMap): Map<string, { fingerprint: string; files: string[] }> {
  const ts = project.ts();
  const calls = new Map<string, Map<number, string>>();
  const slice = (file: string, at: number): string | null => {
    if (!calls.has(file)) {
      const byLine = new Map<number, string>();
      try {
        const source = ts.createSourceFile(file, fs.readFileSync(path.join(project.root, file), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
        const visit = (node: ts.Node) => {
          if (ts.isCallExpression(node)) {
            const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
            if (!byLine.has(start)) byLine.set(start, node.getText(source).replace(/\s+/g, " "));
          }
          ts.forEachChild(node, visit);
        };
        visit(source);
      } catch {
        // Unreadable: the file's digest stands for it.
      }
      calls.set(file, byLine);
    }
    return calls.get(file)!.get(at) ?? fileDigest(project.root, file);
  };
  const fingerprints = new Map<string, { fingerprint: string; files: string[] }>();
  for (const contract of context?.contracts ?? []) {
    const implementations = [...new Set((contract.implementations ?? []).map((implementation) => implementation.location.file))].sort(compareText);
    for (const invariant of contract.invariants ?? []) {
      if (invariant.inheritedFrom) continue;
      const key = `${contract.name}.${invariant.id}`;
      const tests = [...(invariant.tests ?? []), ...(invariant.examples ?? []).flatMap((example) => example.tests)];
      const files = [...new Set([...implementations, ...tests.map((test) => test.file)])].sort(compareText);
      const material = [now.get(key)?.digest ?? null, implementations.map((file) => [file, fileDigest(project.root, file)]), tests.map((test) => [test.file, test.title, slice(test.file, test.line)]).sort()];
      fingerprints.set(key, { fingerprint: `sha256:rule-v1:${digestOf(material)}`, files });
    }
  }
  return fingerprints;
}

function rulesToReview(project: ChangeProject, record: ChangeRecord, material: Material, context: ContextReport | undefined): RuleReview[] {
  const signatureChanged = new Set(material.changes.filter((change) => change.item.kind === "signature").map((change) => change.key));
  const changed = new Map(material.changes.filter((change) => change.item.kind === "rule" && change.change !== "removed").map((change) => [change.key, change.change]));
  const reviews: RuleReview[] = [];
  for (const [key, { fingerprint, files }] of ruleFingerprints(project, context, material.now)) {
      const contract = key.slice(0, key.indexOf("."));
      const atStart = record.start.rules?.[key];
      const why = changed.has(key) ? `rule ${changed.get(key)}` : signatureChanged.has(contract) ? "contract signature changed" : atStart !== undefined && atStart !== fingerprint ? "its implementation or linked tests changed" : undefined;
      if (why === undefined) continue;
      const verdict = record.reviews[key];
      const status = verdict === undefined ? "missing" : verdict.fingerprint !== fingerprint ? "stale" : verdict.assessment === "adequate" ? "adequate" : "weak";
      reviews.push({ key, fingerprint, files, status, why });
  }
  return reviews.sort((a, b) => compareText(a.key, b.key));
}

// ---------------------------------------------------------------------------------------------------------------
// Status.

export interface PhaseStatus {
  phase: ChangePhase;
  status: "done" | "ready" | "blocked" | "stale" | "not-required";
  skill?: "cage-change" | "cage-design" | "cage-review";
  reasons: string[];
}

export interface ChangeStatus {
  schemaVersion: 1;
  command: "change";
  ok: boolean;
  id: string;
  contracts: string[];
  change: ChangeKind;
  next: { phase: ChangePhase; skill?: string; action: string } | null;
  phases: PhaseStatus[];
  promise: { base: "head" | "start"; changes: { key: string; change: string; kind: string; file: string; line: number; title: string; preexisting: boolean }[] };
  questions: { id: string; question: string; choices: string[]; recommendation?: string; key: string; source: string }[];
  plan: { ready: Routed["ready"]; blocked: Routed["blocked"]; completed: string[]; stale: string[] } | null;
  review: { policy: "off" | "changed" | "require"; rules: RuleReview[] } | null;
  golden: { files: string[]; example: string }[];
  diagnostics: Diagnostic[];
}

/** Under `"design": "warn"` the design's findings are warnings. */
const WARNED: Record<string, string> = {
  E_CHANGE_DESIGN_MISSING: "W_CHANGE_DESIGN_MISSING",
  E_CHANGE_DESIGN_STALE: "W_CHANGE_DESIGN_STALE",
  E_CHANGE_DESIGN_INCOMPLETE: "W_CHANGE_DESIGN_INCOMPLETE",
  E_CHANGE_QUESTION_OPEN: "W_CHANGE_QUESTION_OPEN",
};

/** The derived state of a change, from its record and the project as it is now; writes nothing. */
export function changeStatus(project: ChangeProject, record: ChangeRecord): ChangeStatus {
  const { root, config } = project;
  const policy = config.change?.design ?? "require";
  const diagnostics: Diagnostic[] = [];
  const report = (code: string, message: string, at?: { file: string; line: number }) => {
    const shown = policy === "warn" ? (WARNED[code] ?? code) : code;
    diagnostics.push({ code: shown, severity: shown.startsWith("W_") ? "warning" : "error", message, ...(at ? { file: at.file, line: at.line, column: 1 } : {}) });
  };
  const material = materialOf(project, record);
  const readOnly = record.change === "read-only";
  const designRequired = policy !== "off" && !readOnly && (material.changes.length > 0 || record.change === "feature");
  const needsContext = designRequired || config.change?.review === "changed";
  const context = needsContext ? safeContext(project, material, record) : undefined;

  for (const name of record.contracts) if (!material.now.has(name) && !material.base.has(name)) report("W_CHANGE_NEW_CONTRACT", `${name} is not declared yet: a new contract needs its design first`);
  const preexisting = material.changes.filter((change) => change.preexisting);
  if (preexisting.length > 0) report("W_CHANGE_DIRTY_START", `uncommitted promise changes were already there when the change started: ${preexisting.map((change) => change.key).join(", ")}; they are part of this change's design`);
  if (["repair", "refactor", "migration"].includes(record.change) && material.changes.length > 0) {
    report("W_CHANGE_RECLASSIFIED", `started as ${record.change}, but the active promise changed (${material.changes.map((change) => `${change.key} ${change.change}`).join(", ")}): the design analysis is required`);
  }
  if (readOnly) {
    const now = workspaceState(root);
    const written = record.start.workspace === null || now === undefined ? [] : workspaceDifference(record.start.workspace, now);
    if (material.changes.some((change) => !change.preexisting) || written.length > 0) report("E_CHANGE_READ_ONLY", `the read-only change ${record.id} saw writes: ${[...new Set([...written, ...material.changes.filter((change) => !change.preexisting).map((change) => change.item.file)])].join(", ")}; revert them or start a change that may write`);
  }

  // Design.
  const design: PhaseStatus = { phase: "design", status: "not-required", reasons: [] };
  let designKey: string | null = null;
  if (designRequired) {
    design.skill = "cage-design";
    const first = material.changes[0]?.item;
    const at = first ? { file: first.file, line: first.line } : undefined;
    if (!record.design) {
      design.status = "ready";
      design.reasons.push(material.changes.length > 0 ? `the active promise changed: ${material.changes.map((change) => `${change.key} ${change.change}`).join(", ")}` : "a feature changes the promise: write the design first");
      if (material.changes.length > 0) report("E_CHANGE_DESIGN_MISSING", `${material.changes.map((change) => change.key).join(", ")}: the active promise changed without a recorded design analysis; use the cage-design skill, then cage change record`, at);
    } else {
      const stale = staleParts(root, material.now, record.design.bound);
      const gaps = gapsOf(material, record.design.analysis, context);
      const consumers = consumersOf(context);
      if (context !== undefined && consumers.join() !== record.design.bound.consumers.join()) stale.push(`declared consumers changed (${consumers.join(", ") || "none"})`);
      if (stale.length > 0) {
        design.status = "stale";
        design.reasons.push(...stale);
        report("E_CHANGE_DESIGN_STALE", `the design analysis of ${record.id} is outdated: ${stale.join("; ")}; repeat the analysis with the cage-design skill and record it again`, at);
      } else if (gaps.length > 0) {
        design.status = "blocked";
        design.reasons.push(...gaps);
        report("E_CHANGE_DESIGN_INCOMPLETE", `the design analysis of ${record.id} is incomplete:\n${gaps.join("\n")}`, at);
      } else {
        design.status = "done";
        designKey = digestOf(record.design.bound);
      }
    }
  }

  // Clarify and plan.
  const routed = route(root, record, designKey);
  const changedKeys = new Set(material.changes.filter((change) => change.change !== "removed").map((change) => change.key));
  for (const question of routed.open) {
    const blocks = new Set([...(question.blocks ?? []), ...(record.design?.analysis.related ?? []).filter((entry) => entry.question === question.id).flatMap((entry) => [entry.key, ...record.design!.analysis.rules.map((rule) => rule.key)])]);
    const active = [...blocks].filter((key) => changedKeys.has(key));
    if (active.length > 0) {
      const item = material.now.get(active[0]!);
      report("E_CHANGE_QUESTION_OPEN", `${active.join(", ")} ${active.length === 1 ? "is" : "are"} in the active design while question ${question.id} is open: ${question.question} (${question.choices.join(" | ")}); ask the person, and until they answer keep the rule in Open questions or a draft`, item ? { file: item.file, line: item.line } : undefined);
    }
  }
  const clarify: PhaseStatus = { phase: "clarify", status: routed.open.length > 0 ? "blocked" : questionsOf(record).length > 0 ? "done" : "not-required", reasons: routed.open.map((question) => `question ${question.id} is waiting for the person: ${question.question}`) };
  if (routed.stale.length > 0) clarify.reasons.push(...routed.stale.map((what) => `${what} is outdated`));
  const planRequired = record.change === "migration" || record.plan !== undefined;
  const plan: PhaseStatus = { phase: "plan", status: "not-required", reasons: [] };
  if (planRequired) {
    plan.skill = "cage-change";
    if (!record.plan) {
      plan.status = "ready";
      plan.reasons.push("a migration needs a plan with QA (a verify step) before any rollout, even when the promise stays the same");
    } else if (routed.completed.length === record.plan.proposal.steps.length) plan.status = "done";
    else {
      plan.status = routed.ready.length > 0 ? "ready" : "blocked";
      plan.reasons.push(...routed.ready.map((step) => `step ${step.id} (${step.action}) is ready: ${step.goal}`), ...routed.blocked.map((step) => `step ${step.id} waits for ${[...step.requires.map((id) => `question ${id}`), ...step.after.map((id) => `step ${id}`)].join(", ")}`));
    }
  }

  // Implement, verify, review.
  const implement: PhaseStatus = { phase: "implement", status: readOnly ? "not-required" : "ready", reasons: [] };
  if (!readOnly) {
    if (design.status !== "done" && design.status !== "not-required") implement.reasons.push("the design analysis is not done");
    const blocking = routed.open.filter((question) => (question.blocks ?? []).length > 0 || question.source === "plan");
    if (blocking.length > 0) implement.reasons.push(...blocking.map((question) => `question ${question.id} is open`));
    if (planRequired && !record.plan) implement.reasons.push("the plan is missing");
    if (implement.reasons.length > 0) implement.status = "blocked";
  }
  const verify: PhaseStatus = { phase: "verify", status: readOnly ? "not-required" : "ready", reasons: [] };
  const verifyDigest = currentVerifyDigest(root, material);
  if (!readOnly) {
    if (record.verify === undefined) verify.reasons.push("run cage change verify after the project's own tests; cage runs no test");
    else if (record.verify.digest !== verifyDigest) {
      verify.status = "stale";
      verify.reasons.push("files or designs changed since the last verify");
    } else if (!record.verify.ok) verify.reasons.push(`the last verify found ${record.verify.errors} error(s) in the change's contracts`);
    else verify.status = "done";
  }
  // Verified as the files are now: the implementation is done.
  if (verify.status === "done" && implement.status === "ready") implement.status = "done";
  const reviewPolicy = config.change?.review === "changed" ? "changed" : config.review === "require" ? "require" : "off";
  const review: PhaseStatus = { phase: "review", status: "not-required", reasons: [] };
  let rules: RuleReview[] = [];
  if (!readOnly && reviewPolicy === "changed") {
    rules = rulesToReview(project, record, material, context);
    review.skill = "cage-review";
    const open = rules.filter((rule) => rule.status !== "adequate");
    review.status = rules.length === 0 ? "not-required" : open.length === 0 ? "done" : "ready";
    for (const rule of open) {
      const item = material.now.get(rule.key);
      const at = item ? { file: item.file, line: item.line } : undefined;
      review.reasons.push(`${rule.key}: ${rule.status} (${rule.why})`);
      const code = rule.status === "missing" ? "E_CHANGE_REVIEW_MISSING" : rule.status === "stale" ? "E_CHANGE_REVIEW_STALE" : "E_CHANGE_REVIEW_WEAK";
      report(code, `${rule.key} (${rule.why}) needs a semantic review of this rule; use the cage-review skill on it and record the verdict with cage change record`, at);
    }
  } else if (!readOnly && reviewPolicy === "require") {
    review.status = "ready";
    review.skill = "cage-review";
    review.reasons.push('"review": "require": cage check requires a fresh review of each changed contract; run cage review');
  }

  const discovery: PhaseStatus = { phase: "discovery", status: "done", reasons: context === undefined || context.ok ? [] : ["cage context could not be made; read the designs directly"] };
  const phases = [discovery, clarify, design, plan, implement, verify, review];
  const pending = phases.find((phase) => phase.status !== "done" && phase.status !== "not-required" && !(phase.phase === "review" && reviewPolicy === "require"));
  const ACTIONS: Record<ChangePhase, string> = {
    discovery: "read cage context of the contracts",
    clarify: "ask the person the open questions; record each answer with cage change record",
    design: "use the cage-design skill: update the design, then record the analysis with cage change record",
    plan: "record the plan (cage change schema plan) and mark finished steps",
    implement: "change the code and tests, then run the project's tests",
    verify: "run the project's tests, then cage change verify",
    review: "use the cage-review skill on the listed rules and record the verdicts with cage change record",
  };
  const next = pending === undefined ? null : { phase: pending.phase, ...(pending.skill ? { skill: pending.skill } : {}), action: pending.phase === "plan" && routed.ready.length > 0 ? `do step ${routed.ready[0]!.id}, then record it` : ACTIONS[pending.phase] };
  const golden = (config.change?.golden ?? []).filter((entry) => (context?.contracts ?? []).some((contract) => (contract.implementations ?? []).some((implementation) => entry.files.some((pattern) => path.posix.matchesGlob(implementation.location.file, pattern)))));
  return {
    schemaVersion: 1, command: "change", ok: !diagnostics.some(isError), id: record.id, contracts: record.contracts, change: record.change, next, phases,
    promise: { base: record.base.source, changes: material.changes.map((change) => ({ key: change.key, change: change.change, kind: change.item.kind, file: change.item.file, line: change.item.line, title: change.item.title, preexisting: change.preexisting })) },
    questions: routed.open.map(({ id, question, choices, recommendation, key, source }) => ({ id, question, choices, ...(recommendation ? { recommendation } : {}), key, source })),
    plan: record.plan ? { ready: routed.ready, blocked: routed.blocked, completed: routed.completed, stale: routed.stale } : null,
    review: reviewPolicy === "off" ? null : { policy: reviewPolicy, rules },
    golden, diagnostics,
  };
}

/** `cage context` of the change's contracts that are declared now (a new one is not yet); undefined when none is. */
function safeContext(project: ChangeProject, material: Material, record: ChangeRecord): ContextReport | undefined {
  const declared = record.contracts.filter((name) => material.now.get(name)?.kind === "signature");
  if (declared.length === 0) return undefined;
  try {
    return project.context(declared);
  } catch {
    return undefined;
  }
}

const currentVerifyDigest = (root: string, material: Material) => digestOf([workspaceState(root) ?? null, [...material.now.values()].map((item) => [item.key, item.digest])]);

// ---------------------------------------------------------------------------------------------------------------
// Record and verify.

export function recordInput(project: ChangeProject, id: string | undefined, input: string): ChangeStatus {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch (cause) {
    throw new InputError(`the input is not JSON: ${(cause as Error).message}`);
  }
  const kind = typeof value === "object" && value !== null && "kind" in value ? String((value as { kind: unknown }).kind) : "";
  const shape = SCHEMAS[kind];
  if (!shape) throw new InputError(`"kind" must be one of ${Object.keys(SCHEMAS).join(", ")}`);
  const parsed = parse(shape, value, kind) as Record<string, unknown>;
  const record = readChange(project.root, resolveChangeId(project.root, id));
  const at = new Date().toISOString();
  if (kind === "design") {
    if (record.change === "read-only") throw new InputError("a read-only change records no design");
    const analysis = parsed as unknown as DesignAnalysis;
    for (const question of analysis.questions ?? []) if (record.plan?.proposal.questions?.some((other) => other.id === question.id)) throw new InputError(`duplicate question id ${question.id}`);
    const material = materialOf(project, record);
    const context = safeContext(project, material, record);
    record.design = { analysis, recordedAt: at, bound: bindingOf(project.root, material, analysis, consumersOf(context)) };
  } else if (kind === "answer") {
    const answer = parsed as { question: string; key: string; choice: string; quote: string };
    const question = questionsOf(record).find((candidate) => candidate.id === answer.question);
    if (!question) throw new InputError(`unknown question ${answer.question}`);
    if (questionKey(record, question) !== answer.key) throw new InputError(`the key of question ${answer.question} is not the current one: the question changed; ask it again`);
    if (!question.choices.includes(answer.choice)) throw new InputError(`invalid choice for ${answer.question}; expected one of ${question.choices.join(", ")}`);
    record.answers[answer.question] = { key: answer.key, choice: answer.choice, quote: answer.quote };
  } else if (kind === "plan") {
    const proposal = parsed as unknown as Plan;
    validatePlan(record, proposal);
    record.plan = { proposal, done: record.plan?.done ?? {} };
  } else if (kind === "step") {
    const step = parsed as { step: string; key: string; evidence: string };
    const status = changeStatus(project, record);
    const ready = status.plan?.ready.find((candidate) => candidate.id === step.step);
    if (!record.plan || !ready) throw new InputError(`step ${step.step} is not ready`);
    if (ready.key !== step.key) throw new InputError(`the key of step ${step.step} is not the current one`);
    record.plan.done[step.step] = { key: step.key, evidence: step.evidence };
  } else {
    if (project.config.change?.review !== "changed") throw new InputError('per-rule verdicts need "change": { "review": "changed" }; under "review" use cage review --record');
    const status = changeStatus(project, record);
    const rules = new Map((status.review?.rules ?? []).map((rule) => [rule.key, rule]));
    const designOf = new Map(status.promise.changes.map((change) => [change.key, change.file]));
    for (const verdict of (parsed as { verdicts: Verdict[] }).verdicts) {
      const rule = rules.get(verdict.rule);
      if (!rule) throw new InputError(`${verdict.rule} needs no review in this change`);
      if (rule.fingerprint !== verdict.fingerprint) throw new InputError(`the fingerprint of ${verdict.rule} is not the current one; review the current material`);
      for (const at of verdict.evidence) {
        if (!rule.files.includes(at.file) && designOf.get(verdict.rule) !== at.file) throw new InputError(`${verdict.rule}: evidence ${at.file} is not part of the rule's material (${rule.files.join(", ")})`);
        if (lineDigest(project.root, at) === null) throw new InputError(`${verdict.rule}: evidence ${at.file}:${at.line} does not exist`);
      }
      record.reviews[verdict.rule] = { ...verdict, recordedAt: at };
    }
  }
  writeChange(project.root, record);
  return changeStatus(project, record);
}

export function verifyChange(project: ChangeProject, id: string | undefined): ChangeStatus {
  const record = readChange(project.root, resolveChangeId(project.root, id));
  if (record.change === "read-only") throw new InputError("a read-only change has nothing to verify");
  const scope = materialOf(project, record);
  const before = currentVerifyDigest(project.root, scope);
  const contracts = new Set(record.contracts);
  const errors = project.check().filter((diagnostic) => isError(diagnostic) && ((diagnostic.contract !== undefined && contracts.has(diagnostic.contract)) || (diagnostic.file !== undefined && scope.files.has(diagnostic.file))));
  // A run that saw the files change is no evidence for either state.
  if (currentVerifyDigest(project.root, scope) === before) record.verify = { at: new Date().toISOString(), digest: before, errors: errors.length, ok: errors.length === 0 };
  writeChange(project.root, record);
  const status = changeStatus(project, record);
  status.diagnostics.push(...errors);
  status.ok = status.ok && errors.length === 0;
  return status;
}

export { InputError as ChangeInputError };

// ---------------------------------------------------------------------------------------------------------------
// The gate and the hooks: the active promise against where the session started, whatever the change was started as.

/** The designs at the start of the session, kept beside the gate's session-start record. */
export interface SessionSnapshot { kind: "cage-change-snapshot"; format: 1; root: string; designs: DesignTexts; workspace: Record<string, string> | null }

const snapshotFile = (session: string, root: string) => recordFile(session, root).replace(/\.json$/, ".change.json");
const shownFile = (session: string, root: string) => recordFile(session, root).replace(/\.json$/, ".change-shown.json");

/**
 * At a session's start (or clear), the active designs and the files Git sees changed, written once beside the gate's
 * record: a dirty tree at the start is the session's baseline, not its work. A resumed session keeps its first snapshot.
 */
export function startChangeSession(root: string, config: Config, session: string | undefined, source: string | undefined): void {
  // As the session record: a start or a clear in a Git repository only; a resumed session compares with HEAD.
  if (session === undefined || session === "" || (source !== "startup" && source !== "clear")) return;
  const file = snapshotFile(session, path.resolve(root));
  if (fs.existsSync(file)) return;
  const workspace = workspaceState(root);
  if (workspace === undefined) return;
  writeOnce(file, { kind: "cage-change-snapshot", format: 1, root: path.resolve(root), designs: workingDesigns(root, config), workspace } satisfies SessionSnapshot);
}

/** The session's snapshot when it has one this user alone may write, else HEAD's designs (Codex, resumed sessions), else none. */
export function sessionBaseline(root: string, config: Config, session: string | undefined): DesignTexts | undefined {
  if (session !== undefined && session !== "") {
    const read = readTrusted(snapshotFile(session, path.resolve(root)));
    if (read !== "missing" && "value" in read) {
      const snapshot = read.value as SessionSnapshot;
      if (snapshot?.kind === "cage-change-snapshot" && snapshot.format === 1 && snapshot.root === path.resolve(root)) return snapshot.designs;
    }
  }
  return headDesigns(root, config);
}

/** What the edit hooks already said in this session, so that nothing is repeated on every edit. */
export function shownInSession(root: string, session: string | undefined): { shown: Set<string>; save: () => void } {
  if (session === undefined || session === "") return { shown: new Set(), save: () => {} };
  const file = shownFile(session, path.resolve(root));
  const read = readTrusted(file);
  const shown = new Set<string>(read !== "missing" && "value" in read && Array.isArray(read.value) ? (read.value as string[]) : []);
  const before = shown.size;
  return { shown, save: () => { if (shown.size !== before) writeWhole(file, [...shown]); } };
}

/** The changes of the active promise since the baseline that still lack a fresh design analysis, as diagnostics. */
export function changeGateDiagnostics(project: Omit<ChangeProject, "check">, baseline: DesignTexts | undefined): Diagnostic[] {
  const { root, config } = project;
  const policy = config.change?.design ?? "require";
  const records = readChanges(root);
  const diagnostics: Diagnostic[] = [];
  // A read-only change is held to its start, whatever the baseline.
  for (const record of records.filter((candidate) => candidate.change === "read-only")) {
    diagnostics.push(...changeStatus({ ...project, check: () => [] }, record).diagnostics.filter((diagnostic) => diagnostic.code === "E_CHANGE_READ_ONLY"));
  }
  if (baseline === undefined || (policy === "off" && config.change?.review !== "changed")) return diagnostics;
  const texts = workingDesigns(root, config);
  // The same texts state the same promise: nothing to parse.
  if (JSON.stringify(texts) === JSON.stringify(baseline)) return diagnostics;
  const ts = project.ts();
  const now = promiseOf(ts, texts);
  const changes = promiseDifference(promiseOf(ts, baseline), now);
  if (changes.length === 0) return diagnostics;
  const writing = records.filter((record) => record.change !== "read-only");
  const statuses = new Map(writing.map((record) => [record.id, changeStatus({ ...project, check: () => [] }, record)]));
  const seen = new Set<string>();
  for (const change of changes) {
    const owners = writing.filter((record) => record.design?.analysis.rules.some((rule) => rule.key === change.key));
    const at = { file: change.item.file, line: change.item.line, column: 1 };
    if (policy !== "off" && owners.length === 0) {
      const contract = change.item.contract;
      const started = writing.find((record) => contract !== null && record.contracts.includes(contract));
      diagnostics.push({
        code: policy === "warn" ? "W_CHANGE_DESIGN_MISSING" : "E_CHANGE_DESIGN_MISSING", severity: policy === "warn" ? "warning" : "error", ...at,
        message: `${change.key}: the active promise was ${change.change} in this session without a recorded design analysis; ${started ? `continue change ${started.id}` : `run cage change start ${contract ?? "<Contract>"}`}, use the cage-design skill, then cage change record`,
      });
      continue;
    }
    for (const owner of owners) {
      for (const diagnostic of statuses.get(owner.id)!.diagnostics) {
        if (diagnostic.severity !== "error" || !/^E_CHANGE_/.test(diagnostic.code)) continue;
        const identity = `${owner.id}\0${diagnostic.code}\0${diagnostic.message}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        diagnostics.push(diagnostic);
      }
    }
  }
  return diagnostics;
}

export interface HookAnswer { stdout: string }

/**
 * `cage change hook`: PreToolUse and PostToolUse of an agent's file tools. Before a write to code under a module whose
 * active promise changed without a fresh analysis it refuses the write with the code and the skill to use; designs,
 * drafts, tests and the change records are never refused. It names the project's Golden example for a path once per
 * session. After a write to a design it says what the write made outdated. Nothing is printed when there is nothing
 * to say; anything unexpected lets the tool run.
 */
export function changeHook(project: Omit<ChangeProject, "check">, input: Record<string, unknown>, baseline: DesignTexts | undefined, shown: Set<string>): HookAnswer {
  const event = input.hook_event_name;
  const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
  const target = [toolInput.file_path, toolInput.notebook_path, toolInput.path].find((value): value is string => typeof value === "string");
  if ((event !== "PreToolUse" && event !== "PostToolUse") || target === undefined) return { stdout: "" };
  const { root, config } = project;
  const file = path.relative(root, path.resolve(typeof input.cwd === "string" ? input.cwd : root, target)).split(path.sep).join("/");
  if (file.startsWith("../") || path.isAbsolute(file)) return { stdout: "" };
  const isDesign = /\.cage(\.draft)?\.mdx$/.test(file) || file.startsWith(".cage/");
  const isTest = config.tests.some((pattern) => path.posix.matchesGlob(file, pattern.replace(/^\.\//, "")));
  const answer = (fields: Record<string, unknown>) => ({ stdout: `${JSON.stringify({ hookSpecificOutput: { hookEventName: event, ...fields } })}\n` });
  if (event === "PostToolUse") {
    if (!isDesign) return { stdout: "" };
    const pending = changeGateDiagnostics(project, baseline).filter((diagnostic) => /^[EW]_CHANGE_DESIGN/.test(diagnostic.code));
    const message = pending.map(formatDiagnostic).join("");
    if (message === "" || shown.has(`post:${sha(message)}`)) return { stdout: "" };
    shown.add(`post:${sha(message)}`);
    return answer({ additionalContext: `cage: the design changed the active promise; before the code changes:\n${message}` });
  }
  const golden = (config.change?.golden ?? []).filter((entry) => entry.files.some((pattern) => path.posix.matchesGlob(file, pattern)) && !shown.has(`golden:${entry.example}`));
  for (const entry of golden) shown.add(`golden:${entry.example}`);
  const goldenText = golden.length === 0 ? "" : `cage: the project's Golden example for ${file}: ${golden.map((entry) => entry.example).join(", ")}; read it before writing.`;
  if (!isDesign && !isTest) {
    const blockers = changeGateDiagnostics(project, baseline).filter((diagnostic) => diagnostic.severity === "error" && diagnostic.code !== "E_CHANGE_READ_ONLY" && !/^E_CHANGE_REVIEW/.test(diagnostic.code) && diagnostic.file !== undefined && (file.startsWith(`${path.posix.dirname(diagnostic.file)}/`) || path.posix.dirname(diagnostic.file) === "."));
    if (blockers.length > 0) {
      return answer({ permissionDecision: "deny", permissionDecisionReason: `cage: the active promise of this module changed; the design comes before the code:\n${blockers.map(formatDiagnostic).join("")}Designs and tests stay writable.` });
    }
  }
  return goldenText === "" ? { stdout: "" } : answer({ additionalContext: goldenText });
}

// ---------------------------------------------------------------------------------------------------------------
// Text.

export function formatChangeStatus(status: ChangeStatus): string {
  const lines = [`change ${status.id}: ${status.change} of ${status.contracts.join(", ")}`];
  for (const phase of status.phases) {
    lines.push(`  ${phase.phase.padEnd(10)}${phase.status}${phase.skill && phase.status !== "done" && phase.status !== "not-required" ? ` (skill ${phase.skill})` : ""}`);
    for (const reason of phase.reasons) lines.push(`    - ${reason.replaceAll("\n", "\n      ")}`);
  }
  if (status.promise.changes.length > 0) {
    lines.push(`promise changes since ${status.promise.base === "head" ? "HEAD" : "the start"}:`);
    for (const change of status.promise.changes) lines.push(`  ${change.change.padEnd(8)}${change.key} (${change.file}:${change.line})${change.preexisting ? " — already there at the start" : ""}`);
  }
  for (const question of status.questions) lines.push(`question ${question.id} [key ${question.key}]: ${question.question} (${question.choices.join(" | ")})${question.recommendation ? `; recommended: ${question.recommendation}` : ""}`);
  for (const step of status.plan?.ready ?? []) lines.push(`ready step ${step.id} [key ${step.key}]: ${step.action} — ${step.goal}`);
  for (const rule of status.review?.rules ?? []) lines.push(`review ${rule.key} [fingerprint ${rule.fingerprint}]: ${rule.status} (${rule.why}); material ${rule.files.join(", ") || "none"}`);
  for (const entry of status.golden) lines.push(`golden: ${entry.example} for ${entry.files.join(", ")}`);
  for (const diagnostic of status.diagnostics) lines.push(formatDiagnostic(diagnostic).replace(/\n$/, ""));
  lines.push(status.next === null ? "next: nothing; the change is complete" : `next: ${status.next.phase}${status.next.skill ? ` with skill ${status.next.skill}` : ""} — ${status.next.action}`);
  return `${lines.join("\n")}\n`;
}
