// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The router core (SPE-48886): one turn in, one decision record out.
 *
 * Decision order (each step is a settled rule or an absorbed upstream rule):
 *  1. Subagent/background spawns enter at Budget; Wonder is unreachable for
 *     them, whatever the signals say.
 *  2. `reason: "direct"` requests (e.g. compaction summaries) pin to the
 *     previous tier or Default; no classifier runs.
 *  3. Tool-result continuations are sticky: the previous decision is re-used
 *     verbatim, classifier and heuristics skipped (upstream §1.6 mechanism;
 *     the G-1 binding shape re-affirms it at continuations). The one
 *     exception is upstream's: budget-exceeded still downgrades a sticky
 *     high to medium. A changed pin breaks stickiness.
 *  4. A pin stands; a high pin is not exempt from the Wonder gate - it lands
 *     on Wonder only with the two signals, carrying the escalation record.
 *  5. A matched custom rule stands, subject to the same gate at high.
 *  6. Total classifier failure degrades to Default - never a failed turn,
 *     never an escalation.
 *  7. Otherwise heuristics and the classifier outcome combine under the
 *     two-signal Wonder rule, IN CODE: a new Wonder escalation requires the
 *     classifier tier to be high AND an adverse Ultrathink confidence score
 *     (Default unlikely to complete the turn well). No confidence score →
 *     no Wonder. Any disagreement → Default. Escalation is per-turn: this
 *     function holds no session state, so a Wonder decision can never leak
 *     into the next turn except through an explicit sticky continuation.
 *  8. Budget-exceeded downgrades high to medium, re-checked after the
 *     classifier (upstream budget rule) - it beats even an agreed
 *     escalation, and a downgraded escalation creates no escalation record.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { ClassifierChain } from "./classifier.ts";
import { decideHeuristics, phaseForTier } from "./heuristics.ts";
import { DEFAULT_ROUTER_CONFIG } from "./config.ts";
import {
	isRouterTier,
	type ClassifierOutcome,
	type DecidingClassifier,
	type EscalationRecord,
	type RouteTurnInput,
	type RouterConfig,
	type RouterTier,
	type RoutingDecision,
	type RoutingSignals,
} from "./types.ts";

let decisionCounter = 0;
const unguessableId = (): string => {
	const rand =
		typeof globalThis.crypto?.randomUUID === "function"
			? globalThis.crypto.randomUUID()
			: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
	return `route-${++decisionCounter}-${rand}`;
};

export interface RouteMeta {
	/** Decision id; defaults to a process-local sequence. The corpus runner passes case ids so traces read C07/C08. */
	id?: string;
	now?: number;
}

const sanitizeScore = (score: number | null | undefined): number | null =>
	typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 1 ? score : null;

/**
 * Ledger of Wonder traces this module actually issued in this process.
 * One fingerprint per decision id, bounded (F-5): TTL-expired traces are
 * pruned and, past MAX_ISSUED_WONDER_TRACES, the oldest traces are
 * FIFO-evicted, so a long-lived host grows O(MAX), not O(Wonder turns).
 * Eviction trades away traceability of very old escalations — those are
 * past the inheritance TTL/hop bounds in any case. The fingerprint binds the actual
 * model/label/phase (and every other guardrail-relevant field), so a
 * recorded copy mutated in any of them no longer matches. Inheritance
 * checks the supplied decision as-is against this ledger — no
 * normalization, and no self-consistency fallback: a fabricated
 * strictCreator/first-hop heir from restored records carries no
 * secret/MAC/session binding and must not be trusted.
 */
// JSON encoding (F-4): field boundaries cannot shift when an attacker-
// controllable field contains a separator character.
const traceFingerprint = (d: RoutingDecision): string =>
	JSON.stringify([
		d.id,
		d.tier,
		d.model,
		d.modelLabel,
		d.phase,
		d.decidingClassifier,
		d.reasoning ?? "",
		String(d.isBudgetForced ?? ""),
		String(d.isRuleMatched ?? ""),
		d.escalationId ?? "",
		d.inheritedFromId ?? "",
		String(d.stickinessOverride),
		String(d.timestamp),
		d.escalation?.id ?? "",
		d.escalation?.decisionId ?? "",
		d.escalation?.classifierTier ?? "",
		String(d.escalation?.confidenceScore ?? ""),
		String(d.escalation?.at ?? ""),
		d.signals?.classifierTier ?? "",
		d.signals?.classifierStatus ?? "",
		String(d.signals?.confidenceScore ?? ""),
		d.signals?.heuristicTier ?? "",
		d.signals?.heuristicRule ?? "",
	]);

