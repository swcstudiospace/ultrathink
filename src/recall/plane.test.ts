// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	buildPlaneProvenance,
	EMBED_PLANES,
	isUnderstudyServed,
	PLANE_DEGRADATION,
	parseEmbedPlane,
	planeFindings,
	RECALL_FUNCTIONS,
	type PlaneAttribution,
} from "./plane.ts";

describe("parseEmbedPlane", () => {
	test("every plane in the closed set parses", () => {
		for (const plane of EMBED_PLANES) expect(parseEmbedPlane(plane)).toBe(plane);
	});

	test("anything else is unreported, never guessed", () => {
		for (const value of [
			"LOCAL",
			" local",
			"local ",
			"",
			"teI",
			"gpu",
			0,
			1,
			null,
			undefined,
			{},
			[],
		])
			expect(parseEmbedPlane(value)).toBeUndefined();
	});
});

describe("buildPlaneProvenance", () => {
	test("entries come out in RECALL_FUNCTIONS order, copied, never aliased", () => {
		const attributions: PlaneAttribution[] = [
			{ fn: "ragflow", source: "external" },
			{ fn: "substrate", source: "reach", plane: "local" },
			{ fn: "hindsight", source: "external" },
		];
		const entries = buildPlaneProvenance(attributions);
		expect(entries.map((entry) => entry.fn)).toEqual([...RECALL_FUNCTIONS]);
		entries[0]!.plane = "mixed";
		expect(attributions[1]!.plane).toBe("local");
	});

	test("an attribution with no plane keeps the field absent", () => {
		const [entry] = buildPlaneProvenance([{ fn: "substrate", source: "reach" }]);
		expect(entry).toEqual({ fn: "substrate", source: "reach" });
		expect(entry !== undefined && "plane" in entry).toBe(false);
	});
});

describe("plane-kill fixture (SPE-45173)", () => {
	// The fixture stands in for the reach: a reply stamped with a plane is what the reach sends when that
	// plane served. Killing a plane in the fixture means the surviving plane's stamp arrives instead.
	test("local plane killed: the tailnet plane serves, and the round is marked understudy", () => {
		const entries = buildPlaneProvenance([
			{ fn: "substrate", source: "reach", plane: parseEmbedPlane("tailnet") },
			{ fn: "hindsight", source: "external" },
			{ fn: "ragflow", source: "external" },
		]);
		const [substrate] = entries;
		expect(substrate !== undefined && isUnderstudyServed(substrate)).toBe(true);
		expect(planeFindings(entries)).toEqual([
			'recall function "substrate" was served by the tailnet embedding plane: the local plane did not serve',
		]);
	});

	test("tailnet plane killed: the local plane serves, and nothing is marked", () => {
		const entries = buildPlaneProvenance([
			{ fn: "substrate", source: "reach", plane: parseEmbedPlane("local") },
		]);
		const [substrate] = entries;
		expect(substrate !== undefined && isUnderstudyServed(substrate)).toBe(false);
		expect(planeFindings(entries)).toEqual([]);
	});

	test("cache and mixed stamps are served answers, not understudy marks", () => {
		for (const plane of ["cache", "mixed"] as const) {
			const entries = buildPlaneProvenance([{ fn: "substrate", source: "reach", plane }]);
			expect(planeFindings(entries)).toEqual([]);
		}
	});
});

describe("planeFindings", () => {
	test("a reach function with no stamp is named unreported", () => {
		const entries = buildPlaneProvenance([{ fn: "substrate", source: "reach" }]);
		expect(planeFindings(entries)).toEqual([
			'recall function "substrate" reported no embedding plane: the reach did not stamp its answer',
		]);
	});

	test("external functions are silent: their server embeds for them", () => {
		const entries = buildPlaneProvenance([
			{ fn: "hindsight", source: "external" },
			{ fn: "ragflow", source: "external" },
		]);
		expect(planeFindings(entries)).toEqual([]);
	});
});

describe("PLANE_DEGRADATION (SPE-45174)", () => {
	test("the brief rides the reach: surviving plane serves, both down is absent", () => {
		expect(PLANE_DEGRADATION.substrate).toEqual({
			localDown: "understudy",
			tailnetDown: "primary",
			bothDown: "absent",
		});
	});

	test("hindsight and ragflow embed externally: no reach outage degrades them", () => {
		for (const fn of ["hindsight", "ragflow"] as const)
			expect(PLANE_DEGRADATION[fn]).toEqual({
				localDown: "unaffected",
				tailnetDown: "unaffected",
				bothDown: "unaffected",
			});
	});

	test("every recall function has a degradation row", () => {
		expect(Object.keys(PLANE_DEGRADATION).sort()).toEqual([...RECALL_FUNCTIONS].sort());
	});
});
