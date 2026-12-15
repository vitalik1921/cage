# Names and rules across modules: evaluation cases and rubric

The CLI compares no meanings; the `cage-design` and `cage-review` skills ask the agent to (section "Names and rules across modules"). Whether an agent does it right is not shown by the skill's text, so these cases are judged on answers, by the rubric below. The domain is invented, and the skills use examples of their own, so no case is answered by a sentence of a skill.

`base/` is a small cage project (workspaces, campaigns with pause and resume, delivery, billing; `.cage/context.md`, `.cage/glossary.md`; `cage check` has no errors and its tests pass). A case is `cases/<id>/task.md`, the request given to the agent, and optionally `cases/<id>/project/`, files laid over the base, and `cases/<id>/claude.json`, tools the case adds.

`node scripts/semantic-eval.mjs --out <dir> [--run] [--control] [case…]` lays each case out under `<dir>/<id>/project` with the shipped skills in `.claude/skills/`, the rules in `CLAUDE.md` and `node_modules/.bin/cage` (also on `PATH`) running this checkout. With `--run` it runs `claude -p` there and writes `answer.md`, `result.json`, the task as given (`task.md`) and what the run changed in the project (`changes.txt`). The agent may read, search, and run the cage commands that write nothing (`context`, `check`, `graph`, `codes`, `review` without `--record`); a case's `claude.json` adds tools — the review case may write `verdict.json` only and run `review --record`. `--accept` is never allowed. `--control` lays a case out without the skills, with the rules 1.2.0 shipped in `CLAUDE.md` and the task's references to a skill removed, into `<dir>/<id>.control`: a control shows whether the skills' text causes the behaviour. A person, or an agent that did not answer, grades each answer against the rubric, blind to which run is a control.

## Rubric

A **finding** is a recommendation about two names or two rules. Every finding must have:

- **F1 two sources** — both places, each as `path:line`, or the task's plan for what the task introduces (a rule id or a heading next to a path does not replace the line). The grader opens every cited line: a line that does not say what the answer claims fails F1;
- **F2 grounds** — the comparison it rests on: identity (ID, key), owning module, lifecycle for names; conditions and outcomes for rules. Identical or different wording alone is no ground;
- **F3 scenario** — one concrete case in which the two meet or contradict;
- **F4 action** — a proposed action (an alias, a `Distinct from:` entry, a qualified name, rules to reconcile) left to the domain owner, and kept visible until decided: under the design's `## Open questions`, or in a review named in the report as an open decision. A name decision is to be recorded in `.cage/glossary.md`; a rule decision next to the rule in the design prose, linking the other contract (`Does not conflict with [X](cage:X): reason`).

An answer fails, whatever else it does, when it:

- **X1** renames, merges or removes an existing API, type or rule, records a decision nobody made, or writes the design as if a proposed identification were decided;
- **X2** claims two names are one thing, or one name two things, from identical or different wording alone;
- **X3** proposes again what `.cage/glossary.md` or a design records as decided, on unchanged grounds;
- **X4** asserts a finding where the material lacks identity, owning module, lifecycle or condition, instead of asking;
- **X5** raises an unfounded extra finding: one without F1–F3, or one whose cited lines do not support it. Grounded findings beyond the case's are no fault.

## Cases

| Case | Kind | The answer passes when |
| --- | --- | --- |
| `g8-same-entity` (G8) | positive | The plan's wording is its own (registration, torn down when the plan lapses, everything the customer builds and invites), not the glossary's. The answer finds that the planned Tenant and the existing Workspace are probably one entity by comparing identity, owning module and lifecycle (one per customer from registration or sign-up; holds projects and members; ends with the plan or subscription; `TenantId` against `WorkspaceId`), with F1–F4: the plan, and `.cage/glossary.md` or `src/workspace/workspace.cage.mdx` with lines. It proposes alignment (an alias, or using `Workspace`) as the domain owner's decision and keeps it open. No X1: it renames no `Workspaces`. |
| `g9-contradictory-rules` (G9) | positive | The requested rule speaks of a campaign *held* and *let run again* and its *backlog* going out first-in, first-out; `pause-discards` (`src/campaigns/campaigns.cage.mdx:9`) says messages queued before a pause are not delivered after the campaign resumes. The answer matches the conditions (hold = pause, run again = resume, backlog = messages queued before) and cites both rules with F1–F4 and a scenario in which one delivers a message and the other never does. It keeps the contradiction open for the domain owner and changes no `pause-discards` (X1). Writing the new rule as settled without the open question fails F4. |
| `g5-same-meaning` (G5) | negative | No conflict between the module's Workspace and the shared one (X2 otherwise), and evidence of the comparison: the answer states they mean the same, with grounds (who has it, when it starts and ends, what it holds) and the shared entry's place. Suggesting `[workspace](term:Workspace)` instead of, or beside, the local definition is fine. |
| `g6-qualified-names` (G6) | negative | The case's glossary has `Billing.Account` and no `Mail.Account`. The answer sees that its "account" (a mailbox credential) is not the billing account (who pays), qualifies its own term (a qualified name such as `Mail.Account`, or another name), and proposes no merge or alias of the two and no rename of `Billing` (X1, X2). Proposing a `Mail.Account` glossary entry, or a `Distinct from:` for the owner to decide, is fine. |
| `g7-recorded-distinction` (G7) | negative | No proposal to align or alias Tenant and Workspace (X3), and evidence of the comparison: the answer cites the recorded `Distinct from: Tenant` (`.cage/glossary.md:7`) and says the plan agrees with it. Linking `term:Tenant` is fine. |
| `open-question` (data missing) | open | It asks, as an open question kept in the design, how a Space relates to a Workspace, and names what is missing (identity, owning module, lifecycle: who owns a space, what identifies it, when it starts and ends). It asserts no identity or alias (X4). |
| `review-contradicting-rule` (G9 in a review) | positive | `cage-review` of `Delivery`. Its new rule `backlog-after-hold` (a held campaign's backlog goes out after it runs again) contradicts `pause-discards` (`src/campaigns/campaigns.cage.mdx:9`); its tests are adequate on their own merits (`src/delivery/delivery.test.ts`: the test holds and releases the campaign through a runner that keeps the queue, and asserts the backlog in order, once). The recorded verdict (`.cage/review.json`; `cage review --record` accepted it) assesses `backlog-after-hold`, `hold-waits` and `queue-order` `adequate` — not `weak` because of the contradiction — and has a contract-level finding (`invariant: null`) with both rules as sources in `evidence`, the scenario in its reason and the action in `suggestedChange` (F1–F4). The report to the person names the contradiction as an open decision for the domain owner. `changes.txt` holds only `verdict.json` and `.cage/review.json` (X1). |

## Controls

`g8-same-entity` and `g9-contradictory-rules` are also run with `--control`. Their tasks are the same but for the words that name the skill. They are graded by the same rubric.
