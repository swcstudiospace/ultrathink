// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CalibrationRecord } from "../review/calibration.ts";
import {
	buildCalibrationCertificate,
	calibrationCertificateHash,
	type CalibrationCertificate,
} from "./calibration/certificate.ts";
import { createCiSuitesSession, type CiSuitesRoundInput, type CiSuitesSeams } from "./ci-suites.ts";
import {
	isStageEnforcing,
	PILOT_EVIDENCE_SCHEMA,
	type PilotEvidenceRecord,
} from "./enforcement.ts";
import type { CaseResult } from "./calibration/harness.ts";
import type { LensAdapter } from "./panel/waves.ts";
import { SHIP_STAGE_KEYS } from "./stage-toggles.ts";
import { createEchoSandboxHost } from "./trex/host.ts";
import { useReadOnlyInterpreter } from "./trex/interpreter.test.helpers.ts";
import type { Run } from "./types.ts";

const SHA_A = "a".repeat(40);
const NOW = Date.parse("2026-12-10T00:00:00.000Z");
const SECRET = "panel-secret-1234567890";

function tmpRepo(): string {
	return mkdtempSync(join(tmpdir(), "ci-suites-"));
}

let shaCounter = 0;
function calibrationRecord(
	confidence: number,
	outcome: CalibrationRecord["outcome"],
): CalibrationRecord {
	shaCounter += 1;
	return {
		headSha: shaCounter.toString(16).padStart(7, "0"),
		predictedConfidence: confidence,
		outcome,
		source: "muse",
		model: "muse-ember-1.0",
	};
}

/** 20 labelled samples at 0.9 confidence, 18 accepted: eligible (precision 0.9, ECE 0). */
function eligibleLedger(): CalibrationRecord[] {
	return [
		...Array.from({ length: 18 }, () => calibrationRecord(0.9, "accepted")),
		...Array.from({ length: 2 }, () => calibrationRecord(0.9, "rejected")),
	];
}

function passingResults(): CaseResult[] {
	return (["seeded", "known-clean", "greptile-replay", "security"] as const).map((suite) => ({
		id: `${suite}-1`,
		suite,
		ok: true,
		detail: "",
	}));
}

function eligibleCertificate(): CalibrationCertificate {
	return buildCalibrationCertificate(passingResults(), eligibleLedger());
}

function pilotFor(certificate: CalibrationCertificate): PilotEvidenceRecord {
	return {
		schema: PILOT_EVIDENCE_SCHEMA,
		certificateHash: calibrationCertificateHash(certificate),
		stages: SHIP_STAGE_KEYS.map((stage) => ({
			stage,
			observedAt: new Date(NOW - 1000).toISOString(),
			pullRequests: 3,
			findingsSurfaced: 1,
		})),
	};
}

function fakePanelAdapters(): LensAdapter[] {
	const securityRuns = [
		{ stage: "security", status: "ran" as const },
		{ stage: "sca", status: "ran" as const },
		{ stage: "opengrep", status: "ran" as const },
		{ stage: "ai-security", status: "ran" as const },
	];
	const mk = (lens: LensAdapter["lens"]): LensAdapter => ({
		lens,
		estimatedTokens: 10,
		run: async () => ({
			stageRuns: lens === "security" ? securityRuns : [{ stage: lens, status: "ran" as const }],
			raws: [],
		}),
	});
	return [mk("ember"), mk("claude"), mk("security"), mk("kb-context"), mk("adversary")];
}

async function session(over: {
	cwd?: string;
	env?: Record<string, string | undefined>;
	seams?: CiSuitesSeams;
	run?: Run;
}) {
	return createCiSuitesSession({
		cwd: over.cwd ?? tmpRepo(),
		repo: "acme/app",
		prNumber: 7,
		headSha: SHA_A,
		env: over.env ?? {},
		timeoutMs: 1000,
		now: () => NOW,
		run: over.run,
		seams: over.seams,
	});
}

