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

- **The spec** is a Markdown file next to the code (`quota.cage.mdx`): TypeScript interfaces, Gherkin Rules stating observable promises, and Examples. Legacy JSDoc `@invariant` rules also work.
- **The code** binds one contract per API surface (`@implements Quota`); **the tests** say which rules they check (`@covers consume`).
- **Cage checks deterministically** — no model, the same answer every run — that public members and signatures match the contracts exactly, that every rule has a linked test, and that the review of those tests is up to date. **It does not run your tests.**
- **The review** is your agent's written verdict that the tests really check the rules. Cage stores it with a fingerprint of the contract, the spec, the code, the tests and their local dependencies, and asks for a new one when they change, naming what changed.
- **When the agent says it is done** (the Stop hook of Claude Code or Codex), Cage sends the blocking errors back to it.

Cage runs locally and makes no model calls. Node ≥ 24.11, TypeScript 5 or 6.

**What a green `cage check` means**, and what it does not:

| Green means | It does not mean |
| --- | --- |
| Every contract has an implementation with matching public members and signatures; extra public members are errors | That the implementation behaves as the rules say |
| Every rule has a linked test (`@covers`) with a body or an explicit `skip`/`todo`, and no broken import of a project file | That the test asserts the rule, or that it passes — Cage reads tests, it never runs them |
| With `examples: "require"`, every Gherkin Example has an active test linked by its rule and title | That the test checks its Given/When/Then or every outline row |
| With `review: "require"`, every contract has a recorded verdict for its material as it is now | That the verdict is right: it is a reviewer's attestation, often the coding agent's own |

## A minimal example

A spec, `src/quota/quota.cage.mdx`:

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

`@contract` marks an interface the code implements, `@data` a type. A Rule has an id, a sentence and a carrier (`@Quota.take`). The code and the tests are tagged:

```ts
/** @implements Quota */
export class MemoryQuota { … }

/** @tests Quota */
describe("MemoryQuota", () => {
  /** @covers empty */
  it("refuses when nothing is left", …);
  /** @covers consume */
  it("takes exactly one send", …);
});
```

