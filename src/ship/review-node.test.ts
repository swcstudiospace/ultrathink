// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * ULTRATHINK-50/51/52/54/55: the review continuum node - one node per PR
 * head, phases folded by the kernel machine, the record serialised into
 * the verdict comment and marked on the verdict check for the host store.
 */
import { describe, expect, test } from "bun:test";
import {
	appendNodeEvent,
	applyPhaseEvent,
	approveReviewGate,
	buildReviewNodeCheckText,
	ensureReviewNode,
	escalateReviewNode,
	gateReviewNode,
	holdReviewNode,
	landReviewNode,
	latestNode,
	nodeForHead,
	parseReviewNodeCheckText,
	parseReviewNodeLog,
	renderReviewNodeLog,
	REVIEW_HELD_REASONS,
	REVIEW_NODE_CHECK_PREFIX,
	REVIEW_NODE_MARKER,
	reviewNodeGateQuestion,
	reviewNodeHoldReason,
	reviewNodeKey,
	reviewNodePhase,
	serialiseReviewNodeLog,
	type ReviewNode,
	type ReviewNodeLog,
	type ReviewNodeTransition,
} from "./review-node.ts";

const T0 = "2026-12-28T00:00:00.000Z";
const T1 = "2026-12-28T00:01:00.000Z";
const T2 = "2026-12-28T00:02:00.000Z";
const T3 = "2026-12-28T00:03:00.000Z";
const T4 = "2026-12-28T00:04:00.000Z";

function freshLog(): { log: ReviewNodeLog; node: ReturnType<typeof ensureReviewNode> } {
	const log: ReviewNodeLog = { repo: "swcstudiospace/claude-ultrathink", pr: 625, nodes: [] };
	const node = ensureReviewNode(log, { headSha: "aaaa1111", at: T0 });
	return { log, node };
}

describe("review node lifecycle (ULTRATHINK-51/52)", () => {
	test("a head opens proposed, activates, records rounds, and lands only with evidence", () => {
		const { node } = freshLog();
		expect(reviewNodePhase(node)).toBe("proposed");
		applyPhaseEvent(node, { type: "ACTIVATE", at: T1 }, { actor: "driver" });
		appendNodeEvent(node, {
			event: "round",
			actor: "driver",
			at: T2,
			evidence: "round 1 driver score 4.5/5",
		});
		expect(reviewNodePhase(node)).toBe("active");
		landReviewNode(node, { at: T3, evidence: "driver score 5/5; merge armed at aaaa1111" });
		expect(reviewNodePhase(node)).toBe("landed");
		// landed is final: the kernel refuses to reopen it.
		expect(() => applyPhaseEvent(node, { type: "ACTIVATE", at: T4 }, { actor: "driver" })).toThrow(
			/refused/,
		);
	});

	test("LAND without an evidence reference is refused and changes nothing", () => {
		const { node } = freshLog();
		applyPhaseEvent(node, { type: "ACTIVATE", at: T1 }, { actor: "driver" });
		expect(() => landReviewNode(node, { at: T2, evidence: "" })).toThrow(/refused/);
		expect(reviewNodePhase(node)).toBe("active");
	});

	test("an illegal transition (LAND from proposed) is refused", () => {
		const { node } = freshLog();
		expect(() => landReviewNode(node, { at: T1, evidence: "score 5/5" })).toThrow(/refused/);
		expect(reviewNodePhase(node)).toBe("proposed");
	});

	test("a held node names its reason kind and resumes to its origin phase", () => {
		const { node } = freshLog();
		applyPhaseEvent(node, { type: "ACTIVATE", at: T1 }, { actor: "driver" });
		holdReviewNode(node, {
			at: T2,
			reason: "cycling",
			detail: "finding F-2 (src/a.ts:1) repeated across 2 rounds at 4.5/5",
		});
		expect(reviewNodePhase(node)).toBe("held");
		expect(reviewNodeHoldReason(node)).toBe("cycling");
		applyPhaseEvent(node, { type: "RESUME", at: T3 }, { actor: "driver" });
		expect(reviewNodePhase(node)).toBe("active");
	});

	test("an owner waiver gates the node and the approval returns it to active", () => {
		const { node } = freshLog();
		applyPhaseEvent(node, { type: "ACTIVATE", at: T1 }, { actor: "driver" });
		gateReviewNode(node, { at: T2, question: "waive F-1? (owner disposition)" });
		expect(reviewNodePhase(node)).toBe("gated");
		expect(reviewNodeGateQuestion(node)).toContain("waive F-1");
		approveReviewGate(node, { at: T3, waiver: "waived by @owner: accepted risk" });
		expect(reviewNodePhase(node)).toBe("active");
		landReviewNode(node, { at: T4, evidence: "driver score 5/5 after waiver" });
		expect(reviewNodePhase(node)).toBe("landed");
	});
});

