/**
 * What every diagnostic code means and what to do about it: the text the diagnostics themselves do not carry. A
 * diagnostic names the thing and the place; this is the one place that explains. `cage codes` prints it.
 */
export const CODES: Record<string, { means: string; then: string }> = {
  // Configuration and environment: exit 2, nothing further is checked.
  E_CONFIG: { means: ".cage/config.json, .cage/review.json, .cage/lock.json, a .cageignore or a verdicts file is not what cage expects; the message names the field", then: "fix the file" },
  E_ENVIRONMENT: { means: "the tsconfig, a file or a Git revision cannot be read or used", then: "fix the environment; the message says what" },
  E_NO_DESIGNS: { means: "no *.cage.mdx matches the designs patterns", then: "write a design next to its module, or fix the patterns" },
  // Design documents.
  E_MIGRATE: { means: "a selected module has no active designs or an invariant cannot be moved to Gherkin without changing its meaning or carrier", then: "fix the named design or module path and retry; existing drafts are never overwritten" },
  E_MDX_SYNTAX: { means: "the document does not parse as MDX", then: "fix the document" },
  E_DESIGN_BLOCK_MISSING: { means: "a module's documents have no ts design block", then: "add a ```ts design block with the contracts" },
  E_DESIGN_BLOCK_EMPTY: { means: "a ts or gherkin design block is empty", then: "give it design content, or remove it" },
  E_DESIGN_BLOCK_LOCATION: { means: "a ts or gherkin design block is indented or nested; only top-level unindented blocks count", then: "move it to the top level" },
  E_DESIGN_BLOCK_MARKER: { means: "the design marker is on a block whose language is neither ts nor gherkin", then: "use ts design for declarations or gherkin design for rules" },
  E_GHERKIN_SYNTAX: { means: "a Gherkin design does not parse, has no Feature or occurs twice in one document", then: "write one valid gherkin design block; the message names the problem" },
  E_GHERKIN_UNSUPPORTED: { means: "a Gherkin tag or structure has no supported Cage meaning", then: "use supported tags and named examples under rules; enforcement tags cannot be free labels" },
  E_RULE_FORMAT: { means: "a Gherkin Rule needs a kebab-case id, a spaced dash and a sentence", then: "write Rule: rule-id — the observable promise" },
  E_RULE_UNBOUND: { means: "a Gherkin rule has an invalid carrier or incompatible assumption flags", then: "bind each promise to one contract, family or member of its module; leave assumptions unbound" },
  E_EXAMPLE_DUPLICATE: { means: "two examples of one rule have the same normalized title", then: "give the examples distinct titles" },
  W_EXAMPLE_UNLINKED: { means: "a Gherkin Example has no active test linked to its rule with a matching title", then: "link an active test with that title; review its assertions separately" },
  E_EXAMPLE_UNLINKED: { means: "a required Gherkin Example link is missing", then: "link an active test with that title; review its assertions separately" },
  W_RULE_WITHOUT_EXAMPLE: { means: "a Gherkin rule has no Example and is not a property rule", then: "write a concrete Example, or mark an every-input promise @property" },
  E_RULE_WITHOUT_EXAMPLE: { means: "a required Example is missing from a non-property Gherkin rule", then: "write a concrete Example, or mark an every-input promise @property" },
  E_DESIGN_IMPORT: { means: "a design imports values, non-designated source or unavailable type dependencies", then: "use import type from a design, installed package or designated project type export" },
  E_DESIGN_OUT_OF_SCOPE: { means: "a block imports a design document the designs patterns do not cover", then: "widen the patterns, or do not import it" },
  E_DESIGN_CYCLE: { means: "modules depend on each other in a cycle through @uses or type imports", then: "break the cycle" },
  W_BUSINESS_CONTEXT_MISSING: { means: "a module's documents have no prose; a reviewer judges contracts against business rules", then: "write the purpose and the rules in prose" },
  // Declarations and tags.
  E_UNSUPPORTED_DECLARATION: { means: "a declaration cage cannot check: not an exported interface or type in a design, a generic or overloaded contract, a default export as an implementation, a test without a plain title", then: "declare it in a supported form; the message says which" },
  E_CONTRACT_INSTANCE: { means: "a package-instance contract is bound to a different library class, a project class or a structural lookalike", then: "bind the declared installed-package class instance, or use an ordinary complete contract for project code" },
  E_DESCRIPTION_MISSING: { means: "a contract or data type has no @description", then: "add one" },
  E_TAG_FORMAT: { means: "a tag is written wrongly: punctuation after its name, no id or name, text where none goes, a tag given twice", then: "write the tag as the message says" },
  E_TAG_LOCATION: { means: "a tag stands where it does not belong: @implements in a design, a design tag on a field, @extendable on a type alias", then: "move or remove the tag" },
  E_UNKNOWN_TAG: { means: "a tag cage does not know; standard JSDoc tags are allowed", then: "fix the spelling" },
  E_UNSUPPORTED_TAG: { means: "@name or @open, reserved and not supported yet", then: "remove it" },
  E_CONTRACT_DUPLICATE: { means: "two contracts have one name; names are unique across the scope", then: "rename one" },
  E_INVARIANT_DUPLICATE: { means: "two invariants of one contract have one id", then: "rename one" },
  E_REFERENCE_UNKNOWN: { means: "@uses, @implements, @tests, @covers or a verdict names a contract or invariant that does not exist", then: "fix the name" },
  E_REFERENCE_AMBIGUOUS: { means: "a test is tagged for two contracts that both have the invariant @covers names", then: "give the test its own @tests naming one contract" },
  E_CONTEXT_LINK: { means: "a cage: link in .cage/context.md is empty, is not a name, or names no contract, family or data type, or several", then: "fix the link; the navigation document promises nothing, it only points" },
  E_GLOSSARY: { means: ".cage/glossary.md has a heading that is no term ID, an alias that is no name, a field out of place, an ID or alias claimed twice in one namespace (also in another case), or a Distinct from: that names no single other entry", then: "fix the entry; definitions are never compared, only names" },
  E_TERM_LINK: { means: "a term: link in .cage/glossary.md, .cage/context.md or design prose is empty, is not a term ID, or names no entry of .cage/glossary.md, or several", then: "fix the link, or add the term or alias to .cage/glossary.md" },
  E_NO_CONTRACTS: { means: "the designs declare data types only", then: "mark the interfaces the code implements @contract" },
  W_NO_INVARIANTS: { means: "a contract promises no rule; only its types are checked", then: "write @invariant rules, each with a linked test" },
  // Core design lint; severity overrides retain these stable codes.
  W_HISTORY_REFERENCE: { means: "design prose or a rule contains explicit historical notation", then: "keep the current promise in the design and move history to git or the review record" },
  W_OPEN_QUESTION_SETTLED: { means: "an Open questions item starts with a settled status", then: "fold the decision into the design and remove the settled question" },
  W_NUMBERING: { means: "Business rules or Open questions numbering is not one through n in source order", then: "renumber the items without gaps or letter suffixes" },
  W_MODULE_SIZE: { means: "a module declares more concrete contracts than the configured limit", then: "review its responsibilities and split the module when they differ" },
  W_CONTRACT_SIZE: { means: "a contract or family authors more members or rules than the configured limits", then: "review whether the promises belong to one contract" },
  W_RULE_REFERENCE_UNKNOWN: { means: "a numbered rule citation has no unique target document and item", then: "fix the citation or fold the prose rule into the invariant" },
  W_TYPE_DUPLICATE: { means: "one data type name is declared in several modules", then: "share a declaration when it is one concept or use distinct names" },
  W_LINT_SUPPRESSION_UNUSED: { means: "a reasoned lint suppression silences no diagnostic", then: "remove the suppression or place it before the intended block" },
  // Types.
  E_TYPESCRIPT: { means: "the compiler rejects a ts design block or a file with @implements", then: "fix the type error" },
  W_WEAK_TYPECHECK: { means: "strictNullChecks, strictFunctionTypes or noImplicitAny is off; implementations are compared more loosely", then: "turn them on in tsconfig" },
  // Implementations.
  E_FAMILY_BINDING: { means: "a family is bound directly to an implementation", then: "extend it with a concrete @contract; bind implementations and tests to that contract" },
  E_IMPLEMENTATION_MISSING: { means: "no exported class, function or const is marked @implements for the contract", then: "tag the implementation" },
  E_IMPLEMENTATION_DUPLICATE: { means: "a contract has more than one direct implementation; one contract, one implementation", then: "keep @implements on one declaration; give the other its own contract" },
  E_TYPE_MISMATCH: { means: "the compiler does not accept the implementation where the contract is expected; its explanation follows", then: "fit the implementation to the contract, or change the contract" },
  E_CONTRACT_EXTRA_MEMBER: { means: "a public instance or static member is absent from the declaration's contracts", then: "describe it in a contract, or make the member private/protected if it is internal" },
  E_CONTRACT_MISSING_MEMBER: { means: "a declared public member is absent, including an optional member", then: "implement the declared member" },
  E_CONTRACT_SIGNATURE: { means: "a public signature or field differs from its contract despite being assignable in TypeScript", then: "match parameter count, optional/rest markers, readonly and types" },
  E_CONTRACT_UNCHECKABLE: { means: "the public surface is opaque/open or its recursive types or modifiers cannot be resolved", then: "use a concrete closed public type with explicit modifiers" },
  // Tests.
  E_TEST_MISSING: { means: "no test is tagged @covers for the invariant", then: "write or tag a test" },
  E_TEST_INACTIVE: { means: "every test of the invariant is empty without an explicit skip/todo or has a broken import", then: "give one a body, explicitly mark it skip/todo, or fix the import" },
  W_TEST_INACTIVE: { means: "an empty or broken-import test covers invariants with another usable test declaration", then: "give it a body, explicitly mark it skip/todo, fix the import, or remove it" },
  E_TEST_CONTEXT: { means: "@covers without a contract: no @tests on the test or an enclosing suite", then: "add @tests Name" },
  // Coverage.
  W_NOT_DESIGNED: { means: "an exported class, function or non-scalar const of a designed module has no @implements", then: "describe its contract in the design, or list the file in the module's .cageignore" },
  E_NOT_DESIGNED: { means: "the same, as an error under coverage: require", then: "the same" },
  // Locks.
  E_LOCK_MISSING: { means: "a declaration is @final or @extendable but not recorded in .cage/lock.json", then: "run cage lock" },
  E_LOCK_VIOLATION: { means: "a locked declaration changed; the changes follow", then: "revert the change, or lift the lock deliberately by removing its record" },
  W_LOCK_UNRECORDED: { means: "an @extendable declaration has additions not recorded yet, or a draft candidate marks a declaration not recorded yet", then: "run cage lock, for a draft after cage draft activate" },
  W_LOCK_OPEN_TYPE: { means: "a locked declaration uses a type that is not locked; a change there changes it too", then: "mark the type @final or @extendable" },
  E_LOCK_BASE: { means: "a lock recorded at the base revision is gone or weaker here", then: "restore it; a lock the base has is lifted on the base" },
  // Reviews.
  W_REVIEW_MISSING: { means: "the contract has no recorded review", then: "cage review lists it; cage review <Name>, then cage review --record" },
  E_REVIEW_MISSING: { means: "the same, as an error under review: require", then: "the same" },
  W_REVIEW_STALE: { means: "the material changed since the recorded review or acceptance; the parts follow", then: "cage review <Name>, judge the touched invariants, record the verdict" },
  E_REVIEW_STALE: { means: "the same, as an error under review: require", then: "the same" },
  W_REVIEW_WEAK: { means: "the recorded review found an invariant or the contract weak, unrelated or lacking context", then: "improve the test or the design, then review again; never lower the assessment" },
  E_REVIEW_WEAK: { means: "the same, as an error under review: require", then: "the same" },
  E_REVIEW_VERDICT: { means: "a verdict cannot be recorded: other material, an unknown or unassessed invariant, no reason or evidence", then: "fix the verdicts file; nothing was recorded" },
  W_OUTSIDE_ROOT: { means: "a symbolic link leads out of the project; cage does not read the file", then: "move the file into the project" },
  // Drafts.
  E_DRAFT: { means: "a draft cannot be created, checked or activated: a missing or malformed header, a header naming another target, a design path outside the designs patterns, a file already there, or a link or non-file on the way", then: "fix what the message names; nothing was written" },
  E_DRAFT_CONFLICT: { means: "the active design changed, was created or was deleted since the draft was created, or the draft changed while it was activated", then: "carry the draft's changes over to a new draft of the design as it is now; nothing was written" },
  // The change workflow (cage change, the gate and the edit hooks).
  E_CHANGE_INPUT: { means: "a cage change command or record is invalid: its shape, an unknown change, question or step, an answer not from the person, an invented choice, a key that is not the current one, or evidence outside the material", then: "fix the input; nothing was recorded" },
  E_CHANGE_DESIGN_MISSING: { means: "the active promise (a rule, an Example or a signature) changed since the session start, or HEAD, without a recorded design analysis", then: "use the cage-design skill, then record the analysis with cage change record; designs and tests stay writable" },
  W_CHANGE_DESIGN_MISSING: { means: "the same, as a warning under change.design: warn", then: "the same" },
  E_CHANGE_DESIGN_STALE: { means: "a rule, the glossary, a declared consumer or evidence the design analysis compared changed after it was recorded", then: "repeat the analysis with the cage-design skill and record it again" },
  W_CHANGE_DESIGN_STALE: { means: "the same, as a warning under change.design: warn", then: "the same" },
  E_CHANGE_DESIGN_INCOMPLETE: { means: "the design analysis misses a changed rule or its Example, a declared consumer, a neighbouring rule, a used term, or a question for a conflict", then: "complete the analysis and record it again" },
  W_CHANGE_DESIGN_INCOMPLETE: { means: "the same, as a warning under change.design: warn", then: "the same" },
  E_CHANGE_QUESTION_OPEN: { means: "a rule in the active design depends on a product question or conflict the person has not answered", then: "ask the person; until they answer keep the rule in Open questions or a draft" },
  W_CHANGE_QUESTION_OPEN: { means: "the same, as a warning under change.design: warn", then: "the same" },
  W_CHANGE_RECLASSIFIED: { means: "a change started as a repair, refactor or migration changed the active promise", then: "do the design phase the change now needs" },
  W_CHANGE_DIRTY_START: { means: "uncommitted promise changes of the change's contracts were there before it started", then: "cover them in the change's design analysis" },
  W_CHANGE_NEW_CONTRACT: { means: "a change names a contract no design declares yet", then: "write its design first with the cage-design skill" },
  E_CHANGE_READ_ONLY: { means: "files or designs changed during a read-only change", then: "revert the writes, or start a change that may write" },
  E_CHANGE_REVIEW_MISSING: { means: "under change.review: changed, a new or changed rule, or one whose implementation or linked tests changed, has no per-rule verdict", then: "review that rule with the cage-review skill and record the verdict with cage change record" },
  E_CHANGE_REVIEW_STALE: { means: "the rule's material changed after its per-rule verdict", then: "review the rule again" },
  E_CHANGE_REVIEW_WEAK: { means: "a per-rule verdict is not adequate", then: "fix the test or the code, then review the rule again" },
  // Agent setup.
  W_GATE_COMMAND: { means: "a Stop hook mentions cage gate but is not the gate of this project, or no installed cage was found", then: "check the hook command and the installation" },
};

/**
 * The legend, one line per code: what it means; what to do.
 * @implements Codes
 */
export function formatCodes(): string {
  const width = Math.max(...Object.keys(CODES).map((code) => code.length));
  return `${Object.entries(CODES)
    .map(([code, { means, then }]) => `${code.padEnd(width)}  ${means}. Then: ${then}.`)
    .join("\n")}\n`;
}
