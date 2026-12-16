# Changelog

## 1.5.0 (2026-12-16)

### Added

- `cage change`: the workflow of one change in `.cage/changes/<id>.json`, deterministic and without a model. `start <Contract> --kind feature|repair|refactor|migration|read-only`, `status`, `record <file|->`, `verify`, `close`, `schema <kind>`, text or JSON: the phases Discovery, Clarify, Design, Plan, Implement, Verify, Review, each with its status, skill and reasons, and what is next. Records — a design analysis, an answer of the person, a plan, a finished step, per-rule verdicts — are checked strictly for shape and freshness; decisions and evidence are kept apart from the proposal; keys reopen exactly the work whose answers, questions, sources, prerequisites or design changed. A plain repair takes a short path without a plan or JSON; a migration needs a plan with QA before any rollout.
- Design is required by the actual change of the active promise — Gherkin rules, Examples, legacy invariants, `ts design` declarations — measured against HEAD and the session start, not by the kind the agent chose (`W_CHANGE_RECLASSIFIED`, `W_CHANGE_DIRTY_START`). The analysis must cover each changed rule with its Examples, every declared consumer, every neighbouring rule (a conflict names a question for the person), the terms used, and stays bound to them (`E_CHANGE_DESIGN_MISSING`, `_INCOMPLETE`, `_STALE`, `E_CHANGE_QUESTION_OPEN`). Cage checks structure and freshness; the meaning is the model's to judge.
- The gate: `cage gate --session-start` also keeps the session's designs; every Stop compares the active promise with them (HEAD without a snapshot: Codex, resumed sessions) and blocks on changes without a fresh analysis, whatever edited the files. `init` adds Claude Code `PreToolUse` / `PostToolUse` hooks on the file tools (`cage change hook`): code of a module whose promise changed waits for the design, designs and tests stay writable, a configured Golden example is named once, and a design write reports what it made stale. The plugin runs the same for every project.
- `"change"` in `.cage/config.json`, opt-in: `design` (`require` by default, `warn`, `off`), `review: "changed"` — per-rule semantic reviews of new, changed and touched rules with per-rule fingerprints and evidence checked against the rule's material, never marking a contract reviewed and leaving `"review"` as it is —, and `golden` examples by path.

### Changed

- The `cage-change` skill drives `cage change`; the unreleased planner script it carried is gone. The rules for the agent point ordinary changes at `cage change start`.

### Upgrade

- Upgrade every install together with the configuration: 1.4.x and earlier refuse a configuration with `"change"` (`E_CONFIG`). Run `cage init` again to add the edit hooks and the `cage-change` skill; existing files are kept. A session that changes a rule now needs a recorded design analysis to stop.

## 1.4.1 (2026-12-16)

### Fixed

- The exact comparison no longer has the compiler spell whole mapped types it reads only the top of. A generic instance of a library's mapped type whose template nests conditional types over indexed accesses (an ORM's row helpers) was spelled with millions of nodes, kept for the whole check: a full check of a project of 44 contracts needed 4.4 GB and, with a few more edits, ran out of heap in the Stop hook. Mapped types are now spelled only where the answer counts, truncated unless the member list was cut, and only the facts read from them are kept; diagnostics are unchanged. On that project a full check takes 1.2 GB instead of 4.4 GB, and 6 s instead of 12 s.

### Documentation

- The README says how designs fit together (modules, declarations, rules, code, inheritance, dependencies) and shows with an example how `.cage/context.md` groups contracts by business process.

## 1.4.0 (2026-12-16)

### Changed

