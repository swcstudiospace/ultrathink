// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import type { AdversaryCompleter } from "./adversary.ts";
import {
	DEFAULT_GAUNTLET_BUDGET,
	formatGauntletSummary,
	gauntletArtifactExtra,
	proverCommand,
	runGauntlet,
	runProver,
	type GauntletedFinding,
	type GauntletFinding,
	type ProverOutcome,
	type ProverRunner,
} from "./prover.ts";

/** A completer that refutes claims containing `refutable`, else lets them survive. */
function fakeCompleter(): { completer: AdversaryCompleter } {
	const completer: AdversaryCompleter = async (_system, user) => {
		if (user.includes("refutable")) {
			return '{"verdict": "refuted", "counterexample": "counterexample fixture: the claim is false"}';
		}
		return '{"verdict": "survived", "refutationLog": ["tried counterexample", "tried type fact", "tried test output", "no refutation found after trying these"]}';
	};
	return { completer };
}

/** A runner that passes `passing.test.ts` and fails everything else, capturing its commands. */
function fakeRunner(): { runner: ProverRunner; commands: string[][] } {
	const commands: string[][] = [];
	const runner: ProverRunner = (command) => {
		commands.push(command);
		const outcome: ProverOutcome =
			command[2] === "passing.test.ts"
				? { exitCode: 0, stdout: "3 pass", stderr: "" }
				: { exitCode: 1, stdout: "", stderr: "assertion failed" };
		return Promise.resolve(outcome);
	};
	return { runner, commands };
}

const CWD = "/tmp/wt-v165";

describe("proverCommand", () => {
	test("test witnesses run via bun test, type witnesses via tsc --noEmit", () => {
		expect(proverCommand({ kind: "test", file: "a.test.ts" })).toEqual([
			"bun",
			"test",
			"a.test.ts",
		]);
		expect(proverCommand({ kind: "type", file: "a.ts" })).toEqual([
			"bunx",
			"--package",
			"typescript@5.9.3",
			"tsc",
			"--noEmit",
			"a.ts",
		]);
	});
});

describe("runProver", () => {
	test("a clean witness re-execution proves; a failing one is unproven, never clean", async () => {
		const { runner } = fakeRunner();
		const passing = await runProver(
			{ kind: "test", file: "passing.test.ts" },
			{ cwd: CWD, runner },
		);
		expect(passing.proven).toBe(true);
		expect(passing.transcript.exitCode).toBe(0);

		const failing = await runProver(
			{ kind: "test", file: "failing.test.ts" },
			{ cwd: CWD, runner },
		);
		expect(failing.proven).toBe(false);
		expect(failing.reason).toContain("exit code 1");
	});

	test("a runner that throws is unproven, not an exception", async () => {
		const runner: ProverRunner = () => Promise.reject(new Error("spawn ENOENT"));
		const result = await runProver({ kind: "test", file: "x.test.ts" }, { cwd: CWD, runner });
		expect(result.proven).toBe(false);
		expect(result.reason).toContain("spawn ENOENT");
	});
});

