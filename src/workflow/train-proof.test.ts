// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	evidenceSection,
	trainBlocksShip,
	trainSection,
	withEvidence,
	withTrain,
	type CiReceipt,
	type CompletionReport,
} from "../completion-report.ts";
import type { EvidenceStatus } from "../gateway/evidence.ts";
import { refusalCodeForMessage } from "./gates.ts";
import {
	attemptPhase,
	confirmShip,
	recordAudit,
	resetPhaseLoopStateForTests,
	type AuditRecord,
	type OverrideDecision,
	type PhaseName,
	type RuntimeConnectedCheck,
	type ShipConfirmationInput,
} from "./phase-loop.ts";
import {
	assessTrainProof,
	buildCloseout,
	ciVerdictHashOf,
	closeoutHashOf,
	verifyInclusionProof,
	type Closeout,
	type TrainCitation,
	type TrainProof,
} from "./train-proof.ts";

const AT = "2026-12-07T09:00:00.000Z";

const RECEIPTS: CiReceipt[] = [
	{ number: 415, state: "MERGED", headSha: "9b7cbc75", checks: "passing", readAt: AT },
	{ number: 416, state: "MERGED", headSha: "1f08bd65", checks: "passing", readAt: AT },
];

function ultrathinkCloseout(): Closeout {
	return buildCloseout({
		project: "claude-ultrathink",
		milestone: "Loop Contract - FSM Program (UT-1..UT-10)",
		treeHash: "tree-aaa",
		ciReceipts: RECEIPTS,
	});
}

function siblingCloseout(project: string, treeHash: string): Closeout {
	return buildCloseout({ project, milestone: "fsm-program", treeHash, ciReceipts: [] });
}

function hashPair(left: string, right: string): string {
	return createHash("sha256")
		.update(Buffer.concat([Buffer.from(left, "hex"), Buffer.from(right, "hex")]))
		.digest("hex");
}

interface FixtureTree {
	leaves: Closeout[];
	root: string;
	citationFor(position: number): TrainCitation;
}

/** A four-project fixture tree: this repo's closeout plus three fixture siblings, Merkle-joined. */
function fixtureTree(): FixtureTree {
	const leaves = [
		ultrathinkCloseout(),
		siblingCloseout("agent-substrate", "tree-bbb"),
		siblingCloseout("agent-swarm", "tree-ccc"),
		siblingCloseout("agent-realm", "tree-ddd"),
	];
	const hashes = leaves.map((leaf) => leaf.closeoutHash);
	const left = hashPair(hashes[0] as string, hashes[1] as string);
	const right = hashPair(hashes[2] as string, hashes[3] as string);
	const root = hashPair(left, right);
	const proofs: string[][] = [
		[hashes[1] as string, right],
		[hashes[0] as string, right],
		[hashes[3] as string, left],
		[hashes[2] as string, left],
	];
	return {
		leaves,
		root,
		citationFor(position: number): TrainCitation {
			return {
				jointRoot: root,
				position,
				inclusionProof: proofs[position] as string[],
				verificationEntryPoint: "substrate loop anchor (SB-6)",
			};
		},
	};
}

