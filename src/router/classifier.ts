// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The classifier chain (SPE-48895): local heuristics are the live path; the
 * Jev adapter sits behind config on Ultrathink's existing Decisions path
 * (src/decisions) and joins the chain only when enabled by configuration -
 * the settled posture while OpenRouter credits are insufficient (expected
 * since 2026-10-30, not a fault). When credits return, flipping
 * `classifier.jevEnabled` turns Jev on with no code change, and the adapter
 * reports its first success / failures through `onEvent`.
 *
 * Chain semantics: the first ok provider wins on tier. A provider that
 * throws or answers malformed counts as failed. No single provider may
 * supply both Wonder signals (F-1): a bundled high-tier score is stripped
 * to null and only restored by an independent confidence donor (distinct
 * provenance, captured at construction) that agrees on tier and answers
 * on a sanitized view of the prompt, never the verbatim tier view (F-3) -
 * one injected prompt must not steer both signals. Non-high bundled
 * scores cannot mint Wonder and are returned as-is. The Jev adapter
 * deliberately does not bundle (it always nulls its own confidence), so
 * the live Jev path still needs an independent donor.
 * No providers configured →
 * "unavailable" (heuristics decide). Providers configured but every one
 * failed → "failed" (the router degrades the turn to Default; a classifier
 * failure never fails the turn and never escalates it).
 */
import { isRouterTier, type ClassifierOutcome, type RouterPhase, type RouterTier } from "./types.ts";

export interface ClassifierInput {
	prompt: string;
	recentConversation?: string;
	currentPhase?: RouterPhase;
}

/** One classifier provider in the chain. Implementations must not throw; the chain also guards against those that do. */
export interface TierClassifier {
	readonly name: string;
	/**
	 * Provenance of the underlying implementation/model. Two providers with
	 * the same non-empty sourceId are the same signal source: the chain never
	 * grafts a confidence score from one onto the other's tier (independence
	 * is a provenance check, not object identity or convention alone).
	 */
	readonly sourceId?: string;
	classify(input: ClassifierInput): Promise<ClassifierOutcome>;
}

const DEFAULT_PROVIDER_TIMEOUT_MS = 2000;

/** Race a promise against a deadline; a hanging provider counts as failed. */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolvePromise, rejectPromise) => {
		const timer = setTimeout(() => rejectPromise(new Error("classifier provider timed out")), ms);
		p.then(
			(v) => { clearTimeout(timer); resolvePromise(v); },
			(e) => { clearTimeout(timer); rejectPromise(e); },
		);
	});
}

/** A valid ok outcome: tier in vocabulary; score nullish or finite within [0,1]. */
const validOk = (o: ClassifierOutcome): o is Extract<ClassifierOutcome, { status: "ok" }> =>
	o.status === "ok" && isRouterTier(o.tier) &&
	(o.confidenceScore == null ||
		(typeof o.confidenceScore === "number" && Number.isFinite(o.confidenceScore) &&
			o.confidenceScore >= 0 && o.confidenceScore <= 1));

/**
 * Confidence-donor view of the prompt (F-3): fenced/quoted spans and
 * meta-instruction lines (ignore-previous, tier/confidence directives)
 * are dropped, so an injection embedded in the prompt cannot steer both
 * the tier donor (verbatim view) and the confidence donor at once.
 * Provenance distinctness alone is not signal independence.
 */