describe("supersession across heads (ULTRATHINK-51)", () => {
	test("a new head holds a still-open prior node and leaves a landed node final", () => {
		const log: ReviewNodeLog = { repo: "o/r", pr: 7, nodes: [] };
		const first = ensureReviewNode(log, { headSha: "head0001", at: T0 });
		applyPhaseEvent(first, { type: "ACTIVATE", at: T1 }, { actor: "driver" });
		const second = ensureReviewNode(log, { headSha: "head0002", at: T2 });
		expect(reviewNodePhase(first)).toBe("held");
		expect(reviewNodeHoldReason(first)).toBe("superseded");
		expect(second.headSha).toBe("head0002");
		expect(latestNode(log)).toBe(second);
		// Re-ensuring the same head returns the same node, no duplicate.
		expect(ensureReviewNode(log, { headSha: "head0002", at: T3 })).toBe(second);
		expect(log.nodes).toHaveLength(2);
		expect(nodeForHead(log, "head0001")).toBe(first);
	});
});

describe("tier escalation record (ULTRATHINK-54)", () => {
	test("escalation moves the tier and records the trigger as evidence", () => {
		const { node } = freshLog();
		applyPhaseEvent(node, { type: "ACTIVATE", at: T1 }, { actor: "driver" });
		escalateReviewNode(node, {
			at: T2,
			toTier: 1,
			evidence: "2 unresolved rounds below 5/5",
		});
		expect(node.tier).toBe(1);
		expect(node.transitions.at(-1)?.event).toBe("escalate");
		expect(reviewNodePhase(node)).toBe("active");
	});
});

describe("serialisation (ULTRATHINK-51)", () => {
	test("the comment block and the check text round-trip the same log", () => {
		const { log, node } = freshLog();
		applyPhaseEvent(node, { type: "ACTIVATE", at: T1 }, { actor: "driver" });
		holdReviewNode(node, { at: T2, reason: "converge_stop", detail: "no progress at 4/5" });
		const body = `verdict text\n${serialiseReviewNodeLog(log)}\n`;
		const fromComment = parseReviewNodeLog(body);
		expect(fromComment).toEqual(log);
		const fromCheck = parseReviewNodeCheckText(
			`some output\n${buildReviewNodeCheckText(log)}\nmore`,
		);
		expect(fromCheck).toEqual(log);
		if (fromComment) {
			expect(reviewNodePhase(fromComment.nodes[0]!)).toBe("held");
			expect(reviewNodeHoldReason(fromComment.nodes[0]!)).toBe("converge_stop");
		}
	});

	test("malformed or key-tampered payloads parse to undefined", () => {
		expect(parseReviewNodeLog("no marker here")).toBeUndefined();
		expect(parseReviewNodeCheckText("nothing")).toBeUndefined();
		const { log } = freshLog();
		const tampered = {
			...log,
			nodes: log.nodes.map((n) => ({ ...n, key: "forged#key@x" })),
		};
		const text = `muse:review-node:v1 ${Buffer.from(JSON.stringify(tampered)).toString("base64")}`;
		expect(parseReviewNodeCheckText(text)).toBeUndefined();
	});
});

