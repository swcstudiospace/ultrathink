// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { ClassifierChain, type TierClassifier } from "./classifier.ts";
import { registerHostProvenance } from "./provenance.ts";
import { DEFAULT_ROUTER_CONFIG, DEFAULT_TIER_MODELS } from "./config.ts";
import {
	hasIssuedWonderTrace,
	MAX_ISSUED_WONDER_TRACES,
	MAX_WONDER_INHERITANCE_HOPS,
	WONDER_INHERITANCE_TTL_MS,
	routeTurn,
	routeTurnWithClassifier,
} from "./router.ts";
import {
	ROUTER_TIERS,
	type ClassifierOutcome,
	type RouteRequestClass,
	type RouteTurnInput,
} from "./types.ts";

const cfg = DEFAULT_ROUTER_CONFIG;
const unavailable: ClassifierOutcome = { status: "unavailable" };
const ok = (
	tier: "high" | "medium" | "low",
	confidenceScore: number | null,
): ClassifierOutcome => ({
	status: "ok",
	tier,
	confidenceScore,
});
const turn = (input: Partial<RouteTurnInput> & { prompt: string }, id = "t1") =>
	routeTurn({ classifier: unavailable, ...input }, cfg, { id, now: 42 });

describe("two-signal Wonder rule", () => {
	test("classifier high + adverse confidence → Wonder, with an escalation record", () => {
		const d = turn({ prompt: "hard", classifier: ok("high", 0.2) });
		expect(d.tier).toBe("high");
		expect(d.modelLabel).toBe("Muse Wonder");
		expect(d.decidingClassifier).toBe("classifier+confidence");
		expect(d.escalation?.classifierTier).toBe("high");
		expect(d.escalation?.confidenceScore).toBe(0.2);
		expect(d.escalationId).toBe(d.escalation?.id);
	});

	test("classifier high + NO confidence score → Default (no score, no Wonder)", () => {
		const d = turn({ prompt: "hard", classifier: ok("high", null) });
		expect(d.tier).toBe("medium");
		expect(d.decidingClassifier).toBe("two-signal-gate");
		expect(d.escalation).toBeUndefined();
	});

	test("classifier high + favourable confidence → Default (disagreement)", () => {
		const d = turn({ prompt: "hard", classifier: ok("high", 0.9) });
		expect(d.tier).toBe("medium");
		expect(d.decidingClassifier).toBe("two-signal-gate");
	});

	test("heuristic high alone (classifier unavailable) → Default via the gate", () => {
		const d = turn({ prompt: "Design the architecture and migration strategy" });
		expect(d.tier).toBe("medium");
		expect(d.decidingClassifier).toBe("two-signal-gate");
	});

	test("adverse confidence alone (classifier medium) never escalates", () => {
		const d = turn({ prompt: "Implement pagination", classifier: ok("medium", 0.1) });
		expect(d.tier).toBe("medium");
		expect(d.decidingClassifier).toBe("two-signal-gate");
	});

	test("escalation is per-turn: the next fresh turn does not inherit Wonder", () => {
		const first = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "t-first");
		const second = turn(
			{ prompt: "What port does it listen on?", previousDecision: first },
			"t-second",
		);
		expect(first.tier).toBe("high");
		expect(second.tier).toBe("low");
	});

	test("an out-of-range confidence score is treated as no score", () => {
		const d = turn({ prompt: "hard", classifier: ok("high", 1.7) });
		expect(d.tier).toBe("medium");
		expect(d.signals.confidenceScore).toBeNull();
	});
});

