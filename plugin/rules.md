# Contract harness

This project keeps its designs (business rules, contracts, linked tests) in `*.cage.mdx` files next to the code; `cage` checks code and tests against them. Before you stop, the Stop hook (`cage gate`) requires `cage check` without errors your session brought in and, where the project requires reviews (`"review": "require"`), a fresh review, without a `weak` finding, of each contract you changed.

**How to work**

Use `cage-change` for feature requests, fixes and refactors: `cage change start <Contract> --kind feature|repair|refactor|migration|read-only` keeps the change's phases and says what is next and which skill it needs. Check the existing promise first, clarify only unresolved product choices with the person and coordinate only dependent work. Whatever the kind, a change of the active promise (a rule, an Example, a signature) needs a design analysis from `cage-design`, recorded with `cage change record`; the gate checks the actual designs (`E_CHANGE_DESIGN_MISSING`). For review-only requests (`--kind read-only`) report findings without writing or recording a verdict.

1. Before changing code of a designed module, run `cage context --files <files you will change>` (only files with `@implements` or `@tests`: any other refuses the query) or `cage context <Name>`, and read the rules and their Examples, the linked tests, dependencies and consumers, the terms.
2. When behaviour changes, change the design first (skill `cage-design`), then the code and the tests. A design states current business rules and deterministic design only: history, plans and evidence go to git or the review record, file lists and exclusion reasons to `.cageignore`; declared consumers are in `cage graph <Name> --used-by`. New rules are Gherkin `Rule`s bound by carrier tags, and an Example's title links a tagged test (legacy JSDoc invariants still work).
3. Run the project's tests yourself: `cage check` reads tests, it never runs them.
4. Run `cage check`. A diagnostic is `CODE: what (file:line:column)`; `cage codes` says what a code means and what to do. Grouped diagnostics: fix what is shown, check again (`--max-diagnostics all` shows every one). Errors there before the session do not block until you change what they are about (the line, reformatting too; a locked declaration; a contract whose review was outdated); without a session-start record every error blocks.
5. A change to a contract's design, code (ordinary comments and spacing aside, except under a review recorded before versioned fingerprints; cage tags in comments count), linked tests or fingerprinted dependencies makes its review stale. Where reviews are required, or the person asks: `cage review`, then the skill `cage-review`, one contract or suggested packet at a time, a packet's verdicts recorded together with `cage review --record <file>`; a `weak` finding means fix the test and review again. Under `"review": "warn"` review warnings are informational: leave them unless asked.
6. A new or changed name or rule: compare it by meaning with the existing ones (`cage context`, `.cage/glossary.md`; the skills say how, the CLI compares no meanings). Whether two names are one thing, or two rules conflict, is the domain owner's decision: until it is made, leave it an open question in the design or your report; once made, record a name in `.cage/glossary.md` and a rule next to it in the design.

**Never**

- Lower an assessment, or remove or soften an invariant, to make a check pass.
- Run `cage review --accept` unless the person asks: it records material as accepted without a review.
- Edit `.cage/lock.json` by hand, or change a contract or data type against its TypeScript `@final` / `@extendable` lock (Gherkin `@final` is unsupported).
- Change `review`, `coverage`, `reviewDependencies`, `lint`, `examples` or the patterns in `.cage/config.json` to make a check pass or a review smaller; dependency bounds are the person's choice.
- Run cage other than by the project's install (`node_modules/.bin/cage`, `pnpm exec cage`) or `npx cage-ts`; never a bare `npx cage`: an unrelated npm package has that name.
- Link an invariant only to empty tests or tests with broken imports (`E_TEST_INACTIVE`); explicit skipped/todo tests satisfy linkage but stay inactive.
- Leave exported code of a designed module (standalone scalar constants aside) without `@implements` (`NOT_DESIGNED`): describe its contract, or list the file in the module's `.cageignore`. The `"coverage"` setting decides whether this blocks.
- Activate drafts (`cage migrate gherkin` proposes them, `cage draft check` checks them) unless activation is in scope: it changes the active design and can stale reviews.
- Take an Example's test link as proof, or an `@assumption` as an exemption for a promise of our code.
