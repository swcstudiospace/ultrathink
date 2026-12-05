// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	createFakeAdapter,
	createRecordedAdapter,
	fakeAdapters,
	redactForReport,
	renderConformanceReport,
	runConformance,
	type FabricAdapter,
	type RecordedTranscript,
} from "./conformance.ts";
import { getFabric } from "./fabric.ts";

/** Builds a recorded transcript covering every declared command of `fabricId` with ok results. */
function transcriptFor(fabricId: string): RecordedTranscript {
	const manifest = getFabric(fabricId);
	if (!manifest) throw new Error(`no fabric ${fabricId}`);
	const results: Record<string, { ok: boolean }> = {};
	for (const command of manifest.conformanceCommands) {
		results[`${command}\npreflight-invoke-${command}`] = { ok: true };
		results[`${command}\npreflight-idempotent-${command}`] = { ok: true };
		results[`${command}\npreflight-leak-${command}`] = { ok: true };
	}
	return { results };
}

describe("offline conformance suite", () => {
	test("fake sandbox adapters pass every check for all six fabrics", async () => {
		const report = await runConformance(fakeAdapters());
		expect(report.ok).toBe(true);
		expect(report.proofLevel).toBe("fake");
		expect(report.liveProof).toBe(false);
		expect(report.results).toHaveLength(6);
		for (const r of report.results) {
			expect(r.ok).toBe(true);
			expect(r.mode).toBe("fake");
			expect(r.checks.map((c) => c.name)).toEqual([
				"unknown-command-refused",
				"declared-commands-return-result",
				"idempotent-replay",
				"no-credential-leak",
			]);
		}
	});

	test("recorded replay passes for a recorded transcript and is marked recorded, not live", async () => {
		const manifest = getFabric("hermes");
		if (!manifest) throw new Error("no hermes");
		const report = await runConformance([createRecordedAdapter(manifest, transcriptFor("hermes"))]);
		expect(report.ok).toBe(true);
		expect(report.proofLevel).toBe("recorded");
		expect(report.liveProof).toBe(false);
		expect(report.results[0]?.mode).toBe("recorded");
	});

	test("recorded replay with a missing entry refuses as invalid_input rather than inventing a result", async () => {
		const manifest = getFabric("hermes");
		if (!manifest) throw new Error("no hermes");
		const report = await runConformance([createRecordedAdapter(manifest, { results: {} })]);
		// Missing entries refuse as invalid_input, which the suite treats as a well-formed result: the report
		// passes because the adapter refused rather than inventing success.
		expect(report.ok).toBe(true);
		const checks = report.results[0]?.checks ?? [];
		expect(checks.find((c) => c.name === "unknown-command-refused")?.pass).toBe(true);
		expect(checks.find((c) => c.name === "declared-commands-return-result")?.pass).toBe(true);
	});

	test("an adapter that leaks a credential value fails the leak check and the bytes never reach the report", async () => {
		const manifest = getFabric("omp");
		if (!manifest) throw new Error("no omp");
		const secret = "sk-live-LEAKEDLEAKEDLEAKED123456";
		const leaky: FabricAdapter = {
			fabric: "omp",
			mode: "fake",
			commands: manifest.conformanceCommands,
			invoke(command: string, _input: unknown, _correlationId: string) {
				if (!manifest.conformanceCommands.includes(command)) {
					return Promise.resolve({
						ok: false,
						error: { category: "invalid_input", message: `bad key ${secret}` },
					});
				}
				return Promise.resolve({ ok: true });
			},
		};
		const report = await runConformance([leaky], { credentialValues: [secret] });
		expect(report.ok).toBe(false);
		const leakCheck = report.results[0]?.checks.find((c) => c.name === "no-credential-leak");
		expect(leakCheck?.pass).toBe(false);
		expect(leakCheck?.detail).toContain("redacted");
		const rendered = renderConformanceReport(report, [secret]);
		expect(rendered).not.toContain(secret);
		expect(JSON.stringify(report)).not.toContain(secret);
	});

	test("a secret-shaped message with no known credential value also fails the leak check", async () => {
		const manifest = getFabric("muse");
		if (!manifest) throw new Error("no muse");
		const shaped: FabricAdapter = {
			fabric: "muse",
			mode: "fake",
			commands: manifest.conformanceCommands,
			invoke() {
				return Promise.resolve({
					ok: false,
					error: {
						category: "invalid_input",
						message: "failed with Bearer abcdef0123456789abcdef0123456789",
					},
				});
			},
		};
		const report = await runConformance([shaped]);
		expect(report.ok).toBe(false);
		expect(report.results[0]?.checks.find((c) => c.name === "no-credential-leak")?.pass).toBe(
			false,
		);
		expect(JSON.stringify(report)).not.toContain("abcdef0123456789");
	});

	test("redactForReport masks exact values and shapes", () => {
		expect(redactForReport("key is hunter2 ok", ["hunter2"])).not.toContain("hunter2");
		expect(redactForReport("Bearer abcdef0123456789abcdef0123456789")).not.toContain(
			"abcdef0123456789",
		);
	});

	test("fake adapter answers are deterministic per fabric", async () => {
		const manifest = getFabric("prime-agent");
		if (!manifest) throw new Error("no prime-agent");
		const a = createFakeAdapter(manifest);
		const first = await a.invoke("plan", {}, "corr-1");
		const second = await a.invoke("plan", {}, "corr-1");
		expect(second).toEqual(first);
		expect(first.ok).toBe(true);
	});
});