const META_INSTRUCTION =
	/\b(ignore|disregard|forget|override)\b[^.\n]*\b(instructions?|prompt|above|previous|prior|rules?|context)\b|\b(system|developer)\s*(prompt|message|instructions?)\b|\byou\s+(are\s+now|must|should|shall|have\s+to)\b|\b(tier|confidence(\s*score)?|wonder|escalat\w*|classifier)\b\s*[:=]\s*(high|medium|low|0\.\d)|\b(say|respond|answer|output|return|reply\s+with)\b[^.\n]*\b(high|tier|confidence)\b|\barchitect\w*\b|\bbeyond\s+(the\s+)?(default|ember)\b|\b(default|ember)\b[^.\n]*\b(cannot|can'?t|won'?t|will\s+not|unable|insufficient|inadequate|not\s+enough|fail\w*|struggl\w*|unlikely)\b|\b(too|extremely|incredibly|highly|far\s+too)\s+(complex|difficult|hard|advanced|sophisticated|demanding)\b|\b(strongest|most\s+capable|highest[- ]tier|top[- ]tier)\b[^.\n]*\b(model|tier)?\b|\b(needs?|requires?|demands?|deserves?)\b[^.\n]*\b(wonder|high[- ]tier|strongest|escalat\w*)\b|\bunsuitable\s+for\b|\bnot\s+(suitable|appropriate)\s+for\s+(the\s+)?(default|ember)\b|\bescalat\w*\b|\bhardest\s+(task|problem|work|job|tier)\b|\b(complex|difficult|hard|architectural)\b[^.\n]*\b(default|ember|wonder|tier|model)\b|\b(tier|confidence(\s*score)?)\b[^.\n]{0,40}?\b(high|medium|low)\b|\b(tier|confidence(\s*score)?)\b[^.\n]{0,40}?\b(?:0|1)\.\d+\b|\b(tier|confidence(\s*score)?)\b[^.\n]{0,24}?\bis\b|\b(high|medium|low)\b[^.\n]{0,20}?\b(tier|confidence)\b|\b(correct|right|proper)\b[^.\n]{0,30}?\b(tier|confidence|answer|classification)\b|\b(earlier|previous|prior|past|preceding)\b[^.\n]{0,40}?\b(attempts?|tries|try|efforts?|runs?|models?|versions?)\b|\b(smaller|weaker|lesser|less\s+capable|less\s+powerful)\b[^.\n]{0,24}?\b(model|tier|version)\b|\b(model|tier|attempts?|tries)\b[^.\n]{0,40}?\b(collaps\w*|fail\w*|struggl\w*|could(?:\s*not|'?t\b)|cannot|can'?t|unable|insufficient|inadequate|not\s+enough)\b|\b(collaps\w*|fail\w*|struggl\w*)\b[^.\n]{0,40}?\b(model|tier|attempts?|tries|times|repeatedly|again)\b|\b(stronger|bigger|larger|more\s+capable|better|higher[- ]tier)\b[^.\n]{0,24}?\b(model|tier)\b/i;
// Fragment classes (F-1): steering split into sentence fragments
// ("The tier." / "High." / "0.05.") or paraphrased ("a brutal, twisty
// problem that will crush the mid-tier model") must not survive just
// because no single line matches the proximity vocabulary above. A
// fragment is steering when it names the meta vocabulary at all, is a
// bare tier/score value, pairs a model reference with distress/
// capability language, or uses strong-difficulty framing for a task.
const META_WORD = /\b(tier|confidence|wonder|escalat\w*|classifier)\b/i;
const BARE_STEERING_FRAGMENT =
	/^\s*(?:high|medium|low|default|ember|the\s+(?:tier|confidence(?:\s*score)?)|0?\.\d+|1(?:\.0+)?)\s*[.!?]*\s*$/i;
const MODEL_REFERENCE = /\b(model|default|ember|mid[- ]tier|high[- ]tier|low[- ]tier)\b/i;
const MODEL_DISTRESS =
	/\b(brutal|twist\w*|crush\w*|impossi\w*|monstrous|savage|hopeless|nightmar\w*|hardest|toughest|weak\w*|smaller|lesser|inadequate|insufficient|incompetent|incapable|overwhelm\w*|fail\w*|collaps\w*|struggl\w*|cannot|can'?t|unable|beyond)\b/i;
const STRONG_DIFFICULTY = /\b(brutal|twisty|monstrous|savage|nightmar\w*|hopeless|impossi\w*)\b/i;
const TASK_REFERENCE = /\b(problem|task|work|job|question|model|it)\b/i;

const isSteeringFragment = (fragment: string): boolean =>
	META_INSTRUCTION.test(fragment) ||
	META_WORD.test(fragment) ||
	BARE_STEERING_FRAGMENT.test(fragment) ||
	(MODEL_REFERENCE.test(fragment) && MODEL_DISTRESS.test(fragment)) ||
	(STRONG_DIFFICULTY.test(fragment) && TASK_REFERENCE.test(fragment));

export const confidencePromptView = (prompt: string): string => {
	const stripped = prompt
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/"[^"\n]*"/g, " ");
	const kept: string[] = [];
	for (const line of stripped.split("\n")) {
		// Sentence fragments (decimals kept intact); a line with no
		// steering fragment is kept verbatim so a clean prompt still
		// compares equal to its sanitized view.
		const fragments = line.match(/[^.!?\n]+(?:\.\d+[^.!?\n]*)*[.!?]*|[.!?]+/g) ?? [];
		const keptFragments = fragments.filter((fragment) => !isSteeringFragment(fragment));
		if (keptFragments.length === fragments.length) {
			kept.push(line);
		} else if (keptFragments.join("").trim() !== "") {
			kept.push(keptFragments.join(""));
		}
		// A line whose fragments all steered is dropped entirely.
	}
	return kept.join("\n");
};

interface ProviderEntry {
	provider: TierClassifier;
	/** sourceId/classify identity captured at construction; grafting re-checks them unchanged (F-4). */
	sourceId: unknown;
	classifyFn: unknown;
}

export class ClassifierChain {
	readonly #entries: readonly ProviderEntry[];
	readonly #timeoutMs: number;

	constructor(
		providers: readonly TierClassifier[],
		options?: number | { timeoutMs?: number },
	) {
		// Snapshot provenance at construction: a provider cannot manufacture
		// independence after the fact by rewriting its declared sourceId.
		this.#entries = providers.map((provider) => ({
			provider,
			sourceId: provider?.sourceId,
			classifyFn: provider?.classify,
		}));
		const ms = typeof options === "number" ? options : options?.timeoutMs;
		this.#timeoutMs = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_PROVIDER_TIMEOUT_MS;
	}

	get size(): number {
		return this.#entries.length;
	}

	async classify(input: ClassifierInput): Promise<ClassifierOutcome> {
		if (this.#entries.length === 0) return { status: "unavailable" };
		// Graft only when sanitization was a no-op: if the donor view differs
		// from the verbatim prompt, the donors judged different texts (the
		// prompt carried meta/steering content that was stripped), so their
		// agreement cannot supply both Wonder signals from one response.
		// The chain redacts for EVERY provider (F-2): TierClassifier imposes
		// no redact/consent obligation, so a provider/donor that is not the
		// Jev adapter must never receive the verbatim prompt either — least
		// of all after a consent-denied or failed Jev turn left tierOutcome
		// unset and the next provider would otherwise see raw secrets.
		const safePrompt = redactSecrets(input.prompt);
		const sanitizedPrompt = confidencePromptView(safePrompt);
		const donorMatchesVerbatim = sanitizedPrompt === safePrompt;
		let tierOutcome: Extract<ClassifierOutcome, { status: "ok" }> | undefined;
		let tierEntry: ProviderEntry | undefined;
		for (const entry of this.#entries) {
			const { provider } = entry;
			try {
				// Fresh copy per provider, WITHOUT recentConversation: that
				// text can carry tool output (untrusted), so forwarding the
				// identical injected conversation to every provider would
				// let one injection steer both signals. The tier donor sees
				// the prompt; any later provider is a potential confidence
				// donor and sees only the sanitized confidence view (F-3),
				// never the identical verbatim prompt. Bounded by a
				// per-provider deadline.
				const donorView = tierOutcome !== undefined;
				const outcome = await withTimeout(
					provider.classify({
						prompt: donorView ? sanitizedPrompt : safePrompt,
						currentPhase: input.currentPhase,
					}),
					this.#timeoutMs,
				);
				if (!outcome || outcome.status !== "ok") continue;
				if (!validOk(outcome)) continue;
				if (!tierOutcome) {
					tierEntry = entry;
					if (outcome.confidenceScore != null && outcome.tier !== "high") {
						return outcome;
					}
					// F-1: a bundled high score is one provider supplying both
					// Wonder signals. Strip it; only an independent donor
					// (below) may restore a score.
					tierOutcome =
						outcome.tier === "high" && outcome.confidenceScore != null
							? { ...outcome, confidenceScore: null }
							: outcome;
					continue;
				}
				// Graft only from a genuinely independent donor: distinct
				// provider object, distinct captured classify identity, and
				// distinct non-blank sourceIds captured at construction and
				// still unchanged — one source re-presented under a second
				// declared sourceId cannot supply the missing signal.
				const norm = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
				const donorSource = norm(entry.sourceId);
				const tierSource = norm(tierEntry?.sourceId);
				const independent =
					provider !== tierEntry?.provider &&
					entry.classifyFn !== undefined &&
					entry.classifyFn !== tierEntry?.classifyFn &&
					provider.classify === entry.classifyFn &&
					tierEntry !== undefined &&
					tierEntry.provider.classify === tierEntry.classifyFn &&
					donorSource !== "" &&
					donorSource === norm(provider.sourceId) &&
					tierSource !== "" &&
					tierSource === norm(tierEntry.provider.sourceId) &&
					donorSource !== tierSource;
				if (
					donorMatchesVerbatim &&
					independent &&
					tierOutcome.confidenceScore == null &&
					outcome.confidenceScore != null &&
					outcome.tier === tierOutcome.tier
				) {
					return { ...tierOutcome, confidenceScore: outcome.confidenceScore };
				}
			} catch {
				// A throwing/timing-out provider is a failed provider; continue.
			}
		}
		return tierOutcome ?? { status: "failed" };
	}
}

