// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clarification } from "../hitl/types.ts";
import { ProtectedPaths } from "../workflow/protected-paths.ts";
import { SnapshotBus, snapshotChecksum } from "../workflow/snapshot-bus.ts";
import { combinedDriftReport } from "./combined.ts";
import type { CombinedDriftReport } from "./combined.ts";
import {
	assertPublicationGate,
	buildPublicationManifest,
	evaluatePublicationGate,
	parsePublicationManifest,
	publicationCloseoutId,
	PublicationGateError,
	publishPublicationManifest,
	renderPublicationManifest,
	RECEIPT_SLOTS,
	SETTLED_CLOSEOUT_INTENT_STATES,
	verifyPublicationManifest,
	withSnapshotReceipt,
	type BuildPublicationManifestInput,
	type PublicationGateOptions,
	type PublicationManifest,
} from "./publication-manifest.ts";

const GRAPH_ID = "ut-p4a-151";
const PUBLISHED_AT = "2026-12-05T00:00:00.000Z";
const TARGET = ".planning/phases/151-publication-closeout/manifest.json";
const HEX64 = /^[0-9a-f]{64}$/;

function cleanDrift(): CombinedDriftReport {
	return combinedDriftReport({ entries: [] }, []);
}

function dirtyDrift(): CombinedDriftReport {
	return combinedDriftReport(
		{
			entries: [
				{
					graphId: GRAPH_ID,
					drift: "issue-without-card",
					detail: "Linear issue n1 has no Notion card",
				},
			],
		},
		[],
	);
}

function clarification(over: Partial<Clarification> = {}): Clarification {
	return {
		id: "q1",
		question: "Ship it?",
		header: "Ship",
		why: "the gate is green",
		options: [],
		blocking: true,
		...over,
	};
}

function receipts(): BuildPublicationManifestInput["receipts"] {
	return {
		"combined-drift": "drift-r1",
		"protected-paths": "pp-r1",
		"verification-edges": "ve-r1",
		htil: "htil-r1",
		"closeout-intent": "ci-r1",
	};
}

function baseInput(
	over: Partial<BuildPublicationManifestInput> = {},
): BuildPublicationManifestInput {
	return {
		graphId: GRAPH_ID,
		phase: "151",
		publishedAt: PUBLISHED_AT,
		combinedDrift: cleanDrift(),
		edges: [{ type: "depends-on", from: "n1", to: "n2" }],
		htil: [clarification({ answer: "yes" })],
		closeoutIntent: { state: "Injected" },
		protectedPathAttestation: { writer: "closeout", targetPath: TARGET },
		receipts: receipts(),
		...over,
	};
}

function gateOptions(over: Partial<PublicationGateOptions> = {}): PublicationGateOptions {
	return {
		protectedPaths: new ProtectedPaths({ now: () => PUBLISHED_AT }),
		...over,
	};
}

function codes(manifest: PublicationManifest, options?: PublicationGateOptions): string[] {
	return evaluatePublicationGate(manifest, options ?? gateOptions()).findings.map((f) => f.code);
}

function testBus(): SnapshotBus {
	return new SnapshotBus({
		now: () => PUBLISHED_AT,
		gate: new ProtectedPaths({ now: () => PUBLISHED_AT }),
	});
}

