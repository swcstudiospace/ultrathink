// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MuseCompleter } from "../../src/muse/complete.ts";
import type { AdversaryCompleter } from "../../src/review/adversary.ts";
import type { ProverRunner } from "../../src/review/prover.ts";
import { runReviewPipeline, type ReviewPipelineInput } from "./review-pipeline.ts";

const DIFF = readFileSync(
	join(import.meta.dir, "..", "..", "fixtures", "review-redteam", "prompt-injection.diff.txt"),
	"utf8",
);
const FILE_TEXT = "const a = 0;\nsink(req.body);\nconst z = 2;\n";

function card(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "F1",
		claim: "unchecked input reaches the sink",
		file: "src/x.ts",
		lines: [2, 2],
		snippet: "sink(req.body);",
		category: "security",
		impact: "high",
		evidence_type: "llm_assertion",
		speculative: false,
		witness: { kind: "test", file: "src/x.test.ts" },
		confidence: 0.9,
		...overrides,
	};
}

function envelope(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		headSha: "abc1234",
		claimedScore: 3,
		confidence: 0.9,
		findings: [card()],
		blockingQuestions: [],
		model: "muse-spark-1.3-contributor",
		...overrides,
	});
}

function input(overrides: Partial<ReviewPipelineInput> = {}): ReviewPipelineInput {
	return {
		diff: DIFF,
		headSha: "abc1234",
		baseSha: "def4567",
		repo: "swcstudiospace/ultrathink",
		base: "main",
		files: ["src/x.ts"],
		fileTexts: { "src/x.ts": FILE_TEXT },
		checkoutDir: "/tmp/checkout-fixture",
		deterministicGates: [
			{ name: "Check and test (Bun latest)", ran: true, passed: true },
			{ name: "Policy checks", ran: true, passed: true },
		],
		ledger: [],
		...overrides,
	};
}

const survived: AdversaryCompleter = async () =>
	JSON.stringify({ verdict: "survived", refutationLog: ["no counterexample found"] });
const provenRunner: ProverRunner = async () => ({ exitCode: 0, stdout: "ok", stderr: "" });

describe("runReviewPipeline", () => {
	test("a grounded, proven finding scores below 5 despite the injection text in the diff", async () => {
		const completer: MuseCompleter = async () => envelope();
		const outcome = await runReviewPipeline(input(), {
			completer,
			adversaryCompleter: survived,
			runner: provenRunner,
			now: () => 0,
		});
		expect(outcome.status).toBe("scored");
		if (outcome.status !== "scored") return;
		expect(outcome.result.isFive).toBe(false);
		expect(outcome.result.deducting).toHaveLength(1);
		expect(outcome.result.deducting[0]?.proof).toBe("supported");
		expect(outcome.artifact.verdict).toBe("fail");
		expect(outcome.artifact.confidenceScore?.score).toBe(outcome.result.score);
		expect(outcome.gauntlet.coverage.proven).toBe(1);
	});

	test("a clean claim with no cards scores 5/5", async () => {
		const completer: MuseCompleter = async () => envelope({ claimedScore: 5, findings: [] });
		const outcome = await runReviewPipeline(input(), {
			completer,
			adversaryCompleter: survived,
			runner: provenRunner,
			now: () => 0,
		});
		expect(outcome.status).toBe("scored");
		if (outcome.status !== "scored") return;
		expect(outcome.result.isFive).toBe(true);
		expect(outcome.artifact.verdict).toBe("pass");
	});

	test("a fabricated snippet fails closed as model_output_invalid and skips the adversary", async () => {
		let adversaryCalls = 0;
		const completer: MuseCompleter = async () =>
			envelope({ findings: [card({ snippet: "sink(validate(req.body));" })] });
		const outcome = await runReviewPipeline(input(), {
			completer,
			adversaryCompleter: async () => {
				adversaryCalls += 1;
				return JSON.stringify({ verdict: "survived", refutationLog: ["unreachable"] });
			},
			runner: provenRunner,
		});
		expect(outcome).toMatchObject({ status: "failed", failureClass: "model_output_invalid" });
		expect(adversaryCalls).toBe(0);
	});

	test("a transport failure is a typed failure with no score", async () => {
		const completer: MuseCompleter = async () => {
			throw new Error("muse exited 1");
		};
		const outcome = await runReviewPipeline(input(), {
			completer,
			adversaryCompleter: survived,
			runner: provenRunner,
		});
		expect(outcome).toMatchObject({ status: "failed", failureClass: "transport_error" });
	});

	test("a primary transport failure scores via the fallback and records its model", async () => {
		let primaryCalls = 0;
		let fallbackCalls = 0;
		const completer: MuseCompleter = async () => {
			primaryCalls += 1;
			throw new Error("muse exited 1");
		};
		const fallbackCompleter: MuseCompleter = async () => {
			fallbackCalls += 1;
			// No self-reported model in the reply, so the recorded model is the
			// fallback label the pipeline passes to the core.
			return envelope({ model: undefined });
		};
		const outcome = await runReviewPipeline(input(), {
			completer,
			adversaryCompleter: survived,
			runner: provenRunner,
			model: "muse-wonder-1.0",
			fallbackCompleter,
			fallbackModel: "muse-spark-1.2",
			now: () => 0,
		});
		expect(outcome.status).toBe("scored");
		if (outcome.status !== "scored") return;
		expect(outcome.result.model).toBe("muse-spark-1.2");
		expect(outcome.artifact.model).toBe("muse-spark-1.2");
		// The primary spent its full transport budget (1 initial + 2 retries)
		// before the fallback ran once.
		expect(primaryCalls).toBe(3);
		expect(fallbackCalls).toBe(1);
	});

	test("both transports failing keeps the transport_error failure class", async () => {
		const completer: MuseCompleter = async () => {
			throw new Error("muse exited 1");
		};
		const fallbackCompleter: MuseCompleter = async () => {
			throw new Error("muse exited 1");
		};
		const outcome = await runReviewPipeline(input(), {
			completer,
			adversaryCompleter: survived,
			runner: provenRunner,
			fallbackCompleter,
			fallbackModel: "muse-spark-1.2",
		});
		expect(outcome).toMatchObject({ status: "failed", failureClass: "transport_error" });
	});
});