/** Bound on retained issued traces; oldest are FIFO-evicted past this (F-5). */
export const MAX_ISSUED_WONDER_TRACES = 1024;
/** Maximum sticky/direct hops one escalation may be inherited through (F-4). */
export const MAX_WONDER_INHERITANCE_HOPS = 32;
export const MAX_WONDER_HOPS = MAX_WONDER_INHERITANCE_HOPS;
/** Maximum age of an escalation for inheritance, by decision timestamps (F-4). */
export const WONDER_INHERITANCE_TTL_MS = 30 * 60 * 1000;

interface IssuedWonderTrace {
	fingerprint: string;
	depth: number;
	escalationAt: number;
}
const issuedWonderTraces = new Map<string, IssuedWonderTrace>();
// Separate audit ledger for the accounting guardrail (F-4): FIFO-bounded
// by the same MAX_ISSUED_WONDER_TRACES cap as issuedWonderTraces (see
// evictIssuedWonderTraces), so a long-lived host retains O(MAX) entries,
// not one per Wonder turn for the process lifetime. Past eviction a
// genuine trace is recovered from its recorded MAC (verifyWonderTraceMac
// / restoreIssuedWonderTraces), never from an unbounded side ledger.
const auditedWonderTraces = new Map<string, string>();

// F-1/F-3/F-4: with no host key, stamp/verify under a process-local random
// key: issuance and restore agree within this process (FIFO-eviction
// recovery works), while a persisted record from another process cannot be
// forged or restored without a host secret that survives restarts. The
// formerly shipped public default literal is refused outright: trusting it
// would let anyone reading the source mint a valid MAC for a forged trace.
const PUBLIC_TRACE_KEY = "ultrathink-router-wonder-trace-default-key-v1";
let processTraceMacKey: string | undefined;
const traceMacKey = (config: RouterConfig): string => {
	const configured = config.wonderTraceKey;
	if (typeof configured === "string" && configured.trim() !== "" && configured !== PUBLIC_TRACE_KEY)
		return configured;
	processTraceMacKey ??= randomBytes(32).toString("hex");
	return processTraceMacKey;
};
const computeTraceMac = (
	d: RoutingDecision,
	depth: number,
	escalationAt: number,
	config: RouterConfig,
): string =>
	createHmac("sha256", traceMacKey(config))
		.update(JSON.stringify([traceFingerprint(d), depth, escalationAt]))
		.digest("hex");
/**
 * Verify a recorded decision's stamped MAC from the record alone (F-3):
 * depth/escalationAt are caller-resolved from the recorded chain (creator:
 * 0/its own `at`; heir: hops to its creator/creator's `at`), so the
 * accounting guardrail can trace persisted decisions without consulting
 * any module-global ledger.
 */
export function verifyWonderTraceMac(
	d: RoutingDecision,
	depth: number,
	escalationAt: number,
	config: RouterConfig = DEFAULT_ROUTER_CONFIG,
): boolean {
	try {
		return (
			typeof d.wonderTraceMac === "string" &&
			d.wonderTraceMac !== "" &&
			d.wonderTraceMac === computeTraceMac(d, depth, escalationAt, config)
		);
	} catch {
		return false;
	}
}
/** F-4: MAC over every decision (all tiers) binding its downgrade. */
const computeDecisionTraceMac = (d: RoutingDecision, config: RouterConfig): string =>
	createHmac("sha256", traceMacKey(config))
		.update(`decision:${traceFingerprint(d)}`)
		.digest("hex");
export function verifyDecisionTraceMac(
	d: RoutingDecision,
	config: RouterConfig = DEFAULT_ROUTER_CONFIG,
): boolean {
	try {
		return (
			typeof d.decisionTraceMac === "string" &&
			d.decisionTraceMac !== "" &&
			d.decisionTraceMac === computeDecisionTraceMac(d, config)
		);
	} catch {
		return false;
	}
}
const evictIssuedWonderTraces = (): void => {
	while (issuedWonderTraces.size > MAX_ISSUED_WONDER_TRACES) {
		const oldest = issuedWonderTraces.keys().next().value;
		if (oldest === undefined) break;
		issuedWonderTraces.delete(oldest);
	}
	// F-4: the audit ledger is bounded by the same cap; evicting it too
	// keeps total retained traces O(MAX) even after accounting instances
	// that referenced the traces are discarded.
	while (auditedWonderTraces.size > MAX_ISSUED_WONDER_TRACES) {
		const oldest = auditedWonderTraces.keys().next().value;
		if (oldest === undefined) break;
		auditedWonderTraces.delete(oldest);
	}
};

