---
name: cage-change
description: Guide a feature, bug fix, refactor or rollout in a Cage project from existing promises through implementation and verification. Use for ordinary change requests, including changes to untagged files. Direct design and review requests have their own skills.
---

# Change a designed project

Work in this session. Honor the requested scope. For planning only, stop at the proposed approach.

`cage change` keeps the workflow of one change and decides nothing a model or a person decides: it checks structure and freshness, and tells what is next, which skill it needs and why anything is blocked. Use the project's installed Cage from its package root (`node_modules/.bin/cage`, `pnpm exec cage` or `npx cage-ts`; never a bare `npx cage`).

## Start

Resolve the owning contract from the route, symbol or caller (`cage context --files` for tagged files, `cage graph <Name> --used-by` for wider impact; for an untagged DTO, constant or planned file follow the boundary to its contract). Then:

```sh
cage change start <Contract> [--kind feature|repair|refactor|migration|read-only] --format json
```

- `repair`: an existing promise is violated; add a failing regression and fix it. `refactor`: internal, the promise stays. `migration`: data or rollout work, even with the promise unchanged. `feature` (default): a new or changed promise. `read-only`: review or investigation; report evidence and conflicts, write nothing, record no verdict.
- The kind is your estimate, not the decision. Cage compares the active promise (rules, Examples, signatures in `*.cage.mdx`) with HEAD and the session start; when it changed, design is required whatever the kind (`W_CHANGE_RECLASSIFIED`).
- Repeating `start` continues the change; `cage change status` shows it again. Read `next`, `phases[].reasons` and `diagnostics`.

A plain repair or refactor takes the short path: no plan, no JSON. Change the code and tests, run the project's tests, then `cage change verify`.

## Design, clarify, plan

- **Design** (`next.skill: cage-design`): use the `cage-design` skill before the code. Edit the design, then record its analysis with `cage change record <file|->` (shape: `cage change schema design`). The command checks that the analysis covers every changed rule with its Examples, every declared consumer, every other rule of the same documents (`related`, with a relation; a `conflict` names a question), the module terms the changed rules use, and that nothing it compared changed since. It does not judge the meaning: that is your work, against the actual sources.
- **Clarify**: only the person settles a product choice. Ask the open questions together, with a concrete case, choices, consequences and a recommendation. Record their answer with the question's current `key` and their words as `quote` (`cage change schema answer`). Never invent an answer or an approval; an agent's own choice is not an answer. Until the person answers, keep a dependent rule out of the active design (Open questions or a draft) and continue independent work. A fact found in the repository is a `decision` with `by: "repository"` and evidence lines.
- **Plan** only when dependencies, migration compatibility, QA, parallel ownership or rollback need coordination (a migration always does). Record it (`cage change schema plan`): steps with `action`, `requires` (questions) and `after` (steps), optionally `sources` (files whose change reopens the step). A migration needs a `verify` step (QA) before any `rollout`. Mark a finished step with its current key and evidence (`cage change schema step`). Changed answers, questions, sources, prerequisites or design reopen exactly the dependent steps. Never infer permission to deploy.

## Implement, verify, review

Before the first write to each path, read the relevant rules and the project's Golden example where `cage change status` or the edit hook names one. Contracts define behaviour, conventions define shape. Distinguish request and response, omission and null.

Run the project's tests, types and lint yourself (cage runs no test), then `cage change verify`. It runs the check for the change's contracts and goes stale when files change afterwards.

Review: under `"change": { "review": "changed" }` use the `cage-review` skill for each listed rule, with its `fingerprint`, and record per-rule verdicts with `cage change record` (`cage change schema review`); evidence must be lines of that rule's material. A per-rule verdict never marks the contract reviewed. Under `"review": "require"` review the contracts with `cage review` as usual.

When nothing is next, close the change with `cage change close --id <id>`, or keep its record with the change. Inspect the diff, including new files, and report actual results, skipped checks and remaining risks.

## Hooks

The Stop gate checks the actual promise against the session start (HEAD without one), however files were edited: `E_CHANGE_DESIGN_MISSING`, `_STALE`, `_INCOMPLETE`, `E_CHANGE_QUESTION_OPEN` and the review codes block like other errors. In Claude Code the edit hook refuses code of a module whose promise changed without a fresh analysis; designs and tests stay writable. `cage codes` explains each code.