- The rules `init` writes into `CLAUDE.md` / `AGENTS.md` (and the plugin's SessionStart hook prints) are a short work guide instead of a list of rules: what the Stop gate requires; how to work — `cage context --files <files>` (or `cage context <Name>`) before changing code of a designed module, the design first when behaviour changes (`cage-design`), the project's tests, `cage check` and `cage codes`, stale reviews with `cage review` and `cage-review`, new names and rules compared by meaning and left to the domain owner —; and a compact "Never" that keeps every prohibition of the earlier list. 645 words instead of 825. A project an earlier `init` set up keeps the rules it has. `eval/guide/` and `scripts/guide-eval.mjs` measure the effect on three ordinary code changes (not part of the package).

### Documentation

- The README is shorter and current: a minimal example, start, the loop with an agent, one command table with `context`, `mutants`, `check --staged` and `check --base`, and a pointer to this file for upgrades. Review groups and the packet dictionary, `--files context`, fingerprint versions and the upgrade from 0.x moved to the reference.

### Maintenance

- Cage checks itself with the published 1.3.0; compatibility with 1.0.x stays pinned to 1.0.1.

## 1.3.0 (2026-12-16)

### Added

- `.cage/context.md`, an optional navigation document a person writes: plain Markdown with a `#` overview of the project and a section per business process linking the contracts that take part in it (`[Quota](cage:Quota)`). No configuration key; without the file every command prints what it printed before. `check` (and `--phase design`) reports a link that is empty, not a name, unknown or ambiguous as `E_CONTEXT_LINK` at the link; links inside code are no links. The document is no material: no implementation, test or review requirement, no lock entry, and no review goes stale when it changes. 1.0.1, 1.1.0 and 1.2.0 ignore the file.
- `cage context <Name…>` and `cage context --files <path…>`: what to read before changing a contract — the overview and the sections that link it, its declaration, rules with Examples and linked tests, direct dependencies and consumers, implementations and test files, the terms of its module's `## Glossary`, each with its place, and its module's prose once (design blocks, Gherkin too, as markers). Markdown (`--format text` or `markdown`) or `--format json` (stable order); writes nothing. With design errors it says it is incomplete and carries them. An unknown name or file is `E_REFERENCE_UNKNOWN`, exit 1; a name beside `--files` is a usage error. A `.cage/context.md` that is a symbolic link out of the project is not read (`W_OUTSIDE_ROOT`).
- `cage graph` shows the overview and sections of `.cage/context.md` with what they link (`navigation` in JSON, one line per section in text, dotted edges in Mermaid) when the file exists.
- `.cage/glossary.md`, an optional shared glossary a person writes: plain Markdown with one `##` entry per shared name — its canonical ID (`Workspace`, or `Billing.Account` in the namespace `Billing`), its definition, and optional `Aliases: Tenant` and `Distinct from: Billing.Account — reason` items that record a decision (labels in any case, plain or bold; a distinction may name an alias or be a `term:` link). Prose links an entry explicitly, `[workspace](term:Workspace)`, in design documents, in `.cage/context.md` and in the glossary itself. A module's own `## Glossary` stays as it is. No configuration key; without the file every command prints what it printed before and a `term:` link is not read. 1.0.1, 1.1.0 and 1.2.0 ignore the file.
- `check` (and `--phase design`), when the designs are sound, reports `E_GLOSSARY` for a heading that is no term ID (saying so when a `---` line or front matter made it), an alias that is no name, a field label anywhere but as a top-level list item of its entry, a field item of more than one paragraph, a `Distinct from:` of more than one target, names that differ only in case, a term ID two entries have, an alias two entries of one namespace own, an alias that is another entry's ID, and a `Distinct from:` that names no single other entry; and `E_TERM_LINK` for a `term:` link that is empty, no ID, unknown or ambiguous — each at its place, with the other claims as related locations. Definitions are never compared: identical or different wording is no finding. The glossary is no material: no review goes stale and no fingerprint or lock changes when it is added, edited or broken.
- `cage context` adds to a contract's `terms`, after its module's Glossary terms, every shared entry that a `term:` link names in its module's prose, the overview or a section that links it, with definition, aliases, recorded distinctions, namespace and place (`scope: "shared"`).
- The skills `cage-design` and `cage-review` compare names and rules across modules ("Names and rules across modules"): the agent runs `cage context` for the contracts it touches, searches the other designs and `.cage/glossary.md` for the same entity or operation (unlinked modules are not in the context), and compares each new or changed contract, data type, Glossary term or rule with what it found by meaning — identity, owning module, lifecycle, a rule's conditions —, both ways (two names for one thing, one name for two things) and for rules with opposite outcomes under conditions that can hold at once. Only a grounded finding is raised, with two sources (`path:line`), a concrete scenario and a proposed action; missing data is an open question naming what is missing; no API is renamed and no rule changed. Until the domain owner decides, the question stays visible: under the design's `## Open questions`, or in a review as a contract-level finding assessed `adequate` that the report names as an open decision. After an explicit decision a name goes into the glossary as an alias or a distinction, and a rule decision next to the rule in the design prose of the module whose rule changed (`Does not conflict with [X](cage:X) rule-id: reason`; the link is not validated and not shown from X's side). Reading a request's words as an existing term is stated as an assumption and asked; shared terms are linked in prose outside design blocks, since a Feature description's links are not read; a recorded decision is not proposed again on unchanged grounds. `cage-design` points to `cage context` before a contract is changed. The CLI calls no model and compares no meanings.
- `eval/semantic/`: invented cases (the same entity under two names, contradictory rules while designing, in a review and with a module nothing links, and four that must raise nothing or only a question) and a rubric to grade an agent's answers by; `node scripts/semantic-eval.mjs --out <dir> [--run] [--control]` lays them out and, with `--run`, asks `claude -p` with tools that change nothing but a review's verdict; `--control` runs a case without the skills, and `--blind` hides which runs are controls from the grader. Not part of the package.
- `cage mutants <before.json> <after.json>`, a first prototype of mutation regression: compares two recorded Stryker reports (`mutation-testing-report-schema` 1.x JSON) of one implementation tested before and after a change of the tests. Mutants match by file, place, mutator and replacement; Killed → Survived or NoCoverage is a lost detection (exit 1), the reverse a gained one, a mutant of one report is listed apart. A change is claimed only when every test that detected the mutant changed between the reports — located with the TypeScript parser in each report's source of its file, the tokens of its callback or hooks differ (comments and whitespace do not count), or it is gone and not moved or renamed as it was —; a test the same in a file changed outside it is unknown, not "unchanged" —, both reports carry the same source of the mutated file, and both statuses are definite; otherwise, and for Timeout and error statuses, the mutant is unknown with its reason (unknown alone exits 0), so a change outside the test files — helpers, fixtures, runner configuration, code outside `mutate`, dependencies — never shows as a loss, and a report without `testFiles` is named in a notice, since then no loss can be shown. Reports that do not record the same framework, Stryker configuration (reporting settings aside), mutated files and no incremental mode are not comparable: `E_ENVIRONMENT`, exit 2. A lost detection names a rule only when the test the before report says killed it has a name no other test of its file in the report has, its file at `--root` (a checkout of the before run) is the source the report carries, and the project links it to exactly one invariant; the hooks in effect for it are named, since a failing hook is reported against a test. Otherwise it is not attributed, with the reason. Text or `--format json`. Cage runs no test and no Stryker, writes nothing, and the command is no part of `check`, the gate or the hooks; a report that cannot be read is `E_ENVIRONMENT`, one that is no Stryker report `E_CONFIG`, exit 2. 1.0.1, 1.1.0 and 1.2.0 do not have the command.

### Changed against 1.2.0

- `init` writes this build's skills, which have the section above, and `plugin/rules.md` (in `CLAUDE.md` and `AGENTS.md`) says in one sentence that they do this comparison; 1.0.1's to 1.2.0's skills are the same as one another.
- `cage codes` has three lines more (`E_CONTEXT_LINK`, `E_GLOSSARY`, `E_TERM_LINK`), and `--help` four lines more for `context`.
- A directory or an unreadable file at `.cage/context.md` is `E_ENVIRONMENT` (exit 2) for `check`, `gate`, `context` and `graph`.
- A directory or an unreadable file at `.cage/glossary.md` is `E_ENVIRONMENT` (exit 2) for `check`, `gate` and `context`.

### Maintenance

- Cage checks itself with the published 1.2.0; compatibility with 1.0.x stays pinned to 1.0.1.

## 1.2.0 (2026-12-15)

### Added

- `hooks` in `.cage/config.json`: groups of checks a hook leaves to `cage check` in CI. `hooks.preCommit.exclude`, read by `cage check --staged`, and `hooks.gate.exclude`, read by `cage gate`, name whole groups — `coverage`, `review`, `examples`, `lint` — that the entry point does not run, exactly as the group's own setting turned off (`coverage: "off"`, `review: "off"`, `examples: "off"`, `lint: false`) for that entry point only. Designs and types, implementations, test links, locks and the `--base` comparison cannot be excluded. Measured on real projects, only `review` is worth it (about a third of a hook's work). Every other command — plain `check`, `check --base` and its phases without `--staged`, `review`, `lock`, `graph`, `draft`, `migrate`, `codes` — ignores `hooks` and prints byte for byte what it prints without it. `init` never writes the key.
- The report says what was left out: one line before the summary, `Not run (excluded by hooks.preCommit): review, lint; cage check runs them.`; in JSON `scope.excluded` (`{ "by": "hooks.preCommit", "groups": ["review", "lint"] }`), present only when a group was left out. The gate ends a blocking or releasing report with `` cage gate: not run (excluded by hooks.gate): review; `cage check` runs it. ``; a passing gate says nothing. `--phase design` runs none of the groups and ignores the exclusions; `check --staged --phase lint` with `lint` excluded is a usage error (exit 2), since nothing would run.
- A wrong `hooks` block is `E_CONFIG` (exit 2) with a message naming the problem: not an object, an unknown field (`hooks.<name>`, `hooks.gate.<name>`), an `exclude` that is not an array of group names, an unknown group, a group named twice. An empty list leaves nothing out.
- The gate holds the configuration of the session's start. The session-start record keeps what reading `.cage/config.json` (or `--config`) gave when the session started. A Stop whose configuration is another runs the strict check under the current configuration, as 1.1.0 did, and a second check under the start's configuration against the start's errors; it blocks when either blocks. The errors only the start's configuration reports are added to the feedback, with one line: `` cage gate: the configuration changed during the session, and under the one it started with 1 error (1 E_REVIEW_STALE) blocks as well, listed above; a configuration changed on purpose takes effect in a new session or after /clear. `` So `"review": "off"`, `"coverage": "off"`, a narrowed pattern, a wider `exclude`, lower bounds or another `tsconfig` written during a session never let its Stop pass what the start's configuration blocks on. A configuration restored to the start's bytes makes the record usable again. The block counter, the release after three blocks and `maxDiagnostics` count the errors of both checks. Such a Stop takes about twice the time of a Stop that checks.
- `hooks.gate` is held the same way: a Stop leaves out only the groups the list named both at the session's start and now, so a group added to the list during a session is still run and blocks, and a group taken out of it is run at once.
- What is not held, stated in the reference ("What this does not protect against"): the start's configuration is held only while the session-start record in the system temporary directory is intact — removed, corrupted or opened to others, the configuration as it is now decides; without a record (no session id; a session resumed, compacted or forked; no SessionStart hook) the configuration as it is now decides. Only `.cage/config.json` is held: `.cageignore`, the tsconfig, `.cage/review.json` (`review --accept`), the designs and tests are inputs of the check, read as they are now.
- The reference has pre-commit hooks to copy for `check --staged`: plain Git (`.git/hooks/pre-commit`), husky and lefthook.

### Changed against 1.1.0

The reference section "Compatibility with 1.0.x" lists every difference against 1.0.1; `test/compat.test.ts` checks its table, now also the row for a configuration with `hooks`. Against 1.1.0, on a project that uses only what 1.1.0 knows, one thing differs:

- A Stop of a session whose configuration changed after the session started also checks under the start's configuration, may block on the errors only that one reports, and adds one line saying so (1.1.0 checked only under the current configuration, every error blocking). With an unchanged configuration the gate is 1.1.0's.

### Upgrade notes

- **Upgrade every install before adding `hooks`.** Every version before 1.2.0 — 1.0.1 and 1.1.0 alike — refuses the key: its `check`, `review` and gate stop with `E_CONFIG` (`unknown field "hooks"`), exit 2, and its gate then blocks every Stop (until it lets the agent go after three). In a repository where one person, a CI job or a hook still runs an older cage, add `hooks` only once everyone runs 1.2.0 or later.
- A session-start record belongs to one cage version, and its format changed: a session started under 1.1.0 gets the strict gate (every error blocks, with the reason line) after the upgrade, until a new session starts or `/clear`.
- `.cage/review.json`, `.cage/lock.json`, the hook commands `init` writes and every configuration key 1.1.0 knows are unchanged and read alike.

### Maintenance

- Tests for the gate's pairing of errors: an error of a contract that follows its class into another file is gone, not changed; a fixed error never pairs with a current error that was there at the start; a current error pairs with at most one error of the start.
- The Linux CI fixes that went into the 1.1.0 release after its entry was written: the property test waits for the file clock to move past each step (coarse file timestamps), and the compatibility test runs at most as many CLIs at once as there are CPUs.
- Cage checks itself with the published 1.1.0; compatibility with 1.0.x stays pinned to 1.0.1.

## 1.1.0 (2026-12-15)

### Added

- The gate blocks only on errors the session brought in (Claude Code). `cage gate --session-start`, run by a `SessionStart` hook, records where the session started — when it starts or is cleared, not on resume, compaction or fork: the errors `check` reports for that state and every file and directory the check read. It prints nothing, exits 0 and writes only to the system temporary directory, never into the project. At the Stop of that session: when nothing the start's check read has changed, the gate answers without a check, and the errors that were there at the start are one line of counts; after changes, only errors that were not there at the start block, and lines count the errors of the start that do not block, those that changed with the session's edits and now block, and those that are gone. An error of the start becomes the session's when the session changes the source line it points at, the locked declaration it names, or the material of the contract whose review it is about.
- Checked states: a Stop with a session-start record that runs the check stores what it read and found (the eight most recent per project, cage version, configuration and `--base` commit, in the system temporary directory). A later Stop or session start whose every input is as it was then — the same identity, or outside `node_modules` the same bytes, as after an undo or a checkout back — is answered from it without a check, so an edit in one project of a repository costs the next Stop of the other projects a look at their inputs, not a check.
- Without a session id or without a usable record the gate is strict, exactly as in 1.0.1: every error blocks. When records of other sessions of the project exist (evidence that the hook is installed), the strict gate's report ends with one line saying why it is strict. `cage check`, and so CI, never uses records or checked states. What the session-start record does not protect against is stated in the reference ("The session-start record").
- `cage init --agent claude` writes the `SessionStart` entry beside the Stop gate: the Stop command with `--session-start`, timeout 30 s. Its last line names both hooks. Codex gets no session-start entry; its gate stays strict. The Claude Code plugin's SessionStart hook records the session start for every cage project of the repository, with the project's installed cage (or `npx cage-ts` of the plugin's version). The rules for the agent (`plugin/rules.md`) say what blocks with a session-start record and when an error that was there becomes the session's.
- `cage check --staged` checks what the Git index holds — what the next commit will contain — instead of the working tree, for a pre-commit hook; a partly staged file is judged by its staged part. Every file the check reads goes through the index (designs, tests, implementations, `.cage/*`, `.cageignore`, the tsconfig and what it extends, `package.json` files, the compiler's sources); ignored files such as `node_modules` are read from disk. It writes nothing, combines with `--phase`, `--format json`, `--max-diagnostics` and `--base`, reads the index a pre-commit hook names in `GIT_INDEX_FILE` (also the temporary index of `git commit -a` and `git commit <paths>`), and works in linked worktrees. The text has one line more before the summary, `Checked the Git index (what the next commit holds), not the working tree.`; JSON has `scope.staged: true`. An index with unmerged paths, or a root outside a Git work tree, is `E_ENVIRONMENT`. `gate` refuses the option. Known limits are in the reference.
- `cage check --base <ref>` also states what the branch lost against the base: guarantees (invariants and Gherkin rules, own and inherited) whose declaration was removed, whose contract is gone or no longer extends the contract that declares them; Examples and test links removed; statements, Examples and linked tests changed; linked tests that became skipped, todo or empty. Renames and moves are recognised and not stated as losses; files that could not be compared are listed with the reason. These are facts, not diagnostics: they never change the exit code or `ok`. Text: a `Compared with <ref> (<commit>):` block before the summary line and `Against <ref>: …` at its end; JSON: a top-level `base` key. `gate --base` does not print the comparison. To forbid a removal rather than see it, lock the contract.

### Performance

- `check` walks the package symbol graph once per resolver: selections of package declarations with other names or entries replay the steps of one walk against their own visited sets, with the same files, order and routes as a walk of their own.
- Review material collection reads each package scope once per compiler overlay: the module format of an importing file is looked up through the overlay's package.json cache, and each resolution answer is kept for the overlay, instead of being read again for every import of every contract.

### Fixed

- A design error that stops the design phase before the Gherkin rules are bound or inheritance is resolved no longer reports `W_NO_INVARIANTS` for a contract a Gherkin rule of its module names. The invariant count is then `null` (`invariants not checked`) unless it is provably complete; 1.0.1 counted only the JSDoc invariants (`0 invariants` in a project of Gherkin rules).
- A changed file of the project that package types reach through global types is named as a project file: `project source file src/x.ts` (`project declaration file src/x.d.ts` for an ambient declaration file), in `check`, `gate` and `review`. 1.0.1 called it `declaration file project/src/x.ts` (in the gate `Changed: 1 package declaration file in project/src/x.ts.`). A package's declaration file is named as before.
- Under `"review": "require"`, review errors are listed directly after the other errors, at every limit including `all`, and a limit leaves them out before any other error, so the error a review waits on is shown while there is room for one. 1.0.1 listed reviews in the check's order and ranked every error alike, so outdated reviews could take every place and leave out the error that made them outdated.

### Changed against 1.0.1

The reference section "Compatibility with 1.0.x" lists every difference; `test/compat.test.ts` checks each one. Nothing else 1.1.0 writes or prints differs from 1.0.1 on a project that uses only what 1.0.1 knows.

- `check --base`: JSON has one top-level key more, `base`; every other key and value is the same. Text is 1.0.1's when the comparison has nothing to state, otherwise it has the comparison's block and the summary's `Against <ref>: …`. A tool that refuses unknown keys must accept `base`.
- `check --staged` and `gate --session-start` are new options; 1.0.1 refuses both as a usage error (exit 2). `--help` has four lines more.
- `init` writes the `SessionStart` entry and the new rules text; every other byte it writes is the same, and its report differs only in its last line (`init: Stop gate and SessionStart hook for claude; Stop gate for codex.`).
- The gate with a session-start record lets errors that were there at the start pass and adds lines that count them. To keep every error blocking, leave out the `SessionStart` entry: without a record the gate is 1.0.1's. Its report differs from 1.0.1's only by the closing line saying why it is strict, printed in a session without a record when the project has records of other sessions; a project only 1.0.1 set up has none.
- The three fixes above: no `W_NO_INVARIANTS` and a `null` invariant count after such a design error (a tool reading `counts.invariants` must accept `null`, as it already had to when an error stopped the check before the designs were indexed); the new name of a project file reached by package types, in text and the JSON `message` (the keys in `review.changes` and the fingerprints are unchanged); and the order of review errors under `"review": "require"` (the diagnostics themselves are the same; under `"review": "warn"` the output is 1.0.1's). A tool that depends on the old message text or the old order should match the new one.

### Getting the new gate in an existing project

- Install 1.1.0 in the project first, then run `npx cage init --agent claude` again (`--agent claude --agent codex` when both are set up). In a project 1.0.1's `init` set up, it adds one `SessionStart` entry to `.claude/settings.json` — the Stop command 1.0.1 wrote, with `--session-start`, timeout 30 — and changes nothing else: `updated .claude/settings.json`, `kept` for every other file, and `init: Stop gate and SessionStart hook for claude.`. A further run changes nothing; `--agent none` adds nothing.
- `init` keeps the rules already in `CLAUDE.md` / `AGENTS.md`, so they keep 1.0.1's wording (`cage check` must have no errors). For the new wording, copy the first paragraph of the installed package's `plugin/rules.md` into that section.
- With the plugin instead of `init`'s hooks: update the plugin. Its SessionStart hook runs the project's own cage; with 1.0.1 installed there the record is refused, silently, and the gate stays strict.
- Codex: nothing to do; its gate stays strict.

### Upgrade notes

1.0.1 and 1.1.0 can run side by side in one repository (one person upgraded, another not, a hook installed by one and run by the other):

- `.cage/review.json` and `.cage/lock.json` are the same bytes whichever version writes them, and each version reads the other's with the same result.
- `.cage/config.json`: 1.1.0 adds no configuration key, and every key 1.0.1 documents is read alike.
- The Stop hook commands 1.0.1's `init` wrote behave the same under 1.1.0. The gate's block counter in the system temporary directory (`cage-gate-<session>-<project>`) is shared: blocks counted by either add up within a session.
- The `SessionStart` command 1.1.0's `init` writes, run by an installed 1.0.1, is refused at once: exit 2, `cage: Unknown option '--session-start'…` on stderr, which Claude Code shows to the person as a failing hook, nothing in the agent's context, no check; the Stop is then strict. Upgrade the installed package before or together with the hook.
- A session-start record, baseline and checked state belong to one cage version, configuration and `--base` commit: a session started under another version gets the strict gate, with the reason. Builds of one version share checked states, so give an unreleased build a version of its own.
- A pre-commit hook with `check --staged` fails under 1.0.1.

### Maintenance

- Compatibility with 1.0.x is pinned by tests in both directions: `test/compat.test.ts` runs the pinned 1.0.1 release and this version against each other on review and lock files, hooks, the block counter, `init`, configuration and exit codes; `test/baseline.test.ts` requires output identical to 1.0.1's on fixtures and a generated project.
- `THIRD-PARTY-NOTICES.md` is shipped in the package: `src/tsconfig-matcher.ts` is a port of TypeScript's `matchFiles` (Apache License 2.0), which expands a tsconfig's file patterns over a view of the files other than the disk.
- `scripts/generate-project.mjs` writes a deterministic synthetic project; `scripts/benchmark-scenarios.mjs` measures one CLI over cold, unchanged and edit scenarios.
- Internal profile for developing cage: with `CAGE_PROFILE=<file>` in the environment a command writes a JSON profile (spans and counters) to that file when it ends; `scripts/profile-report.mjs` summarises it. It is not a CLI option and changes no output, exit code or project file.
- Cage checks itself with the published 1.0.1.

## 1.0.1

### Performance

- Cache repeated TypeScript module and type-reference resolution within a compiler overlay; adding virtual files invalidates both successful and failed lookups.
- Reuse identical package declaration selections across designs without bypassing import authorization, diagnostic checks or review/lock material.
- Share parsed review snapshots and syntax indexes across contracts within one command, while retaining independent dependency scopes and legacy fingerprint behavior.
- Add a reproducible benchmark that compares complete check output before reporting speedups.

A local large-project check (97 design documents, 223 implementations, 1,246 invariants and 4,808 linked test declarations; Node 26.10.0, project TypeScript 5.9.3) improved from a 73.90 s median on 1.0.0 to 24.25 s, about 3.05× faster. Three alternating process pairs produced byte-identical complete JSON reports and exit codes. See `scripts/benchmark.mjs` to repeat the comparison on another project.

### Maintenance

- Complete Cage's own Gherkin migration: preserve all 69 promises, link Examples to existing tests and retain the legacy migration fixture.

## 1.0.0

### Added

- Seven core lint codes cover history, settled questions, numbering, module/contract size, rule citations and duplicate data names. Warnings are the default; configurable severities, limits, history patterns and reasoned local suppressions keep exceptions explicit. `cage check --phase lint` runs without type checking.
- `cage migrate gherkin` creates ordinary drafts, preserves every carrier/id/logical sentence and retained prose, supports mixed-format documents, previews diffs and refuses edited drafts. Its title-only Feature follows the H1; authors fold existing Purpose into it.
- `cage graph` reports declared uses, inheritance and type imports, with focused reverse traversal through `--used-by` and text/JSON/Mermaid output.
- Updated design/review skills use Rules and Examples, external assumptions, concrete children of families and draft migration. The README Quota design has runnable tests and an adequate review acceptance fixture.

- Link Gherkin Examples to active tests by rule and normalized title (`examples`: off/warn/require); title links do not establish assertion or outline-row coverage.
- Show Gherkin contexts and Example/test pairs in review packets; retain complete document fingerprints and track rule-specific edits for touched marks.
- Optional Gherkin design blocks: rules bind to contracts, families and named members; examples, outlines, backgrounds, assumptions and source positions are retained without running steps. Rules participate in the existing invariant inheritance and declaration locks. Unsupported enforcement tags are explicit errors.

### Fixed

- Draft checks and activation apply core lint to the candidate in place of its target, reporting draft locations and checked phases. Lint output is limited to the draft and cross-document findings involving it; unrelated project lint remains in `check --phase lint`. Warnings remain nonblocking; promoted errors prevent activation.
- Settled Open question statuses produce one finding; singular/plural rule citations check each number, including lists followed by other parenthetical text.

### Upgrade notes

- From 0.11.0, existing JSDoc projects keep their structural results and recorded reviews. Default lint adds warnings only; `lint: false` preserves legacy check output. New Gherkin checks are opt-in, and adding a suppression opts into its reason/usage validation.
- Activating a Gherkin migration changes review material; no review is automatically carried forward. Drafts alone stale no review. The complete Gherkin block adds to existing review material, including external `@assumption` statements.
- Gherkin `@live` and enforcement tags such as `@final` are rejected explicitly. TypeScript declaration locks remain supported. Typed tables, constant drift checks, Gherkin rule locks, advisory lint and review carry-over are deferred.

- The compatibility baseline for this change is 0.11.0. Projects upgrading from 0.7.x also encounter the stricter signatures, single-contract bindings, single implementations and review-material changes already present in 0.11.0; those migration and review costs are not introduced by Gherkin support.

### Known limitations

- Migration previews use a prefix/suffix diff: a Feature inserted near the top and JSDoc removals lower down can show the intervening text as removed and re-added. A smaller line diff is deferred until after 1.0; the generated draft still preserves that text.

## 0.11.0

### Added

- Memberless `@family` contracts share invariant promises while concrete children declare their own signatures. Each child still needs its own implementation, test links and review.
- Abstract classes may implement contracts; their complete public surface, including abstract members, is checked. Test subclasses can exercise the base without automatically supplying evidence for other descendants.
- Explicit `@package-instance` contracts validate an installed library class's identity, exact type arguments and authored members without recursively comparing unchanged inherited library methods. Project-added or overridden members, project classes and structural lookalikes remain checked or rejected. The rule is independent of library names; ordinary contracts retain full exact checking.

### Fixed

- Unresolved references inside installed package declarations now follow the project's `skipLibCheck`, retaining TypeScript's recovered types. Direct design imports, selected project references, syntax errors and genuine signature drift remain blocking.
- Package imports see and fingerprint project global type contributions even without `designImportableTypes`, so the design and implementation comparison use the same ambient types.

## 0.10.1

### Fixed

- Project global type augmentations no longer make package design imports fail when project vocabulary is enabled. Augmentations and their helpers remain review and lock material; direct package imports or references into project modules still fail.

## 0.10.0

### Added

- Explicit `designImportableTypes` entries let designs import designated project aliases, interfaces and enums. Their transitive dependencies, including inferred schema values and ambient augmentations, participate in reviews and locks without weakening exact signature checks.
- `@family` declares an abstract shared contract. Named concrete contracts inherit its API and invariants while retaining separate implementations, test links and review verdicts. Ordinary duplicate implementations remain errors.

### Fixed

- Equal recursive intersections compare exact constituent types before unfolding library members, so Express request intersections can be checked without an assignability fallback.
- Inherited package API provenance follows resolved package identity, including symlinked installations; designated project vocabulary may also serve as an explicit base.

## 0.9.2

### Fixed

- Package declaration checks honor the project’s effective `skipLibCheck`, including inherited tsconfig options. Pre-existing library type errors no longer block imports when library checking is disabled; contract mismatches, syntax errors and unresolved selected dependencies remain blocking.

## 0.9.1

### Fixed

- Design imports accept installed dependency declarations reached through symlinked `node_modules` or package directories outside the project. Existing hoisted installations remain supported. Equivalent linked and copied installations retain review fingerprints and Cage locks.
- Project TypeScript selection follows the same installation links, including external stores and shared worktree installations.

## 0.6.0

- Gate blocks only errors. Review warnings under `review: "warn"` remain visible in `check` but are silent in the gate; required reviews still block.
- New `code-v1` review fingerprints ignore ordinary code comments and spacing while retaining syntax, literal contents, annotations and significant tool directives. Legacy review records keep their original fingerprint rules until a new verdict is recorded.
- File-wide compiler pragmas retain whether they occur in the file header, and fingerprinted file directives appear in changed-material excerpts. Node coverage directives retain line-sensitive attachment; blank lines after Cage declaration tags do not invalidate reviews.
- Multi-contract review packets show shared source excerpts once and merge overlapping ranges. Gate guidance and the review skill explain how the reviewer can group contracts sharing a change; contracts are not grouped automatically.

## 0.5.1

- Fix slow `check` and `gate` review fingerprinting: reuse module setup analysis, import resolution, symbol lookups and reference traversals within each contract. Memoize shared constant initializer proofs to prevent exponential work. Fingerprint selection and dependency bounds remain unchanged.

## 0.5.0

- Review fingerprints select imported declarations and their helpers in modules with conservatively verified inert initialization. Unrelated declarations no longer stale a review in those modules; uncertain cases retain whole-file tracking. Classes, dependency limits and gate filtering are unchanged.
- Changed review packets show the dependency ranges used by the fingerprint; `--files all` includes fingerprinted dependencies whole. Import retargeting is tracked, and fingerprints and excerpts share source snapshots.
- Existing review records remain readable. The new material can require a fresh review after upgrading; no verdict or acceptance is automatically renewed.

## 0.4.2

- `gate` shows only diagnostics that block the stop. Other warnings, including `W_REVIEW_SCOPE_LIMIT`, remain in `check`; the gate's diagnostic limit, omitted counts and error/warning totals cover only blockers, including when it lets the agent stop after three attempts.

## 0.4.1

- Cage checks itself: `src/cage.cage.mdx` with the command line, the configuration loader and the legend of codes as contracts and the README's rules as invariants, linked to the harness's own tests and reviewed; CI runs `cage check` on the repository with the published package.
- The rules for the agent no longer say that a packet ends with the reviewer's instruction: it ends with the verdict template, and the instruction is the `cage-review` skill's.

## 0.4.0

- **A diagnostic is a code, a thing and a place.** The text report prints `CODE: what (file:line:column)` — `E_TEST_MISSING: Quota.consume (…)`, `W_REVIEW_STALE: Quota (…)` with the changed parts beneath, `E_TYPE_MISMATCH: MemoryQuota does not fit Quota (…, TS1360)` with the compiler's explanation beneath — and nothing else: no severity word (the prefix says it), no sentence about what the code means or what to do. That is `cage codes`, one line per code, and the "Codes" table of the reference. Every message was rewritten this way; the JSON `message` is the same short text. A report of fifty findings is fifty facts.
- **The review packet is facts only.** No instruction (it is the `cage-review` skill's and the reference's; the JSON report keeps `instruction`, `resultFormat` and `resultSchema`), no status legend, no section that says "none": the contract's lines (`fingerprint`, `design`, `review`, `tests`, `check`), `## Changed` with `touches:`, `## Invariants` with the previous finding per invariant, `## Code` with one line per fact that exists, the changed lines or the files, and `## Verdict` with the template and the fingerprints filled in. The index is one line per contract with its codes. The packet of one contract with one changed test is about a third of what it was.

## 0.3.1

- **A diagnostic reads code first.** The text report prints `CODE: severity at file:line:column` and the message on the lines below, indented; a list in a message — the parts that changed since a review, the tests that cannot run, the files past the bounds — is one item a line, and `REVIEW_STALE` names ten parts at most, then counts the rest (`cage review <Name>` lists them all). Before, everything was one line per diagnostic, and a stale review of a contract with forty tests was one line of two thousand characters. JSON is unchanged except that these messages contain line breaks.
- **`REVIEW_SCOPE_LIMIT` is `check`'s to say, not the review's.** The review packet and the index no longer carry it, and the `check` message states where the fingerprint stops without telling anyone to raise `depth` or `maxFiles` or to edit `exclude`: an agent that reads it in a review went to change `.cage/config.json`. The rules for the agent and the `cage-review` skill say that the configuration is the project's. A dependency that cannot be read is still reported in the packet.
- **A file edited while `cage review` runs no longer crashes it.** The material of a review was read from the disk a second time, after the check had found the tests and implementations in it; when a test file changed in between, a test's position pointed past the end of its line and `review` stopped with `internal error: Debug Failure. False expression.` The material is now cut from the very text the check read.

## 0.3.0

- **`cage review` without names is an index, not a dump.** It lists the contracts in need of a review — what changed since the recorded review (`changed`: the part, `changed` / `new` / `gone`, file and line) and which invariants that touches (`touched`) — one line each, no file text; `--all` lists every contract with its status. Before, it exported the material of every such contract whole: on a project with a hundred contracts, a million tokens for a reviewer that reads one contract at a time.
- **`cage review <Name>` carries what changed, the rest by reference.** `--files changed` (the default): for an outdated review, the lines each changed part was taken from, numbered as in the file (`excerpts`), and whole only a changed design or dependency; when there is no review to compare with, everything, as before. `--files all` is the old packet; `--files none` names the files and lines only. Each invariant repeats the previous finding (`prior`) and says whether its material changed (`touched`: a changed or new test covers it, its previous finding's evidence points into the lines of a changed test, it has no linked test any more, or anything but a test changed): the touched ones are judged afresh, the others confirmed or revised, and the verdict still covers every invariant. The instruction, the rules for the agent and the `cage-review` skill say so. A packet of a contract whose `.cage/review.json` is unusable now exits 2 with the `E_CONFIG`, as `check` does.
- **`check` and `gate` show at most 50 diagnostics** — the ones that matter most: configuration and environment errors, then errors, then missing or outdated reviews, then the rest, in the report's order — and count what is left out by code in one line (`7 more not shown (4 W_REVIEW_MISSING, 3 W_NO_INVARIANTS): …`), so that a long report does not drown an agent. The exit code, the counts and the summary are of everything found. `"maxDiagnostics"` in `.cage/config.json` (a whole number or `"all"`; `init` writes 50, which an older `cage-ts` rejects as an unknown field: pin the version that ran `init`) and `--max-diagnostics <n|all>` for one run; the JSON report has `omitted`.
- **`cage review --accept`** takes the material of every contract without a fresh record as accepted without a review: an entry in `.cage/review.json` with the fingerprint, `"accepted": true` and no findings. `check` asks for no review of it until the material changes, then reports the acceptance as outdated and asks for a review; it counts acceptances apart from what a reviewer attested (`counts.acceptedInvariants`, `counts.acceptedContracts`, `review: "accepted"` per invariant, `N contracts accepted without review (M invariants)` in the summary), and the packet's status says that adequacy is not attested. Names and `--all` replace recorded verdicts too; without names a fresh verdict is kept. For a person adopting cage on an existing project; the rules for the agent say not to run it on its own.

## 0.2.6

What the audits of 0.2.5 found: a required review stayed fresh while behaviour changed, and invariants linked only to tests that never run passed.

- **Review fingerprints cover what the reviewed code relies on.** Besides the contract's declaration, the parts are now: the prose of the module's design (`design <file>`, its `ts design` blocks left out); for an implementation or a test, the top-level declarations of its own file it refers to, and for a test its setup — the runner hooks in effect for it, at the file's top level and in its suites, found by their binding to the runner (aliases, namespaces, globals), and its suites' variables; and the local files the implementation and test files import (`dependency <file>`), breadth first within `reviewDependencies` (`depth` 3, `maxFiles` 40, `exclude`). Type-only imports, `node_modules`, files outside the project, declaration files and excluded patterns are not followed; another contract's implementation file is fingerprinted but not followed. What the bounds leave out is `REVIEW_SCOPE_LIMIT` (an error under `"review": "require"`), and the packet lists the fingerprinted files. **Reviews recorded with 0.2.5 or earlier become outdated once**: the next check names the new parts.
- **Inactive tests.** Each test declaration has a status read from its text: `skipped` or `todo` by its own modifier or option or by an enclosing suite's, `empty` without a callback or with an empty one — inline or named in the same file (a function, a `const`, a trivial alias or object property; imported or computed callbacks count as active), else `active`. An invariant linked only to inactive tests is `E_TEST_INACTIVE`; an inactive test is `W_TEST_INACTIVE` for the invariants it shares with an active test, each reported on its own. Structural detection only: it does not prove that an active test asserts anything.
- **The summary line tells four things apart**: linked declarations, active ones, test execution (“not run by cage”) and review attestation. The JSON report adds `counts.activeTestDeclarations`, `counts.activeInvariants`, `counts.executedTests` (always `null`) and `activeTestCount` per invariant.
- **`cage init` asks for the agent.** Without `--agent`, in a terminal, it asks: claude, codex, both or none; there is no default, a blank or unknown answer is asked again, and the end of input cancels (exit 130) with nothing written. Without a terminal it fails with exit 2 and names `--agent claude|codex|none`; before, it set up Claude Code silently. `--agent` works as before.
- **The review packet says what is known, line by line.** A Status block per contract: material collected (not judged), tests active in their text, test results not known (cage does not run them), the check's findings, and the recorded review — none, outdated, or current with its counts as a reviewer's assessment. The JSON adds `recordedReview` per packet and `status` per test declaration. `--record` marks each contract `✓` or `!` and says that a verdict is an assessment, not a test run.
- **Contract-level findings that are not adequate are shown as such.** `cage review --record` accepted a finding about the contract as a whole (`invariant: null`) assessed `weak`, `unrelated` or `insufficient-context` and printed `✓`, and the packet's status said the review was adequate, while `check` reported `REVIEW_WEAK`. They are now counted apart (`contractAssessments` in the record report and in the packet's `recordedReview`), the contract is marked `!`, the note starts with its assessment, and `check` counts them (`counts.weakContracts`, “N contracts found weak as a whole”). Review files written before are read the same way.
- **A test file with a broken import does not count as active.** A tagged test file that imports a project file that is not there, or a name that file does not export, has its declarations `broken-import`: the compiler rejects the file and Node does not load it, so `E_TEST_INACTIVE` / `W_TEST_INACTIVE` apply as for a skipped test. Before, a removed export left the tests “active” and `check` green while `tsc` and `node --test` failed. Only imports are looked at; the rest of a test file is still not type-checked.
- **Security: the hooks `init` writes pass paths as data.** Paths were put into double quotes, so a `$`, a backtick or `$(…)` in a directory name was expanded — run — by the shell of the Stop hook, and an apostrophe broke the Codex TOML. Each path is now a single-quoted shell word, `$CLAUDE_PROJECT_DIR` is the only variable, and the Codex command is a TOML basic string. A hook an earlier version wrote is still recognised for an ordinary path; for a path with such characters it is not (it runs what the path says), so re-running `init` adds the safe gate beside it and warns with `W_GATE_COMMAND` — remove the old one by hand; `init` never deletes a hook.
- **A hook is the gate only when it runs the gate.** `init` used to take any command containing `cage gate` (`echo cage gate …`) for the project's gate and add none. It now parses the command as a shell would and needs an installed `cage`, `gate` and `--root` naming the project, with nothing else a shell would act on; otherwise the gate is added beside the other hooks, none is removed, and a near miss is `W_GATE_COMMAND`.
- **The rules are found by their marker.** `init` skipped CLAUDE.md / AGENTS.md whenever the file mentioned `cage check`. The rules now go in behind `<!-- cage:rules -->`, and a file is taken to have them when it holds that marker or the rules' heading (as earlier versions wrote it).
- **Security: review material stays inside the project.** A file that a symbolic link in the project points to outside it, imported by a test or an implementation, was read into the packet (helpers) and the fingerprint (dependencies): the compiler resolves a relative import to the link's own path, inside the project. Its real path is now checked first, without opening it: a dependency out of the project is a `REVIEW_SCOPE_LIMIT` hole (an error under `"review": "require"`), a helper `W_OUTSIDE_ROOT`; the content is never read or written out.
- **A dependency that cannot be read stops the review.** The packet did not show it (`complete` stayed `true`) and `--record` recorded a fingerprint without it. It is now `E_ENVIRONMENT` in the packet, which is incomplete (exit 2), and `--record` refuses, the review file unchanged.
- **The setup around a test in a block or a loop is part of it.** What plain blocks and loop bodies around a test declare, and the loop headers, are in the test's fingerprint: an edit to them makes the review outdated. Text, not data flow.
- **A verdict says why and on what.** `--record` refuses, with nothing recorded, a finding — about an invariant or the contract as a whole — with a blank reason, or with null or blank evidence unless it is `insufficient-context` (which may have null). This was the documented shape; verdicts files without it that 0.2.5 accepted are refused now, recorded review files are read as before. The packet's `resultSchema` says the same.
- **A value import of a type is a broken import** where imports are kept as written: node:test (Node's type stripping) and `verbatimModuleSyntax`; under Vitest only when the name is used as a value. The value is looked for through aliases and re-exports, named and star: `export type { x }`, `export type * from` and `export type * as ns` pass a name on as a type only, and a value star over them does not bring it back. `import type` and `{ type X }` stay active, CommonJS `export =` modules are not judged.
- The packet's line about diagnostics is called “Structural check”: the recorded review has its own line.
- `--format` errors name the command they are about; an empty `--root` or `--config` is a usage error. The reference lists the formats of `review` (`markdown|json`) and `review --record` (`text|json`).
- README: what a green check means and does not, and a CI recipe that runs the tests and `cage check --base` with `review` and `coverage` required.

## 0.2.5

- README opens with the problem Cage answers: the spec, the code and the tests drifting apart as agents change code.

## 0.2.4

- README: a diagram of how Cage works (light and dark), plain terms on the first screen (spec, rule, linked test, outdated review, frozen contract), Cage's checks stated as deterministic with the review's judgement left to the agent, and a "How you use it" section with five scenarios and the prompts for the bundled skills.

## 0.2.3

- README: the evaluation in full and with its counts (n/N), including where Cage did not help and what it costs; `cage check` described as localizing changes that need review, not as finding defects; "every declared invariant", "no test is linked".

## 0.2.2

- README: the measured results where Cage helps — review and drift, and test strength with a design; the full results stay in `docs/evaluation.md`.

## 0.2.1

- README: what Cage checks before an agent says "done", real output of the three catches, and the measured results; `docs/evaluation.md` describes how they were measured.

## 0.2.0

- A Claude Code plugin (`plugin/`, marketplace `vitalik1921/cage`): the rules at session start, the `cage-design` and `cage-review` skills, and a Stop hook that runs `cage gate` for every project of the repository with a `.cage/config.json`. It uses the project's own install, else `npx cage-ts@<its version>`. `init` takes the rules and skills from the same directory.
- The gate counts blocks per session and project, so that the projects of a monorepo do not share one count.
- The agent rules warn against a bare `npx cage`: an unrelated npm package has that name.
- `cage gate` blocks on a weak finding only under `"review": "require"`. A missing or stale review still blocks at any level: a change needs a fresh verdict. Before, a project with recorded weak findings could not let an agent stop under `"review": "warn"` until they were all fixed, whatever the agent's task.

## 0.1.1

What the first design written with the published package, and its review, showed.

- `cage gate` lets the agent stop when the project has no `*.cage.mdx` design yet: right after `cage init` there is nothing to hold it to. Before, the Stop hook blocked three times with `E_NO_DESIGNS`.
- `cage init` says where the hook files went when the project is not the repository root.
- `E_NO_DESIGNS` names the `designs` patterns that matched nothing and where a design lives.
- The summary of `check` says how many invariants are "not checked while a rejected tag names their contract", instead of silently showing fewer errors until the tag is fixed (`counts.uncheckedInvariants` in JSON).
- `@tests A B` names several contracts for a suite or a test: each `@covers` id goes to the one named contract that has it, an id two of them share is `E_REFERENCE_AMBIGUOUS`. An e2e test through a port can now be the proof of the service's invariant too; two agents asked for this on their first design.
- `cage gate` sweeps block counters older than a day from the temporary directory; sessions that ended while blocked no longer leave a file each.
- `cage review --record` counts assessments over the invariants only and prints the contract-level findings as notes; the next packet of the contract repeats them ("Notes of the previous review"). Before, three notes read as "3 adequate" on a contract whose five invariants were all weak.
- The packet's "Not loaded" list no longer follows what helpers import (an application module imports everything) and no longer names files another packet of the same report holds.
- "Used outside the module" names the contract's members the file calls, where the syntax shows them; `REVIEW_STALE` repeats them.
- The packet's instruction says what the `cage-review` skill says: a boundary the types allow counts; what only a real database shows is weak even with the clause asserted; evidence may cite a file outside the packet.
- Skill `cage-design`: how `@tests` and `@covers` resolve; a payload shape against `Record<string, unknown>` is a `type`, not an `interface`; fix tag errors first.

## 0.1.0

First public version. `cage init` (configuration, Stop hook, the `cage-design` and `cage-review` skills), `check`, `lock`, `review` (with `--record`) and `gate`; designs as `*.cage.mdx` documents next to the code, nothing generated on disk; adapters for `node:test` and Vitest; locks (`@final`, `@extendable`) with `--base` comparison; design coverage with `.cageignore`; recorded reviews as a second gate; a Stop-hook example for Claude Code.