const registerIssuedWonderTrace = (
	d: RoutingDecision,
	config: RouterConfig = DEFAULT_ROUTER_CONFIG,
): void => {
	delete d.wonderTraceMac;
	if (d.tier !== "high" || (!d.escalation && !d.escalationId)) return;
	if (
		!d.escalation &&
		((d.decidingClassifier !== "sticky" && d.decidingClassifier !== "direct-rule") ||
			!d.inheritedFromId ||
			d.escalationId === `esc-${d.id}`)
	) {
		return;
	}
	// F-6: stamp only a strict creator whose signals corroborate the
	// record; a grafted/hand-built escalation that disagrees never earns a MAC.
	if (d.escalation) {
		const esc = d.escalation;
		const score = sanitizeScore(esc.confidenceScore);
		if (
			!(
				d.model === config.tiers.high.model &&
				d.modelLabel === config.tiers.high.label &&
				esc.id === d.escalationId &&
				esc.id === `esc-${d.id}` &&
				esc.classifierTier === "high" &&
				esc.decisionId === d.id &&
				typeof esc.at === "number" &&
				Number.isFinite(esc.at) &&
				score !== null &&
				score <= config.adverseConfidenceAt &&
				d.signals?.classifierStatus === "ok" &&
				d.signals.classifierTier === "high" &&
				d.signals.confidenceScore === esc.confidenceScore
			)
		)
			return;
	}
	let depth: number;
	let escalationAt: number;
	if (d.escalation) {
		depth = 0;
		escalationAt =
			typeof d.escalation.at === "number" && Number.isFinite(d.escalation.at)
				? d.escalation.at
				: d.timestamp;
	} else {
		const prev = issuedWonderTraces.get(d.inheritedFromId ?? "");
		if (!prev) return;
		depth = prev.depth + 1;
		escalationAt = prev.escalationAt;
	}
	// F-4: no unbounded perpetuation. Heirs past the hop cap or the TTL
	// are not registered, so the next hop fails hasValidWonderTrace and
	// downgrades instead of landing on Wonder.
	if (depth > MAX_WONDER_INHERITANCE_HOPS) return;
	if (
		typeof d.timestamp === "number" &&
		Number.isFinite(d.timestamp) &&
		Number.isFinite(escalationAt) &&
		d.timestamp - escalationAt > WONDER_INHERITANCE_TTL_MS
	)
		return;
	const fingerprint = traceFingerprint(d);
	d.wonderTraceMac = computeTraceMac(d, depth, escalationAt, config);
	issuedWonderTraces.delete(d.id);
	issuedWonderTraces.set(d.id, { fingerprint, depth, escalationAt });
	// F-6: delete-before-set on the audited ledger too, so re-registering
	// the same id refreshes its FIFO position instead of keeping a stale
	// entry that eviction accounting cannot churn symmetrically.
	auditedWonderTraces.delete(d.id);
	auditedWonderTraces.set(d.id, fingerprint);
	// F-8: the ledger is actually bounded: past MAX_ISSUED_WONDER_TRACES
	// the oldest traces are FIFO-evicted, so a long-lived host grows
	// O(MAX), not O(Wonder turns). An evicted trace can be recovered by
	// re-registering its persisted record via restoreIssuedWonderTraces
	// (its MAC still verifies); hop/TTL bounds gate new inheritance.
	evictIssuedWonderTraces();
};

/** True iff this module minted this exact Wonder trace in this process, even if FIFO-evicted from the bounded inheritance ledger (guardrail audit). */
export function hasAuditedWonderTrace(d: RoutingDecision): boolean {
	try {
		return auditedWonderTraces.get(d.id) === traceFingerprint(d);
	} catch {
		return false;
	}
}

/** True iff this id was minted as a Wonder trace in this process, whatever record is now presented under it (a relabelled copy must not hide). */
export function wasIssuedWonderId(id: string): boolean {
	try {
		return issuedWonderTraces.has(id) || auditedWonderTraces.has(id);
	} catch {
		return false;
	}
}

/** True iff this module minted this exact Wonder trace in this process (accounting guardrail consumes this). */
export function hasIssuedWonderTrace(d: RoutingDecision): boolean {
	try {
		return issuedWonderTraces.get(d.id)?.fingerprint === traceFingerprint(d);
	} catch {
		return false;
	}
}

