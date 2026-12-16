# Fixture: recorded Stryker runs of one implementation

The reports in `reports/` were written by real StrykerJS runs, not by hand. They are the input of `cage mutants`
in `test/mutants.test.ts`; Stryker is not a dependency of this repository and nothing here runs it.

- StrykerJS `@stryker-mutator/core` 10.1.1 with `@stryker-mutator/vitest-runner` 10.1.1 (Vitest 5.1.2) and
  `@stryker-mutator/tap-runner` 10.1.1, TypeScript 5.9.3, Node.js 26.10.0, macOS; installed in scratch copies of this
  project only.
- Command: `npx stryker run` in the scratch copy, once per state; between the runs of a pair only what is named below
  changed.
- The project here is the checkout of the **before** run: `src/quota.test.ts` is byte for byte the test source
  `vitest-before.json` carries, so `cage mutants --root` here can attribute a loss.

| Report | Runner | Implementation | Tests |
| --- | --- | --- | --- |
| `vitest-before.json` | Vitest, `stryker.config.json` as here | `src/memory-quota.ts` as here | as here: the boundary test with an account at zero sends, `new MemoryQuota({ a: 0 })` |
| `vitest-after.json` | the same | the same | the boundary test loosened: `new MemoryQuota({ a: -1 })` |
| `deleted-after.json` | the same | the same | the boundary test removed |
| `tap-before.json`, `tap-after.json` | `{"testRunner": "tap", "tap": {"testFiles": ["src/quota.test.ts"]}}`, the tests importing `describe` and `it` from `node:test` | the same | before and loosened, as for Vitest; the tap runner reports each test file as one test |
| `floor-before.json`, `floor-after.json` | Vitest | `if (left <= FLOOR)`, `FLOOR` imported from `src/limits.ts`, which Stryker does not mutate: `FLOOR = 0` before, `FLOOR = 1` after | the same before tests in both runs |
| `floor-comment.json` | Vitest | as `floor-after.json` (`FLOOR = 1`) | the before tests with one line `// an unrelated comment` added above the suite |
| `floor-renamed.json` | Vitest | the same | the before tests with the boundary test renamed `refuses an empty account`, its body as it was |
| `floor-inner.json` | Vitest | as `floor-after.json` (`FLOOR = 1`) | the before tests with a line `// an unrelated comment inside the test` as the first line of the boundary test's callback |
| `floor-const.json` | Vitest | the same | the before tests with `const START = 3;` added at the top level |
| `crlf.json` | Vitest | `src/memory-quota.ts` of the `floor` runs with CRLF line endings and a comment holding U+2028, U+2029 and a lone CR above the class | the before tests |

All tests pass without a mutant in every state. With the loosened or removed test the mutant `left <= 0` →
`left < 0` (`EqualityOperator`, `src/memory-quota.ts:11:9`) survives; it was killed before by
`MemoryQuota > refuses when nothing is left`, which covers `Quota.empty`. In the `floor` pair the same mutant of
`left <= FLOOR` survives after with unchanged tests: the change is outside the reports. `floor-comment`, `floor-inner`, `floor-renamed`
and `floor-const` pair with `floor-before`: the boundary test has the same tokens in each, so nothing is lost; in
`floor-const` its file changed outside it, so whether it would kill again is not shown. `crlf` checks that places count
lines as Stryker does.

Edited after the runs, nothing else: `framework.branding.imageUrl` (an inline logo) was removed and `projectRoot`
set to `/work/quota` in place of the scratch directory. The reports stay valid against the
`mutation-testing-report-schema`. Variants the tests need (a timeout, a changed source, a renamed test, a test
linked to two rules, Jest-style names joined by spaces) are derived from these reports in the test itself.