describe("closeout hash (SPE-45195)", () => {
	test("the record carries the train format field for field and hashes deterministically", () => {
		const closeout = ultrathinkCloseout();
		expect(closeout.record.project).toBe("claude-ultrathink");
		expect(closeout.record.milestone).toBe("Loop Contract - FSM Program (UT-1..UT-10)");
		expect(closeout.record.treeHash).toBe("tree-aaa");
		expect(closeout.record.ciVerdictHash).toBe(ciVerdictHashOf(RECEIPTS));
		expect(closeout.closeoutHash).toBe(closeoutHashOf(closeout.record));
		expect(ultrathinkCloseout().closeoutHash).toBe(closeout.closeoutHash);
	});

	test("every field is load-bearing: changing any one changes the hash", () => {
		const base = ultrathinkCloseout();
		const byTree = buildCloseout({
			project: "claude-ultrathink",
			milestone: base.record.milestone,
			treeHash: "tree-zzz",
			ciReceipts: RECEIPTS,
		});
		const byMilestone = buildCloseout({
			project: "claude-ultrathink",
			milestone: "another milestone",
			treeHash: "tree-aaa",
			ciReceipts: RECEIPTS,
		});
		const byVerdict = buildCloseout({
			project: "claude-ultrathink",
			milestone: base.record.milestone,
			treeHash: "tree-aaa",
			ciReceipts: RECEIPTS.map((receipt) => ({ ...receipt, checks: "failing" as const })),
		});
		expect(byTree.closeoutHash).not.toBe(base.closeoutHash);
		expect(byMilestone.closeoutHash).not.toBe(base.closeoutHash);
		expect(byVerdict.closeoutHash).not.toBe(base.closeoutHash);
	});

	test("the verdict hash ignores receipt order and read stamps", () => {
		const reordered = [...RECEIPTS].reverse();
		const restamped = RECEIPTS.map((receipt) => ({
			...receipt,
			readAt: "2027-01-01T00:00:00.000Z",
		}));
		expect(ciVerdictHashOf(reordered)).toBe(ciVerdictHashOf(RECEIPTS));
		expect(ciVerdictHashOf(restamped)).toBe(ciVerdictHashOf(RECEIPTS));
	});

	test("an empty receipt set hashes as itself, never as a passing set", () => {
		expect(ciVerdictHashOf([])).not.toBe(ciVerdictHashOf(RECEIPTS));
		expect(ciVerdictHashOf([])).toBe(ciVerdictHashOf([]));
	});

	test("blank project, milestone or tree hash throws", () => {
		expect(() =>
			buildCloseout({ project: " ", milestone: "m", treeHash: "t", ciReceipts: [] }),
		).toThrow("closeout needs a project");
		expect(() =>
			buildCloseout({ project: "p", milestone: "", treeHash: "t", ciReceipts: [] }),
		).toThrow("closeout needs a milestone");
		expect(() =>
			buildCloseout({ project: "p", milestone: "m", treeHash: " ", ciReceipts: [] }),
		).toThrow("closeout needs a tree hash");
	});
});

describe("inclusion proof verification", () => {
	test("every position in the four-project tree verifies", () => {
		const tree = fixtureTree();
		for (let position = 0; position < 4; position++) {
			const leaf = tree.leaves[position] as Closeout;
			expect(verifyInclusionProof(leaf.closeoutHash, tree.citationFor(position))).toEqual({
				ok: true,
			});
		}
	});

	test("a tampered sibling and a wrong root fail with the reason named", () => {
		const tree = fixtureTree();
		const citation = tree.citationFor(0);
		const tampered: TrainCitation = {
			...citation,
			inclusionProof: [
				siblingCloseout("agent-swarm", "tree-ccc").closeoutHash,
				citation.inclusionProof[1] as string,
			],
		};
		const leaf = tree.leaves[0] as Closeout;
		const outcome = verifyInclusionProof(leaf.closeoutHash, tampered);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.reason).toContain("not the cited joint root");
		const wrongRoot = verifyInclusionProof(leaf.closeoutHash, {
			...citation,
			jointRoot: leaf.closeoutHash,
		});
		expect(wrongRoot.ok).toBe(false);
	});

	test("a one-leaf tree verifies; malformed citations fail honestly", () => {
		const leaf = ultrathinkCloseout();
		const single: TrainCitation = {
			jointRoot: leaf.closeoutHash,
			position: 0,
			inclusionProof: [],
			verificationEntryPoint: "substrate loop anchor (SB-6)",
		};
		expect(verifyInclusionProof(leaf.closeoutHash, single)).toEqual({ ok: true });
		expect(verifyInclusionProof(leaf.closeoutHash, { ...single, position: -1 }).ok).toBe(false);
		expect(verifyInclusionProof(leaf.closeoutHash, { ...single, jointRoot: "not-a-hash" }).ok).toBe(
			false,
		);
		expect(verifyInclusionProof("not-a-hash", single).ok).toBe(false);
	});
});