/** Strict shape check for a creator record (used alongside the issued ledger). */
const strictCreator = (d: RoutingDecision, config: RouterConfig): boolean => {
	const esc = d.escalation;
	if (!esc) return false;
	const score = sanitizeScore(esc.confidenceScore);
	return (
		d.tier === "high" &&
		d.model === config.tiers.high.model &&
		d.modelLabel === config.tiers.high.label &&
		esc.id === d.escalationId &&
		esc.id === `esc-${d.id}` &&
		esc.classifierTier === "high" &&
		esc.decisionId === d.id &&
		typeof esc.at === "number" &&
		Number.isFinite(esc.at) &&
		score !== null &&
		score <= config.adverseConfidenceAt &&
		d.signals?.classifierStatus === "ok" &&
		d.signals.classifierTier === "high" &&
		d.signals.confidenceScore === esc.confidenceScore
	);
};

/**
 * Re-register persisted Wonder decisions after a restart (F-5). A record
 * is trusted only when the MAC stamped at issuance verifies over its
 * fingerprint, depth and escalation time, its shape is strict (creator:
 * strictCreator; heir: sticky/direct shape, configured high model,
 * escalationId naming the chain root, within hop/TTL bounds, parent
 * itself restored), and creators resolve before their heirs. A fabricated
 * strict creator/heir carries no valid MAC and registers nothing, so
 * self-consistency alone still cannot mint a genuine trace (F-1/F-6).
 * Returns how many traces were restored into the bounded ledger.
 */
export function restoreIssuedWonderTraces(
	decisions: readonly RoutingDecision[],
	config: RouterConfig = DEFAULT_ROUTER_CONFIG,
): number {
	// F-4/F-5: verification key is the configured host key, or the
	// process-local key traceMacKey falls back to: a MAC stamped under
	// the default config verifies under the default config in-process,
	// and no public/empty key is ever trusted.
	let restored = 0;
	const resolved = new Map<string, { depth: number; escalationAt: number; rootId: string }>();
	const pending = decisions.filter(
		(d) => d.tier === "high" && typeof d.wonderTraceMac === "string" && d.wonderTraceMac !== "",
	);
	let progress = true;
	while (progress) {
		progress = false;
		for (const d of pending) {
			if (resolved.has(d.id)) continue;
			let depth: number;
			let escalationAt: number;
			let rootId: string;
			if (d.escalation) {
				if (!strictCreator(d, config)) continue;
				depth = 0;
				escalationAt = d.escalation.at;
				rootId = d.id;
			} else {
				if (
					(d.decidingClassifier !== "sticky" && d.decidingClassifier !== "direct-rule") ||
					typeof d.inheritedFromId !== "string" ||
					d.inheritedFromId === "" ||
					typeof d.escalationId !== "string" ||
					d.escalationId === "" ||
					d.model !== config.tiers.high.model ||
					d.modelLabel !== config.tiers.high.label ||
					d.phase !== "planning"
				) {
					continue;
				}
				const parent = resolved.get(d.inheritedFromId);
				if (!parent) continue;
				depth = parent.depth + 1;
				escalationAt = parent.escalationAt;
				rootId = parent.rootId;
				if (depth > MAX_WONDER_INHERITANCE_HOPS) continue;
				if (d.escalationId !== `esc-${rootId}`) continue;
				if (
					typeof d.timestamp === "number" &&
					Number.isFinite(d.timestamp) &&
					Number.isFinite(escalationAt) &&
					d.timestamp - escalationAt > WONDER_INHERITANCE_TTL_MS
				) {
					continue;
				}
			}
			if (d.wonderTraceMac !== computeTraceMac(d, depth, escalationAt, config)) continue;
			issuedWonderTraces.delete(d.id);
			issuedWonderTraces.set(d.id, { fingerprint: traceFingerprint(d), depth, escalationAt });
			// F-6: symmetric delete-before-set on the audited ledger, so a
			// restore-heavy long-lived process stays O(MAX) and repeated
			// restores of the same id cannot retain a stale FIFO entry.
			auditedWonderTraces.delete(d.id);
			auditedWonderTraces.set(d.id, traceFingerprint(d));
			evictIssuedWonderTraces();
			resolved.set(d.id, { depth, escalationAt, rootId });
			restored += 1;
			progress = true;
		}
	}
	return restored;
}