describe("stickiness", () => {
	test("a tool-result continuation re-uses the previous decision verbatim, signals unconsulted", () => {
		const previous = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "prev");
		const d = turn(
			{
				prompt: "tool output",
				trailingToolResult: true,
				previousDecision: previous,
				classifier: ok("low", 0.99),
			},
			"cont",
		);
		expect(d.tier).toBe("high");
		expect(d.model).toBe(previous.model);
		expect(d.decidingClassifier).toBe("sticky");
		expect(d.stickinessOverride).toBe(true);
		expect(d.inheritedFromId).toBe("prev");
		expect(d.escalation).toBeUndefined();
		expect(d.escalationId).toBe(previous.escalationId);
	});

	test("a changed pin breaks stickiness", () => {
		const previous = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "prev");
		const d = turn(
			{
				prompt: "tool output",
				trailingToolResult: true,
				previousDecision: previous,
				pinnedTier: "low",
			},
			"cont",
		);
		expect(d.tier).toBe("low");
		expect(d.decidingClassifier).toBe("pin");
	});

	test("a sticky continuation after an untraced Wonder decision downgrades to Default", () => {
		const wonder = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "rogue-prev");
		const rogue = { ...wonder, escalation: undefined, escalationId: undefined };
		for (const d of [
			turn({ prompt: "tool output", trailingToolResult: true, previousDecision: rogue }, "s1"),
			turn({ prompt: "retry", reason: "retry", previousDecision: rogue }, "s2"),
			turn({ prompt: "cont", reason: "continuation", previousDecision: rogue }, "s3"),
		]) {
			expect(d.tier).toBe("medium");
			expect(d.decidingClassifier).toBe("sticky");
			expect(d.escalationId).toBeUndefined();
			expect(d.escalation).toBeUndefined();
		}
	});

	test("budget-exceeded downgrades even a sticky Wonder continuation", () => {
		const previous = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "prev");
		const d = turn(
			{
				prompt: "tool output",
				trailingToolResult: true,
				previousDecision: previous,
				budgetExceeded: true,
			},
			"cont",
		);
		expect(d.tier).toBe("medium");
		expect(d.isBudgetForced).toBe(true);
		expect(d.escalationId).toBeUndefined();
	});
});

describe("spawns, direct requests, pins, rules, failure", () => {
	test("a subagent spawn enters at Budget even with two-signal-looking inputs", () => {
		const d = turn({
			prompt: "hard research",
			requestClass: "subagent",
			classifier: ok("high", 0.1),
		});
		expect(d.tier).toBe("low");
		expect(d.modelLabel).toBe("Muse Spark 1.3");
		expect(d.decidingClassifier).toBe("spawn-rule");
	});

	test("a direct request pins to medium with no classifier run", () => {
		const d = turn({ prompt: "summary", reason: "direct", classifier: ok("high", 0.1) });
		expect(d.tier).toBe("medium");
		expect(d.decidingClassifier).toBe("direct-rule");
	});

	test("a direct request after Wonder inherits its trace, but budget exceeded downgrades it", () => {
		const wonder = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "wonder");
		const inherited = turn({ prompt: "summary", reason: "direct", previousDecision: wonder }, "d1");
		expect(inherited.tier).toBe("high");
		expect(inherited.escalationId).toBe(wonder.escalationId);
		const forced = turn(
			{ prompt: "summary", reason: "direct", previousDecision: wonder, budgetExceeded: true },
			"d2",
		);
		expect(forced.tier).toBe("medium");
		expect(forced.decidingClassifier).toBe("direct-rule");
		expect(forced.isBudgetForced).toBe(true);
		expect(forced.escalationId).toBeUndefined();
	});

	test("a direct request after an untraced Wonder decision downgrades to Default", () => {
		const wonder = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "wonder2");
		const rogue = { ...wonder, escalation: undefined, escalationId: undefined };
		const d = turn({ prompt: "summary", reason: "direct", previousDecision: rogue }, "d3");
		expect(d.tier).toBe("medium");
		expect(d.escalationId).toBeUndefined();
	});

	test("total classifier failure degrades to Default, whatever the prompt", () => {
		const easy = turn({ prompt: "What is TEI?", classifier: { status: "failed" } }, "f1");
		const hard = turn(
			{ prompt: "Prove the queue cannot double-execute", classifier: { status: "failed" } },
			"f2",
		);
		expect(easy.tier).toBe("medium");
		expect(hard.tier).toBe("medium");
		expect(easy.decidingClassifier).toBe("fallback");
	});

	test("budget beats an agreed escalation and creates no escalation record", () => {
		const d = turn({ prompt: "hard", classifier: ok("high", 0.15), budgetExceeded: true });
		expect(d.tier).toBe("medium");
		expect(d.decidingClassifier).toBe("classifier");
		expect(d.isBudgetForced).toBe(true);
		expect(d.escalation).toBeUndefined();
	});

	test("a matched rule stands and is recorded", () => {
		const d = turn({ prompt: "deploy the release", rules: [{ matches: "deploy", tier: "low" }] });
		expect(d.tier).toBe("low");
		expect(d.decidingClassifier).toBe("rule");
		expect(d.isRuleMatched).toBe(true);
	});

	test("F-2: a gate-downgraded high custom rule keeps 'rule' as decidingClassifier", () => {
		const d = turn(
			{ prompt: "deploy the release", rules: [{ matches: "deploy", tier: "high" }] },
			"rule-gated",
		);
		expect(d.tier).toBe("medium");
		expect(d.decidingClassifier).toBe("rule");
		expect(d.isRuleMatched).toBe(true);
		expect(d.escalation).toBeUndefined();
	});
});

