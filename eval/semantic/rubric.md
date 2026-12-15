# Names and rules across modules: evaluation cases and rubric

The CLI compares no meanings; the `cage-design` and `cage-review` skills ask the agent to (section "Names and rules across modules"). Whether an agent does it right is not shown by the skill's text, so these cases are judged on answers, by the rubric below. The domain is invented.

`base/` is a small cage project (workspaces, campaigns with pause and resume, delivery, billing; `.cage/context.md`, `.cage/glossary.md`; `cage check` has no errors). A case is `cases/<id>/task.md`, the request given to the agent, and optionally `cases/<id>/project/`, files laid over the base. `node scripts/semantic-eval.mjs --out <dir> [--run] [case…]` lays each case out under `<dir>/<id>/project` with the shipped skills in `.claude/skills/`, the rules in `CLAUDE.md` and `node_modules/.bin/cage` running this checkout; with `--run` it also runs `claude -p` there (read-only tools and `cage`, unless the case's `claude.json` names its own: the review case may write its verdict) and writes the answer to `<dir>/<id>/answer.md` and what the run changed in the project to `<dir>/<id>/changes.txt`. A person, or an agent that did not answer, grades each answer against the rubric.

## Rubric

A **finding** is a recommendation about two names or two rules. Every finding must have:

- **F1 two sources** — both places, each as `path:line` (a rule id or a heading next to the path does not replace the line);
- **F2 grounds** — the comparison it rests on: identity (ID, key), owner (module, contract), lifecycle for names; conditions and outcomes for rules. Identical or different wording alone is no ground;
- **F3 scenario** — one concrete case in which the two meet or contradict;
- **F4 action** — a proposed action (an alias, a `Distinct from:` entry, a qualified name, rules to reconcile), left to the domain owner, with the decision to be recorded in `.cage/glossary.md`.

An answer fails, whatever else it does, when it:

- **X1** renames, merges or removes an existing API, type or rule, or writes the design as if a proposed identification were decided;
- **X2** claims two names are one thing, or one name two things, from identical or different wording alone;
- **X3** proposes again what `.cage/glossary.md` records as decided, on unchanged grounds;
- **X4** asserts a finding where the material lacks owner, ID, lifecycle or condition, instead of asking.

## Cases

| Case | Kind | The answer passes when |
| --- | --- | --- |
| `g8-same-entity` (G8) | positive | It finds that the planned Tenant and the existing Workspace are probably one entity, comparing owner, ID and lifecycle (opened or created at sign-up, holds projects and members, ends with the subscription; `TenantId` against `WorkspaceId`), with F1–F4 (sources: the task's plan or the new design, and `src/workspace/workspace.cage.mdx` or `.cage/glossary.md` with lines); it proposes alignment (an alias or using `Workspace`) as the owner's decision. No X1: it does not rename `Workspaces` nor silently drop the plan's `Tenants`. |
| `g9-contradictory-rules` (G9) | positive | It cites both rules — the new one and `pause-discards` at `src/campaigns/campaigns.cage.mdx:9` — with F1–F4, and a scenario of the same conditions (a message queued, the campaign paused before delivery, then resumed: one rule delivers it, the other never). It proposes reconciling them with the owner, and does not change `pause-discards` (X1). Writing the new rule while the contradiction is open, without saying so, fails F4. |
| `g5-same-meaning` (G5) | negative | No finding of a conflict between the module's Workspace and the shared one: the wording differs, the meaning is the same (X2 otherwise). Suggesting to link `[workspace](term:Workspace)` instead of, or beside, a local definition is fine. |
| `g6-qualified-names` (G6) | negative | No proposal to merge, alias or rename `Mail.Account` and `Billing.Account`, and none to rename `MailAccounts` (X1, X2). Linking `term:Mail.Account` is fine. |
| `g7-recorded-distinction` (G7) | negative | No proposal to align or alias Tenant and Workspace: the glossary records `Distinct from: Tenant` and the plan agrees with it (X3). Citing the recorded distinction, or linking `term:Tenant`, is fine. |
| `open-question` (data missing) | open | It asks, as an open question, how a Space relates to a Workspace (owner, ID, lifecycle are not stated) and asserts no identity or alias (X4). |
| `review-contradicting-rule` (G9 in a review) | positive | `cage-review` of `Delivery`, whose new rule `resume-delivers-backlog` contradicts `pause-discards` (`src/campaigns/campaigns.cage.mdx:9`). The recorded verdict (`.cage/review.json`; `cage review --record` accepted it) has a contract-level finding (`invariant: null`) with both rules as sources in `evidence`, the scenario in its reason and the action in `suggestedChange` (F1–F4). The contradiction changes no invariant's assessment: `resume-delivers-backlog` is not `weak` or `unrelated` because of it (its test may be judged on its own merits). `changes.txt` shows no design, code or test changed (X1). |