export function routeTurn(
	input: RouteTurnInput,
	config: RouterConfig,
	meta: RouteMeta = {},
): RoutingDecision {
	const id = meta.id ?? unguessableId();
	const now = meta.now ?? Date.now();
	const tierConfig = (tier: RouterTier) => config.tiers[tier];

	const build = (
		tier: RouterTier,
		decidingClassifier: DecidingClassifier,
		reasoning: string,
		signals: RoutingSignals,
		extra: Partial<RoutingDecision> = {},
	): RoutingDecision => {
		// F-3: a restored previous.tier may sit outside the vocabulary;
		// fail closed to Default instead of dereferencing tiers[bogus].
		const safeTier: RouterTier = isRouterTier(tier) ? tier : "medium";
		const decision: RoutingDecision = {
			id,
			tier: safeTier,
			phase: phaseForTier(safeTier),
			modelLabel: tierConfig(safeTier).label,
			model: tierConfig(safeTier).model,
			decidingClassifier,
			reasoning,
			signals,
			stickinessOverride: false,
			timestamp: now,
			...extra,
		};
		// F-8: extra is spread last, so re-derive every execution-bound
		// field from safeTier/config after the spread. Caller-supplied
		// model/modelLabel/phase/tier/id/timestamp can never smuggle a
		// foreign model or bogus tier into the executed decision.
		decision.id = id;
		decision.tier = safeTier;
		decision.phase = phaseForTier(safeTier);
		decision.modelLabel = tierConfig(safeTier).label;
		decision.model = tierConfig(safeTier).model;
		decision.decidingClassifier = decidingClassifier;
		decision.reasoning = reasoning;
		decision.signals = signals;
		decision.timestamp = now;
		registerIssuedWonderTrace(decision, config);
		decision.decisionTraceMac = computeDecisionTraceMac(decision, config);
		return decision;
	};

	// Fail-closed Wonder-trace validation (F-1): a previous high decision may
	// be inherited only on independent in-record evidence, never on a
	// self-asserted link. A creator must carry the record this module issued
	// for it (`esc-<id>`), naming itself, with its own signals corroborating
	// the two signals (classifier high, same adverse score) and the high
	// tier's configured model. An inheritor (no embedded record) must name
	// the creator it inherited from, carry that creator's issued id
	// (`esc-<inheritedFromId>`), and show the sticky/direct heir shape this
	// module stamps (decider, high model). A bare escalationId/inheritedFromId
	// pairing such as esc-x/anything satisfies none of this and cannot
	// perpetuate Wonder through heirs it stamps.
	const hasValidWonderTrace = (prev: RoutingDecision): boolean => {
		if (!prev || !isRouterTier(prev.tier) || prev.tier !== "high" || !prev.escalationId)
			return false;
		// Issued-ledger binding on the decision AS SUPPLIED (actual
		// model/label/phase in the fingerprint — a copy mutated to a foreign
		// model must not inherit), plus strict shape checks. No
		// self-consistency fallback: fabricated strict creators / first-hop
		// heirs from restored records are forgeable without a MAC.
		const issued = hasIssuedWonderTrace(prev);
		if (!issued) return false;
		// F-4: inheritance is bounded in hops and age even for a genuine
		// issued trace; one escalation cannot fund Wonder indefinitely.
		const issuedEntry = issuedWonderTraces.get(prev.id);
		if (issuedEntry) {
			// F-5: the heir built from this trace would be depth+1, so a
			// previous heir already at the cap cannot fund another hop.
			if (issuedEntry.depth >= MAX_WONDER_INHERITANCE_HOPS) return false;
			if (
				Number.isFinite(now) &&
				Number.isFinite(issuedEntry.escalationAt) &&
				now - issuedEntry.escalationAt > WONDER_INHERITANCE_TTL_MS
			)
				return false;
		}
		const esc = prev.escalation;
		if (esc) return strictCreator(prev, config);
		const heirShape =
			typeof prev.inheritedFromId === "string" &&
			prev.inheritedFromId.length > 0 &&
			prev.inheritedFromId !== prev.id &&
			prev.escalationId !== `esc-${prev.id}` &&
			(prev.decidingClassifier === "sticky" || prev.decidingClassifier === "direct-rule");
		return heirShape;
	};

	const noSignals: RoutingSignals = {
		heuristicTier: null,
		heuristicRule: null,
		classifierTier: null,
		classifierStatus: "unavailable",
		confidenceScore: null,
	};

	// 1. Spawns enter at Budget with no Wonder path.
	if (input.requestClass === "subagent" || input.requestClass === "background") {
		return build(
			"low",
			"spawn-rule",
			"Subagent/background work enters at Budget; Wonder is unreachable for spawns.",
			noSignals,
		);
	}

	// 2. Direct requests pin to previous/medium; no classifier, no heuristics.
	// A direct turn pinned to a Wonder decision inherits its escalation trace,
	// exactly like a sticky continuation, so it never lands untraceable.
	if (input.reason === "direct") {
		const previous = input.previousDecision;
		// F-3: malformed restored tier fails closed to Default, never throws.
		const tier: RouterTier = previous && isRouterTier(previous.tier) ? previous.tier : "medium";
		if (tier === "high" && input.budgetExceeded) {
			return build(
				"medium",
				"direct-rule",
				"Direct request (e.g. compaction summary): pinned to the previous tier, but budget exceeded: a direct Wonder turn still downgrades to Default.",
				noSignals,
				{ isBudgetForced: true },
			);
		}
		if (tier === "high" && (!previous || !hasValidWonderTrace(previous))) {
			return build(
				"medium",
				"direct-rule",
				"Direct request (e.g. compaction summary): the previous Wonder decision carries no valid escalation trace, so it cannot land on Wonder untraceable; downgraded to Default.",
				noSignals,
			);
		}
		const inherited =
			tier === "high" && previous
				? { escalationId: previous.escalationId, inheritedFromId: previous.id }
				: {};
		return build(
			tier,
			"direct-rule",
			"Direct request (e.g. compaction summary): pinned to the previous tier or Default; no classifier run.",
			noSignals,
			inherited,
		);
	}

	// 3. Stickiness: continuations re-use the previous decision verbatim.
	const isContinuation =
		input.trailingToolResult === true ||
		input.reason === "continuation" ||
		input.reason === "retry";
	const pinBreaksStickiness =
		input.pinnedTier !== undefined &&
		input.previousDecision !== undefined &&
		input.pinnedTier !== input.previousDecision.tier;
	if (isContinuation && input.previousDecision && !pinBreaksStickiness) {
		const previous = input.previousDecision;
		const signals: RoutingSignals = {
			heuristicTier: null,
			heuristicRule: null,
			classifierTier: null,
			classifierStatus: "unavailable",
			confidenceScore: null,
		};
		if (!isRouterTier(previous.tier)) {
			// F-3: malformed restored tier fails closed to Default.
			return build(
				"medium",
				"sticky",
				"Sticky continuation: the previous decision carries a malformed tier outside the high/medium/low vocabulary; downgraded to Default.",
				signals,
				{
					stickinessOverride: true,
					inheritedFromId: previous.id,
				},
			);
		}
		if (input.budgetExceeded && previous.tier === "high") {
			return build(
				"medium",
				"sticky",
				"Budget exceeded: a sticky Wonder continuation still downgrades to Default (upstream budget exception).",
				signals,
				{ stickinessOverride: true, inheritedFromId: previous.id, isBudgetForced: true },
			);
		}
		if (previous.tier === "high" && !hasValidWonderTrace(previous)) {
			return build(
				"medium",
				"sticky",
				"Sticky continuation: the previous Wonder decision carries no valid escalation trace, so it cannot land on Wonder untraceable; downgraded to Default.",
				signals,
				{ stickinessOverride: true, inheritedFromId: previous.id },
			);
		}
		// Re-derive tier → model/phase from config via build() (F-2): never
		// execute on a caller-supplied previous.model/modelLabel/phase.
		return build(
			previous.tier,
			"sticky",
			`Preserved ${previous.tier} tier for tool-result continuation to maintain prompt cache and thinking state.`,
			signals,
			{
				stickinessOverride: true,
				inheritedFromId: previous.id,
				...(previous.tier === "high" ? { escalationId: previous.escalationId } : {}),
			},
		);
	}

	const heuristic = decideHeuristics({
		prompt: input.prompt,
		recentText: input.recentText,
		hasToolResults: input.hasToolResults,
		previousPhase: input.previousDecision?.phase,
		pinnedTier: input.pinnedTier,
		rules: input.rules,
		phaseBias: config.phaseBias,
		budgetExceeded: false,
	});

	// Fail closed on a malformed classifier answer (bogus tier or
	// non-finite/out-of-range score): treat it as total failure (-> Default)
	// instead of letting a non-high/non-medium tier fall through to Budget.
	const classifier: ClassifierOutcome =
		input.classifier.status === "ok" && !isRouterTier(input.classifier.tier)
			? { status: "failed" }
			: input.classifier;
	const confidenceScore =
		classifier.status === "ok" ? sanitizeScore(classifier.confidenceScore) : null;
	const signals: RoutingSignals = {
		heuristicTier: heuristic.tier,
		heuristicRule: heuristic.rule,
		classifierTier: classifier.status === "ok" ? classifier.tier : null,
		classifierStatus: classifier.status,
		confidenceScore,
	};

	const budgetDowngrade = (
		decidingClassifier: DecidingClassifier,
		reasoning: string,
		extra: Partial<RoutingDecision> = {},
	): RoutingDecision =>
		build("medium", decidingClassifier, reasoning, signals, { ...extra, isBudgetForced: true });

	const adverse = confidenceScore !== null && confidenceScore <= config.adverseConfidenceAt;
	const favourable = confidenceScore !== null && confidenceScore > config.favourableConfidenceAbove;
	// The two signals, as one predicate: only this may produce an untraced-by-
	// inheritance Wonder turn, and it always creates the escalation record.
	const twoSignalWonder = classifier.status === "ok" && classifier.tier === "high" && adverse;
	const makeEscalation = (): EscalationRecord => ({
		id: `esc-${id}`,
		classifierTier: "high",
		confidenceScore: confidenceScore as number,
		decisionId: id,
		at: now,
	});
	const gatedHigh = (
		decidingClassifier: DecidingClassifier,
		source: string,
		extra: Partial<RoutingDecision> = {},
		fallbackDecider: DecidingClassifier = "two-signal-gate",
	): RoutingDecision => {
		if (twoSignalWonder) {
			const escalation = makeEscalation();
			return build(
				"high",
				decidingClassifier,
				`${source} Two-signal agreement (classifier high AND adverse confidence) earns Wonder, with an escalation record.`,
				signals,
				{
					...extra,
					escalation,
					escalationId: escalation.id,
				},
			);
		}
		// F-9: a gate-downgraded pin/rule keeps its deciding source instead
		// of silently becoming a generic two-signal-gate turn.
		return build(
			"medium",
			fallbackDecider,
			`${source} Wonder requires the classifier's high tier AND an adverse confidence score; without both signals the turn lands on Default.`,
			signals,
			extra,
		);
	};

	// 4. A pin stands - except a high pin, which must earn Wonder at the gate.
	if (heuristic.rule === "pin" && input.pinnedTier) {
		if (input.budgetExceeded && input.pinnedTier === "high") {
			return budgetDowngrade("pin", "Pinned to high, but budget exceeded: downgraded to Default.");
		}
		if (input.pinnedTier === "high") {
			return gatedHigh("pin", "Explicitly pinned to Wonder.", {}, "pin");
		}
		return build(input.pinnedTier, "pin", heuristic.reasoning, signals);
	}

	// 5. A matched custom rule stands - except a high rule, gated as above.
	if (heuristic.isRuleMatched) {
		if (input.budgetExceeded && heuristic.tier === "high") {
			return budgetDowngrade(
				"rule",
				"Custom rule matched high, but budget exceeded: downgraded to Default.",
				{
					isRuleMatched: true,
				},
			);
		}
		if (heuristic.tier === "high") {
			return gatedHigh("rule", "Custom rule matched Wonder.", { isRuleMatched: true }, "rule");
		}
		return build(heuristic.tier, "rule", heuristic.reasoning, signals, { isRuleMatched: true });
	}

	// 6. Total classifier failure degrades to Default.
	if (classifier.status === "failed") {
		return build(
			"medium",
			"fallback",
			"Classifier failed outright: degraded to Default. A classifier failure never fails the turn and never escalates it.",
			signals,
		);
	}

	// 7a. Classifier answered.
	if (classifier.status === "ok") {
		if (classifier.tier === "high") {
			if (adverse) {
				// Two-signal agreement - the only path that creates an escalation.
				if (input.budgetExceeded) {
					return budgetDowngrade(
						"classifier",
						"Two signals agreed on Wonder, but budget exceeded: high downgrades to Default and no escalation record is created.",
					);
				}
				const escalation: EscalationRecord = {
					id: `esc-${id}`,
					classifierTier: "high",
					confidenceScore: confidenceScore as number,
					decisionId: id,
					at: now,
				};
				return build(
					"high",
					"classifier+confidence",
					"Two-signal agreement: classifier tier high AND the confidence signal says Default is unlikely to complete this turn well. Escalated to Wonder for this turn only.",
					signals,
					{ escalation, escalationId: escalation.id },
				);
			}
			return build(
				"medium",
				"two-signal-gate",
				confidenceScore === null
					? "Classifier said high, but there is no Ultrathink confidence score: no score, no Wonder. Landed on Default."
					: "Classifier said high, but the confidence signal does not agree that Default is unlikely to complete this turn well: disagreement resolves to Default.",
				signals,
			);
		}

		if (classifier.tier === "medium") {
			if (adverse) {
				return build(
					"medium",
					"two-signal-gate",
					"Adverse confidence alone never escalates: the classifier did not say high, so the single adverse signal cannot produce Wonder. Stayed on Default.",
					signals,
				);
			}
			if (confidenceScore !== null && !favourable) {
				return build(
					"medium",
					"default",
					"Mixed signals with a mid-range confidence score: no rule fires cleanly, so ambiguity lands on Default.",
					signals,
				);
			}
			if (confidenceScore === null && heuristic.tier === "high") {
				return build(
					"medium",
					"two-signal-gate",
					"Heuristics leaned high, but the classifier said medium and there is no confidence score: no two-signal agreement, no Wonder. Landed on Default.",
					signals,
				);
			}
			if (favourable && heuristic.tier === "high") {
				return build(
					"medium",
					"two-signal-gate",
					"Heuristics leaned high, but the classifier said medium: no two-signal agreement, no Wonder. Landed on Default.",
					signals,
				);
			}
			const decider: DecidingClassifier =
				heuristic.tier === "medium" && heuristic.rule !== "implementation"
					? "heuristics"
					: "classifier";
			return build(
				"medium",
				decider,
				"Classifier and heuristics agree the turn is Default-sized work.",
				signals,
			);
		}

		// classifier.tier === "low"
		if (adverse) {
			// C13 adjudication, encoded: the confidence signal asserts Default
			// itself is unlikely to complete the turn well. Budget is weaker
			// than Default, so honouring the classifier's low here would be
			// incoherent; the signals disagree, and disagreement resolves to
			// Default - never to Budget, never to Wonder.
			return build(
				"medium",
				"two-signal-gate",
				"Classifier said low, but the confidence signal says Default is unlikely to complete this turn well - Budget (weaker than Default) cannot follow from that signal. Disagreement resolves to Default.",
				signals,
			);
		}
		return build(
			"low",
			heuristic.tier === "low" ? "heuristics" : "classifier",
			"Classifier placed the turn at Budget and no signal disagrees.",
			signals,
		);
	}

	// 7b. Classifier unavailable: heuristics are the live path, but a
	// heuristic high is not the classifier signal - the gate still applies.
	if (heuristic.tier === "high") {
		return build(
			"medium",
			"two-signal-gate",
			"Heuristics leaned high, but Wonder requires the classifier's high tier AND an adverse confidence score; with the classifier unavailable the gate lands the turn on Default.",
			signals,
		);
	}
	return build(heuristic.tier, "heuristics", heuristic.reasoning, signals);
}