describe("render (ULTRATHINK-51)", () => {
	test("the render shows the latest node's phase, tier and history", () => {
		const { log, node } = freshLog();
		applyPhaseEvent(node, { type: "ACTIVATE", at: T1 }, { actor: "driver" });
		appendNodeEvent(node, { event: "round", actor: "driver", at: T2, evidence: "score 5/5" });
		landReviewNode(node, { at: T3, evidence: "driver score 5/5" });
		const lines = renderReviewNodeLog(log);
		expect(lines[0]).toContain("**landed**");
		expect(lines.join("\n")).toContain("round");
		expect(lines.join("\n")).toContain("LAND -> landed");
	});
});

describe("review node public constants", () => {
	test("the held reasons, key format and markers are the module contract", () => {
		expect(REVIEW_HELD_REASONS).toEqual([
			"converge_stop",
			"cycling",
			"silent_round",
			"degraded",
			"blocked",
			"failed",
		]);
		expect(reviewNodeKey("o/r", 7, "aaaa1111")).toBe("o/r#7@aaaa1111");
		expect(REVIEW_NODE_MARKER).toBe("muse-review-node");
		expect(REVIEW_NODE_CHECK_PREFIX).toBe("muse:review-node:v1 ");
	});
});

describe("review node decode strictness (F-3/F-4/F-11)", () => {
	const asCheckText = (value: unknown) =>
		`${REVIEW_NODE_CHECK_PREFIX}${Buffer.from(JSON.stringify(value)).toString("base64")}`;
	const validNode: ReviewNode = {
		key: "o/r#7@aaaa1111",
		repo: "o/r",
		pr: 7,
		headSha: "aaaa1111",
		tier: 0,
		transitions: [
			{
				at: T0,
				actor: "driver",
				event: "proposed",
				to: "proposed",
				evidence: "head aaaa1111 seen",
			},
			{ at: T1, actor: "driver", event: "ACTIVATE", from: "proposed", to: "active" },
		],
	};
	const validLog: ReviewNodeLog = { repo: "o/r", pr: 7, nodes: [validNode] };

	test("a well-formed log parses", () => {
		expect(parseReviewNodeCheckText(asCheckText(validLog))).toEqual(validLog);
	});

	test("identity fields are bounded and integral", () => {
		expect(parseReviewNodeCheckText(asCheckText({ ...validLog, pr: -1 }))).toBeUndefined();
		expect(parseReviewNodeCheckText(asCheckText({ ...validLog, pr: 7.5 }))).toBeUndefined();
		expect(parseReviewNodeCheckText(asCheckText({ ...validLog, repo: "" }))).toBeUndefined();
		expect(
			parseReviewNodeCheckText(asCheckText({ ...validLog, nodes: [{ ...validNode, tier: -1 }] })),
		).toBeUndefined();
		expect(
			parseReviewNodeCheckText(asCheckText({ ...validLog, nodes: [{ ...validNode, tier: 0.5 }] })),
		).toBeUndefined();
		expect(
			parseReviewNodeCheckText(
				asCheckText({ ...validLog, nodes: [{ ...validNode, headSha: "" }] }),
			),
		).toBeUndefined();
	});

	test("a node is bound to the log's repo and PR, and keys are unique", () => {
		const foreign = { ...validNode, pr: 999, key: "o/r#999@aaaa1111" };
		expect(
			parseReviewNodeCheckText(asCheckText({ ...validLog, nodes: [foreign] })),
		).toBeUndefined();
		const otherRepo = { ...validNode, repo: "o/other", key: "o/other#7@aaaa1111" };
		expect(
			parseReviewNodeCheckText(asCheckText({ ...validLog, nodes: [otherRepo] })),
		).toBeUndefined();
		expect(
			parseReviewNodeCheckText(asCheckText({ ...validLog, nodes: [validNode, validNode] })),
		).toBeUndefined();
	});

	test("transition fields must be bounded strings when present", () => {
		const badEvidence = {
			...validNode,
			transitions: [validNode.transitions[0], { ...validNode.transitions[1], evidence: 42 }],
		};
		expect(
			parseReviewNodeCheckText(asCheckText({ ...validLog, nodes: [badEvidence] })),
		).toBeUndefined();
	});

	test("a history the kernel machine cannot reproduce is refused", () => {
		// LAND straight out of proposed: the machine refuses it, so a log
		// claiming it was tampered with after the fact.
		const tampered = {
			...validNode,
			transitions: [
				validNode.transitions[0],
				{
					at: T1,
					actor: "driver",
					event: "LAND",
					from: "proposed",
					to: "landed",
					note: "driver score 5/5",
				},
			],
		};
		expect(
			parseReviewNodeCheckText(asCheckText({ ...validLog, nodes: [tampered] })),
		).toBeUndefined();
		// An ACTIVATE whose recorded endpoint disagrees with the machine.
		const divergent = {
			...validNode,
			transitions: [
				validNode.transitions[0],
				{ at: T1, actor: "driver", event: "ACTIVATE", from: "proposed", to: "held" },
			],
		};
		expect(
			parseReviewNodeCheckText(asCheckText({ ...validLog, nodes: [divergent] })),
		).toBeUndefined();
	});
});

