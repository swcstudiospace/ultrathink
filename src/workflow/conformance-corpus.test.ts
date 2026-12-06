// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildConformanceCorpus } from "./conformance-corpus.ts";
import type { ConformanceCorpus } from "./conformance-corpus.ts";
import type { PhaseLifecycle } from "./phase-loop.ts";
import { replayPhaseLifecycle } from "./phase-loop.ts";

const CORPUS_PATH = join(
	import.meta.dir,
	"..",
	"..",
	"contracts",
	"loop-contract",
	"conformance-corpus.json",
);

function committedCorpus(): ConformanceCorpus {
	return JSON.parse(readFileSync(CORPUS_PATH, "utf8")) as ConformanceCorpus;
}

describe("conformance corpus (UT-3, F3 seed)", () => {
	test("the committed artefact equals a fresh build (drift check)", () => {
		expect(committedCorpus()).toEqual(JSON.parse(JSON.stringify(buildConformanceCorpus())));
	});

	test("the seed holds 130 walks: every matrix cell, every illegal pair, the scenarios", () => {
		const corpus = buildConformanceCorpus();
		expect(corpus.fsmSchemaVersion).toBe(3);
		expect(corpus.walks).toHaveLength(130);
		expect(corpus.walks.filter((walk) => walk.kind === "legal")).toHaveLength(22);
		expect(corpus.walks.filter((walk) => walk.kind === "illegal")).toHaveLength(108);
		expect(corpus.walks.filter((walk) => walk.id.startsWith("cell-"))).toHaveLength(15);
		expect(corpus.walks.filter((walk) => walk.id.startsWith("scenario-"))).toHaveLength(6);
		expect(corpus.digest).toMatch(/^[0-9a-f]{64}$/);
	});

	// The reference runner (F3): every project mirrors this execution
	// against its own FSM tables. Legal walks must reach their final
	// state; illegal walks must be rejected at the named step.
	test("every committed walk executes as declared against the replay engine", () => {
		const corpus = committedCorpus();
		for (const walk of corpus.walks) {
			if (walk.kind === "legal") {
				const expected = (walk.expect as { finalState: PhaseLifecycle }).finalState;
				expect(replayPhaseLifecycle(walk.initial, walk.steps)).toBe(expected);
			} else {
				const step = (walk.expect as { rejectionAtStep: number }).rejectionAtStep;
				expect(() => replayPhaseLifecycle(walk.initial, walk.steps.slice(0, step))).not.toThrow();
				expect(() => replayPhaseLifecycle(walk.initial, walk.steps.slice(0, step + 1))).toThrow();
			}
		}
	});
});