describe("buildPublicationManifest", () => {
	test("derives the SHA-256 closeout id of the canonical payload", () => {
		const manifest = buildPublicationManifest(baseInput());
		expect(manifest.schemaVersion).toBe(1);
		expect(manifest.closeoutId).toMatch(HEX64);
		expect(manifest.closeoutId).toBe(
			createHash("sha256").update(manifest.canonicalPayload, "utf8").digest("hex"),
		);
		expect(manifest.closeoutId).toBe(publicationCloseoutId(manifest.canonicalPayload));
		expect(publicationCloseoutId("payload")).toBe(snapshotChecksum("payload"));
		const payload = JSON.parse(manifest.canonicalPayload) as Record<string, unknown>;
		expect(payload.schemaVersion).toBe(1);
		expect(payload.graphId).toBe(GRAPH_ID);
	});

	test("is deterministic: same content in different key/edge order derives the same id", () => {
		const first = buildPublicationManifest(
			baseInput({
				edges: [
					{ type: "depends-on", from: "n1", to: "n2" },
					{ type: "cites", from: "n3", to: "n1" },
				],
			}),
		);
		const shuffled = buildPublicationManifest({
			receipts: {
				"closeout-intent": "ci-r1",
				htil: "htil-r1",
				"verification-edges": "ve-r1",
				"protected-paths": "pp-r1",
				"combined-drift": "drift-r1",
			},
			protectedPathAttestation: { targetPath: TARGET, writer: "closeout" },
			closeoutIntent: { state: "Injected" },
			htil: [clarification({ answer: "yes" })],
			edges: [
				{ type: "cites", from: "n3", to: "n1" },
				{ type: "depends-on", from: "n1", to: "n2" },
			],
			combinedDrift: cleanDrift(),
			publishedAt: PUBLISHED_AT,
			phase: "151",
			graphId: GRAPH_ID,
		});
		expect(shuffled.canonicalPayload).toBe(first.canonicalPayload);
		expect(shuffled.closeoutId).toBe(first.closeoutId);
	});

	test("any content change derives a different closeout id", () => {
		const base = buildPublicationManifest(baseInput());
		const otherGraph = buildPublicationManifest(baseInput({ graphId: "ut-other" }));
		const otherTime = buildPublicationManifest(
			baseInput({ publishedAt: "2026-12-05T00:00:01.000Z" }),
		);
		expect(otherGraph.closeoutId).not.toBe(base.closeoutId);
		expect(otherTime.closeoutId).not.toBe(base.closeoutId);
	});

	test("fills every receipt slot; the snapshot receipt is the closeout id", () => {
		const manifest = buildPublicationManifest(baseInput());
		expect(Object.keys(manifest.receipts).sort()).toEqual([...RECEIPT_SLOTS].sort());
		for (const slot of RECEIPT_SLOTS) {
			expect(manifest.receipts[slot].trim().length).toBeGreaterThan(0);
		}
		expect(manifest.receipts.snapshot).toBe(manifest.closeoutId);
	});

	test("records verified edges, the drift summary, and pending blocking HTIL", () => {
		const manifest = buildPublicationManifest(
			baseInput({
				htil: [
					clarification({ id: "q-pending" }),
					clarification({ id: "q-nonblocking", blocking: false }),
					clarification({ id: "q-answered", answer: "yes" }),
				],
			}),
		);
		expect(manifest.combinedDrift).toEqual({ clean: true, totalFindings: 0 });
		expect(manifest.verificationEdges).toEqual([
			{ type: "depends-on", from: "n1", to: "n2", verified: true },
		]);
		expect(manifest.htil).toEqual({ pendingBlocking: ["q-pending"], total: 3 });
	});

	test("throws on structurally invalid input", () => {
		expect(() => buildPublicationManifest(baseInput({ graphId: "  " }))).toThrow(
			/non-empty graphId/,
		);
		expect(() => buildPublicationManifest(baseInput({ publishedAt: "not-a-date" }))).toThrow(
			/not a valid date/,
		);
		expect(() => buildPublicationManifest(baseInput({ phase: " " }))).toThrow(/non-empty/);
		expect(() => buildPublicationManifest(baseInput({ supersedes: "nope" }))).toThrow(
			/not a closeout id/,
		);
		expect(() =>
			buildPublicationManifest(baseInput({ receipts: { ...receipts(), htil: "  " } })),
		).toThrow(/non-empty receipts for: htil/);
	});

	test("a supersede link is recorded and changes the closeout id", () => {
		const prior = buildPublicationManifest(baseInput());
		const next = buildPublicationManifest(baseInput({ supersedes: prior.closeoutId }));
		expect(next.supersedes).toBe(prior.closeoutId);
		expect(next.closeoutId).not.toBe(prior.closeoutId);
		expect((JSON.parse(next.canonicalPayload) as Record<string, unknown>).supersedes).toBe(
			prior.closeoutId,
		);
	});
});

