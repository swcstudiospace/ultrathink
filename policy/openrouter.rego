
# OpenRouter policy (O-R1). Input: the `sources` array of the shared input contract written by policy/collect.ts. Each
# entry is {"file", "refs"}: a non-test source or config file and the reference kinds found in it outside full-line
# comments. Each violation is {"rule", "file", "detail"}.
#
# The owner rule: OpenRouter is for Jev decisions (src/decisions/**, typesafe/jev through
# https://openrouter.ai/api/alpha/decisions), the credential plumbing that stores and verifies that one key,
# and — owner decision 2026-12-10 — the explicit opt-in review transport (Phase 168): src/review/openrouter.ts
# and its selection types in src/muse/types.ts. There is still no OpenRouter default anywhere.
# Everything else (the hosted planner included) runs on the Claude plan login, with Grok Build as the fallback.
#
# Reference kinds (regexes in policy/collect.ts):
#   host      openrouter.ai
#   env       OPENROUTER_API_KEY
#   provider  the quoted provider id "openrouter"
#   symbol    OpenRouterFetch, OpenRouterError, OpenRouterCompleter*, createOpenRouterCompleter, openRouterApiKey,
#             openRouterBaseUrl, ULTRATHINK_OPENROUTER*
#
# The allow-list below was derived by scanning the tree. Nothing under services/ appears in it: the hosted service
# has no OpenRouter path, so any services/ hit is a violation. Tests (*.test.ts), docs and *.md are never scanned.
#
#   file                         kinds             why it references OpenRouter
#
# F-16 note: src/ship/boot/pipeline.ts and src/ship/boot/variants.ts name the
# openrouter BOOT LEG only as unquoted bare words (identifiers/comments), which
# collect.ts deliberately does NOT count as references (only host, the key
# variable, the quoted provider id, or the symbols do). Verified by running
# policy/collect.ts --root . : the only boot-tree files with refs are the two
# allow-listed below, so no entries are missing for pipeline/variants.
#
#   scripts/render-env-docs.ts   symbol            env reference renderer: its head text names the Jev key variable ULTRATHINK_OPENROUTER_KEY
#   src/decisions/cli.ts         provider, symbol  `decisions check` no-key message, provider branch, ULTRATHINK_OPENROUTER_KEY
#   src/decisions/client.ts      host              URL guard: ULTRATHINK_DECISIONS_URL must be openrouter.ai or loopback
#   src/decisions/flow.ts        provider          Jev flow-eval: the openrouter rail's health breaker and unavailable message
#   src/decisions/gate.ts        provider, symbol  resolveOpenRouterKey, the rail/provider resolution, the Jev key variable
#   src/decisions/health.ts      host, provider    per-rail Jev breaker: rail id and the top-up hint at openrouter.ai
#   src/decisions/types.ts       host, provider    DEFAULT_DECISIONS_URL and the DecisionsProvider union
#   src/decisions/usage.ts       provider          Jev usage ledger: the rail recorded on each request
#   src/doctor/env-check.ts      env, symbol       doctor warns when the retired OPENROUTER_API_KEY export is still set
#   src/env-registry.ts          host, symbol      env registry: the Jev key variable and the openrouter.ai Decisions URL rule, for validation and the generated reference
#   src/host/grokbot.ts          host              DECISION_HOSTS: journal replay of Jev responses
#   src/mcp/cli.ts               provider, symbol  `auth set-key openrouter` branch for the Jev key
#   src/mcp/openrouter-key.ts    host              OPENROUTER_KEY_URL, verification of the stored Jev key
#   src/mcp/providers.ts         provider, symbol  key-provider registry: id "openrouter" and the Jev key variable
#   src/muse/types.ts            provider          Phase 168 review selection: ReviewProvider union and openrouter: prefix grammar
#   src/review/openrouter.ts     host, provider, symbol  Phase 168 opt-in OpenRouter review transport (owner decision 2026-12-10)
#   src/review/provider-registry.ts env, provider, symbol  Review provider registry: the existing OpenRouter legs endpoint, default model and key variables, single source for the hierarchy (W3, ULTRATHINK-163)
#   src/review/omp-openrouter.ts env, symbol      Three-bot hierarchy OpenRouter leg via omp CLI (owner decision 2026-12-10)
#   src/review/qwen.ts           env               Qwen completer: OpenRouter key passthrough for OpenAI-compatible routes (owner decision 2026-12-10)
#   src/route-defaults.ts        env, symbol       scrub list: the Jev key variables never reach model-CLI children
#   src/ship/review-hierarchy.ts env, provider      Three-bot chain: leg credential checks and OpenRouter model resolution (owner decision 2026-12-10)
#   src/ship/review-tiers.ts   provider          ULTRATHINK-54 tier ladder: names the openrouter leg as Tier 2 and its model env (OD-1 Option A, owner decision 2026-12-28)
#   src/stack/decisions.ts       env               stack probe: reports a retired OPENROUTER_API_KEY export; no request unless `live`
#   src/uplift/commands.ts       provider, symbol  status line for the Jev provider and its key source
#   .github/workflows/muse-review.yml env, symbol  Local caller passes OPENROUTER_API_KEY + ULTRATHINK_OPENROUTER_MODEL to the hierarchy driver (owner decision 2026-12-10)
package ultrathink.policy

