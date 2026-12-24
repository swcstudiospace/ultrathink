<!-- openwiki:v1 {"module":"src/hitl","sourcesHash":"2b1aa78986a29b64b0aa00cd3731c9868ed6558a7f93f58c0b663b158be32956","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/hitl/answers.ts","src/hitl/burn.ts","src/hitl/bus.ts","src/hitl/format.ts","src/hitl/pipeline.ts","src/hitl/prompts.ts","src/hitl/shape.ts","src/hitl/types.ts","src/hitl/writeback.ts"]} -->
# src/hitl

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the human-in-the-loop clarification flow: generating questions, recording answers, ordering the queue, proposing answer reuse, and exchanging items with external gateways.

## Interface

`src/hitl/types.ts` exports `Clarification`, `ClarificationOption`, `HitlConfig`, `DEFAULT_HITL_CONFIG`, `MAX_QUESTIONS` (4), `MAX_HEADER_CHARS` (12), and `MAX_SETTLED` (4).

`src/hitl/pipeline.ts` exports `normalizeQuestion`, `normalizeClarifications`, `runClarify`, and `RunClarifyOptions`. `runClarify` takes an injected `Completer` plus uplift, graph, conversation, prior answers, knowledge digest, and decision gates.

`src/hitl/prompts.ts` exports `CLARIFY_SYSTEM_PROMPT`, `clarifySystemPrompt`, and `ClarifySystemPromptOptions`.

`src/hitl/answers.ts` exports `AskUserQuestionInput`, `AskUserQuestionResponse`, and `applyAnswers`, which folds a tool call and response into a `Clarification[]`.

`src/hitl/shape.ts` exports `HIGH_IMPACT_CLASSES`, `isHighImpactClass`, `shapeFingerprint`, `proposeInheritance`, `resolveInheritance`, and the `HitlShapeInput`, `AnsweredPrior`, `InheritanceProposal`, and `InheritanceResolution` types.

`src/hitl/burn.ts` exports `Burnable`, `localBurn`, `fabricOrLocalBurn`, `orderByBurn`, and `burnLabel`. `src/hitl/format.ts` exports `clarificationsToXml`, `injectClarificationsXml`, `formatHitlAddendum`, `formatHitlEcho`, and `HitlAddendumOptions`.

`src/hitl/bus.ts` exports `busShapeFingerprint`, `normaliseBusShapeText`, `orderBusQueue`, the gateway-level `gatewayBusAsk`/`gatewayBusAnswer`/`gatewayBusQueue`/`gatewayBusInheritanceProposal`, and the binding-level `askOnBus`/`answerOnBus`/`fetchBusQueue`/`proposeBusInheritance`, plus `HTIL_ANSWER_ACTION` and queue types. `src/hitl/writeback.ts` exports `WRITEBACK_KIND`, `recordAnswerWriteBack`, `AnswerWriteBackInput`, and `AnswerWriteBackOutcome`.

## Contracts

`applyAnswers` returns a new list with copied options and only records non-empty trimmed answers. Matching is by exact `id` first, then by exact text after `normalizeQuestion`; it does not use substring matching. An existing non-`knowledge` answer is left unchanged; a `knowledge` answer can be replaced, which also deletes `evidence` and sets `source: "user"`. Appended items get `q{n}` above the highest existing `q`/`k` numeric id. Repeated free-form replies reuse one `"Free-form response"` item.

`normalizeClarifications` requires question text, caps headers, questions, labels, and options, keeps 2–4 de-duplicated options for open items, and defaults to the first option when `default` does not match a label. Knowledge-settled items require a non-blocking item, a non-empty answer of at most 500 characters, and a source in `knowledgeDocs`; rejected claims become open questions. `runClarify` returns `{items: [], failed}` on completer or parse failure, salvages complete leading objects from a truncated reply with `failed` set, and rethrows abort errors.

`shapeFingerprint` in `src/hitl/shape.ts` uses normalized question, ordered option labels, context class (`impactClass` or `contextClass`, default `"other"`), and blocking bit; it excludes id, node, and answer. Classes `data`, `ship`, `spend`, `identity` never inherit. `proposeInheritance` returns the last matching prior and filters priors whose `provenance` is present but not accepted by `isDecisionProvenance`.

`localBurn` returns `weight` for non-finite inputs or `slaMs <​= 0`. `orderByBurn` and `orderBusQueue` do not mutate their inputs. Bus and writeback functions return `{ok: false}`, `{inherit: false}`, or `{kind: "absent"}` on gateway, parse, or emit failure; the binding-level bus functions also catch outer errors.

## Connections

`src/hitl/pipeline.ts` depends on `src/decisions/gate.ts`, `src/decisions/questions.ts`, `src/decisions/types.ts`, `src/resilience/limits.ts`, `src/teach/redact.ts`, `src/think/graph.ts`, `src/shared.ts`, and sibling `prompts.ts`, `shape.ts`, and `types.ts`. `src/hitl/answers.ts` depends on `normalizeQuestion` from `pipeline.ts`.

`src/hitl/bus.ts` depends on `node:crypto`, `src/gateway/client.ts`, `src/gateway/settings.ts`, `src/gateway/types.ts`, `src/shared.ts`, `src/substrate/brief.ts`, and `isHighImpactClass` from `shape.ts`. `src/hitl/writeback.ts` depends on `src/gateway/substrate.ts`, `src/decisions/provenance.ts`, `src/recall/provenance.ts`, and `shape.ts`. `src/hitl/format.ts` depends on `src/resilience/limits.ts`, `src/shared.ts`, `src/uplift/xml.ts`, and `burn.ts`.

## Review notes

Check changes to normalization in `pipeline.ts`, `shape.ts`, and `bus.ts` separately: they are similar but not identical, and the bus fingerprint uses SHA-256 over canonical JSON while the local shape fingerprint uses FNV-1a. Verify caps and id allocation (`q` for open, `k` for settled) after any change to `normalizeClarifications` or `reopenRejected`. Preserve the abort-rethrow path and the truncated-reply salvage path in `runClarify`. For `bus.ts` and `writeback.ts`, confirm failures still return typed negative results rather than throwing, provenance filtering still applies, and high-impact classes still skip inheritance lookup. For `format.ts`, check XML escaping, burn ordering when any finite burn is present, and clipping limits.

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
- `src/host/grokbot-cli.ts`
- `src/host/grokbot-hitl.ts`
- `src/host/grokbot.ts`
- `src/review/cascade.ts`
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