The [runnable Quota fixture](https://github.com/vitalik1921/cage/tree/main/test/fixtures/quota-gherkin) holds this design with its code, tests and review. `npx cage check` reports, with file and line, a contract with no implementation, code that does not fit, a rule with no test, an outdated review, and exported code the spec does not mention:

```text
E_TEST_MISSING: Quota.consume (src/quota/quota.cage.mdx:16:3)
```

The agent “simplified” a test, and it still passes; Cage names it (an error under `review: "require"`):

```text
W_REVIEW_STALE: Quota (src/quota/quota.cage.mdx:38:18)
  - test "takes exactly one send" (src/quota/quota.test.ts) changed
```

A `@final` (frozen) interface changed — and if the agent unfreezes it, CI compares with the main branch:

```text
E_LOCK_VIOLATION: Contract "Quota" is `@final` (src/quota/quota.cage.mdx:39:18)
  `take` changed; it was: take(accountId: AccountId): Promise<boolean>;
$ cage check --base main
E_LOCK_BASE: Contract "Quota" of src/quota is `@final` on main, gone from .cage/lock.json (.cage/lock.json)
```

Every line is a code, the thing and the place; `cage codes` says what each code means and what to do about it.

## How designs fit together

Nothing is inferred from folders or calls: every level is written down.

- **Module.** A folder with one or more `*.cage.mdx` documents. The module is the unit of a design: its prose, Gherkin and declarations are read together, and its rules can only bind carriers declared in it.
- **Declarations** in the `ts design` blocks, each with one marker:
  - `@contract` is an API with an implementation;
  - `@data` is a shape with none;
  - `@family` is a shared API and rules that no code implements directly.
  Contract names are unique across the project, `@data` names within a module.
- **Rules → Examples → tests.** A Gherkin `Rule` binds to a contract, a family or one member by its tag (`@Quota`, `@Quota.take`; a tag on the Feature is the default). Each Example inside it links the test that has its title. A test names its contract with `@tests Quota` and the rule with `@covers consume`.
- **Code.** `@implements Quota` binds one class, function or const to one contract (`@implements-static` for statics). One contract, one direct implementation.
- **Inheritance.** A contract `extends` another contract, a family or a `@data` shape. It gets the API and the rules, and its tests must cover the inherited rules too. A family's children each need their own implementation, tests and review.
- **Dependencies.** `@uses Sender` on a contract, and `import type` between design documents, link modules. Cycles between modules are an error. A contract's review includes what it uses.
- **Above the modules,** two optional files a person writes:
  - `.cage/context.md` groups contracts by business process (below);
  - `.cage/glossary.md` holds names shared across modules, with aliases and recorded distinctions ([glossary](https://github.com/vitalik1921/cage/blob/main/docs/reference.md#shared-glossary-cageglossarymd)).

`cage graph` shows the dependencies and inheritance (`--used-by` the reverse, `--format mermaid` a diagram). `cage context <Name>` gathers all of this for one contract.

### Grouping by business process: `.cage/context.md`

A module says what each of its contracts promises. It does not say which contracts in other modules take part in the same process. That map is `.cage/context.md`:

```md
# Mailing

Teams schedule campaigns; the service sends them within each account's quota.

## Running a campaign

A campaign sends its messages within the account's quota.

- [Quota](cage:Quota)
- [Sending](cage:Sender)
- [Runner](cage:CampaignRunner)

## Tracking delivery

Every response of the mail provider updates the message's status.

- [Sending](cage:Sender)
- [Statuses](cage:DeliveryLog)
```

- **Overview.** The `#` heading and its text are the overview.
- **Groups.** Every other heading starts a group, which runs to the next heading.
- **Membership.** A contract joins a group through a link `[any text](cage:Name)` in it. One contract can be in several groups: `Sender` is in both.
- **Checked.** `cage check` reports a link to a name that is not there (`E_CONTEXT_LINK`), so a renamed contract cannot leave the map behind.
- **Promises nothing.** The file requires no code or tests and stales no review.

`cage context Sender` prints:
1. the overview;
2. both groups with their text and links, so the agent sees that `Quota`, `CampaignRunner` and `DeliveryLog` work alongside;
3. `Sender`'s own rules, tests, dependencies and terms.

`cage context Quota` prints only "Running a campaign". Without the file there are no groups: `cage context` shows the contract with its direct `@uses` and `extends` ([navigation](https://github.com/vitalik1921/cage/blob/main/docs/reference.md#navigation-cagecontextmd-and-cage-context)).

## Start

Published on npm as [`cage-ts`](https://www.npmjs.com/package/cage-ts); the command is `cage`.

```sh
npm i -D cage-ts
npx cage init                  # .cage/config.json, the hooks, the rules and three skills; asks: claude, codex, both or none
npx cage init --agent claude   # the same without the question (CI, scripts): --agent codex, --agent none
```

`init` writes the Stop hook (`cage gate`), for Claude Code also a SessionStart hook that records where the session began, the agent's rules in `CLAUDE.md` / `AGENTS.md`, and the skills; it never overwrites a file. In Claude Code the plugin can bring the rules, skills and hooks instead; it gates every project of the repository that has a `.cage/config.json`:

```text
npx cage-ts init --agent none        # the configuration only
/plugin marketplace add vitalik1921/cage
/plugin install cage@cage
```

Start with one module: ask the agent to write its spec (below). Commit `.cage/` and any `.cageignore` with the specs. For a pre-commit hook, use `cage check --staged` ([hooks to copy](https://github.com/vitalik1921/cage/blob/main/docs/reference.md#check---staged-what-the-next-commit-holds)).

## The loop with an agent

**`cage-change`** guides everyday changes through `cage change`, which keeps each change's phases and derives from the designs themselves whether the promise changed, so a design step cannot be skipped unnoticed. **`cage-design`** writes and changes specs, **`cage-review`** judges whether the tests check the rules and records the verdict. Claude Code loads them when the task matches, or by name (`/cage-change`, `/cage-design`, `/cage-review`; `/cage:cage-design` with the plugin); Codex finds them in `.agents/skills/`. What you type:

```text
Write the spec for src/modules/accounts from its code and tests.
Plan a spec for a send quota: each account gets N sends a month; a send is refused when none are left.
A deleted organization must not come back from a late webhook. Change the spec first, then the code.
Review the last commit in src/modules/accounts: do the tests still check what the spec promises?
```

What happens then:

1. **Context.** Before changing a contract the agent runs `cage context <Name>`: its spec text, rules, dependencies, consumers, code and tests, with its [process groups](#grouping-by-business-process-cagecontextmd) and the shared terms that concern it. The skills compare new names and rules with the other modules and raise a conflict as an open question, never a silent rename.
2. **Design.** `cage-design` writes the spec — Feature, Rules and Examples, glossary, declarations, open questions — and checks it with `cage check --phase design`. From existing code it keeps the few contracts worth it (helpers and DTOs go to `.cageignore`). You read the spec.
3. **Code.** The agent implements it and tags the code and tests.
4. **Check.** At the Stop hook `cage gate` sends back only errors: code that does not fit, a rule with no test, and under `review: "require"` a missing, outdated or weak review. With the session-start record only errors the session brought in block. After three returns it lets the agent stop with the report.
5. **Review.** `cage review` lists the contracts that need one and the commands to run; `cage review <Name…>` prints the packet — rules, tests, code, what changed, previous findings — and a verdict template. The agent judges each rule and runs `cage review --record <file>`. Cage checks the verdict is complete and current; the judgement is the reviewer's.

The gate does not replace CI: it gives up after three tries, and nothing in Cage runs tests.

## Commands

| Command | What it does |
| --- | --- |
| `cage init` | Configuration, hooks, the agent's rules and the three skills. Run once. |
| `cage check` | Designs, implementations, test and Example links, locks, coverage, reviews and lint. Exit 1 on a violation. |
| `cage check --phase design\|lint` | Specs only, or the core design lint without type checking. |
| `cage check --staged` | The same check of the Git index — the next commit — instead of the working tree. Writes nothing; for a pre-commit hook. |
| `cage check --base <ref>` | Also refuses a lock lifted since `<ref>` and lists the guarantees and test links the branch removed or changed. For CI. |
| `cage gate` | `check` for the Stop hook (`--session-start` for the SessionStart hook): only errors block. |
| `cage context <Name…>` | What to read before changing a contract; `--files <path…>` for the contracts files implement or test. Writes nothing. |
| `cage review [Name…]` | Without names, the contracts that need a review and the suggested commands; with names, the review packet. |
| `cage review --record <file>` | Saves the reviewer's verdict in `.cage/review.json`. |
| `cage review --accept` | Takes unreviewed contracts as accepted without a verdict — a person's decision when adopting Cage, never a way past the gate. |
| `cage lock` | Freezes the contracts marked `@final` (no changes) or `@extendable` (additions only). |
| `cage draft create\|check\|activate` | Propose a spec change in a draft beside the spec in force, check it, then make it the spec. |
| `cage migrate gherkin <dir…>` | Propose Gherkin Rules for JSDoc designs as drafts; `--dry-run` previews. |
| `cage graph [Name]` | Declared dependencies; `--used-by`, `--depth n`, `--format mermaid`. |
| `cage change start <Name…>` | The workflow of one change: phases, what is next, the skill it needs and why anything is blocked; `record`, `verify`, `status`, `close`. A changed rule needs a recorded design analysis; the gate and the edit hooks check it. |
| `cage mutants <before.json> <after.json>` | Prototype: from two Stryker reports, the mutants the changed tests stopped killing, with the rule where proven. Runs nothing. |
| `cage codes` | What every diagnostic code means and what to do about it. |

`--root <dir>` for a project inside a monorepo; `--format json` for machines (`text` by default, the `review` packet `markdown`). Long reports show the 50 diagnostic groups that matter most and count the rest by code (`--max-diagnostics <n|all>`). Every option: [the reference](https://github.com/vitalik1921/cage/blob/main/docs/reference.md#usage).

## Configuration

`.cage/config.json`, written by `init`; every field has a default:

```json
{
  "version": 1,
  "designs": ["src/**/*.cage.mdx"],
  "implementations": ["src/**/*.ts"],
  "tests": ["src/**/*.test.ts", "tests/**/*.test.ts"],
  "testAdapter": "node:test",
  "review": "warn",
  "coverage": "warn",
  "examples": "warn"
}
```

`testAdapter` is `node:test` or `vitest`. `review`, `coverage` (exported code without `@implements`) and `examples` (unlinked Examples) are `off`, `warn` or `require`; the gate blocks on reviews only under `require`. `lint`, `maxDiagnostics`, `reviewDependencies` (how far a review's fingerprint follows local imports) and `hooks` (groups of checks the gate and the pre-commit check leave to CI; 1.2.0 or later) are in [the reference](https://github.com/vitalik1921/cage/blob/main/docs/reference.md#configuration).

## In CI

Cage does not run tests, so CI runs both. Set `"review": "require"` and `"coverage": "require"`, pin `cage-ts` in `devDependencies`, and:

```yaml
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0              # cage check --base needs the base branch
      - uses: actions/setup-node@v4
        with:
          node-version: 24            # Cage needs Node 24.11 or later
      - run: npm ci
      - run: npm test                 # your runner: the only step that executes tests
      - run: npx cage check --base origin/${{ github.base_ref || 'main' }}
```

`cage check` exits 1 on a violation and 2 on a configuration or environment problem. Use `check`, not `gate`, in CI. Tests skipped at run time are visible only to your runner: make it fail on them if that matters.

## Does it help?

A first evaluation: one module of a production TypeScript service (NestJS, Drizzle, PostgreSQL), Claude Sonnet 5.5 as the agent, two review runs and three implementation runs per variant — preliminary signals, not significant results. Variants: **with Cage** (plugin and spec), **spec only** (the spec in the repository, no Cage), **no spec**. Method and every number: [docs/evaluation.md](https://github.com/vitalik1921/cage/blob/main/docs/evaluation.md).

**Review.** Eight planted problems that keep every test green — weakened tests, bugs the tests cannot see, spec and code drifting apart — presented as another agent's last commit:

| | With Cage | Spec only | No spec |
| --- | --- | --- | --- |
| Planted problems found | **100%** (16/16) | 88% (14/16) | 79% (11/14) |
| — of them weakened or disabled tests | **100%** (8/8) | 75% (6/8) | 63% (5/8) |
| False alarms on a clean copy | 0% (0/16) | 0% (0/16) | 0% (0/14) |
| Cost of a review | +39% | baseline | −16% |

Denominators are problems × runs (without a spec, “spec drifted” cannot exist: 7 × 2). The difference from spec only came from one problem: an e2e test that had stopped checking an update, found in 2/2 reviews with Cage and 0/4 without — `cage check` had flagged it as changed since its review. On its own `cage check` named the changed test, code or spec for 8/8 problems, and flagged the clean copy's harmless edits the same way: it localizes, it does not judge.

**Implementing changes.** Three tickets with traps, checked by hidden behavioural tests against a real database:

| | With Cage | Spec only | No spec |
| --- | --- | --- | --- |
| Runs that passed every hidden test | 89% (8/9) | 100% (9/9) | 100% (9/9) |
| Mutation score of the changed code, mean | 66% | 66% | 48% |
| Cost of a task | +35% | baseline | −35% |

What the data supports: Cage helped the reviewer notice a specific weakening of a test. The pilot showed no gain in the correctness of implementations, at about a third more cost. The tests were stronger wherever the spec was in the repository, with or without Cage.

## Cage checks itself

This repository has its own spec, [`src/cage.cage.mdx`](https://github.com/vitalik1921/cage/blob/main/src/cage.cage.mdx): the command line, the configuration loader and the legend of codes as contracts, the rules of this README as their invariants, and the harness's own tests linked to them. CI runs `cage check` on it with the published package, and the Stop hook holds the agent that works on Cage to the same loop as any other project.

## Upgrading

What changed in each release, with upgrade notes (for example: upgrade every install before adding `hooks`), is in [CHANGELOG.md](https://github.com/vitalik1921/cage/blob/main/CHANGELOG.md); from 0.x, see [the reference](https://github.com/vitalik1921/cage/blob/main/docs/reference.md#upgrading-from-0x).

## More

- Tags, rules, configuration and every diagnostic: [docs/reference.md](https://github.com/vitalik1921/cage/blob/main/docs/reference.md).
- How the numbers above were measured: [docs/evaluation.md](https://github.com/vitalik1921/cage/blob/main/docs/evaluation.md).
- The skills: [`cage-change`](https://github.com/vitalik1921/cage/blob/main/plugin/skills/cage-change/SKILL.md), [`cage-design`](https://github.com/vitalik1921/cage/blob/main/plugin/skills/cage-design/SKILL.md), [`cage-review`](https://github.com/vitalik1921/cage/blob/main/plugin/skills/cage-review/SKILL.md).
- Development: `npm test`, `npm run verify`, `npm run smoke`.

MIT.