import rego.v1

openrouter_allowed := {
	"scripts/render-env-docs.ts": "Env reference renderer: head text names the Jev key variable",
	"src/decisions/cli.ts": "Jev: decisions check no-key message and provider branch",
	"src/decisions/client.ts": "Jev: URL guard accepting only openrouter.ai or loopback",
	"src/decisions/gate.ts": "Jev: resolveOpenRouterKey and the Decisions call path",
	"src/decisions/health.ts": "Jev: breaker for the OpenRouter rail and its top-up hint",
	"src/decisions/types.ts": "Jev: DEFAULT_DECISIONS_URL and the Jev model id",
	"src/doctor/env-check.ts": "Doctor warning when the retired OPENROUTER_API_KEY export is still set",
	"src/env-registry.ts": "Env registry: describes the Jev key variable and the openrouter.ai Decisions URL rule; never reads a value",
	"src/host/grokbot.ts": "Jev: DECISION_HOSTS for journal replay of Jev responses",
	"src/mcp/cli.ts": "Jev key: auth set-key openrouter branch",
	"src/mcp/openrouter-key.ts": "Jev key: verification URL for the stored key",
	"src/mcp/providers.ts": "Jev key: provider registry entry and key variable",
	"src/muse/types.ts": "Phase 168 review selection: ReviewProvider union and the openrouter: prefix grammar (owner decision 2026-12-10)",
	"src/review/openrouter.ts": "Phase 168 opt-in OpenRouter review transport: chat-completions host, completer symbols, Jev key resolver reuse (owner decision 2026-12-10)",
	"src/review/provider-registry.ts": "Review provider registry (W3, ULTRATHINK-163): catalogues the existing Phase 168 / three-bot OpenRouter legs - endpoint, default model and key variables - as the single source for review-hierarchy; no new OpenRouter path (owner decision 2026-12-10)",
	"src/review/omp-openrouter.ts": "Three-bot hierarchy OpenRouter leg via omp CLI: OPENROUTER_API_KEY env and completer symbols (owner decision 2026-12-10)",
	"src/review/qwen.ts": "Qwen completer: OPENROUTER_API_KEY passthrough for OpenAI-compatible routes (owner decision 2026-12-10)",
	"src/route-defaults.ts": "Scrub list: the Jev key variables are dropped from model-CLI child envs",
	"src/ship/boot/config.ts": "Boot config schema: openrouter leg of the three-bot hierarchy named as a boot leg, no key handling (owner decision 2026-12-10)",
	"src/ship/boot/fixtures/boot-config.json": "Boot config fixture: names the openrouter boot leg for resolver tests (owner decision 2026-12-10)",
	"src/ship/review-hierarchy.ts": "Three-bot chain: openrouter leg credential check and model resolution (owner decision 2026-12-10)",
	"src/ship/review-tiers.ts": "ULTRATHINK-54 tier ladder: openrouter leg as Tier 2, its model resolved from env - no key handling (OD-1 Option A, owner decision 2026-12-28)",
	"src/stack/decisions.ts": "Jev: stack probe names the Jev key variables and the retired OPENROUTER_API_KEY export",
	"src/uplift/commands.ts": "Jev: status line for the provider and its key source",
	".github/workflows/muse-review.yml": "Three-bot hierarchy caller env: OPENROUTER_API_KEY secret and ULTRATHINK_OPENROUTER_MODEL variable for the omp OpenRouter leg (owner decision 2026-12-10)",
}