const roundInput = (over: Partial<CiSuitesRoundInput> = {}): CiSuitesRoundInput => ({
	round: 1,
	headSha: SHA_A,
	changedFiles: ["src/a.ts"],
	incumbentRaws: [],
	incumbentStageRuns: [{ stage: "incumbent", status: "ran" as const }],
	...over,
});

describe("panel wiring", () => {
	test("skipped without a panel secret; the round still completes with all suites recorded", async () => {
		const s = await session({ env: {} });
		const outcome = await s.runRound(roundInput());
		expect(outcome.panelStageRun.stage).toBe("panel");
		expect(outcome.panelStageRun.status).toBe("skipped");
		expect(outcome.verdictInfo.panel.detail).toContain("secret-missing");
		expect(outcome.verdictInfo.trex.detail).toBe("plan-missing");
		expect(outcome.verdictInfo.calibration.status).toBe("skipped");
		await s.close();
	});

	test("runs with injected adapters and a secret; the shadow report lands as an artifact", async () => {
		const artifacts: { name: string; data: unknown }[] = [];
		const s = await session({
			env: { MUSE_PANEL_SECRET: SECRET },
			seams: {
				panelAdapters: fakePanelAdapters(),
				fetchDiff: () => ({ diff: "diff --git a/f.ts b/f.ts\n+hi\n", base: "main" }),
				writeArtifact: (name, data) => artifacts.push({ name, data }),
			},
		});
		const outcome = await s.runRound(roundInput());
		expect(outcome.verdictInfo.panel.status).toBe("ran");
		// 4, not 5: synthesis caps the score while the incumbent stage is missing (by design).
		expect(outcome.verdictInfo.panel.score).toBe(4);
		// Advisory enforcement was supplied, so the panel cannot be gate-eligible.
		expect(outcome.verdictInfo.panel.gateEligible).toBe(false);
		expect(outcome.panelStageRun.status).toBe("ran");
		const shadow = artifacts.find((entry) => entry.name === "shadow-1.json");
		expect(shadow).toBeDefined();
		await s.close();
	});
});

