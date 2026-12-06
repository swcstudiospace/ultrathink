// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildConformanceCorpus } from "./conformance-corpus.ts";
import { buildGuardCatalogue } from "./guard-catalogue.ts";
import { buildLoopContract, renderLoopContractReadme } from "./loop-contract.ts";

const CONTRACT_DIR = join(import.meta.dir, "..", "..", "contracts", "loop-contract");

function corpusSummary() {
	const corpus = buildConformanceCorpus();
	return {
		walks: corpus.walks.length,
		legal: corpus.walks.filter((walk) => walk.kind === "legal").length,
		illegal: corpus.walks.filter((walk) => walk.kind === "illegal").length,
	};
}

describe("loop contract (UT-3, F1)", () => {
	test("derives the five-phase order and the lifecycle set from the matrix", () => {
		const contract = buildLoopContract();
		expect(contract.fsmSchemaVersion).toBe(3);
		expect(contract.phases).toEqual([
			{ name: "Discuss", lifecycle: "discussing" },
			{ name: "Plan", lifecycle: "planning" },
			{ name: "Execute", lifecycle: "executing" },
			{ name: "Verify", lifecycle: "verifying" },
			{ name: "Ship", lifecycle: "completed" },
		]);
		expect(contract.lifecycles).toHaveLength(11);
		expect(contract.digest).toMatch(/^[0-9a-f]{64}$/);
	});

	test("publishes the full transition table: 15 cells, terminals empty, answer-id only on re-entry", () => {
		const contract = buildLoopContract();
		expect(contract.transitions).toHaveLength(15);
		expect(contract.transitions.filter((row) => row.from === "failed")).toEqual([]);
		expect(contract.transitions.filter((row) => row.from === "cleaned-up")).toEqual([]);
		const resolve = contract.transitions.find(
			(row) => row.from === "awaiting-decision" && row.event === "resolve(HTIL)",
		);
		expect(resolve?.requiresAnswerId).toBe(true);
		expect(resolve?.to).toContain("verifying");
		const loopBack = contract.transitions.find(
			(row) => row.from === "verifying" && row.event === "attempt(Execute)",
		);
		expect(loopBack?.to).toEqual(["executing"]);
		expect(contract.transitions.every((row) => row.recorded)).toBe(true);
	});

	test("declares the transition-event envelope and composes the guard catalogue by digest", () => {
		const contract = buildLoopContract();
		const fields = contract.envelope.fields;
		expect(fields.find((field) => field.name === "graphPtr")?.required).toBe(false);
		expect(fields.find((field) => field.name === "seq")?.required).toBe(false);
		expect(fields.find((field) => field.name === "event")?.required).toBe(true);
		expect(contract.envelope.pointerFields.map((field) => field.name)).toEqual([
			"graphId",
			"loopSeq",
			"at",
			"graphDigest",
		]);
		const catalogue = buildGuardCatalogue();
		expect(contract.guardCatalogue.digest).toBe(catalogue.digest);
		expect(contract.guardCatalogue.guards).toEqual(catalogue.guards.map((guard) => guard.name));
	});

	test("the committed artefacts equal a fresh build (drift check)", () => {
		const committed = JSON.parse(
			readFileSync(join(CONTRACT_DIR, "loop-contract.json"), "utf8"),
		) as unknown;
		expect(committed).toEqual(JSON.parse(JSON.stringify(buildLoopContract())));
		const readme = readFileSync(join(CONTRACT_DIR, "README.md"), "utf8");
		expect(readme).toBe(renderLoopContractReadme(buildLoopContract(), corpusSummary()));
	});

	test("the rendered contract text names the digest, the phases and the corpus counts", () => {
		const contract = buildLoopContract();
		const readme = renderLoopContractReadme(contract, corpusSummary());
		expect(readme).toContain(contract.digest);
		expect(readme).toContain("| Verify | verifying |");
		expect(readme).toContain("130 transition walks (22 legal, 108 illegal)");
	});
});