# F-29: these boot files are exempt only for the quoted provider id naming
# the openrouter leg; any env/host/symbol reference there is a violation, so
# a future key-handling edit cannot ride the standing exemption.
openrouter_provider_only := {
	"src/ship/boot/config.ts",
	"src/ship/boot/fixtures/boot-config.json",
}

# F-26: pipeline.ts/variants.ts carry no quoted provider ref in the tree, so
# they need (and get) no provider-only exemption; if they ever gain one the
# generic rule flags them for explicit listing (fail-closed).

violations contains {"rule": "O-R1", "file": source.file, "detail": sprintf("%s: boot files may reference OpenRouter only as the quoted provider id (provider), found (%s)", [source.file, concat(", ", source.refs)])} if {
	some source in input.sources
	source.file in openrouter_provider_only
	some ref in source.refs
	ref != "provider"
}

# F-24/F-26: provider-only boot files are exempt from the generic rule only
# when every reference is the quoted provider id (provider_only_ok); the
# provider-only rule above flags any other kind there.
provider_only_ok(source) if {
	source.file in openrouter_provider_only
	count(source.refs) > 0
	every ref in source.refs { ref == "provider" }
}

# O-R1: a file that references OpenRouter and is not on the allow-list.
violations contains {"rule": "O-R1", "file": source.file, "detail": sprintf("%s: OpenRouter is for Jev decisions only (%s)", [source.file, concat(", ", source.refs)])} if {
	some source in input.sources
	count(source.refs) > 0
	not openrouter_allowed[source.file]
	# F-26: exemption is conditioned on provider_only_ok, not set membership.
	not provider_only_ok(source)
}

# F-26, stale provider-only entry: a provider-only file must actually be
# present with only provider refs; zero/absent/mixed refs fail closed (the
# mixed case is also flagged by the provider-only rule above).
provider_only_files := {source.file | some source in input.sources; provider_only_ok(source)}

violations contains {"rule": "O-R1", "file": file, "detail": sprintf("%s is provider-only for OpenRouter but carries no sole provider reference: remove it from openrouter_provider_only or restore its provider ref", [file])} if {
	some file in openrouter_provider_only
	not file in provider_only_files
	# F-32: suppress when present with any refs (mixed refs already flagged
	# by the provider-only rule above); stale applies only absent/zero-ref.
	not file in referencing_files
}

# O-R1, stale entry: an allow-listed file that no longer references OpenRouter (or is gone) must leave the list, so
# the list never grants a standing exemption to a file that has no use for it. Iteration runs over the allow-list, not
# the input, so a tree without these files fails closed.
referencing_files := {source.file | some source in input.sources; count(source.refs) > 0}

violations contains {"rule": "O-R1", "file": file, "detail": sprintf("%s is on the OpenRouter allow-list but no longer references OpenRouter: remove it from openrouter_allowed", [file])} if {
	some file in object.keys(openrouter_allowed)
	not file in referencing_files
	# F-27: provider-only files are reported once by the provider-only stale
	# rule above; excluding them here avoids a second raw O-R1 for the same
	# absent/zero-ref file.
	not file in openrouter_provider_only
}
