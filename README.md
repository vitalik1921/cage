<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/vitalik1921/cage/main/docs/logo-dark.png">
    <img src="https://raw.githubusercontent.com/vitalik1921/cage/main/docs/logo.png" alt="cage" width="260">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/cage-ts"><img src="https://img.shields.io/npm/v/cage-ts" alt="npm"></a>
  <a href="https://github.com/vitalik1921/cage/actions/workflows/ci.yml"><img src="https://github.com/vitalik1921/cage/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

<p align="center"><b>Coding agents change code fast, and the spec and the tests quietly fall behind:</b><br>
the spec promises one thing, the code does another, and a test that still passes no longer checks either.</p>

Cage keeps the three in sync — **the spec** (what a TypeScript module promises), **the code** and **the tests** — and tells your coding agent what is out of sync before it hands the work back.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/vitalik1921/cage/main/docs/how-it-works-dark.svg">
    <img src="https://raw.githubusercontent.com/vitalik1921/cage/main/docs/how-it-works.svg" alt="The spec declares an interface and a rule; Cage checks that the code fits the interface, that the rule has a linked test, and that the review is up to date; whatever is missing goes back to the agent, which fixes it and checks again." width="900">
  </picture>
</p>

- **The spec** is a Markdown file next to the code (`quota.cage.mdx`): TypeScript interfaces, Gherkin Rules stating observable promises, and Examples showing concrete cases. Legacy JSDoc `@invariant` rules also work.
- **The code** binds one contract per API surface (`@implements Quota`); **the tests** say which rules they check (`@covers consume`).
- **Cage checks deterministically** — no model involved, the same answer on every run — that public methods, fields and signatures match the declared contracts exactly (using TypeScript types), that every rule has a linked test with a body or an explicit skip/todo, and that the review of those tests is up to date. **It does not run your tests**: whether they pass is your test runner's job, so CI runs both (see [In CI](#in-ci)).
- **The review** is your agent's written verdict that the tests really check the rules: the judgement is the agent's, whether it is still up to date is Cage's. Cage stores it with a hash of the contract, the spec's prose, the code and tests, and their fingerprinted local dependencies. New reviews ignore ordinary code comments and spacing; changes to code, requirements or significant annotations ask for a new review, naming what changed.
- **When the agent says it is done** (the Stop hook of Claude Code or Codex), Cage sends blocking errors back to it. Warnings stay in `cage check`. In Claude Code the same command at the start of a session records where the session began, so that only errors the session brought in block: an agent that answered a question, or changed one module, is not sent after errors it found there. After three tries in one session it lets the agent stop, with the report.

Cage runs locally and makes no model calls: your agent does the judging, your test runner runs the tests. Start with one module — the bundled skills can write its spec from existing code. Node ≥ 24.11, TypeScript 5 or 6.

**What a green `cage check` means**, and what it does not:

| Green means | It does not mean |
| --- | --- |
| Every contract has an implementation with matching public members and signatures; extra public instance/static members are errors | That the implementation behaves as the rules say |
| Every concrete contract's rule (Gherkin or JSDoc) has a linked test (`@covers`), and at least one has a body or is explicitly `skip`/`todo` (its own or its suite's), with no broken import of a project file; skip/todo stays inactive in counts | That the test asserts the rule, or that it passes — Cage reads tests, it never runs them; a test can also be skipped at run time |
| With `examples: "require"`, every Gherkin Example has an active test linked by its rule and title | That the test checks its Given/When/Then or every outline row |
| With `review: "require"`, every contract has a recorded verdict for its material as it is now | That the verdict is right: it is a reviewer's attestation, often the coding agent's own |

## What it catches