describe("verifyPublicationManifest and render/parse round-trip", () => {
	test("a built manifest verifies; tampering with any field fails", () => {
		const manifest = buildPublicationManifest(baseInput());
		expect(verifyPublicationManifest(manifest)).toBe(true);
		expect(verifyPublicationManifest({ ...manifest, graphId: "ut-other" })).toBe(false);
		expect(verifyPublicationManifest({ ...manifest, closeoutId: "0".repeat(64) })).toBe(false);
		expect(
			verifyPublicationManifest({
				...manifest,
				canonicalPayload: `${manifest.canonicalPayload} `,
			}),
		).toBe(false);
		expect(
			verifyPublicationManifest({
				...manifest,
				schemaVersion: 2 as typeof manifest.schemaVersion,
			}),
		).toBe(false);
	});

	test("render/parse round-trips a manifest bit for bit", () => {
		const manifest = buildPublicationManifest(baseInput());
		const parsed = parsePublicationManifest(renderPublicationManifest(manifest));
		expect(parsed).toEqual(manifest);
		expect(parsed && verifyPublicationManifest(parsed)).toBe(true);
	});

	test("parse rejects garbage and wrong-version renders", () => {
		expect(parsePublicationManifest("not json")).toBeUndefined();
		expect(parsePublicationManifest("{}")).toBeUndefined();
		const manifest = buildPublicationManifest(baseInput());
		const wrongVersion = JSON.parse(renderPublicationManifest(manifest)) as Record<string, unknown>;
		wrongVersion.schemaVersion = 99;
		expect(parsePublicationManifest(JSON.stringify(wrongVersion))).toBeUndefined();
	});
});

