// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Per-route accounting and the Wonder-share guardrail (SPE-48896).
 *
 * Upstream pi-model-router kept only a single in-memory session-cost scalar;
 * this ledger is the new build the forensic required: turns and tokens per
 * tier, per model and per deciding classifier, plus the guardrail - every
 * Wonder turn must trace to an escalation record showing classifier tier
 * high AND an adverse confidence score. A Wonder turn that cannot be traced
 * is a guardrail violation, whatever tier the run reported for it.
 */
import { DEFAULT_ROUTER_CONFIG } from "./config.ts";
import {
	MAX_WONDER_INHERITANCE_HOPS,
	verifyDecisionTraceMac,
	verifyWonderTraceMac,
	wasIssuedWonderId,
} from "./router.ts";
import {
	isRouterTier,
	type RouteUsage,
	type RouterConfig,
	type RouterTier,
	type RoutingDecision,
	type TierModelConfig,
} from "./types.ts";

export interface RouterAccountingOptions {
	/** Adverse line: an escalation score must be finite and at or below this to trace a Wonder turn. */
	adverseConfidenceAt?: number;
	/** F-6: config actually used to route; its tiers.high defines the Wonder model for the guardrail. */
	config?: RouterConfig;
	/** F-6: tier models actually used to route (takes precedence over config/default). */
	tiers?: Record<RouterTier, TierModelConfig>;
}

export interface BucketTotals {
	turns: number;
	inputTokens: number;
	outputTokens: number;
}

const emptyBucket = (): BucketTotals => ({ turns: 0, inputTokens: 0, outputTokens: 0 });

export interface AccountingTotals {
	turns: number;
	inputTokens: number;
	outputTokens: number;
	byTier: Record<RouterTier, BucketTotals>;
	byModel: Record<string, BucketTotals>;
	byClassifier: Record<string, BucketTotals>;
}

export interface WonderTrace {
	decisionId: string;
	/** "escalation" = this turn created the record; "sticky" = it inherited one from the decision it continues. */
	via: "escalation" | "sticky";
	escalationId: string;
	classifierTier: string | null;
	confidenceScore: number | null;
}

export interface GuardrailReport {
	decisions: number;
	/** Turns that created a new escalation record (state decided-Pro). */
	newEscalations: number;
	/** All turns that landed on Wonder, sticky continuations included. */
	wonderTurns: number;
	/** newEscalations / decisions - the guardrail's headline share. */
	newEscalationShare: number;
	/** wonderTurns / decisions. */
	wonderTurnShare: number;
	/** F-8: token-weighted share of new-escalation turns (tokens, not turns). */
	newEscalationTokenShare: number;
	/** F-8: token-weighted share of all Wonder turns. */
	wonderTokenShare: number;
	/** Alias of wonderTokenShare. */
	wonderTurnTokenShare: number;
	/** Alias of newEscalationTokenShare. */
	escalationTokenShare: number;
	totalTokens: number;
	wonderTokens: number;
	newEscalationTokens: number;
	traces: WonderTrace[];
	violations: string[];
}

const decisionDivergenceKey = (d: RoutingDecision): string =>
	JSON.stringify([
		d.tier,
		d.model,
		d.modelLabel,
		d.phase,
		d.decidingClassifier,
		d.reasoning,
		d.escalationId ?? null,
		d.inheritedFromId ?? null,
		d.stickinessOverride,
		d.isBudgetForced ?? null,
		d.isRuleMatched ?? null,
		d.timestamp,
		d.signals?.heuristicTier ?? null,
		d.signals?.heuristicRule ?? null,
		d.signals?.classifierTier ?? null,
		d.signals?.classifierStatus ?? null,
		d.signals?.confidenceScore ?? null,
		d.escalation?.id ?? null,
		d.escalation?.decisionId ?? null,
		d.escalation?.classifierTier ?? null,
		d.escalation?.confidenceScore ?? null,
		d.escalation?.at ?? null,
		d.wonderTraceMac ?? null,
		d.decisionTraceMac ?? null,
	]);

