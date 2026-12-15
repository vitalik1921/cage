# Fixture: two recorded Stryker runs of one implementation

The reports in `reports/` were written by real StrykerJS runs, not by hand. They are the input of `cage mutants`
in `test/mutants.test.ts`; Stryker is not a dependency of this repository and nothing here runs it.

- StrykerJS `@stryker-mutator/core` 10.1.1 with `@stryker-mutator/vitest-runner` 10.1.1 (Vitest 5.1.2) and
  `@stryker-mutator/tap-runner` 10.1.1, TypeScript 5.9.3, Node.js 26.10.0, macOS; installed in a scratch copy of this
  project only.
- Command: `npx stryker run` in the scratch copy, once per state of the tests, the implementation
  (`src/memory-quota.ts`) and the configuration unchanged between the runs.
- `vitest-*.json`: `stryker.config.json` as it is here (`testRunner: "vitest"`, `coverageAnalysis: "perTest"`).
- `tap-*.json`: the same project with `src/quota.test.ts` importing `describe` and `it` from `node:test`, and
  `{"testRunner": "tap", "tap": {"testFiles": ["src/quota.test.ts"]}}` in place of the Vitest runner. The tap runner
  reports each test file as one test: its results are results of a suite.
- `*-before.json`: the tests as they were, the boundary test with an account at zero sends:

  ```ts
  const quota = new MemoryQuota({ a: 0 });
  ```

- `*-after.json`: the boundary test loosened, the account below zero (`src/quota.test.ts` here is this state):

  ```ts
  const quota = new MemoryQuota({ a: -1 });
  ```

  Both versions of the tests pass without a mutant. After the change the mutant `left <= 0` → `left < 0`
  (`EqualityOperator`, `src/memory-quota.ts:11:9`) survives; it was killed before by
  `MemoryQuota > refuses when nothing is left`, which covers `Quota.empty`.

Edited after the runs, nothing else: `framework.branding.imageUrl` (an inline logo) was removed and `projectRoot`
set to `/work/quota` in place of the scratch directory. The reports stay valid against the
`mutation-testing-report-schema`. Variants the tests need (a timeout, a changed source, a renamed test, a test
linked to two rules) are derived from these reports in the test itself.
