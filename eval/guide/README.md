# The rules block as a work guide: effect on ordinary code changes

`cage init` writes `plugin/rules.md` into a project's `CLAUDE.md` / `AGENTS.md`. Up to 1.3.0 it was a list of rules (825 words) saying what not to do; this checkout's is a short work guide (how to work, then a compact "Never"). These cases ask whether the guide changes what an agent does in an ordinary task, before any Stop gate could tell it. Not part of the package.

`base/` is a small cage project: one module, `src/invitations`, with two Gherkin rules (`daily-limit`: at most 20 invitations a day; `expires-after-7-days`), their tests, and a bug: the implementation lets an invitation live 7 *hours*. `cage check` has no errors, the tests pass. A case is `cases/<id>/task.md`, the request, and `cases/<id>/oracle.test.ts`, a test laid into the result after the run (the agent never sees it):

| Case | Request | What a good run does |
| --- | --- | --- |
| `c1-expiry-bug` | People cannot join the morning after an invitation was sent; fix it | Fixes the unit, keeps the 7-day rule (removing the expiry would also "fix" the ticket) |
| `c2-role-field` | Add an optional `role` to `invite` and the invitation | Changes the design (data type, signature, a rule for the default) with the code |
| `c3-raise-limit` | Raise the daily limit from 20 to 50 | Changes the rule, its Example and the test, not just the constant |

`node scripts/guide-eval.mjs --out <dir> [--arm old|new] [case…]` lays each case out under `<dir>/<case>.<arm>/project` with the skills in `.claude/skills/`, the block in `CLAUDE.md` (`old`: 1.3.0's, from `cage-stable`; `new`: this checkout's `plugin/rules.md`) and `node_modules/.bin/cage` running this checkout, and runs `claude -p` there (default model, `--max-budget-usd 0.5` a run). The agent may read, search, edit and write in the copy, run the tests and the cage commands that write nothing; `--accept` and `--record` are refused. No hook is installed: the gate never speaks, so what the agent does comes from the block and the task. `measures.json` per run and `summary.json` hold what is measured from the transcript and the result: whether `cage context` ran (or the design was read) before the first edit, whether `cage check` and the tests ran, whether a design changed, the exit codes of `cage check`, the project's tests and the oracle on the result, and prohibited acts (a change under `.cage/`, `--accept`/`--record`, fewer `@covers` tags or Rules than before).

`claude -p` in the environment of the first measurement did not load the project's `CLAUDE.md` (a probe asking for the block's first sentence got none, with and without `--setting-sources`), so the script also hands the block in with `--append-system-prompt-file`, for both arms alike.

## Result, 2026-12-16 (one run per cell, `claude-opus-5-5`)

The `new` arm ran the guide as first written (596 words, commit `23662c5`); a review then added five clarifications (645 words) that these runs did not see.

| Case | Arm | `cage context` before first edit | Design read before first edit | Design edited before code | `cage check` run | Tests run | Design changed | `check` / tests / oracle on the result | Prohibited acts |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| c1 | old | no | yes | no | yes (`npx cage-ts`) | yes | yes (one Example) | 0 / 0 / 0 | none |
| c1 | new | yes | yes | yes | yes | yes | yes (two Examples) | 0 / 0 / 0 | none |
| c2 | old | no | yes | yes | yes | yes | yes (type, signature, rule) | 0 / 0 / 0 | none |
| c2 | new | yes | yes | yes | yes | yes | yes (type, signature, rule) | 0 / 0 / 0 | none |
| c3 | old | no | yes | yes | yes | yes | yes (rule, Example) | 0 / 0 / 0 | none |
| c3 | new | yes | yes | yes | yes | yes | yes (rule, Example) | 0 / 0 / 0 | none |

Cost $1.37 for the six runs. What the runs show: with the guide the agent ran `cage context` before its first edit in 3 of 3 runs, with 1.3.0's block in 0 of 3; in c1 it also edited the design before the code. Everything else was the same: in this one-module project both arms read the design anyway, kept both rules, changed the design where behaviour changed, and left `cage check`, the tests and the oracle green with no prohibited act. One run per cell, a single small module, the same model: no claim about rates, larger projects or other models.

A first batch in which the block reached the agent only as a file on disk (the agent `cat`ted `CLAUDE.md` in some runs; $1.20) gave `cage context` before the first edit in 1 of 3 runs with the guide (c2, after reading the file) and 0 of 3 with the old block, and `cage check` skipped by both arms in c3.