// F-6: a persisted Wonder record relabelled to medium/low with the Ember
// selector and its escalation/MAC stripped still betrays itself in the
// fields routeTurn derives from the tier: phase (planning = high's phase),
// the classifier+confidence decider (only genuine high carries it), a
// carried escalationId/MAC (only high records are stamped), the genuine
// high reasoning, or high+ok+adverse signals on a classifier decider
// without a budget-forced downgrade. Genuine non-high records satisfy
// none of these (build() derives phase/model from the tier; pin/rule
// mediums keep their deciders; budget downgrades set isBudgetForced).
const relabelledWonder = (
	d: RoutingDecision,
	adverseAt: number,
	config: RouterConfig = DEFAULT_ROUTER_CONFIG,
): boolean => {
	if (!isRouterTier(d.tier) || d.tier === "high") return false;
	// F-4: no valid decision MAC (absent on a scrubbed copy, invalid after
	// any field rewrite) — a genuine non-high record is stamped at issuance.
	if (!verifyDecisionTraceMac(d, config)) return true;
	// F-4: an id this process issued as Wonder, now presented as non-high,
	// is relabelled whatever (attacker-controlled) fields were rewritten.
	try {
		if (wasIssuedWonderId(d.id)) return true;
	} catch {
		/* ledger probe is best-effort */
	}
	// F-4: derivation consistency a genuine heuristics-decided record
	// cannot violate: its tier is the heuristic tier (classifier-unavailable
	// path, or classifier medium+heuristic medium agreement), unavailable
	// signals carry no classifier tier/score, and classifier-medium adverse
	// lands on two-signal-gate, never heuristics.
	if (d.decidingClassifier === "heuristics") {
		const hs = d.signals;
		if (hs?.heuristicTier && hs.heuristicTier !== d.tier) return true;
		if (
			hs?.classifierStatus === "unavailable" &&
			(hs.classifierTier !== null || hs.confidenceScore !== null)
		)
			return true;
		if (
			hs?.classifierStatus === "ok" &&
			hs.classifierTier === "medium" &&
			typeof hs.confidenceScore === "number" &&
			Number.isFinite(hs.confidenceScore) &&
			hs.confidenceScore <= adverseAt
		)
			return true;
	}
	if (d.phase === "planning") return true;
	if (d.decidingClassifier === "classifier+confidence") return true;
	if (d.escalationId || d.wonderTraceMac) return true;
	if (
		d.reasoning &&
		/Escalated to Wonder for this turn only|earns Wonder, with an escalation record/.test(
			d.reasoning,
		)
	)
		return true;
	const s = d.signals;
	return (
		s?.classifierStatus === "ok" &&
		s.classifierTier === "high" &&
		typeof s.confidenceScore === "number" &&
		Number.isFinite(s.confidenceScore) &&
		s.confidenceScore <= adverseAt &&
		!d.isBudgetForced &&
		(d.decidingClassifier === "classifier" || d.decidingClassifier === "two-signal-gate")
	);
};

export class RouterAccounting {
	readonly #decisions: RoutingDecision[] = [];
	readonly #usage = new Map<string, RouteUsage>();
	readonly #divergentIds: string[] = [];
	readonly adverseConfidenceAt: number;
	readonly #wonderTierModel?: TierModelConfig;
	readonly #config?: RouterConfig;

	constructor(
		options?: RouterAccountingOptions | Pick<RouterConfig, "adverseConfidenceAt"> | number,
	) {
		// F-4: #config (incl. wonderTraceKey) is stored independently of the
		// tiers precedence below, so guardrail() verifies MACs under the
		// routing config even when tiers were passed explicitly.
		if (typeof options !== "number" && options && "config" in options && options.config) {
			this.#config = options.config;
		}
		if (typeof options !== "number" && options && "tiers" in options && options.tiers) {
			this.#wonderTierModel = options.tiers.high;
		} else if (typeof options !== "number" && options && "config" in options && options.config) {
			this.#wonderTierModel = options.config.tiers.high;
			this.#config = options.config;
		}
		const threshold = typeof options === "number" ? options : options?.adverseConfidenceAt;
		this.adverseConfidenceAt =
			typeof threshold === "number" && Number.isFinite(threshold)
				? threshold
				: DEFAULT_ROUTER_CONFIG.adverseConfidenceAt;
	}