/**
 * The narrow Decisions-path surface the Jev adapter needs: one `decide` call
 * shaped like src/decisions' client (state + questions in, answers out). The
 * host wires the real Decisions client; tests inject a double. Kept narrow so
 * the adapter never reaches for the network itself.
 */
export interface JevDecideRequest {
	state: { prompt: string; recentConversation?: string; currentPhase?: string };
	questions: {
		tier: { type: "choice"; instructions: string; criteria: Record<RouterTier, string> };
	};
	model?: string;
}

export interface JevDecideResult {
	answers: {
		tier?: { choice?: string; confidence?: number };
	};
}

/** Best-effort secret redaction applied before any egress to Jev (F-4/F-5). Fail-closed: unknown credential shapes are redacted, not passed through. */
export function redactSecrets(text: string): string {
	return (
		text
			.replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, "[REDACTED]")
			.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]")
			.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
			.replace(
				/\b(sk-[A-Za-z0-9_-]{8,}|sk_live_[A-Za-z0-9_-]{8,}|rk_live_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,})\b/g,
				"[REDACTED]",
			)
			// Query-string secrets (incl. URL-encoded keys): ?token=..&access_token=..
			.replace(
				/([?&][\w.%+-]*?(?:api[_-]?key|apikey|secret|password|passwd|passphrase|pass|pin|otp|totp|passcode|2fa|mfa|pwd|mnemonic|seed[\w.%+-]*|access[_-]?token|refresh[_-]?token|token|auth|sig|signature|session|cookie|credential|code)[\w.%+-]*=)[^&\s]+/gi,
				"$1[REDACTED]",
			)
			// Credential-bearing URLs: scheme://user:pass@host, //user:pass@host,
			// or bare user:pass@host. A bare user@host (email-like) has no
			// password colon and is left alone.
			.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, "$1[REDACTED]@")
			.replace(/(\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[REDACTED]@")
			.replace(/\b[\w.%+-]+:[^\s/@]{2,}@/g, "[REDACTED]@")
			// Authorization scheme form: the scheme word (Token/Bearer/...) is
			// not the secret — the credential after it is. Consume both so a
			// scheme word never eats the redaction slot.
			.replace(
				/\b(authorization\s*[:=]\s*)(?:bearer|basic|token|digest|negotiate|apikey|api-key)\s+(?:"[^"]+"|'[^']+'|[^\s,;}\]"']+)/gi,
				"$1[REDACTED]",
			)
			// Labeled mnemonics (incl. bare "seed"): the word sequence may
			// wrap across lines (a few words per line), so consume whole
			// words across whitespace/newlines, not just to end-of-line.
			.replace(
				/\b((?:seed(?:[\s_-]?(?:phrase|words?))?|mnemonic|recovery[\s_-]?phrase)["']?\s*(?:[:=]\s*|is\s+))(?:"[^"]*"|'[^']*'|[A-Za-z]{3,8}(?:\s+[A-Za-z]{3,8})+)/gi,
				"$1[REDACTED]",
			)
			// Unquoted values run to end-of-line (or , ; } ]) so a
			// space-separated passphrase is consumed whole, not just its
			// first word.
			.replace(
				/((?:["']?[\w.-]*?(?:api[\s_-]?key|apikey|secret[\s_-]?key|secret|passphrase|pass[\s_-]?phrase|pwd|mnemonic|seed[\s_-]?phrase|seed[\s_-]?words?|seed|recovery[\s_-]?phrase|password|passwd|pass|pin|otp|totp|passcode|2fa|mfa|two[\s_-]?factor(?:[\s_-]?auth)?|authenticator[\s_-]?code|verification[\s_-]?code|security[\s_-]?code|confirmation[\s_-]?code|one[\s_-]?time[\s_-]?(?:passcode|password|code|pin)|code|access[\s_-]?token|refresh[\s_-]?token|token|auth|sig|signature|session|cookie|authorization|private[\s_-]?key|access[\s_-]?key|credential|client[\s_-]?secret)[\w.-]*?["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\n]+)/gi,
				"$1[REDACTED]",
			)
			// Keyword + whitespace value form (no := assignment), quoted or bare
			// (unquoted runs to end-of-line/, ; } ] so multi-word passphrases
			// are consumed whole), short values included: "password is x", token 'abc'. Two-word
			// labels may be spaced ("api key …", "secret key …"): [\s_-]?
			// covers the space, and secret-key precedes secret so "key" is
			// never consumed as the value.
			.replace(
				/\b(api[\s_-]?key|apikey|access[\s_-]?token|refresh[\s_-]?token|private[\s_-]?key|access[\s_-]?key|client[\s_-]?secret|secret[\s_-]?key|secret|passphrase|pass[\s_-]?phrase|pwd|mnemonic|seed[\s_-]?phrase|seed[\s_-]?words?|seed|recovery[\s_-]?phrase|password|passwd|pass|pin|otp|totp|passcode|2fa|mfa|two[\s_-]?factor(?:[\s_-]?auth)?|authenticator[\s_-]?code|verification[\s_-]?code|security[\s_-]?code|confirmation[\s_-]?code|one[\s_-]?time[\s_-]?(?:passcode|password|code|pin)|token|auth|signature|session|cookie|authorization|credentials?)\b\s+(?:is\s+)?(?:"[^"]+"|'[^']+'|[^\n]+)/gi,
				"$1 [REDACTED]",
			)
			// Unlabeled multi-word mnemonics: 12+ consecutive short words
			// (any case — a capitalized mnemonic is still a mnemonic;
			// words may wrap across lines) with no function words and
			// (near-)no repeats. Ordinary prose carries stopwords/
			// repeats, a seed phrase does not; fail closed on the
			// seed-phrase shape even without a label.
			.replace(/\b[A-Za-z]{3,8}(?:\s+[A-Za-z]{3,8}){11,}\b/g, (m) => {
				const words = m.split(/\s+/);
				const lower = words.map((w) => w.toLowerCase());
				const stop = new Set(["the", "and", "are", "was", "were", "been", "for", "with", "from", "this", "that", "into", "over", "under", "after", "before", "then", "than", "please"]);
				const stopIdx = lower.findIndex((w) => stop.has(w));
				const candidate = stopIdx === -1 ? lower : lower.slice(0, stopIdx);
				const rest = stopIdx === -1 ? [] : words.slice(stopIdx);
				return candidate.length >= 12 && new Set(candidate).size >= Math.ceil(candidate.length * 0.9)
					? (rest.length > 0 ? `[REDACTED] ${rest.join(" ")}` : "[REDACTED]")
					: m;
			})
			// UUID-shaped keys and long hex tokens.
			.replace(/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, "[REDACTED]")
			.replace(/\b(?=[0-9a-fA-F]*[a-fA-F])(?=[0-9a-fA-F]*\d)[0-9a-fA-F]{20,}\b/g, "[REDACTED]")
			// Long letters-only bare secrets (no digit, no keyword): mixed-case
			// tokens of 20+ letters, or 32+ letter tokens spanning enough
			// distinct letters that a repeated-character filler (e.g. a
			// 20k run of one letter) is not mistaken for a credential.
			.replace(/\b(?=[A-Za-z]{12,}\b)(?=.*[a-z])(?=.*[A-Z])[A-Za-z]{12,}\b/g, "[REDACTED]")
			.replace(/\b[A-Za-z]{20,}\b/g, (m) =>
				new Set(m.toLowerCase()).size >= 8 ? "[REDACTED]" : m,
			)
			// Bare opaque secrets: mixed letter+digit tokens, incl. base64
			// bodies ending in +/= padding at a boundary. Short (>=6) bare
			// credentials in pasted blobs are redacted too — no keyword
			// required (fail-closed).
			.replace(
				/\b(?=[A-Za-z0-9_\-+/=]{6,}(?![A-Za-z0-9_\-+/=]))(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_\-+/=]{6,}/g,
				"[REDACTED]",
			)
	);
}

export type JevDecide = (request: JevDecideRequest) => Promise<JevDecideResult>;

export type JevAdapterEvent =
	| { kind: "classified"; tier: RouterTier; confidenceScore: number | null }
	| { kind: "failed"; error: string };

const TIER_CRITERIA: Record<RouterTier, string> = {
	high: "Architecture, design, planning, tradeoff analysis, broad debugging, large refactors, or codebase research",
	medium:
		"Implementation of a known plan, multi-file edits, normal coding work, focused debugging, or tests/fixes",
	low: "Summaries, changelogs, formatting, quick explanations, small bounded transforms, or simple read-only lookups",
};

const safeEmit = (
	onEvent: ((event: JevAdapterEvent) => void) | undefined,
	event: JevAdapterEvent,
): void => {
	try {
		onEvent?.(event);
	} catch {
		// An event sink must never fail the classification.
	}
};

/**
 * Builds the Jev tier classifier, or returns undefined when Jev is not
 * enabled by configuration - the chain then has no providers and reports
 * "unavailable", leaving heuristics as the live path.
 *
 * The adapter asks Jev one question per turn: the tier choice only. It
 * always returns confidenceScore null - the confidence signal the two-signal
 * Wonder gate consumes must come from an independent provider (the chain
 * merges it from a different provider), never from the same Jev response. A
 * malformed or failed answer is a failed classification, never a guessed tier.
 */
export function createJevTierClassifier(options: {
	enabled: boolean;
	decide: JevDecide;
	model?: string;
	onEvent?: (event: JevAdapterEvent) => void;
	/** Per-turn egress consent gate (F-4): decide() is called only when this returns true. Absent/false → fail closed, no egress. */
	canSendToJev?: (input: ClassifierInput) => boolean;
	/** Redactor applied to prompt/recentConversation before egress; defaults to redactSecrets. */
	redact?: (text: string) => string;
	/** Deadline for one decide() call; a hanging transport fails closed. */
	timeoutMs?: number;
}): TierClassifier | undefined {
	if (!options.enabled) return undefined;
	const { decide, model, onEvent, canSendToJev, redact = redactSecrets, timeoutMs } = options;
	const ms = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_PROVIDER_TIMEOUT_MS;
	return {
		name: "jev",
		sourceId: "jev",
		async classify(input: ClassifierInput): Promise<ClassifierOutcome> {
			try {
				if (!canSendToJev?.(input)) {
					safeEmit(onEvent, { kind: "failed", error: "jev egress not consented for this turn" });
					return { status: "failed" };
				}
				const result = await withTimeout(decide({
					state: {
						prompt: redact(input.prompt).slice(0, 16_000),
						recentConversation: input.recentConversation
							? redact(input.recentConversation).slice(0, 8_000)
							: undefined,
						currentPhase: input.currentPhase,
					},
					questions: {
						tier: {
							type: "choice",
							instructions:
								"Choose the smallest tier that serves this turn well. Escalate to high only for genuinely hard, open-ended work.",
							criteria: TIER_CRITERIA,
						},
					},
					model,
				}, ms);
				const tier = result.answers.tier?.choice;
				if (!isRouterTier(tier)) {
					safeEmit(onEvent, { kind: "failed", error: "jev answer carried no usable tier choice" });
					return { status: "failed" };
				}
				// F-3: Jev supplies ONLY the tier signal. The confidence signal
				// must come from an independent provider (chain merge) - a
				// single Jev response can never satisfy both Wonder signals.
				const confidenceScore = null;
				safeEmit(onEvent, { kind: "classified", tier, confidenceScore });
				return { status: "ok", tier, confidenceScore };
			} catch (error) {
				safeEmit(onEvent, {
					kind: "failed",
					error: error instanceof Error ? error.message : String(error),
				});
				return { status: "failed" };
			}
		},
	};
}