describe("routeTurnWithClassifier", () => {
	test("consults the chain for ordinary turns and skips it for sticky ones", async () => {
		let calls = 0;
		const mk = (sourceId: string): TierClassifier => {
			const classify = async (): Promise<ClassifierOutcome> => {
				calls += 1;
				return { status: "ok", tier: "high", confidenceScore: 0.2 };
			};
			return {
				name: "stub",
				sourceId,
				endpoint: `endpoint-${sourceId}`,
				model: `model-${sourceId}`,
				provenance: registerHostProvenance(
					sourceId,
					`endpoint-${sourceId}`,
					`model-${sourceId}`,
					classify,
				),
				classify,
			};
		};
		const chain = new ClassifierChain([mk("src-a"), mk("src-b")]);
		const first = await routeTurnWithClassifier({ prompt: "hard" }, chain, cfg, { id: "a1" });
		expect(first.tier).toBe("high");
		expect(calls).toBe(2);
		const sticky = await routeTurnWithClassifier(
			{ prompt: "log", trailingToolResult: true, previousDecision: first },
			chain,
			cfg,
			{ id: "a2" },
		);
		expect(sticky.decidingClassifier).toBe("sticky");
		expect(calls).toBe(2);
		const spawnClass: RouteRequestClass = "subagent";
		const spawn = await routeTurnWithClassifier(
			{ prompt: "hard", requestClass: spawnClass },
			chain,
			cfg,
			{ id: "a3" },
		);
		expect(spawn.tier).toBe("low");
		expect(calls).toBe(2);
	});

	test("a continuation whose high pin breaks stickiness consults the classifier and can earn Wonder", async () => {
		let calls = 0;
		const mk = (sourceId: string): TierClassifier => {
			const classify = async (): Promise<ClassifierOutcome> => {
				calls += 1;
				return { status: "ok" as const, tier: "high" as const, confidenceScore: 0.2 };
			};
			return {
				name: "stub",
				sourceId,
				endpoint: `endpoint-${sourceId}`,
				model: `model-${sourceId}`,
				provenance: registerHostProvenance(
					sourceId,
					`endpoint-${sourceId}`,
					`model-${sourceId}`,
					classify,
				),
				classify,
			};
		};
		const chain = new ClassifierChain([mk("src-a"), mk("src-b")]);
		const previous = turn({ prompt: "What is TEI?" }, "prev-low");
		const d = await routeTurnWithClassifier(
			{ prompt: "log", trailingToolResult: true, previousDecision: previous, pinnedTier: "high" },
			chain,
			cfg,
			{ id: "pin-high" },
		);
		expect(calls).toBe(2);
		expect(d.tier).toBe("high");
		expect(d.decidingClassifier).toBe("pin");
		expect(d.escalation?.confidenceScore).toBe(0.2);
	});

	test("an empty chain leaves heuristics as the live path", async () => {
		const d = await routeTurnWithClassifier(
			{ prompt: "What port does it listen on?" },
			new ClassifierChain([]),
			cfg,
			{ id: "a4" },
		);
		expect(d.tier).toBe("low");
		expect(d.decidingClassifier).toBe("heuristics");
	});
});

describe("tier config", () => {
	test("the tier vocabulary is exactly low/medium/high and the defaults are the settled models", () => {
		expect(ROUTER_TIERS).toEqual(["low", "medium", "high"]);
		expect(DEFAULT_TIER_MODELS.high.label).toBe("Muse Wonder");
		expect(DEFAULT_TIER_MODELS.medium.label).toBe("Muse Ember 1.1");
		expect(DEFAULT_TIER_MODELS.low.label).toBe("Muse Spark 1.3");
	});

	test("tiers map to the settled Muse models", () => {
		expect(turn({ prompt: "x", requestClass: "subagent" }).model).toBe(
			"muse-code/muse-spark-1.3-contributor",
		);
		expect(turn({ prompt: "x", reason: "direct" }).model).toBe("muse-code/muse-ember-1.1");
		expect(turn({ prompt: "x", classifier: ok("high", 0.1) }).model).toBe(
			"muse-code/muse-wonder-full-1.0-contributor",
		);
	});
});