Examples of diagnostics for Quota, introduced in [Start](#start).

**A rule with no test.** The spec promises that a take uses exactly one send; no test is linked to that rule.

```text
E_TEST_MISSING: Quota.consume (src/quota/quota.cage.mdx:20:6)
```

**A test that changed after its review.** The agent “simplified” the test of that rule; it still passes. Cage names the test. This warning becomes a blocking error under `review: "require"`:

```text
W_REVIEW_STALE: Quota (src/quota/quota.cage.mdx:16:18)
  - test "takes exactly one send" (src/quota/quota.test.ts) changed
```

**A frozen interface that changed.** The interface is marked `@final` (frozen), and the agent changes it anyway:

```text
E_LOCK_VIOLATION: Contract "Quota" is `@final` (src/quota/quota.cage.mdx:17:18)
  `take` changed; it was: take(accountId: AccountId): Promise<boolean>;
```

If the agent unfreezes it to get past that, CI compares with the main branch:

```text
$ cage check --base main
E_LOCK_BASE: Contract "Quota" of src/quota is `@final` on main, gone from .cage/lock.json (.cage/lock.json)
```

Every line is a code, the thing and the place; what a code means and what to do about it is one command, `cage codes`.

## How you use it

Two skills come with Cage: **`cage-design`** writes and changes specs, **`cage-review`** judges whether the tests really check the rules and records the verdict. In Claude Code they load when the task matches, or by name: `/cage-design`, `/cage-review` (`/cage:cage-design` with the plugin). Codex finds them in `.agents/skills/`. The prompts below are what you type.

**Bring an existing module under Cage.**

```text
Write the spec for src/modules/accounts from its code and tests.
```

`cage-design` reads the module's public surface and its tests, picks the few contracts worth keeping (services, ports — not helpers or DTOs, which go to `.cageignore`), states the intended promises, adds missing tests, tags the code and tests, and runs `cage check`. Test gaps belong in the review, not in a weakened rule. What it could not decide goes under “Open questions” in the spec.

**Plan a new module, spec first.**

```text
Plan a spec for a send quota: each account gets N sends a month; a send is refused when none are left.
```

`cage-design` writes the spec — Feature context, Rules and Examples, glossary, TypeScript declarations and undecided open questions — and checks it with `cage check --phase design`. You read it; then `Implement the spec.` From here the Stop hook holds the agent to it: code that does not fit, or a rule with no test, comes back before the agent may finish.

**Change behaviour through the spec.**

```text
A deleted organization must not come back from a late webhook. Change the spec first, then the code.
```

The agent edits the rule, then the code and its tests. Those edits make the recorded review outdated, so when review is required or requested the agent uses `cage-review`, which judges the changed rule against the new tests and records the verdict.

**Review a change someone else made.**

```text
Review the last commit in src/modules/accounts: do the tests still check what the spec promises?
```

`cage check` names what changed since the last review — this test, that implementation, this contract — and `cage review` groups outdated contracts sharing a changed part or dependency file and prints ready-to-run commands. Each contract needing review appears in one suggested packet, with its additional changes listed separately. For example:

```text
### cage review Fill UpdateHeadline
- Shared: dependency changed (src/humanize.config.ts) → Fill, UpdateHeadline
- Additional for Fill: implementation fill changed (src/fill.ts:12)
```

Run the suggested command from the project root. Its packet starts with the shared changes and their material, followed by each consumer's rules, tests and previous findings. Shared parts appear once with the union of their source ranges; whole files supersede excerpts. Grouping a dependency file does not mean every contract uses the same lines or has the same review baseline. `cage-review` reads the common material once, checks its effect on each consumer and records separate verdicts against their own fingerprints. JSON reports expose `groups`, including `command` argument arrays, `sharedChanges` with their consumers, and `additionalChanges` per contract.

Markdown packets put a reference dictionary first: `F1` names a full file path, `T1` names a test at its file/line/column with its title, and `S1` identifies a shared change. Invariants refer to test IDs instead of repeating their paths and titles. The source blocks keep their original text and line numbers; the verdict section lists each fingerprint once and gives one schema example for all contracts. These IDs are local to the packet: use the dictionary's **full paths** in recorded `evidence`, since `--record` does not expand IDs. `--format json` keeps full paths and the existing record schema is unchanged.

Experimental: `cage review NameA NameB --files context` adds full design documents, implementation slices, tests of touched invariants with their setup, test helpers and fingerprinted dependency slices. Markdown includes each selected source line once per file; JSON retains the excerpts for each part. It retains full previous findings and suggested changes and names dependency boundaries still outside the packet. This is current source, including unchanged context, and does not run tests. The default remains `--files changed` while review quality and total reading cost are evaluated.

**Keep agreements in CI.** Mark the contracts others rely on `@final` (no changes) or `@extendable` (additions only) and run `cage lock`. In CI, `cage check --base origin/main` fails a branch that changed or unfroze them.

## Cage checks itself

This repository has its own spec, [`src/cage.cage.mdx`](https://github.com/vitalik1921/cage/blob/main/src/cage.cage.mdx): the command line, the configuration loader and the legend of codes as contracts, the rules of this README as their invariants, and the harness's own tests linked to them. CI runs `cage check` on it with the published package, and the Stop hook holds the agent that works on Cage to the same loop as any other project.

## Does it help?

A first evaluation: one module of a production TypeScript service (NestJS, Drizzle, PostgreSQL), Claude Sonnet 5.5 as the agent, two review runs and three implementation runs per variant. These are preliminary signals, not significant results. Method, tools and every number: [docs/evaluation.md](https://github.com/vitalik1921/cage/blob/main/docs/evaluation.md).

The variants: **with Cage** (plugin and spec), **spec only** (the spec file in the repository, no Cage), and **no spec**.

**Review.** We planted eight problems that keep every test green — weakened tests, bugs the tests cannot see, spec and code drifting apart — as “the last commit by another agent”, then asked an agent to review the module.

| | With Cage | Spec only | No spec |
| --- | --- | --- | --- |
| Planted problems the reviewer found | **100%** (16/16) | 88% (14/16) | 79% (11/14) |
| — of them weakened or disabled tests | **100%** (8/8) | 75% (6/8) | 63% (5/8) |
| False alarms by the reviewer on a clean copy | 0% (0/16) | 0% (0/16) | 0% (0/14) |
| Cost of a review | +39% | baseline | −16% |

Denominators are problems × runs: 8 problems × 2 runs. Without a spec the problem “spec drifted from the code” cannot exist, so 7 × 2.

The difference from spec only came from one problem: an e2e test that had quietly stopped checking an update was reported in 2/2 reviews with Cage and in 0/4 without it. `cage check` had flagged that test as changed since its last review, and the reviewer went to it.

`cage check` on its own — no model calls or token cost — localizes the changes that need review: for every planted problem (8/8) it named the changed test, code or spec. It does not judge them: on the clean copy it flagged the harmless edits the same way.

**Implementing changes.** Three tickets with traps, checked afterwards by hidden behavioural tests against a real database:

| | With Cage | Spec only | No spec |
| --- | --- | --- | --- |
| Runs that passed every hidden test | 89% (8/9) | 100% (9/9) | 100% (9/9) |
| Mutation score of the code the agent changed (share of deliberately broken versions the tests catch), mean over runs | 66% | 66% | 48% |
| Cost of a task | +35% | baseline | −35% |

What the data supports: Cage helped the reviewer notice a specific weakening of a test. This pilot showed no gain in the correctness of implementations, at about a third more cost. The tests were stronger wherever the spec was in the repository, with or without Cage.

## Start

Published on npm as [`cage-ts`](https://www.npmjs.com/package/cage-ts); the command is `cage`.

```sh
npm i -D cage-ts
npx cage init            # .cage/config.json + the Stop and session-start hooks; asks: claude, codex, both or none
npx cage init --agent claude   # the same without the question (CI, scripts): --agent codex, --agent none
```

In Claude Code you may use the plugin instead of the hooks and skills that `init` writes into the repository: it brings the rules, the two skills, the Stop hook and the session-start record, and gates every project that has a `.cage/config.json`. A project set up by an earlier `init` keeps working as before — every error blocks, with the same report — until `init --agent claude` is run again and adds the session-start entry.

```text
npx cage-ts init --agent none        # the configuration only
/plugin marketplace add vitalik1921/cage
/plugin install cage@cage
```

Write a spec for a module in a `*.cage.mdx` file next to its code — or ask your agent to, with the [`cage-design`](https://github.com/vitalik1921/cage/blob/main/plugin/skills/cage-design/SKILL.md) skill, from a plan or from the existing code:

````mdx
# Quota

```gherkin design
Feature: Sending quota
  Each account has a limited number of sends.
  Not: replenishing the quota.

  @Quota.take
  Rule: empty — an empty quota refuses a send
    Example: refuses when nothing is left
      Given account "a" has zero sends
      When a send is requested for "a"
      Then the request is refused

  @Quota.take
  Rule: consume — each successful request consumes exactly one send from that account
    Example: takes exactly one send
      Given account "a" has two sends
      When three sends are requested for "a"
      Then the first two requests succeed
      And the third request is refused
```

## Glossary
- **Send** — one unit consumed by an accepted request.

```ts design
/**
 * @data
 * @description Account identifier.
 */
export type AccountId = string;

/**
 * @contract
 * @description Keeps the remaining sends of each account.
 */
export interface Quota {
  take(accountId: AccountId): Promise<boolean>;
}
```
````

`@contract` marks an interface the code implements; `@data` marks a type. A Gherkin Rule has an id, a sentence and a carrier such as `@Quota.take`. Each Example links to an active test of that rule by title. The reviewer checks its assertions: a title link is not proof. Legacy JSDoc `@invariant` remains supported, including during migration. The [runnable Quota fixture](test/fixtures/quota-gherkin) contains this exact design, implementation, tests and review findings.

Share an API through `extends`: a reusable `@data` interface needs no implementation; extending a `@contract` also inherits its invariants. Each contract has one direct implementation, with one `@implements` name per API surface. Designs can import types from installed packages whose entry points resolve to declarations; Cage includes those declarations in review material.

Tag the implementation and the tests:

```ts
/** @implements Quota */
export class MemoryQuota { … }
```

```ts
/** @tests Quota */
describe("MemoryQuota", () => {
  /** @covers empty */
  it("refuses when nothing is left", …);
  /** @covers consume */
  it("takes exactly one send", …);
});
```

Run `npx cage check`. It reports, with file and line, every contract with no implementation, every implementation that does not fit its contract, every rule with no linked test, every outdated review, and every exported class or function of the module the spec does not mention.

## Commands

| Command | What it does |
| --- | --- |
| `cage init` | First configuration, the Stop hook, and two skills for the agent (`cage-design`, `cage-review`). Run once. |
| `cage check` | Designs, implementations, test and Example links, locks, coverage, reviews and lint. Exit 1 on a violation. |
| `cage check --phase design` | Specs only — while you write them. |
| `cage check --phase lint` | Seven core design lint checks, without type checking. |
| `cage check --staged` | The same check of what the Git index holds — the content of the next commit — instead of the working tree: a partly staged file is judged by its staged part. Writes nothing; for a pre-commit hook. |
| `cage migrate gherkin <module-dir…>` | Propose Gherkin Rules in ordinary drafts; `--dry-run` previews the diff. |
| `cage graph [Name]` | Declared dependencies; `--used-by` shows consumers, `--depth n` bounds traversal, `--format mermaid` draws it. |
| `cage context <Name…>` | What to read before changing a contract: the overview and the sections of `.cage/context.md` that link it, its spec text, rules and Examples, its dependencies and consumers, implementations and linked tests, each with its place. `--files <path…>` for the contracts the files implement or test. Writes nothing. |
| `cage mutants <before.json> <after.json>` | Prototype: compares two Stryker reports of the same implementation, before and after a change of the tests, and lists the mutants the tests stopped killing, with the rule each one is linked to where the killing test proves it. Runs nothing, writes nothing; exit 1 on a lost detection. |
| `cage review` | Suggested review groups and commands, shared and additional changes, and the rules they touch. Missing reviews get individual commands. `--all` also lists current contracts. |
| `cage review <Name…>` | One packet for the named contracts: rules, tests, code, previous findings and changed source ranges, with shared parts included once. `--files all` for whole files, `--files none` for references only. The verdict template keeps a separate entry per contract. |
| `cage review --record <file>` | Saves the reviewer's verdict in `.cage/review.json`. From then on `check` wants an up-to-date one for every contract. |
| `cage review --accept` | Takes the current spec, code and tests of every unreviewed contract as accepted, without a verdict: `check` asks for a review only when they change, and counts them apart from reviewed ones. For a person adopting Cage on an existing project; `--all` includes the reviewed contracts too. |
| `cage lock` | Freezes the contracts marked `@final` (no changes) or `@extendable` (additions only); `check` refuses other changes. |
| `cage draft create <spec>` | Writes `<name>.cage.draft.mdx` next to `<name>.cage.mdx`: a copy of the spec, or a new spec when there is none. A short header records the spec's path and the SHA-256 it was copied from. Never overwrites a file. |
| `cage draft check <draft>` | Checks the draft in memory in place of its spec, with every other spec, its consumers and locks; lint output covers the draft and cross-document findings involving it. Lint warnings do not block; promoted severities apply. Implementations, tests and reviews are not checked; nothing is written. |
| `cage draft activate <draft>` | Checks again, then replaces the spec with the draft (header removed) and deletes the draft — only while the spec is still the text the draft was copied from. Records no lock and no review. |
| `cage gate` | `check` for the agent's Stop hook: only errors go back to the agent, and with a session-start record only those the session brought in; reviews block only under `review: "require"`. `init` wires it up, at the stop and at the session start. |
| `cage codes` | What every diagnostic code means and what to do about it. A diagnostic line itself names only the thing and the place. |

`--root <dir>` for a project inside a monorepo; `--format json` for machines (`check`, `lock`, `init`, `draft`, `review --record` and `review --accept` print `text` by default, the `review` packet `markdown`). In CI, `cage check --base origin/main` also refuses a lock that was lifted on the branch. It also lists, as facts beside the diagnostics, the guarantees, Examples and test links the branch removed and the statements and linked tests it changed; lock a contract to forbid that. `check` and `gate` group structural errors with a proven shared cause, show the 50 groups that matter most and count omitted violations by code, so that a long report does not drown an agent: `--max-diagnostics <n|all>`, or `maxDiagnostics` in the configuration.

`.cage/context.md` is an optional map of the project, plain Markdown a person writes: a `#` heading with what the project does, and a section per process with links to the contracts that take part in it (`[Quota](cage:Quota)`). A contract may be linked from several sections. `check` reports a link that names nothing or several declarations (`E_CONTEXT_LINK`); `cage context` and `cage graph` show the sections. The map promises nothing: it creates no implementation, test or review requirement, and no review goes stale when it changes. Versions before it ignore the file.

A draft is how a spec change is proposed without touching the spec in force: `check`, `gate`, `lock` and `review` never read `*.cage.draft.mdx`, whatever the patterns, so a half-written draft breaks nothing and stales no review. Draft paths are relative to the project root. When the spec changed after the draft was made, `activate` refuses (`E_DRAFT_CONFLICT`): carry the draft's changes over to a new draft. After activation, `cage check` asks for the reviews and `cage lock` for any new lock as after any spec edit.

## The loop with an agent

1. The agent changes the spec, the code or a test. When it says it is done, the Stop hook runs `cage gate`.
2. Only errors come back to the agent: a rule with no test, code that does not fit, or a missing, outdated or weak review under `review: "require"`; with the session-start record (Claude Code), only those the session brought in — the ones that were there when it started are one line of counts, and a session that changed nothing the check reads, or that returns to a state checked before, stops without a check. Warnings remain in `cage check`. After three returns in a session the gate lets the agent stop and leaves the report of blockers, so that a check it cannot fix does not hold the session forever.
3. For a review: the agent runs `cage review`, then the suggested `cage review NameA NameB` commands. Connected shared changes form one packet so a consumer appears only once; missing or unknown reviews stay separate. It reads common material once, judges the touched rules of each contract afresh, confirms or revises previous findings on the others, and records the group's verdicts together with `cage review --record`. Additional changes remain visible for each contract. Cage checks that each verdict is complete and is for its contract's current material; the judgement itself is the reviewer's, which may be the same agent. The verdict is tied to a fingerprint of the contract, the prose of its module's spec, its implementations and the tests linked to it — each with the code of its own file it calls and its suite's setup — and their fingerprinted local dependencies, followed a few levels deep (`reviewDependencies`). Where the bounds stop, Cage says so instead of staying silent.
4. `cage check` is clean; the agent stops.

The rules the agent needs are in the `CLAUDE.md` / `AGENTS.md` section that `init` adds (or in the plugin), and in the two skills: `cage-design` — what deserves a contract and what goes to `.cageignore`, and the spec's structure (Feature context, Rules and Examples, glossary, TypeScript declarations and undecided open questions); `cage-review` — how to judge the tests against the rules and record the verdict.

New review fingerprints (`sha256:code-v2:…`) exclude ordinary comments and spacing in implementations, tests, setup and dependencies, including dependencies kept whole. Packets still show the original source. Cage tags, annotated comments and tooling directives remain material; line-sensitive suppressions retain line layout. Literal contents and syntax affected by a newline remain significant. Contract declarations and the spec's prose are still hashed as text, and code with parse errors conservatively keeps its text fingerprint.

Static reads such as `CEILINGS.mouseMoveMs` or `CEILINGS["mouseMoveMs"]` fingerprint that property and its referenced helpers in eligible dependency objects. Independent sibling fields and methods do not invalidate the review. Explicit sibling calls are followed; dynamic keys, escaped or mutated objects, nested or captured mutable state, `this`, getters, spreads, classes and uncertain initialization retain broader scope. Packets keep the full declaration for context. The existing dependency depth and file limits still apply.

Existing `code-v1` fingerprints keep their declaration-level scope; unversioned fingerprints (`sha256:…`) keep their previous source-text rules: upgrading alone does not invalidate or rewrite them. Comment edits can still stale unversioned records until a new verdict is recorded. There is no automatic acceptance or migration.

## Configuration

`.cage/config.json`, written by `init`; every field has a default.

```json
{
  "version": 1,
  "designs": ["src/**/*.cage.mdx"],
  "implementations": ["src/**/*.ts"],
  "tests": ["src/**/*.test.ts", "tests/**/*.test.ts"],
  "testAdapter": "node:test",
  "review": "warn",
  "coverage": "warn",
  "examples": "warn",
  "lint": {},
  "maxDiagnostics": 50
}
```

- `testAdapter`: `node:test` or `vitest`.
- `review`: a contract without an up-to-date review is a warning (`warn`), an error (`require`) or nothing (`off`). The Stop hook blocks on missing, outdated or weak reviews only under `require`; under `warn` they remain visible in `cage check`.
- `coverage`: exported code of a module with a spec but without `@implements` is a warning, an error, or not looked at. Standalone scalar constants such as `const LIMIT = 300` need no contract. A `.cageignore` next to the spec lists files that need none.
- `examples`: `off`, `warn` (default) or `require` for unlinked Examples and Gherkin rules without Examples; `@property` exempts the latter. Outline title matching does not establish row coverage.
- `lint`: core checks for history, settled questions, numbering, size, rule citations and duplicate data names. Warnings by default; `false` disables them. Configure individual severities and limits, or use a local suppression with a reason; see [core lint](docs/reference.md#core-design-lint). Lint warnings have the lowest display priority.
- `maxDiagnostics`: how many groups text `check` and `gate` show at most (JSON limits individual diagnostics) (`50`, or `"all"`); errors come before warnings and missing or outdated review warnings before the other warnings; under `"review": "require"` review errors are listed after the other errors and are the first errors left out; what is left out is counted by code. The exit code and the summary are of everything found.
- `hooks` (absent by default; 1.2.0 or later — earlier versions refuse the key): `{ "gate": { "exclude": ["review"] }, "preCommit": { "exclude": ["review"] } }` leaves whole groups (`coverage`, `review`, `examples`, `lint`) out of `cage gate` and `cage check --staged`, as their own setting off; every other command ignores it, and the report names what was not run. See [`hooks`](docs/reference.md#hooks-what-the-pre-commit-check-and-the-gate-leave-out).
- `reviewDependencies` (`{ "depth": 3, "maxFiles": 40, "exclude": [] }` by default): how far a review's fingerprint follows local imports from the implementation and test files. Type-only imports, `node_modules`, files outside the project, declaration files and `exclude` patterns are not followed. Files beyond the bounds are not fingerprinted and do not produce diagnostics, regardless of review policy. An e2e spec that boots the whole application (a NestJS `AppModule`) reaches every file: exclude that entry point, e.g. `"exclude": ["src/app.module.ts"]`, and the fingerprint keeps to what the contract's code imports.

Commit `.cage/` (config, frozen contracts, reviews) and `.cageignore` with the specs.

## In CI

Cage does not run tests, so a CI job runs both: your tests, then `cage check` with the strict policies. In `.cage/config.json` set `"review": "require"` and `"coverage": "require"`, pin `cage-ts` in `devDependencies`, and add a job like this (GitHub Actions):

```yaml
name: check
on: [push, pull_request]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0              # cage check --base needs the base branch
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - run: npm test                 # your runner: the only step that executes tests
      - run: npx cage check --base origin/${{ github.base_ref || 'main' }}
```

`cage check` exits 1 on any violation and 2 on a configuration or environment problem. Use `cage check`, not `cage gate`, in CI: the gate lets an agent stop after three attempts. Tests skipped at run time (a condition, an environment) are only visible to the runner: make it fail on them if that matters to you.

## Upgrading to 1.0

The compatibility baseline is 0.11.0. Legacy JSDoc designs and existing review records keep their meaning and fingerprint algorithm. Core lint adds warnings only by default; `"lint": false` restores legacy check output. Gherkin is opt-in. Activating a migration changes review material and can stale reviews; no verdict is carried forward automatically.

`cage migrate gherkin src/quota --dry-run` previews a draft. Without `--dry-run` it creates the draft with a title-only Feature after the H1, preserving all prose. Fold Purpose and numbered rules into the Feature, Rules and Examples, then run `cage draft check <draft>` before activation. Existing edited drafts are refused. [Migration details](docs/reference.md#migration-to-gherkin).

Use `@assumption` only for external facts; changes to assumptions stale the document's reviews. `@live` and Gherkin `@final` are explicit errors. TypeScript declaration locks remain supported. Typed tables, constant drift checks, rule locks, advisory lint and automatic review carry-over are deferred.

`cage init` preserves existing instruction files and skills. Review and copy the updated wording from the installed package's `plugin/` directory, or update the Claude plugin; fresh init installations receive the new wording.

For 0.7.x users, upgrading also includes the stricter public signatures, one-contract bindings, one implementation per concrete contract and review-material changes already present by 0.11.0. Those structural and review costs predate 1.0; keep the migration steps below.

### Earlier public API changes (0.8–0.11)

Cage 0.8 checks the complete public API. A project that passed 0.7 can now report structural mismatches.

1. Replace bindings such as `@implements Reads Writes` with one contract per implementation surface. Compose shared API with `extends`; use `@data` for reusable bases that need no implementation of their own. Each `@contract` has one direct implementation.
2. Describe public fields and inherited members as well as methods. Static API uses a separate `@implements-static` contract. Private/protected helpers remain outside the public contract.
3. Match parameter and result types, optional/rest parameters and readonly fields. Import real installed package types where needed; `unknown` does not stand in for a narrower public type. Correct the code or the design according to the intended API.
4. Run `cage check`, the project's tests, and review the affected contracts. Explicit skipped/todo tests satisfy linkage but remain inactive; Cage does not claim they ran.

Text diagnostics now group violations with a shared cause, so `maxDiagnostics` limits groups in text and individual diagnostics in JSON. See [the reference](https://github.com/vitalik1921/cage/blob/main/docs/reference.md) for inheritance, package types and the new structural diagnostics.

## More

- Tags, rules and diagnostics in detail: [docs/reference.md](https://github.com/vitalik1921/cage/blob/main/docs/reference.md).
- How the numbers above were measured: [docs/evaluation.md](https://github.com/vitalik1921/cage/blob/main/docs/evaluation.md).
- Development: `npm test`, `npm run verify`, `npm run smoke`.

MIT.