describe("evaluatePublicationGate", () => {
	test("a clean manifest passes with no findings", () => {
		const result = evaluatePublicationGate(buildPublicationManifest(baseInput()), gateOptions());
		expect(result.ok).toBe(true);
		expect(result.closeoutId).toMatch(HEX64);
		expect(result.findings).toEqual([]);
	});

	test("dirty combined drift blocks publication", () => {
		const manifest = buildPublicationManifest(baseInput({ combinedDrift: dirtyDrift() }));
		expect(manifest.combinedDrift).toEqual({ clean: false, totalFindings: 1 });
		expect(codes(manifest)).toContain("COMBINED_DRIFT");
		expect(evaluatePublicationGate(manifest, gateOptions()).ok).toBe(false);
	});

	test("an inconsistent drift summary blocks publication", () => {
		const manifest = buildPublicationManifest(baseInput());
		const tampered = {
			...manifest,
			combinedDrift: { clean: true, totalFindings: 2 },
		};
		expect(codes(tampered)).toContain("COMBINED_DRIFT");
	});

	test("no verification edges blocks publication; unverified edges block too", () => {
		const empty = buildPublicationManifest(baseInput({ edges: [] }));
		expect(codes(empty)).toContain("VERIFICATION_EDGES");
		const cyclic = buildPublicationManifest(
			baseInput({
				edges: [
					{ type: "depends-on", from: "n1", to: "n2" },
					{ type: "depends-on", from: "n2", to: "n1" },
				],
			}),
		);
		expect(cyclic.verificationEdges.every((edge) => !edge.verified)).toBe(true);
		expect(codes(cyclic)).toContain("VERIFICATION_EDGES");
	});

	test("a tampered verified flag cannot pass: the gate re-reviews stored edges", () => {
		const cyclic = buildPublicationManifest(
			baseInput({
				edges: [
					{ type: "depends-on", from: "n1", to: "n2" },
					{ type: "depends-on", from: "n2", to: "n1" },
				],
			}),
		);
		const forged = {
			...cyclic,
			verificationEdges: cyclic.verificationEdges.map((edge) => ({
				...edge,
				verified: true,
			})),
		};
		expect(codes(forged)).toContain("VERIFICATION_EDGES");
	});

	test("a dangling cite blocks publication when the gate knows the node ids", () => {
		const manifest = buildPublicationManifest(
			baseInput({ edges: [{ type: "cites", from: "n1", to: "ghost" }] }),
		);
		// Without node ids the cite check is skipped and the edge verifies.
		expect(codes(manifest)).not.toContain("VERIFICATION_EDGES");
		const missingNodes = evaluatePublicationGate(
			manifest,
			gateOptions({ edgeReview: { nodeIds: ["n1"] } }),
		);
		expect(missingNodes.findings.map((finding) => finding.code)).toContain("VERIFICATION_EDGES");
		const withNodes = evaluatePublicationGate(
			manifest,
			gateOptions({ edgeReview: { nodeIds: ["n1", "ghost"] } }),
		);
		expect(withNodes.findings.map((finding) => finding.code)).not.toContain("VERIFICATION_EDGES");
	});

	test("pending blocking HTIL blocks; non-blocking and answered do not", () => {
		const pending = buildPublicationManifest(
			baseInput({ htil: [clarification({ id: "q-open" })] }),
		);
		expect(codes(pending)).toContain("PENDING_HTIL");
		const nonblocking = buildPublicationManifest(
			baseInput({ htil: [clarification({ blocking: false })] }),
		);
		expect(codes(nonblocking)).not.toContain("PENDING_HTIL");
		const answered = buildPublicationManifest(
			baseInput({ htil: [clarification({ answer: " yes " })] }),
		);
		expect(codes(answered)).not.toContain("PENDING_HTIL");
		const whitespaceAnswer = buildPublicationManifest(
			baseInput({ htil: [clarification({ answer: "   " })] }),
		);
		expect(codes(whitespaceAnswer)).toContain("PENDING_HTIL");
	});

	test("pending closeout intent blocks; settled states pass", () => {
		for (const state of [
			"Invoked",
			"UpliftPending",
			"SwarmGated",
			"PlanReady",
			"Injecting",
			"Failed",
			"TimedOut",
		] as const) {
			const manifest = buildPublicationManifest(baseInput({ closeoutIntent: { state } }));
			expect(codes(manifest)).toContain("PENDING_CLOSEOUT_INTENT");
		}
		for (const state of SETTLED_CLOSEOUT_INTENT_STATES) {
			const manifest = buildPublicationManifest(baseInput({ closeoutIntent: { state } }));
			expect(codes(manifest)).not.toContain("PENDING_CLOSEOUT_INTENT");
		}
	});

	test("a non-allowlisted writer or non-protected target fails attestation", () => {
		const rogue = buildPublicationManifest(
			baseInput({ protectedPathAttestation: { writer: "rogue", targetPath: TARGET } }),
		);
		expect(codes(rogue)).toContain("PROTECTED_PATH");
		const unprotected = buildPublicationManifest(
			baseInput({ protectedPathAttestation: { writer: "closeout", targetPath: "docs/notes.md" } }),
		);
		expect(codes(unprotected)).toContain("PROTECTED_PATH");
	});

	test("a missing or mismatched receipt slot blocks publication", () => {
		const manifest = buildPublicationManifest(baseInput());
		const blank = { ...manifest, receipts: { ...manifest.receipts, htil: "" } };
		expect(codes(blank)).toContain("RECEIPT_MISSING");
		const wrongSnapshot = {
			...manifest,
			receipts: { ...manifest.receipts, snapshot: "0".repeat(64) },
		};
		expect(codes(wrongSnapshot)).toContain("RECEIPT_MISSING");
	});

	test("a tampered payload blocks publication on integrity", () => {
		const manifest = buildPublicationManifest(baseInput());
		expect(codes({ ...manifest, graphId: "ut-tampered" })).toContain("INTEGRITY");
		expect(codes({ ...manifest, canonicalPayload: "{}" })).toContain("INTEGRITY");
	});

	test("self-supersede and malformed supersede links block publication", () => {
		const manifest = buildPublicationManifest(baseInput());
		expect(codes({ ...manifest, supersedes: manifest.closeoutId })).toContain("SUPERSEDE");
		expect(codes({ ...manifest, supersedes: "not-a-closeout-id" })).toContain("SUPERSEDE");
	});

	test("replaying an already-published closeout id blocks publication", () => {
		const manifest = buildPublicationManifest(baseInput());
		const replay = evaluatePublicationGate(
			manifest,
			gateOptions({ knownCloseoutIds: [manifest.closeoutId] }),
		);
		expect(replay.ok).toBe(false);
		expect(replay.findings.map((finding) => finding.code)).toContain("SUPERSEDE");
		const fresh = evaluatePublicationGate(
			manifest,
			gateOptions({ knownCloseoutIds: ["a".repeat(64)] }),
		);
		expect(fresh.ok).toBe(true);
	});

	test("a valid supersede link passes the gate", () => {
		const prior = buildPublicationManifest(baseInput());
		const next = buildPublicationManifest(baseInput({ supersedes: prior.closeoutId }));
		const result = evaluatePublicationGate(
			next,
			gateOptions({ knownCloseoutIds: [prior.closeoutId] }),
		);
		expect(result.ok).toBe(true);
	});

	test("garbage input fails closed, never throws", () => {
		for (const garbage of [undefined, null, {}, "manifest"] as unknown as PublicationManifest[]) {
			const result = evaluatePublicationGate(garbage, gateOptions());
			expect(result.ok).toBe(false);
			expect(result.findings.map((finding) => finding.code)).toContain("INTEGRITY");
		}
	});
});