describe("review node supersession (F-5)", () => {
	test("a new head holds a still-proposed prior node, recording supersession once", () => {
		const log: ReviewNodeLog = { repo: "o/r", pr: 7, nodes: [] };
		const first = ensureReviewNode(log, { headSha: "head0001", at: T0 });
		expect(reviewNodePhase(first)).toBe("proposed");
		ensureReviewNode(log, { headSha: "head0002", at: T1 });
		expect(reviewNodePhase(first)).toBe("held");
		expect(reviewNodeHoldReason(first)).toBe("superseded");
		ensureReviewNode(log, { headSha: "head0003", at: T2 });
		expect(first.transitions.filter((t) => t.event === "superseded")).toHaveLength(1);
	});

	test("superseding an already-held node records the event but keeps its hold reason", () => {
		const log: ReviewNodeLog = { repo: "o/r", pr: 7, nodes: [] };
		const first = ensureReviewNode(log, { headSha: "head0001", at: T0 });
		applyPhaseEvent(first, { type: "ACTIVATE", at: T1 }, { actor: "driver" });
		holdReviewNode(first, { at: T2, reason: "cycling", detail: "same tree twice" });
		ensureReviewNode(log, { headSha: "head0002", at: T3 });
		expect(reviewNodePhase(first)).toBe("held");
		expect(reviewNodeHoldReason(first)).toBe("cycling");
		expect(first.transitions.some((t) => t.event === "superseded")).toBe(true);
	});
});

describe("review node decode binding (F-16/F-18)", () => {
	const asCheckText = (value: unknown) =>
		`${REVIEW_NODE_CHECK_PREFIX}${Buffer.from(JSON.stringify(value)).toString("base64")}`;
	const nodeFor = (headSha: string, transitions: ReviewNodeTransition[], tier = 0): ReviewNode => ({
		key: `o/r#7@${headSha}`,
		repo: "o/r",
		pr: 7,
		headSha,
		tier,
		transitions,
	});
	const opened: ReviewNodeTransition[] = [
		{ at: T0, actor: "driver", event: "proposed", to: "proposed", evidence: "seen" },
		{ at: T1, actor: "driver", event: "ACTIVATE", from: "proposed", to: "active" },
	];

	test("the tier must equal the recorded escalation count", () => {
		const log = { repo: "o/r", pr: 7, nodes: [nodeFor("aaaa1111", opened)] };
		expect(parseReviewNodeCheckText(asCheckText(log))).toEqual(log);
		// Tier asserted without the escalation history that raises it.
		const inflated = { repo: "o/r", pr: 7, nodes: [nodeFor("aaaa1111", opened, 2)] };
		expect(parseReviewNodeCheckText(asCheckText(inflated))).toBeUndefined();
		// One recorded escalation carries tier 1.
		const escalated = {
			repo: "o/r",
			pr: 7,
			nodes: [
				nodeFor(
					"aaaa1111",
					[...opened, { at: T2, actor: "driver", event: "escalate", evidence: "tier 0 -> 1: x" }],
					1,
				),
			],
		};
		expect(parseReviewNodeCheckText(asCheckText(escalated))).toEqual(escalated);
	});

	test("only the latest node may be mid-flight", () => {
		const latest = nodeFor("bbbb2222", opened);
		// An earlier node still active, never superseded: not a history
		// the driver produces once a newer head has opened.
		const smuggled = { repo: "o/r", pr: 7, nodes: [nodeFor("aaaa1111", opened), latest] };
		expect(parseReviewNodeCheckText(asCheckText(smuggled))).toBeUndefined();
		// The same earlier node carrying its supersession parses.
		const superseded = {
			repo: "o/r",
			pr: 7,
			nodes: [
				nodeFor("aaaa1111", [
					...opened,
					{ at: T2, actor: "driver", event: "superseded", evidence: "head bbbb2222 opened" },
				]),
				latest,
			],
		};
		expect(parseReviewNodeCheckText(asCheckText(superseded))).toEqual(superseded);
	});
});