describe("train section of the completion report (SPE-45197)", () => {
	test("no citation reads as a dry run: computed, recorded, never blocking", () => {
		const section = trainSection(ultrathinkCloseout());
		expect(section.state).toBe("dry-run");
		expect(section.inclusion).toBe("not-cited");
		expect(section.jointRoot).toBeUndefined();
		expect(section.position).toBeUndefined();
		expect(section.blocked).toBe(false);
		expect(trainBlocksShip(section)).toBe(false);
		expect(section.closeoutHash).toBe(ultrathinkCloseout().closeoutHash);
	});

	test("a verified citation carries hash, position and entry point", () => {
		const tree = fixtureTree();
		const section = trainSection(tree.leaves[0] as Closeout, tree.citationFor(0));
		expect(section.state).toBe("cited");
		expect(section.jointRoot).toBe(tree.root);
		expect(section.position).toBe(0);
		expect(section.verificationEntryPoint).toBe("substrate loop anchor (SB-6)");
		expect(section.inclusion).toBe("verified");
		expect(section.blocked).toBe(false);
	});

	test("a failed inclusion blocks until an HTIL override records why", () => {
		const tree = fixtureTree();
		const citation: TrainCitation = {
			...tree.citationFor(0),
			jointRoot: tree.leaves[1]?.closeoutHash as string,
		};
		const closeout = tree.leaves[0] as Closeout;
		const blocked = trainSection(closeout, citation);
		expect(blocked.inclusion).toBe("failed");
		expect(blocked.blocked).toBe(true);
		expect(trainBlocksShip(blocked)).toBe(true);
		const overridden = trainSection(closeout, citation, {
			htilOverride: {
				reason: "joint root re-anchored under a new hour; citation reissued",
				at: AT,
			},
		});
		expect(overridden.blocked).toBe(false);
		expect(overridden.htilOverride?.reason).toContain("re-anchored");
		const blankOverride = trainSection(closeout, citation, {
			htilOverride: { reason: "  ", at: AT },
		});
		expect(blankOverride.blocked).toBe(true);
	});

	test("a failed joint verdict blocks even when the path verifies", () => {
		const tree = fixtureTree();
		const citation: TrainCitation = {
			...tree.citationFor(2),
			verdict: { ok: false, at: AT },
		};
		const section = trainSection(tree.leaves[2] as Closeout, citation);
		expect(section.inclusion).toBe("verified");
		expect(section.jointVerdict).toEqual({ ok: false, at: AT });
		expect(section.blocked).toBe(true);
	});

	test("one report carries both citations: the per-graph anchor and the train section", () => {
		const tree = fixtureTree();
		const status: EvidenceStatus = {
			events: 42,
			hourlyRoot: "root-hourly",
			anchorState: "anchored",
			verdict: { ok: true, at: AT },
			readAt: AT,
		};
		const base: CompletionReport = { attempts: 1 };
		const report = withTrain(
			withEvidence(base, evidenceSection(status, { now: Date.parse(AT) })),
			trainSection(tree.leaves[0] as Closeout, tree.citationFor(0)),
		);
		expect(report.evidence?.hourlyRoot).toBe("root-hourly");
		expect(report.evidence?.blocked).toBe(false);
		expect(report.train?.closeoutHash).toBe((tree.leaves[0] as Closeout).closeoutHash);
		expect(report.train?.jointRoot).toBe(tree.root);
		expect(report.train?.position).toBe(0);
	});
});

const READY = { completeUpliftCount: 1, unansweredBlockingClarifications: 0 };
const CONNECTED: RuntimeConnectedCheck = () => true;
const PASSING_AUDIT: AuditRecord = {
	id: "audit-1",
	kind: "audit",
	result: "pass",
	recordedAt: AT,
	evidenceRef: "ev-1",
};
const OWNER_OVERRIDE: OverrideDecision = {
	decisionId: "decision-1",
	owner: "ove",
	decidedAt: AT,
	reason: "anchor reissued under the next hourly root; ship on the recorded citation",
};

function evidenceFor(phase: PhaseName): Record<string, string> {
	if (phase === "Execute") return { verificationCommand: "bun test src/workflow" };
	if (phase === "Verify") return { testRunId: "run-1" };
	return {};
}

function walkToVerify(runtimeId: string): void {
	recordAudit(runtimeId, PASSING_AUDIT);
	for (const phase of ["Discuss", "Plan", "Execute", "Verify"] as PhaseName[]) {
		attemptPhase(runtimeId, { phase, ...READY, ...evidenceFor(phase) }, CONNECTED);
	}
}

function passing(): ShipConfirmationInput {
	return { afterVerify: true, audit: PASSING_AUDIT, auditId: PASSING_AUDIT.id };
}