describe("runGauntlet", () => {
	test("a refutable fixture finding is refuted, scores 0, and is shown as refuted", async () => {
		const { completer } = fakeCompleter();
		const { runner, commands } = fakeRunner();
		const findings: GauntletFinding[] = [
			{
				id: "F1",
				claim: "refutable: the pager accepts negative pages",
				tier: "blocker",
				score: 80,
				witness: { kind: "test", file: "passing.test.ts" },
			},
		];
		const result = await runGauntlet(findings, { completer, cwd: CWD, runner });
		expect(result.findings).toHaveLength(1);
		const finding = result.findings[0] as GauntletedFinding;
		expect(finding.status).toBe("refuted");
		expect(finding.score).toBe(0);
		expect(finding.reason).toContain("counterexample fixture");
		expect(result.coverage.refuted).toBe(1);
		expect(commands).toHaveLength(0); // refuted claims never reach the prover
		const summary = formatGauntletSummary(result);
		expect(summary).toContain("[refuted]");
		expect(summary).toContain("score 0");
	});

	test("a surviving fixture passes both stages: adversary survived and witness re-executed clean", async () => {
		const { completer } = fakeCompleter();
		const { runner } = fakeRunner();
		const findings: GauntletFinding[] = [
			{
				id: "F1",
				claim: "solid: the pager clamps negative pages to page 1",
				tier: "blocker",
				score: 75,
				witness: { kind: "test", file: "passing.test.ts" },
			},
		];
		const result = await runGauntlet(findings, { completer, cwd: CWD, runner });
		const finding = result.findings[0] as GauntletedFinding;
		expect(finding.status).toBe("proven");
		expect(finding.score).toBe(75);
		expect(finding.adversary?.verdict.verdict).toBe("survived");
		expect(finding.prover?.proven).toBe(true);
		expect(result.coverage.proven).toBe(1);
		expect(result.transcripts.adversary).toHaveLength(1);
		expect(result.transcripts.prover).toHaveLength(1);
		expect(result.score).toBe(75);
	});

	test("a surviving finding whose witness fails is unproven, labeled never clean", async () => {
		const { completer } = fakeCompleter();
		const { runner } = fakeRunner();
		const findings: GauntletFinding[] = [
			{
				id: "F1",
				claim: "solid but the witness regressed",
				tier: "minor",
				score: 60,
				witness: { kind: "test", file: "failing.test.ts" },
			},
		];
		const result = await runGauntlet(findings, { completer, cwd: CWD, runner });
		const finding = result.findings[0] as GauntletedFinding;
		expect(finding.status).toBe("unproven");
		expect(finding.status).not.toBe("proven");
		expect(formatGauntletSummary(result)).toContain("[unproven]");
	});

	test("a surviving finding with no witness is unproven, never clean", async () => {
		const { completer } = fakeCompleter();
		const { runner } = fakeRunner();
		const result = await runGauntlet(
			[{ id: "F1", claim: "solid claim, no witness", tier: "advisory", score: 50 }],
			{ completer, cwd: CWD, runner },
		);
		expect(result.findings[0]?.status).toBe("unproven");
		expect(result.findings[0]?.reason).toContain("no witness");
	});

	test("budget exhaustion visibly degrades coverage: speculative drops first, blocker never", async () => {
		const { completer } = fakeCompleter();
		const { runner } = fakeRunner();
		const findings: GauntletFinding[] = [
			{
				id: "B1",
				claim: "solid blocker",
				tier: "blocker",
				score: 90,
				witness: { kind: "test", file: "passing.test.ts" },
			},
			{
				id: "M1",
				claim: "solid minor",
				tier: "minor",
				score: 70,
				witness: { kind: "test", file: "passing.test.ts" },
			},
			{
				id: "A1",
				claim: "solid advisory",
				tier: "advisory",
				score: 50,
				witness: { kind: "test", file: "passing.test.ts" },
			},
			{
				id: "S1",
				claim: "solid speculative",
				tier: "speculative",
				score: 30,
				witness: { kind: "test", file: "passing.test.ts" },
			},
		];
		const result = await runGauntlet(findings, {
			completer,
			cwd: CWD,
			runner,
			budget: { ...DEFAULT_GAUNTLET_BUDGET, maxAdversaryCalls: 2 },
		});
		expect(result.degraded).toBe(true);
		expect(result.coverage.degraded).toBe(2);
		expect(result.coverage.degradedReason).toContain("budget exhausted");
		// Blocker and minor run (highest priority); advisory and speculative degrade.
		expect(result.findings.find((f) => f.id === "B1")?.status).toBe("proven");
		expect(result.findings.find((f) => f.id === "M1")?.status).toBe("proven");
		expect(result.findings.find((f) => f.id === "S1")?.status).toBe("degraded");
		expect(result.findings.find((f) => f.id === "A1")?.status).toBe("degraded");
		// Degraded is recorded, never a silent pass: status and summary both say so.
		const summary = formatGauntletSummary(result);
		expect(summary).toContain("[degraded]");
		expect(summary).toContain("Coverage degraded:");
		const extra = gauntletArtifactExtra(result);
		expect(extra.gauntlet).toMatchObject({
			degraded: true,
			coverage: { degraded: 2, total: 4 },
		});
	});

	test("an adversary transport failure labels the finding unproven, never passes it", async () => {
		const completer: AdversaryCompleter = async () => {
			throw new Error("claude offline");
		};
		const { runner } = fakeRunner();
		const result = await runGauntlet(
			[
				{
					id: "F1",
					claim: "anything",
					tier: "blocker",
					score: 90,
					witness: { kind: "test", file: "passing.test.ts" },
				},
			],
			{ completer, cwd: CWD, runner },
		);
		expect(result.findings[0]?.status).toBe("unproven");
		expect(result.findings[0]?.reason).toContain("adversary failed");
		expect(formatGauntletSummary(result)).not.toContain("[proven]");
	});
});