describe("review node rendering (F-14)", () => {
	test("record text is one line and markdown-inert", () => {
		const { log, node } = freshLog();
		applyPhaseEvent(node, { type: "ACTIVATE", at: T1 }, { actor: "driver" });
		appendNodeEvent(node, {
			event: "round",
			actor: "driver",
			at: T2,
			evidence: "waived by @owner\n- fake LAND -> landed [click](https://example.invalid) `x`",
		});
		const lines = renderReviewNodeLog(log);
		const joined = lines.join("\n");
		expect(joined).not.toContain("@owner");
		expect(joined).not.toContain("[click]");
		expect(joined).not.toContain("`x`");
		// The forged second line never materialised as its own history line:
		// the evidence lives inside exactly one transition line.
		expect(lines.filter((line) => line.includes("fake LAND"))).toHaveLength(1);
	});

	test("timestamps, event names and head SHAs render inertly too (F-15/F-17)", () => {
		const { log, node } = freshLog();
		appendNodeEvent(node, {
			event: "*boom*_now",
			actor: "driver",
			at: "2026-12-28 `x`",
			evidence: "plain",
		});
		const lines = renderReviewNodeLog(log);
		const joined = lines.join("\n");
		expect(joined).not.toContain("*boom*");
		expect(joined).not.toContain("`x`");
		expect(joined).toContain("\\*boom\\*\\_now");
	});
	test("a recorded backslash cannot neutralise the escapes (F-20 CodeQL facet)", () => {
		const { log, node } = freshLog();
		appendNodeEvent(node, {
			event: "round",
			actor: "driver",
			at: T2,
			// The recorded text carries its own backslash escapes plus a
			// trailing lone backslash. If the renderer escaped * and _
			// without escaping the backslash first, a recorded \* would be
			// indistinguishable from the renderer's own \* escape.
			evidence: "claimed \\*waived\\* and \\_done\\_ \\",
		});
		const lines = renderReviewNodeLog(log);
		const joined = lines.join("\n");
		// Every recorded backslash is itself escaped (doubled), and the
		// renderer's own escapes for * and _ follow it, so the line shows
		// \\\* (escaped backslash + escaped star) for a recorded \*.
		expect(joined).toContain("claimed \\\\\\*waived\\\\\\*");
		expect(joined).toContain("\\\\\\_done\\\\\\_");
		expect(joined).not.toContain("claimed \\*waived");
		// Angle brackets become HTML entities too (round-3 F-4 on PR
		// #751, entity form per round-5 F-5): a recorded field cannot
		// open or close an HTML comment, and no raw < or > survives.
		appendNodeEvent(node, {
			event: "round",
			actor: "driver",
			at: T3,
			evidence: "breakout <!-- muse-review-node --> and ~~struck~~ attempt",
		});
		const joined2 = renderReviewNodeLog(log).join("\n");
		expect(joined2).toContain("&lt;!-- muse-review-node --&gt;");
		expect(joined2).not.toContain("<");
		expect(joined2).toContain("\\~\\~struck\\~\\~");
		// A recorded entity renders verbatim, never decoded (round-6
		// F-7 on PR #751): the & is escaped before the entity replaces
		// above it in the chain run.
		appendNodeEvent(node, {
			event: "round",
			actor: "driver",
			at: T4,
			evidence: "recorded entity &lt;tag&gt; stays text",
		});
		const joined3 = renderReviewNodeLog(log).join("\n");
		expect(joined3).toContain("&amp;lt;tag&amp;gt;");
		expect(joined2).not.toContain("<!-- muse-review-node -->");
	});
});