describe("confirmShip carries the train proof (SPE-45199)", () => {
	beforeEach(() => {
		resetPhaseLoopStateForTests();
	});

	test("a verified proof closes, and the train-proof outcome is recorded", () => {
		const tree = fixtureTree();
		const proof: TrainProof = {
			closeout: tree.leaves[0] as Closeout,
			citation: tree.citationFor(0),
		};
		walkToVerify("ut8-verified");
		const outcome = confirmShip("ut8-verified", passing(), CONNECTED, undefined, {
			at: AT,
			trainProof: proof,
		});
		expect(outcome.accepted).toBe(true);
		expect(outcome.state.shipStarts).toBe(1);
		expect(outcome.state.preconditionOutcomes?.["train-proof"]).toEqual({ ok: true });
	});

	test("no proof presented: the close is exactly as before, no train-proof outcome", () => {
		walkToVerify("ut8-plain");
		const outcome = confirmShip("ut8-plain", passing(), CONNECTED, undefined, { at: AT });
		expect(outcome.accepted).toBe(true);
		expect(outcome.state.preconditionOutcomes?.["train-proof"]).toBeUndefined();
	});

	test("a failed inclusion with an audit close refuses and leaves the record unshipped", () => {
		const tree = fixtureTree();
		const citation: TrainCitation = {
			...tree.citationFor(0),
			jointRoot: (tree.leaves[1] as Closeout).closeoutHash,
		};
		const proof: TrainProof = { closeout: tree.leaves[0] as Closeout, citation };
		walkToVerify("ut8-failed");
		const outcome = confirmShip("ut8-failed", passing(), CONNECTED, undefined, {
			at: AT,
			trainProof: proof,
		});
		expect(outcome.accepted).toBe(false);
		expect(outcome.state.shipStarts).toBe(0);
		expect(outcome.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify"]);
		expect(outcome.refusals.some((reason) => reason.startsWith("train verification failed"))).toBe(
			true,
		);
		expect(
			outcome.refusals.some(
				(reason) => refusalCodeForMessage(reason) === "TRAIN_VERIFICATION_FAILED",
			),
		).toBe(true);
		// A refused transition commits nothing: the outcomes join the row only
		// when a transition commits, so no train-proof outcome is persisted.
		expect(outcome.state.preconditionOutcomes?.["train-proof"]).toBeUndefined();
	});

	test("the same failure closes by override, and the override stands recorded with its reason", () => {
		const tree = fixtureTree();
		const citation: TrainCitation = {
			...tree.citationFor(0),
			jointRoot: (tree.leaves[1] as Closeout).closeoutHash,
		};
		const proof: TrainProof = { closeout: tree.leaves[0] as Closeout, citation };
		walkToVerify("ut8-override");
		const outcome = confirmShip(
			"ut8-override",
			{ afterVerify: true, override: OWNER_OVERRIDE },
			CONNECTED,
			undefined,
			{ at: AT, trainProof: proof },
		);
		expect(outcome.accepted).toBe(true);
		expect(outcome.state.shipStarts).toBe(1);
		expect(outcome.state.closedBy?.kind).toBe("override");
		expect(outcome.state.overrides?.[0]?.reason).toBe(OWNER_OVERRIDE.reason);
	});

	test("a closeout hash that does not recompute never closes, override or not", () => {
		const tree = fixtureTree();
		const forged: Closeout = {
			record: (tree.leaves[0] as Closeout).record,
			closeoutHash: (tree.leaves[1] as Closeout).closeoutHash,
		};
		const proof: TrainProof = { closeout: forged, citation: tree.citationFor(1) };
		expect(assessTrainProof(proof).closeoutHashValid).toBe(false);
		walkToVerify("ut8-forged");
		const outcome = confirmShip(
			"ut8-forged",
			{ afterVerify: true, override: OWNER_OVERRIDE },
			CONNECTED,
			undefined,
			{ at: AT, trainProof: proof },
		);
		expect(outcome.accepted).toBe(false);
		expect(outcome.state.shipStarts).toBe(0);
		expect(
			outcome.refusals.some((reason) => refusalCodeForMessage(reason) === "TRAIN_PROOF_INVALID"),
		).toBe(true);
	});

	test("a failed joint verdict refuses an audit close and passes an override close", () => {
		const tree = fixtureTree();
		const citation: TrainCitation = { ...tree.citationFor(3), verdict: { ok: false, at: AT } };
		const proof: TrainProof = { closeout: tree.leaves[3] as Closeout, citation };
		walkToVerify("ut8-verdict");
		const refused = confirmShip("ut8-verdict", passing(), CONNECTED, undefined, {
			at: AT,
			trainProof: proof,
		});
		expect(refused.accepted).toBe(false);
		expect(refused.refusals.some((reason) => reason.includes("joint anchor verification"))).toBe(
			true,
		);
		walkToVerify("ut8-verdict-override");
		const accepted = confirmShip(
			"ut8-verdict-override",
			{ afterVerify: true, override: OWNER_OVERRIDE },
			CONNECTED,
			undefined,
			{ at: AT, trainProof: proof },
		);
		expect(accepted.accepted).toBe(true);
		expect(accepted.state.shipStarts).toBe(1);
	});
});
