# cage — development notes

`cage` checks TypeScript projects against design documents (`*.cage.mdx`); what it does and the rules it enforces are in `README.md` (start) and `docs/reference.md` (everything). Read the part of the reference that a task touches before changing it.

Work in steps: a concrete task → implementation → `npm run verify` → code review → a person reads the diff → commit.

## Commands

- `npm run typecheck` — tsc for `src/` and `test/`
- `npm test` — `node --test test/*.test.ts`, no build
- `npm run build` — compile to `dist/`
- `npm run verify` — all of the above and a run of the built CLI; run before handing a step over
- `npm run smoke` — `npm pack`, install the tarball into an empty project and run `cage` there; CI and `prepublishOnly` do the same
- `npm run e2e` — build, pack and drive the installed `cage` through hook quoting, links out of the project, review holes, verdict rules and type-only imports in scratch projects outside the repository; evidence in `test/.tmp/e2e-evidence/`
- `node scripts/generate-project.mjs --contracts 100` — write a deterministic synthetic project to `test/.tmp/generated-100` for benchmarks
- `node scripts/benchmark-scenarios.mjs --root <project> [--mutable]` — wall/CPU median and p95 of one CLI over cold, unchanged and edit scenarios; JSON on stdout
- Release: `npm version <minor|patch>` → `git push --follow-tags` → the `Publish` workflow puts the package on npm (needs the `NPM_TOKEN` secret)
- `node src/cli.ts check --root <project>` — run the CLI without a build
- `npm run cage` — cage checks itself: `src/cage.cage.mdx` is this repository's own spec, checked by the pinned published package (`cage-stable`, an npm alias of `cage-ts`: npm refuses a dependency on the package's own name). CI runs it; the Stop hook in `.claude/settings.json` runs `cage gate` with the same install. Bump `cage-stable` after a release so the gate checks with the current rules.

## Rules

- Never change a requirement or delete a negative fixture to make a check pass.
- Routine technical decisions are yours; record them briefly in `docs/reference.md`, section "Implementation notes".
- The harness never runs the tests of the user's project. The harness's own tests are mandatory.
- A report says what was done, the actual results of the checks, and any deviation. A check that was not run is never called successful.

## Code

- ESM and erasable TypeScript only: Node runs `.ts` without a build. Relative imports are written with `.ts`; the build rewrites them (`rewriteRelativeImportExtensions`).
- The harness loads the target project's TypeScript (`loadTypeScript`); the bundled 6.0.3 is the fallback. So `typescript` is imported as a type only (`import type ts`) and the instance is passed as the `ts` parameter. The code has to work on TS 5.x and 6.x: documented API only, no `as any`. Do not bump the bundled major without a task of its own: TS 7 has no Compiler API.
- `typescript-5` in devDependencies is for the tests only; because of it `node_modules/.bin/tsc` is 5.9, so the scripts call `node_modules/typescript/bin/tsc` explicitly.
- Tests: `node:test` in `test/*.test.ts`. Fixtures live in `test/fixtures/<name>/` and are outside the harness's typecheck. A test that changes a fixture works on a copy (`copyFixture`); small projects for one rule are built by `designProject`. Both write to `test/.tmp/`.
- Expected positions in tests are computed independently of the harness (`find` in `test/helpers.ts`), never copied from its output.
- Diagnostics carry codes (`E_…` errors, `W_…` warnings). Locations: project-relative POSIX path, line and column from 1, columns in UTF-16 units.
- Configuration and environment errors are `E_CONFIG` / `E_ENVIRONMENT` with exit code 2; rule violations exit 1.

<!-- cage:rules -->
## Contract harness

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
