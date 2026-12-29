<!-- openwiki:v1 {"module":"src/hitl","sourcesHash":"64d0685b60c5bbf557e1e51de5da1af5a5cdf2b28d0ed96aa97a2458410f1a4b","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["src/hitl/answers.ts","src/hitl/burn.ts","src/hitl/bus.ts","src/hitl/format.ts","src/hitl/pipeline.ts","src/hitl/prompts.ts","src/hitl/shape.ts","src/hitl/types.ts","src/hitl/writeback.ts"]} -->
# src/hitl

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module generates, validates, orders, formats, answers, and optionally synchronises human-in-the-loop clarification questions for a coding agent.

## Interface

- `src/hitl/types.ts` exports `Clarification`, `ClarificationOption`, `HitlConfig`, `MAX_QUESTIONS` (4), `MAX_HEADER_CHARS` (12), `MAX_SETTLED` (4), and `DEFAULT_HITL_CONFIG`.
- `src/hitl/pipeline.ts` exports `RunClarifyOptions`, `normalizeQuestion`, `normalizeClarifications`, and `runClarify`; `runClarify` invokes the supplied `complete` completer, then normalises, decision-checks, and inheritance-annotates its reply.
- `src/hitl/answers.ts` exports `AskUserQuestionInput`, `AskUserQuestionResponse`, `UNVERIFIED_ANSWERS_NOTICE`, and `applyAnswers`, which folds a question-tool call and response into a `Clarification[]`.
- `src/hitl/format.ts` exports `HitlAddendumOptions`, `clarificationsToXml`, `injectClarificationsXml`, `formatHitlAddendum`, and `formatHitlEcho`.
- `src/hitl/prompts.ts` exports `CLARIFY_SYSTEM_PROMPT`, `ClarifySystemPromptOptions`, and `clarifySystemPrompt`, called by `runClarify`.
- `src/hitl/shape.ts` exports `HIGH_IMPACT_CLASSES`, `HitlShapeInput`, `AnsweredPrior`, `InheritanceProposal`, `InheritanceResolution`, `isHighImpactClass`, `shapeFingerprint`, `proposeInheritance`, and `resolveInheritance`.
- `src/hitl/burn.ts` exports `Burnable`, `localBurn`, `fabricOrLocalBurn`, `orderByBurn`, and `burnLabel`; `src/hitl/format.ts` calls the latter two.
- `src/hitl/bus.ts` exports `HTIL_ANSWER_ACTION`, `normaliseBusShapeText`, `busShapeFingerprint`, the `Bus*` types, `orderBusQueue`, `gatewayBusAsk`, `gatewayBusAnswer`, `gatewayBusQueue`, `gatewayBusInheritanceProposal`, `askOnBus`, `answerOnBus`, `fetchBusQueue`, and `proposeBusInheritance`.
- `src/hitl/writeback.ts` exports `WRITEBACK_KIND`, `AnswerWriteBackInput`, `AnswerWriteBackOutcome`, and `recordAnswerWriteBack`.

## Contracts

- `applyAnswers` in `src/hitl/answers.ts` copies the input list and options, skips blank questions, labels, keys, and answers, matches by exact `id` then normalised exact question text, and allocates new items as `q{maxNumericId+1}` over `q`/`k` ids. It does not overwrite an existing answer unless `source === "knowledge"`; recording sets `source: "user"`, `answeredAt`, and deletes `evidence`. A string response settles the single unanswered asked question, otherwise it reuses or creates one `Free-form response` item.
- `normalizeClarifications` in `src/hitl/pipeline.ts` drops non-objects, empty questions, and open items with fewer than two options unless a knowledge claim supplies fallback options; it caps options at 4, deduplicates options and questions, forces trailing `?`, defaults `default` to the first option when unmatched, and limits open and settled counts. A settled `k…` item requires non-`blocking`, a non-empty answer of at most 500 chars, and a `source` present in `knowledgeDocs`.
- `runClarify` returns `{ items: [] }` when `maxQuestions` resolves to 0, salvages complete leading objects from a truncated reply with `failed` set, returns `{ items: [], failed }` with a redacted, capped cause on other errors, and rethrows abort errors. Decision checks only promote non-blocking items to `blocking`; rejected or unverified knowledge claims are reopened only into free open slots.
- `shapeFingerprint` in `src/hitl/shape.ts` hashes normalised question, ordered option labels, context class, and blocking bit with FNV-1a, excluding id and answer. `proposeInheritance` returns `{ inherit: false }` for `data`, `ship`, `spend`, or `identity`, for priors with empty id/answer, and for present provenance outside the decision-provenance check; it picks the last matching prior.
- `orderByBurn` in `src/hitl/burn.ts` does not mutate input, sorts by burn descending, age descending, then input index, mapping non-finite burn to `-Infinity` and non-finite age to 0. `localBurn` returns `weight` for non-finite inputs or `slaMs <​= 0`.
- All gateway functions in `src/hitl/bus.ts` and `recordAnswerWriteBack` in `src/hitl/writeback.ts` catch exceptions and return a negative outcome (`{ ok: false }`, `{ inherit: false }`, or `{ kind: "absent" }`) rather than rejecting; `gatewayFor` also returns undefined for missing bindings, non-`gateway` backends, `SUBSTRATE_DISABLED=1`, or failed resolution.

## Connections

- Intra-module: `src/hitl/answers.ts` imports `normalizeQuestion` from `src/hitl/pipeline.ts`; `src/hitl/pipeline.ts` imports `src/hitl/prompts.ts` and `src/hitl/shape.ts`; `src/hitl/format.ts` imports `src/hitl/burn.ts`; `src/hitl/bus.ts` and `src/hitl/writeback.ts` import `src/hitl/shape.ts`.
- External: `src/hitl/pipeline.ts` depends on `../decisions/gate.ts`, `../decisions/questions.ts`, `../decisions/types.ts`, `../resilience/limits.ts`, `../teach/redact.ts`, `../think/graph.ts`, and `../shared.ts`; `src/hitl/bus.ts` depends on `node:crypto`, `../gateway/client.ts`, `../gateway/settings.ts`, `../gateway/types.ts`, `../substrate/brief.ts`, and `../shared.ts`; `src/hitl/writeback.ts` depends on `../gateway/substrate.ts`, `../decisions/provenance.ts`, and `../recall/provenance.ts`; `src/hitl/format.ts` depends on `../resilience/limits.ts`, `../shared.ts`, and `../uplift/xml.ts`.

## Review notes

- Check any change to normalisation in `src/hitl/pipeline.ts`, `src/hitl/shape.ts`, or `busShapeFingerprint` in `src/hitl/bus.ts` against matching, deduplication, and fingerprint equality, since `applyAnswers`, inheritance, and bus inheritance all key off normalised text.
- Check cap, id-offset, and settled/open partitioning changes in `normalizeClarifications` and `reopenRejected`, including renumbering and the two-option drop rule.
- Check that `formatHitlAddendum` and `clarificationsToXml` in `src/hitl/format.ts` still escape XML, clip text, separate `knowledge`-source answers, and preserve burn ordering only when a finite burn exists.
- Check fail-open wrappers in `src/hitl/bus.ts` and `src/hitl/writeback.ts` still swallow gateway errors without swallowing caller aborts in `runClarify`, and that provenance and high-impact filters are applied before any inheritance proposal or write-back emit.

<!-- openwiki:generated -->

## Used by

- `hooks/answers.ts`
- `services/ultrathink/engine/render.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/config.ts`
- `src/config/hitl.ts`
- `src/gateway/trace.ts`
- `src/host/duet-cli.ts`
- `src/host/grokbot-cli.ts`
- `src/host/grokbot-hitl.ts`
- `src/host/grokbot.ts`
- `src/review/cascade.ts`
- `src/substrate/dataplane-lifecycle.ts`
- `src/substrate/dataplane-records.ts`
- `src/track/plan.ts`
- `src/track/publication-manifest.ts`
- `src/track/types.ts`
- `src/uplift/commands.ts`

## Files

- `src/hitl/answers.ts`
- `src/hitl/burn.ts`
- `src/hitl/bus.ts`
- `src/hitl/format.ts`
- `src/hitl/pipeline.ts`
- `src/hitl/prompts.ts`
- `src/hitl/shape.ts`
- `src/hitl/types.ts`
- `src/hitl/writeback.ts`