describe("assertPublicationGate", () => {
	test("returns normally for a clean manifest", () => {
		expect(() =>
			assertPublicationGate(buildPublicationManifest(baseInput()), gateOptions()),
		).not.toThrow();
	});

	test("throws a typed error carrying every finding", () => {
		const manifest = buildPublicationManifest(
			baseInput({
				combinedDrift: dirtyDrift(),
				htil: [clarification({ id: "q-open" })],
				closeoutIntent: { state: "UpliftPending" },
			}),
		);
		const error = (() => {
			try {
				assertPublicationGate(manifest, gateOptions());
				return undefined;
			} catch (caught) {
				return caught;
			}
		})();
		expect(error).toBeInstanceOf(PublicationGateError);
		const typed = error as PublicationGateError;
		expect(typed.code).toBe("PUBLICATION_GATE");
		const found = typed.findings.map((finding) => finding.code);
		expect(found).toContain("COMBINED_DRIFT");
		expect(found).toContain("PENDING_HTIL");
		expect(found).toContain("PENDING_CLOSEOUT_INTENT");
	});
});

describe("snapshot bus publication", () => {
	test("publish ships the canonical payload and stamps the closeout id as checksum", async () => {
		const bus = testBus();
		const manifest = buildPublicationManifest(baseInput());
		const record = await publishPublicationManifest(bus, manifest);
		expect(record.checksum).toBe(manifest.closeoutId);
		expect(record.payload).toBe(manifest.canonicalPayload);
		expect(record.writer).toBe("closeout");
		const stamped = withSnapshotReceipt(manifest, record);
		expect(stamped.snapshot).toEqual({
			checksum: manifest.closeoutId,
			writer: "closeout",
			seq: record.seq,
			graphId: GRAPH_ID,
		});
		expect(evaluatePublicationGate(stamped, gateOptions()).ok).toBe(true);
		expect(verifyPublicationManifest(stamped)).toBe(true);
	});

	test("publish materializes a protected target through the gate, byte for byte", async () => {
		const bus = testBus();
		const manifest = buildPublicationManifest(baseInput());
		const dir = mkdtempSync(join(tmpdir(), "p4a-manifest-"));
		try {
			const target = join(dir, ".planning", "phases", "151-publication-closeout", "manifest.json");
			const record = await publishPublicationManifest(bus, manifest, { targetPath: target });
			expect(record.checksum).toBe(manifest.closeoutId);
			expect(readFileSync(target, "utf8")).toBe(manifest.canonicalPayload);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("withSnapshotReceipt refuses a record for different bytes or graphs", async () => {
		const bus = testBus();
		const manifest = buildPublicationManifest(baseInput());
		const foreign = await bus.publishSnapshot(GRAPH_ID, "different bytes", {
			writer: "closeout",
		});
		expect(() => withSnapshotReceipt(manifest, foreign)).toThrow(/checksum/);
		const otherGraph = await bus.publishSnapshot("ut-other", manifest.canonicalPayload, {
			writer: "closeout",
		});
		expect(() => withSnapshotReceipt(manifest, otherGraph)).toThrow(/graph/);
	});

	test("a snapshot stamp whose checksum was forged blocks publication", async () => {
		const bus = testBus();
		const manifest = buildPublicationManifest(baseInput());
		const record = await publishPublicationManifest(bus, manifest);
		const forged = {
			...withSnapshotReceipt(manifest, record),
			snapshot: { checksum: "0".repeat(64), writer: "closeout", seq: 1, graphId: GRAPH_ID },
		};
		expect(codes(forged)).toContain("RECEIPT_MISSING");
	});
});