describe("F-1/F-2: fail-closed Wonder inheritance and sticky re-derivation", () => {
	test("F-8/F-5: ledger is FIFO-bounded past MAX; an evicted genuine trace restores via its MAC", async () => {
		const { restoreIssuedWonderTraces } = await import("./router.ts");
		// F-5: restore requires a host secret; issue under a keyed config.
		const keyed = { ...cfg, wonderTraceKey: "test-host-secret" };
		const first = routeTurn({ prompt: "hard", classifier: ok("high", 0.2) }, keyed, {
			id: "early-wonder",
			now: 42,
		});
		for (let i = 0; i < MAX_ISSUED_WONDER_TRACES + 100; i++) {
			turn({ prompt: "hard", classifier: ok("high", 0.2) }, `later-wonder-${i}`);
		}
		// Bounded: the oldest trace was FIFO-evicted from the ledger.
		expect(hasIssuedWonderTrace(first)).toBe(false);
		// A persisted (JSON round-tripped) genuine record restores by MAC.
		const persisted = JSON.parse(JSON.stringify(first)) as typeof first;
		// No host secret configured: fails closed even for a genuine MAC.
		expect(restoreIssuedWonderTraces([persisted], cfg)).toBe(0);
		expect(restoreIssuedWonderTraces([persisted], keyed)).toBe(1);
		expect(hasIssuedWonderTrace(first)).toBe(true);
		const cont = turn(
			{ prompt: "log", trailingToolResult: true, previousDecision: first },
			"early-cont",
		);
		expect(cont.tier).toBe("high");
		expect(cont.escalationId).toBe(first.escalationId);
	});

	test("F-4: default-config trace restores in-process by MAC", async () => {
		const { restoreIssuedWonderTraces } = await import("./router.ts");
		const wonder = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "default-mac-wonder");
		const persisted = JSON.parse(JSON.stringify(wonder)) as typeof wonder;
		expect(restoreIssuedWonderTraces([persisted], cfg)).toBe(1);
	});

	test("round-10 F-3/F-4: audited ledger is bounded; default-key persisted trace restores by MAC", async () => {
		const { hasAuditedWonderTrace, restoreIssuedWonderTraces } = await import("./router.ts");
		const first = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "bounded-audit-first");
		for (let i = 0; i < MAX_ISSUED_WONDER_TRACES + 100; i++) {
			turn({ prompt: "hard", classifier: ok("high", 0.2) }, `bounded-audit-${i}`);
		}
		// F-4: both ledgers evict FIFO past the cap.
		expect(hasAuditedWonderTrace(first)).toBe(false);
		expect(hasIssuedWonderTrace(first)).toBe(false);
		// F-3: the stable default key verifies the persisted MAC after eviction.
		const persisted = JSON.parse(JSON.stringify(first)) as typeof first;
		expect(restoreIssuedWonderTraces([persisted], cfg)).toBe(1);
		expect(hasAuditedWonderTrace(first)).toBe(true);
	});

	test("round-11 F-1/F-6: no shipped trace key; repeated restore is stable", async () => {
		const { restoreIssuedWonderTraces } = await import("./router.ts");
		expect(cfg.wonderTraceKey).toBeUndefined();
		const wonder = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "round11-default-mac");
		const persisted = JSON.parse(JSON.stringify(wonder));
		for (let i = 0; i < 3; i++) {
			expect(restoreIssuedWonderTraces([persisted], cfg)).toBe(1);
		}
		expect(hasIssuedWonderTrace(persisted)).toBe(true);
	});

	test("F-4: one escalation cannot be perpetuated past the hop cap or TTL", () => {
		let prev = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "hop-creator");
		let sawDowngrade = false;
		for (let i = 0; i < MAX_WONDER_INHERITANCE_HOPS + 5; i++) {
			prev = turn({ prompt: "log", trailingToolResult: true, previousDecision: prev }, `hop-${i}`);
			if (prev.tier === "medium") sawDowngrade = true;
		}
		expect(sawDowngrade).toBe(true);
		expect(prev.tier).toBe("medium");
		const creator = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "ttl-creator");
		const stale = routeTurn(
			{
				prompt: "log",
				trailingToolResult: true,
				previousDecision: creator,
				classifier: unavailable,
			},
			cfg,
			{ id: "ttl-heir", now: 42 + WONDER_INHERITANCE_TTL_MS + 1 },
		);
		expect(stale.tier).toBe("medium");
		expect(stale.escalationId).toBeUndefined();
	});

	test("forged escalationId with no genuine record downgrades sticky and direct", () => {
		const wonder = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "fw");
		const forged = { ...wonder, escalation: undefined, escalationId: "esc-x" };
		expect(
			turn({ prompt: "log", trailingToolResult: true, previousDecision: forged }, "fs").tier,
		).toBe("medium");
		expect(turn({ prompt: "summary", reason: "direct", previousDecision: forged }, "fd").tier).toBe(
			"medium",
		);
		const mismatched = { ...wonder, id: "other", escalationId: "esc-x" };
		expect(
			turn({ prompt: "log", trailingToolResult: true, previousDecision: mismatched }, "fs2").tier,
		).toBe("medium");
		const badScore = {
			...wonder,
			escalation: wonder.escalation ? { ...wonder.escalation, confidenceScore: 0.99 } : undefined,
		};
		expect(
			turn({ prompt: "log", trailingToolResult: true, previousDecision: badScore }, "fs3").tier,
		).toBe("medium");
	});

	test("F-4: separator-shifted mutated copy does not match the issued fingerprint", () => {
		const wonder = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "sep-wonder");
		const heir = turn(
			{ prompt: "log", trailingToolResult: true, previousDecision: wonder },
			"sep-heir",
		);
		const sep = String.fromCharCode(31);
		const mutated = {
			...heir,
			model: `${heir.model}${sep}${heir.modelLabel}`,
			modelLabel: heir.phase,
			phase: heir.decidingClassifier as never,
			decidingClassifier: heir.escalationId as never,
			escalationId: heir.inheritedFromId,
			inheritedFromId: String(heir.stickinessOverride),
			stickinessOverride: String(heir.timestamp) as never,
			timestamp: "" as never,
		};
		expect(hasIssuedWonderTrace(mutated)).toBe(false);
		expect(hasIssuedWonderTrace(heir)).toBe(true);
	});

	test("genuine sticky-of-sticky chain still inherits Wonder", () => {
		const wonder = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "gw");
		const s1 = turn({ prompt: "log", trailingToolResult: true, previousDecision: wonder }, "gs1");
		const s2 = turn({ prompt: "log", trailingToolResult: true, previousDecision: s1 }, "gs2");
		expect(s2.tier).toBe("high");
		expect(s2.escalationId).toBe(wonder.escalationId);
	});

	test("F-8: a previous record mutated to a foreign model/phase does not inherit Wonder", () => {
		const wonder = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "mw");
		const stale = {
			...wonder,
			model: "foreign/model-x",
			modelLabel: "Foreign Wonder",
			phase: "lightweight" as const,
		};
		const d = turn({ prompt: "log", trailingToolResult: true, previousDecision: stale }, "ms");
		expect(d.tier).toBe("medium");
		expect(d.escalationId).toBeUndefined();
	});

	test("F-6: reasoning/isBudgetForced/isRuleMatched mutations break the issued fingerprint", () => {
		const wonder = turn({ prompt: "hard", classifier: ok("high", 0.2) }, "fp-wonder");
		expect(hasIssuedWonderTrace(wonder)).toBe(true);
		for (const mutated of [
			{ ...wonder, reasoning: "forged reasoning" },
			{ ...wonder, isBudgetForced: true },
			{ ...wonder, isRuleMatched: true },
		]) {
			expect(hasIssuedWonderTrace(mutated)).toBe(false);
			expect(
				turn(
					{ prompt: "log", trailingToolResult: true, previousDecision: mutated },
					`fp-heir-${mutated.reasoning}-${String(mutated.isBudgetForced)}-${String(mutated.isRuleMatched)}`,
				).tier,
			).toBe("medium");
		}
	});

	test("F-1: fabricated strict creator + first-hop heir from restored records cannot inherit Wonder", async () => {
		const { restoreIssuedWonderTraces } = await import("./router.ts");
		const forgedCreator = {
			id: "forged1",
			tier: "high" as const,
			phase: "planning" as const,
			modelLabel: "Muse Wonder",
			model: "muse-code/muse-wonder-full-1.0-contributor",
			decidingClassifier: "classifier+confidence" as const,
			reasoning: "x",
			signals: {
				heuristicTier: null,
				heuristicRule: null,
				classifierTier: "high" as const,
				classifierStatus: "ok" as const,
				confidenceScore: 0.1,
			},
			stickinessOverride: false,
			timestamp: 1,
			escalation: {
				id: "esc-forged1",
				classifierTier: "high" as const,
				confidenceScore: 0.1,
				decisionId: "forged1",
				at: 1,
			},
			escalationId: "esc-forged1",
		};
		const forgedHeir = {
			...forgedCreator,
			id: "forged2",
			escalation: undefined,
			escalationId: "esc-forged1",
			inheritedFromId: "forged1",
			decidingClassifier: "sticky" as const,
		};
		expect(restoreIssuedWonderTraces([forgedCreator, forgedHeir], cfg)).toBe(0);
		expect(
			turn({ prompt: "log", trailingToolResult: true, previousDecision: forgedHeir }, "fh").tier,
		).toBe("medium");
		expect(
			turn({ prompt: "log", trailingToolResult: true, previousDecision: forgedCreator }, "fc").tier,
		).toBe("medium");
	});
});