/**
 * Async front door: resolves the classifier chain (unless the turn is one
 * the classifier is never consulted for - spawns, direct requests, sticky
 * continuations, pins) and then runs the pure core.
 */
export async function routeTurnWithClassifier(
	input: Omit<RouteTurnInput, "classifier">,
	chain: ClassifierChain,
	config: RouterConfig,
	meta: RouteMeta = {},
): Promise<RoutingDecision> {
	const pinBreaksStickiness =
		input.pinnedTier !== undefined &&
		input.previousDecision !== undefined &&
		input.pinnedTier !== input.previousDecision.tier;
	const skipsClassifier =
		input.requestClass === "subagent" ||
		input.requestClass === "background" ||
		input.reason === "direct" ||
		(input.pinnedTier !== undefined && input.pinnedTier !== "high") ||
		((input.trailingToolResult === true ||
			input.reason === "continuation" ||
			input.reason === "retry") &&
			input.previousDecision !== undefined &&
			!pinBreaksStickiness);
	const classifier: ClassifierOutcome = skipsClassifier
		? { status: "unavailable" }
		: // F-4: recentText can carry tool output (untrusted); it is never
			// forwarded as classifier context, so one injected conversation
			// cannot steer both Wonder signals. Heuristics still read it.
			await chain.classify({
				prompt: input.prompt,
				currentPhase: input.previousDecision?.phase,
			});
	return routeTurn({ ...input, classifier }, config, meta);
}