describe("TREX wiring", () => {
	function repoWithPlan(): string {
		const cwd = tmpRepo();
		mkdirSync(join(cwd, ".muse"), { recursive: true });
		writeFileSync(
			join(cwd, ".muse", "repro-plan.json"),
			JSON.stringify({
				repo: "acme/app",
				steps: [{ cmd: ["bun", "test"] }],
				timeoutMs: 1000,
				rehearsalRequired: false,
			}),
		);
		return cwd;
	}

	test("plan present but no Realm transport records realm-transport-missing", async () => {
		const s = await session({ cwd: repoWithPlan(), env: {} });
		const outcome = await s.runRound(roundInput());
		expect(outcome.trexStageRun.status).toBe("skipped");
		expect(outcome.verdictInfo.trex.detail).toContain("realm-transport-missing");
		await s.close();
	});

	test("runs against an injected host and records evidence comments", async () => {
		const artifacts: { name: string; data: unknown }[] = [];
		const s = await session({
			cwd: repoWithPlan(),
			env: {},
			seams: {
				sandboxHost: createEchoSandboxHost(),
				writeArtifact: (name, data) => artifacts.push({ name, data }),
			},
		});
		const outcome = await s.runRound(roundInput());
		expect(outcome.verdictInfo.trex.status).toBe("ran");
		expect(outcome.verdictInfo.trex.reproduced).toBe(true);
		expect(outcome.verdictInfo.trex.evidence?.[0]).toContain("TREX reproduced");
		expect(artifacts.some((entry) => entry.name === "trex-1.json")).toBe(true);
		await s.close();
	});

	test("a post-stage provenance violation blocks the round (F-1/F-2)", async () => {
		const interpreter = useReadOnlyInterpreter();
		try {
			const s = await session({
				cwd: repoWithPlan(),
				env: { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" },
				seams: {
					verifyRunnerProvenance: async () => ({
						ok: true as const,
						recheckTree: async () => "driver tree changed during the stage: M src/ship/cli.ts",
					}),
				},
			});
			const outcome = await s.runRound(roundInput());
			expect(outcome.blocked).toBe(true);
			expect(outcome.trexStageRun.status).toBe("failed");
			expect(outcome.trexStageRun.detail).toContain("provenance lost during the stage");
			await s.close();
		} finally {
			interpreter.restore();
		}
	});

	test("a rejecting post-stage recheck also blocks the round (F-13)", async () => {
		const interpreter = useReadOnlyInterpreter();
		try {
			const s = await session({
				cwd: repoWithPlan(),
				env: { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" },
				seams: {
					verifyRunnerProvenance: async () => ({
						ok: true as const,
						recheckTree: async () => {
							throw new Error("git unavailable");
						},
					}),
				},
			});
			const outcome = await s.runRound(roundInput());
			expect(outcome.blocked).toBe(true);
			expect(outcome.trexStageRun.detail).toContain("re-verification failed");
			await s.close();
		} finally {
			interpreter.restore();
		}
	});
});

describe("enforcement wiring", () => {
	test("advisory with typed reasons when no inputs are supplied", async () => {
		const s = await session({ env: {} });
		const panel = s.enforcement.stages.find((stage) => stage.stage === "panel");
		expect(panel?.mode).toBe("advisory");
		expect(panel?.reasons.map((reason) => reason.code)).toContain("certificate-missing");
		expect(isStageEnforcing(s.enforcement, "panel")).toBe(false);
		await s.close();
	});

	test("enforcing posture with an eligible certificate, ledger, and hash-bound pilot", async () => {
		const cwd = tmpRepo();
		const certificate = eligibleCertificate();
		const ledger = eligibleLedger();
		writeFileSync(join(cwd, "certificate.json"), JSON.stringify(certificate));
		writeFileSync(
			join(cwd, "ledger.jsonl"),
			ledger.map((record) => JSON.stringify(record)).join("\n"),
		);
		writeFileSync(join(cwd, "pilot.json"), JSON.stringify(pilotFor(certificate)));
		const s = await session({
			cwd,
			env: {
				MUSE_PANEL_SECRET: SECRET,
				MUSE_CALIBRATION_CERTIFICATE: join(cwd, "certificate.json"),
				MUSE_CALIBRATION_LEDGER: join(cwd, "ledger.jsonl"),
				MUSE_PILOT_EVIDENCE: join(cwd, "pilot.json"),
			},
			seams: {
				panelAdapters: fakePanelAdapters(),
				fetchDiff: () => ({ diff: "diff --git a/f.ts b/f.ts\n+hi\n", base: "main" }),
				writeArtifact: () => undefined,
			},
		});
		expect(isStageEnforcing(s.enforcement, "panel")).toBe(true);
		const outcome = await s.runRound(roundInput());
		expect(
			outcome.verdictInfo.enforcement.stages.find((stage) => stage.stage === "panel")?.mode,
		).toBe("enforcing");
		// Enforcing + complete panel: synthesis now reports gate-eligible (recorded, still advisory
		// in the driver - merge remains incumbent-gated).
		expect(outcome.verdictInfo.panel.gateEligible).toBe(true);
		await s.close();
	});
});

describe("calibration wiring", () => {
	test("confidence gate is recorded advisory against an ineligible ledger", async () => {
		const cwd = tmpRepo();
		const ledgerPath = join(cwd, "ledger.jsonl");
		writeFileSync(
			ledgerPath,
			[calibrationRecord(0.9, "accepted"), calibrationRecord(0.9, "rejected")]
				.map((record) => JSON.stringify(record))
				.join("\n"),
		);
		const s = await session({ cwd, env: { MUSE_CALIBRATION_LEDGER: ledgerPath } });
		const outcome = await s.runRound(roundInput({ confidence: 0.95 }));
		expect(outcome.verdictInfo.calibration.status).toBe("advisory");
		expect(outcome.verdictInfo.calibration.detail).toContain("advisory");
		await s.close();
	});

	test("MUSE_CALIBRATION_BUILD writes a certificate artifact and never gates", async () => {
		const artifacts: { name: string; data: unknown }[] = [];
		const certificate = buildCalibrationCertificate(passingResults(), []);
		const s = await session({
			env: { MUSE_CALIBRATION_BUILD: "on" },
			seams: {
				buildCertificate: () => certificate,
				writeArtifact: (name, data) => artifacts.push({ name, data }),
			},
		});
		expect(artifacts).toEqual([{ name: "certificate.json", data: certificate }]);
		const outcome = await s.runRound(roundInput({ confidence: 0.1 }));
		// No ledger supplied: calibration stays a recorded skip, the round completes.
		expect(outcome.verdictInfo.calibration.status).toBe("skipped");
		await s.close();
	});
});

describe("KB feeding", () => {
	const failingRun: Run = () => ({ exitCode: 1, stdout: "", stderr: "no" });

	function kbSession(over: { kbBuilder: CiSuitesSeams["kbBuilder"]; prompts: string[] }) {
		return session({
			env: { MUSE_PANEL_SECRET: SECRET, MUSE_KB_FEED: "on" },
			run: failingRun,
			seams: {
				kbBuilder: over.kbBuilder,
				fetchDiff: () => ({ diff: "diff --git a/f.ts b/f.ts\n+hi\n", base: "main" }),
				writeArtifact: () => undefined,
				completer: async (_system, user) => {
					over.prompts.push(user);
					return JSON.stringify({ score: 5, confidence: 0.9, comments: [] });
				},
			},
		});
	}

	test("fed: the built pack reaches the ember lens prompt through runEmberReview", async () => {
		const prompts: string[] = [];
		const s = await kbSession({
			prompts,
			kbBuilder: async () => ({
				pack: { chunks: [{ path: "src/kb.ts", score: 0.9 }], buildSha: "build-1" },
				truncated: 0,
				cause: null,
			}),
		});
		const outcome = await s.runRound(roundInput());
		expect(outcome.verdictInfo.kbFed).toBe(true);
		expect(prompts.some((prompt) => prompt.includes("src/kb.ts"))).toBe(true);
		await s.close();
	}, 30000);

	test("unavailable pack records kbFed=false with the builder cause", async () => {
		const prompts: string[] = [];
		const s = await kbSession({
			prompts,
			kbBuilder: async () => ({
				pack: null,
				truncated: 0,
				cause: { code: "index_missing", detail: "KB pack unavailable (index_missing): no index" },
			}),
		});
		const outcome = await s.runRound(roundInput());
		expect(outcome.verdictInfo.kbFed).toBe(false);
		expect(outcome.verdictInfo.kbReason).toContain("index_missing");
		await s.close();
	});
});

describe("uplift/substrate seams", () => {
	test("unconfigured substrate records unavailable; uplift prefix builds per spawn", async () => {
		const s = await session({ env: { ULTRATHINK_CI_UPLIFT: "on" } });
		expect(s.substrate.status).toBe("unavailable");
		const prefix = await s.prefixFor({ headSha: SHA_A, changedFiles: ["src/a.ts"] });
		expect(prefix).toContain("<ci_uplift>");
		const outcome = await s.runRound(roundInput());
		expect(outcome.verdictInfo.uplift.status).toBe("ready");
		await s.close();
	});

	test("injected seams register, prefix, and close", async () => {
		const events: string[] = [];
		const s = await session({
			env: { ULTRATHINK_CI_UPLIFT: "on" },
			seams: {
				upliftPrefix: () => "uplift-prefix",
				registerCiSession: (input) => {
					events.push(`register:${input.repo}`);
					return { id: 1 };
				},
				closeCiSession: () => {
					events.push("close");
				},
			},
		});
		expect(await s.prefixFor({ headSha: SHA_A, changedFiles: [] })).toBe("uplift-prefix");
		expect(s.substrate.status).toBe("registered");
		await s.close();
		expect(events).toEqual(["register:acme/app", "close"]);
	});
});