	/**
	 * Records one routed turn. Identical re-recording never double-counts.
	 * F-5: a divergent decision reusing an id (pre-seeded route-N vs genuine
	 * post-restart turn) REPLACES the earlier record and is remembered as a
	 * guardrail violation, so executed spend cannot hide behind a forged
	 * first record.
	 */
	record(decision: RoutingDecision, usage?: RouteUsage): void {
		const idx = this.#decisions.findIndex((d) => d.id === decision.id);
		if (idx === -1) {
			this.#decisions.push(decision);
		} else if (
			decisionDivergenceKey(this.#decisions[idx] as RoutingDecision) !==
			decisionDivergenceKey(decision)
		) {
			this.#decisions[idx] = decision;
			if (!this.#divergentIds.includes(decision.id)) this.#divergentIds.push(decision.id);
		}
		if (usage) this.#usage.set(decision.id, usage);
	}

	get decisions(): readonly RoutingDecision[] {
		return this.#decisions;
	}

	totals(): AccountingTotals {
		const totals: AccountingTotals = {
			turns: 0,
			inputTokens: 0,
			outputTokens: 0,
			byTier: { high: emptyBucket(), medium: emptyBucket(), low: emptyBucket() },
			byModel: {},
			byClassifier: {},
		};
		const add = (bucket: BucketTotals, usage?: RouteUsage) => {
			bucket.turns += 1;
			bucket.inputTokens += usage?.inputTokens ?? 0;
			bucket.outputTokens += usage?.outputTokens ?? 0;
		};
		// F-3: restored decisions carry attacker-influenced keys. Bucket by
		// model/classifier in Maps (never plain-object indexing, so a key like
		// "__proto__" cannot resolve to or mutate Object.prototype), validate
		// the tier vocabulary before bucketing, then materialise with
		// Object.fromEntries (own data properties, no prototype setter).
		const byModel = new Map<string, BucketTotals>();
		const byClassifier = new Map<string, BucketTotals>();
		const bucketFor = (map: Map<string, BucketTotals>, key: string): BucketTotals => {
			let bucket = map.get(key);
			if (!bucket) {
				bucket = emptyBucket();
				map.set(key, bucket);
			}
			return bucket;
		};
		for (const decision of this.#decisions) {
			const usage = this.#usage.get(decision.id);
			totals.turns += 1;
			totals.inputTokens += usage?.inputTokens ?? 0;
			totals.outputTokens += usage?.outputTokens ?? 0;
			// F-6: a relabelled Wonder record's spend counts as Wonder, not
			// by the tier/model it was rewritten to.
			const relabelled = relabelledWonder(
				decision,
				this.adverseConfidenceAt,
				this.#config ?? DEFAULT_ROUTER_CONFIG,
			);
			if (isRouterTier(decision.tier)) {
				add(totals.byTier[relabelled ? "high" : decision.tier], usage);
			}
			add(
				bucketFor(
					byModel,
					relabelled
						? this.#wonderTierModel?.label || DEFAULT_ROUTER_CONFIG.tiers.high.label
						: decision.modelLabel,
				),
				usage,
			);
			add(bucketFor(byClassifier, decision.decidingClassifier), usage);
		}
		totals.byModel = Object.fromEntries(byModel);
		totals.byClassifier = Object.fromEntries(byClassifier);
		return totals;
	}

	/**
	 * The guardrail, computed from the recorded decisions alone: counts new
	 * escalations and Wonder turns, traces every Wonder turn to its
	 * escalation record, and lists every violation (an untraceable Wonder
	 * turn, or an escalation record that lacks the two signals).
	 */
	guardrail(config?: RouterConfig): GuardrailReport {
		// F-6: Wonder model comes only from explicit config (arg, else the
		// config/tiers actually used at construction, else the settled
		// default). Never derived from recorded decisions: one issued
		// creator must not define Wonder for heirs routed under another
		// config, and a forged creator must not redefine it.
		const wonderModel =
			config?.tiers.high ?? this.#wonderTierModel ?? DEFAULT_ROUTER_CONFIG.tiers.high;
		// F-3/F-4: traceable means issued/audited in this process OR the
		// recorded MAC verifies from the recorded decisions alone (depth
		// and escalation time resolved along the recorded inheritance
		// chain, key from the effective config). Persisted genuine records
		// therefore trace after a restart / past ledger eviction with no
		// module-global ledger entry required.
		const effectiveConfig = config ?? this.#config ?? DEFAULT_ROUTER_CONFIG;
		const byId = new Map(this.#decisions.map((d) => [d.id, d]));
		const macOk = (d: RoutingDecision): boolean => {
			try {
				if (typeof d.wonderTraceMac !== "string" || d.wonderTraceMac === "") return false;
				let depth = 0;
				let escalationAt: number;
				if (d.escalation) {
					if (typeof d.escalation.at !== "number" || !Number.isFinite(d.escalation.at))
						return false;
					escalationAt = d.escalation.at;
				} else {
					let curId: string | undefined = d.inheritedFromId;
					const seen = new Set<string>([d.id]);
					let found = false;
					escalationAt = 0;
					while (curId && !seen.has(curId) && depth <= MAX_WONDER_INHERITANCE_HOPS) {
						seen.add(curId);
						const cur = byId.get(curId);
						if (!cur) break;
						depth += 1;
						if (cur.escalation) {
							if (typeof cur.escalation.at === "number" && Number.isFinite(cur.escalation.at)) {
								escalationAt = cur.escalation.at;
								found = true;
							}
							break;
						}
						curId = cur.inheritedFromId;
					}
					if (!found) return false;
				}
				return verifyWonderTraceMac(d, depth, escalationAt, effectiveConfig);
			} catch {
				return false;
			}
		};
		// F-5: computed from the recorded decisions alone — the MAC check
		// above is the only trust root. Module-global issued/audited
		// ledgers are NOT consulted: they mask restart/process divergence
		// (a persisted genuine record under a config without the issuing
		// key must fail closed here, and an in-process ledger hit must not
		// paper over a MAC that no longer verifies).
		const traceOk = (d: RoutingDecision): boolean => macOk(d);
		const escalations = new Map<
			string,
			{ classifierTier: string; confidenceScore: number; decisionId: string }
		>();
		for (const decision of this.#decisions) {
			const esc = decision.escalation;
			// Only a genuine creator record registers as traceable (F-1/F-4):
			// issued by the router gate in this process, names itself as
			// creator, tier high, finite adverse score. A forged/replayed
			// self-consistent record cannot certify any Wonder turn.
			if (
				traceOk(decision) &&
				esc &&
				typeof esc.at === "number" &&
				Number.isFinite(esc.at) &&
				esc.id &&
				esc.id === `esc-${decision.id}` &&
				esc.decisionId === decision.id &&
				esc.classifierTier === "high" &&
				typeof esc.confidenceScore === "number" &&
				Number.isFinite(esc.confidenceScore) &&
				esc.confidenceScore >= 0 &&
				esc.confidenceScore <= 1 &&
				esc.confidenceScore <= this.adverseConfidenceAt &&
				decision.signals?.classifierStatus === "ok" &&
				decision.signals.classifierTier === "high" &&
				decision.signals.confidenceScore === esc.confidenceScore
			) {
				escalations.set(esc.id, {
					classifierTier: esc.classifierTier,
					confidenceScore: esc.confidenceScore,
					decisionId: decision.id,
				});
			}
		}
		const traces: WonderTrace[] = [];
		const violations: string[] = this.#divergentIds.map(
			(id) =>
				`decision ${id}: divergent decision recorded under a reused id (possible pre-seeded/forged record)`,
		);
		let newEscalations = 0;
		let wonderTurns = 0;
		// F-8: token-weighted accounting alongside turn-weighted shares.
		const tokensOf = (d: RoutingDecision): number => {
			const u = this.#usage.get(d.id);
			const n = (v?: number): number =>
				typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
			return n(u?.inputTokens) + n(u?.outputTokens);
		};
		let totalTokens = 0;
		let wonderTokens = 0;
		let newEscalationTokens = 0;
		for (const d of this.#decisions) totalTokens += tokensOf(d);
		for (const decision of this.#decisions) {
			if (decision.escalation) {
				// F-7: only traceable issued escalations count toward the
				// headline share; forged/non-issued records still violate
				// below but never inflate newEscalations.
				if (
					decision.tier === "high" &&
					escalations.get(decision.escalation.id)?.decisionId === decision.id
				) {
					newEscalations += 1;
					newEscalationTokens += tokensOf(decision);
				}
				if (decision.tier !== "high") {
					violations.push(
						`decision ${decision.id}: carries an escalation record but landed on ${decision.tier}`,
					);
				}
				if (
					decision.escalation.classifierTier !== "high" ||
					typeof decision.escalation.confidenceScore !== "number" ||
					!Number.isFinite(decision.escalation.confidenceScore) ||
					decision.escalation.confidenceScore > this.adverseConfidenceAt
				) {
					violations.push(
						`decision ${decision.id}: escalation record lacks classifier tier high or a finite adverse confidence score at or below ${this.adverseConfidenceAt}`,
					);
				}
			}
			// F-2: a Wonder turn is whatever actually ran the Wonder model,
			// not only what tier claims. A medium/low decision whose
			// model/modelLabel is the configured Wonder selector counts as a
			// Wonder turn and must trace like any other; a traced turn whose
			// tier and model disagree is a mismatch violation.
			// F-6: Wonder model from config actually used (guardrail arg, else
			// the issued creator's model/label in this set, else default).
			// F-4: the executed Wonder selector is `model` (the field
			// the binding applies, types.ts); a label-only match also
			// counts as Wonder execution, so either single match is
			// treated consistently as executing Wonder. Tier/model
			// disagreement is reported below whether or not the turn
			// traces, so foreign-model spend is never masked.
			const modelMatchesWonder = wonderModel.model !== "" && decision.model === wonderModel.model;
			const labelMatchesWonder =
				wonderModel.label !== "" && decision.modelLabel === wonderModel.label;
			const onWonderModel = modelMatchesWonder || labelMatchesWonder;
			// F-6: tier+model both relabelled — the record itself is
			// inconsistent (phase/decider/signals/reasoning/MAC), so it is
			// an untraceable Wonder turn whatever tier it now reports.
			if (relabelledWonder(decision, this.adverseConfidenceAt, effectiveConfig)) {
				if (!onWonderModel) {
					wonderTurns += 1;
					wonderTokens += tokensOf(decision);
				}
				violations.push(
					`decision ${decision.id}: landed on Wonder but was relabelled ${decision.tier} with no traceable escalation record`,
				);
			} else if (isRouterTier(decision.tier)) {
				const expectedPhase =
					decision.tier === "high"
						? "planning"
						: decision.tier === "medium"
							? "implementation"
							: "lightweight";
				if (decision.phase !== expectedPhase) {
					violations.push(
						`decision ${decision.id}: phase ${decision.phase} does not match tier ${decision.tier}`,
					);
				}
			}
			if (decision.tier === "high" || onWonderModel) {
				wonderTurns += 1;
				wonderTokens += tokensOf(decision);
				const escalationId = decision.escalationId;
				const record0 = escalationId ? escalations.get(escalationId) : undefined;
				// F-4 linkage: creators trace to themselves; heirs must be
				// issued sticky/direct traces whose inheritedFromId chain
				// (through recorded decisions) reaches the creator.
				let traceable = false;
				if (escalationId && record0) {
					if (decision.escalation) {
						traceable =
							decision.escalation.id === escalationId &&
							record0.decisionId === decision.id &&
							traceOk(decision);
					} else if (
						(decision.decidingClassifier === "sticky" ||
							decision.decidingClassifier === "direct-rule") &&
						typeof decision.inheritedFromId === "string" &&
						decision.inheritedFromId.length > 0 &&
						traceOk(decision)
					) {
						let curId: string | undefined = decision.inheritedFromId;
						const seen = new Set<string>();
						while (curId && !seen.has(curId) && seen.size <= byId.size) {
							seen.add(curId);
							const cur = byId.get(curId);
							if (!cur) break;
							if (cur.id === record0.decisionId && cur.escalation?.id === escalationId) {
								traceable = true;
								break;
							}
							if (cur.escalation) break;
							curId = cur.inheritedFromId;
						}
					}
				}
				if (!escalationId || !record0 || !traceable) {
					violations.push(
						`decision ${decision.id}: landed on Wonder with no traceable escalation record`,
					);
					if (decision.tier !== "high" || !modelMatchesWonder) {
						violations.push(
							`decision ${decision.id}: tier ${decision.tier} does not match the model actually executed (${decision.modelLabel ?? decision.model})`,
						);
					}
					continue;
				}
				const record = escalations.get(escalationId);
				traces.push({
					decisionId: decision.id,
					via: decision.escalation ? "escalation" : "sticky",
					escalationId,
					classifierTier: record?.classifierTier ?? null,
					confidenceScore: record?.confidenceScore ?? null,
				});
				if (decision.tier !== "high" || !modelMatchesWonder) {
					violations.push(
						`decision ${decision.id}: tier ${decision.tier} does not match the model actually executed (${decision.modelLabel ?? decision.model})`,
					);
				}
			}
		}
		const decisions = this.#decisions.length;
		return {
			decisions,
			newEscalations,
			wonderTurns,
			newEscalationShare: decisions === 0 ? 0 : newEscalations / decisions,
			wonderTurnShare: decisions === 0 ? 0 : wonderTurns / decisions,
			newEscalationTokenShare: totalTokens === 0 ? 0 : newEscalationTokens / totalTokens,
			wonderTokenShare: totalTokens === 0 ? 0 : wonderTokens / totalTokens,
			wonderTurnTokenShare: totalTokens === 0 ? 0 : wonderTokens / totalTokens,
			escalationTokenShare: totalTokens === 0 ? 0 : newEscalationTokens / totalTokens,
			totalTokens,
			wonderTokens,
			newEscalationTokens,
			traces,
			violations,
		};
	}
}

const pct = (share: number): string => `${(share * 100).toFixed(1)}%`;

/** Escape a value for a markdown table cell ('|' splits rows); collapse newlines so it cannot forge a line. */
const mdCell = (v: unknown): string =>
	String(v ?? "")
		.replace(/\\/g, "\\\\")
		.replace(/\|/g, "\\|")
		.replace(/\r\n|\r|\n/g, " ");
/** One-line rendering for list items/headings: a newline could forge a clean-verdict line. */
const mdLine = (v: unknown): string => String(v ?? "").replace(/\r\n|\r|\n/g, " ");

/** Renders the guardrail report as markdown: headline shares, the per-Wonder-turn trace, and any violations. */
export function buildGuardrailReport(accounting: RouterAccounting, title: string): string {
	const report = accounting.guardrail();
	const totals = accounting.totals();
	const lines: string[] = [
		`# ${mdLine(title)}`,
		"",
		`- Decisions recorded: ${report.decisions}`,
		`- New Wonder escalations: ${report.newEscalations} (${pct(report.newEscalationShare)} of decisions; ${pct(report.newEscalationTokenShare)} of tokens)`,
		`- Turns landing on Wonder: ${report.wonderTurns} (${pct(report.wonderTurnShare)} of decisions; ${pct(report.wonderTokenShare)} of tokens)`,
		`- Turns by tier: high ${totals.byTier.high.turns} · medium ${totals.byTier.medium.turns} · low ${totals.byTier.low.turns}`,
		"",
		"## Wonder trace",
		"",
	];
	if (report.traces.length === 0) {
		lines.push("No turn landed on Wonder.");
	} else {
		lines.push("| Decision | Via | Escalation record | Classifier tier | Confidence score |");
		lines.push("|---|---|---|---|---|");
		for (const trace of report.traces) {
			lines.push(
				`| ${mdCell(trace.decisionId)} | ${mdCell(trace.via)} | ${mdCell(trace.escalationId)} | ${mdCell(trace.classifierTier ?? "-")} | ${mdCell(trace.confidenceScore ?? "-")} |`,
			);
		}
	}
	lines.push("", "## Violations", "");
	if (report.violations.length === 0) {
		lines.push(
			"None: every Wonder turn traces to an escalation record with classifier tier high and an adverse confidence score.",
		);
	} else {
		for (const violation of report.violations) lines.push(`- ${mdLine(violation)}`);
	}
	lines.push("");
	return lines.join("\n");
}
