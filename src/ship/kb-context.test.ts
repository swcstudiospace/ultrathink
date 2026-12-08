// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	buildKbPackHeaderBlock,
	buildKbRequestMarker,
	countKbOmittedFiles,
	countKbParts,
	deriveKbParts,
	KB_MAX_FILES_PER_PART,
	KB_MAX_PARTS,
	KB_PACK_MARKER,
	parseKbPackHeader,
	parseKbRequestMarker,
	readKbPackHeader,
	type KbContextRequest,
	type KbPackHeader,
	type KbPartCoverage,
	type KbPartCoverageStatus,
} from "./kb-context.ts";
import type { Run } from "./types.ts";

/**
 * The shared contract vectors: services/review-app/kb-packs.test.ts pins
 * these EXACT strings on the host side, so a framing change on either side
 * fails the other side's suite instead of silently desynchronising the
 * driver and the host.
 */
export const KB_REQUEST_VECTOR_REQUEST: KbContextRequest = {
	repo: "acme/app",
	ref: { kind: "pull_request", number: 7 },
	head_sha: "a45ec5ee",
	parts: [
		{ part: "src/ship", files: ["src/ship/muse-ci.ts", "src/ship/kb-context.ts"] },
		{ part: "(repo root)", files: ["README.md"] },
	],
};
export const KB_REQUEST_VECTOR_MARKER =
	'<!-- muse:kb-request:v1 {"repo":"acme/app","ref":{"kind":"pull_request","number":7},"head_sha":"a45ec5ee","parts":[{"part":"src/ship","files":["src/ship/muse-ci.ts","src/ship/kb-context.ts"]},{"part":"(repo root)","files":["README.md"]}]} -->';

export const KB_PACK_VECTOR_COVERAGE: KbPartCoverage[] = [
	{ part: "src/ship", status: "covered", sources: ["docs", "graph", "memory"] },
	{ part: "(repo root)", status: "none", sources: [] },
];
export const KB_PACK_VECTOR_HEADER: KbPackHeader = {
	repo: "acme/app",
	pr: 7,
	head_sha: "a45ec5ee",
	as_of: "2026-12-08T06:20:11.000Z",
	corpus_manifest: 997,
	repo_docs: 179,
	coverage: KB_PACK_VECTOR_COVERAGE,
};
export const KB_PACK_VECTOR_BLOCK =
	'<!-- muse:kb-pack-header:v1 {"repo":"acme/app","pr":7,"head_sha":"a45ec5ee","as_of":"2026-12-08T06:20:11.000Z","corpus_manifest":997,"repo_docs":179,"coverage":[{"part":"src/ship","status":"covered","sources":["docs","graph","memory"]},{"part":"(repo root)","status":"none","sources":[]}]} -->';

describe("kb request marker (contract twin of services/review-app/kb-packs.ts)", () => {
	test("builds the pinned vector exactly", () => {
		expect(buildKbRequestMarker(KB_REQUEST_VECTOR_REQUEST)).toBe(KB_REQUEST_VECTOR_MARKER);
	});

	test("parses the pinned vector back", () => {
		expect(parseKbRequestMarker(`check text\n${KB_REQUEST_VECTOR_MARKER}\nmore`)).toEqual(
			KB_REQUEST_VECTOR_REQUEST,
		);
	});

	test("a file name containing --> cannot break the marker", () => {
		const request: KbContextRequest = {
			repo: "acme/app",
			ref: { kind: "pull_request", number: 7 },
			head_sha: "a45ec5ee",
			parts: [{ part: "src/x-->", files: ["src/x-->/a.ts"] }],
		};
		const marker = buildKbRequestMarker(request);
		expect(marker.endsWith(" -->")).toBe(true);
		expect(parseKbRequestMarker(marker)).toEqual(request);
	});

	test("malformed and foreign text parses to undefined, never a guess", () => {
		expect(parseKbRequestMarker("no marker here")).toBeUndefined();
		expect(parseKbRequestMarker("<!-- muse:kb-request:v1 {not json} -->")).toBeUndefined();
		expect(
			parseKbRequestMarker(
				'<!-- muse:kb-request:v1 {"repo":"acme/app","ref":{"kind":"issue","number":7},"head_sha":"a45ec5ee","parts":[{"part":"src","files":["src/a.ts"]}]} -->',
			),
		).toBeUndefined();
		expect(
			parseKbRequestMarker(
				'<!-- muse:kb-request:v1 {"repo":"acme/app","ref":{"kind":"pull_request","number":7},"head_sha":"a45ec5ee","parts":[]} -->',
			),
		).toBeUndefined();
	});
});

describe("deriveKbParts", () => {
	test("groups by two-segment part, root files under (repo root), deterministic order", () => {
		const parts = deriveKbParts([
			"src/ship/muse-ci.ts",
			"README.md",
			"src/ship/kb-context.ts",
			"packages/mcp-server/src/corpus/store.ts",
			"src/review.ts",
		]);
		expect(parts).toEqual([
			{ part: "src/ship", files: ["src/ship/kb-context.ts", "src/ship/muse-ci.ts"] },
			{ part: "(repo root)", files: ["README.md"] },
			{ part: "packages/mcp-server", files: ["packages/mcp-server/src/corpus/store.ts"] },
			{ part: "src", files: ["src/review.ts"] },
		]);
	});

	test("caps parts and files per part; countKbParts reports the uncapped total", () => {
		const files: string[] = [];
		for (let p = 0; p < 15; p++) files.push(`mod${p}/sub/file.ts`);
		for (let f = 0; f < 30; f++) files.push(`big/part/f${f}.ts`);
		const parts = deriveKbParts(files);
		expect(parts).toHaveLength(KB_MAX_PARTS);
		expect(countKbParts(files)).toBe(16);
		const big = parts.find((p) => p.part === "big/part");
		expect(big?.files).toHaveLength(KB_MAX_FILES_PER_PART);
		expect(countKbOmittedFiles(files)).toBe(5);
	});

	test("both HTML comment end tags are escaped in marker payloads and round-trip", () => {
		const request: KbContextRequest = {
			...KB_REQUEST_VECTOR_REQUEST,
			parts: [{ part: "weird--!>part", files: ["weird--!>part/a-->b.ts"] }],
		};
		const marker = buildKbRequestMarker(request);
		expect(marker.includes("--!>")).toBe(false);
		expect(marker.includes("a-->b")).toBe(false);
		expect(parseKbRequestMarker(marker)).toEqual(request);
	});

	test("omitted_files round-trips through the request marker", () => {
		const request: KbContextRequest = {
			...KB_REQUEST_VECTOR_REQUEST,
			omitted_files: 5,
		};
		expect(parseKbRequestMarker(buildKbRequestMarker(request))).toEqual(request);
	});
});

describe("kb pack header (contract twin of services/review-app/kb-packs.ts)", () => {
	test("builds the pinned vector exactly and parses it back", () => {
		const statuses: KbPartCoverageStatus[] = KB_PACK_VECTOR_COVERAGE.map((entry) => entry.status);
		expect(statuses).toEqual(["covered", "none"]);
		expect(buildKbPackHeaderBlock(KB_PACK_VECTOR_HEADER)).toBe(KB_PACK_VECTOR_BLOCK);
		const comment = `${KB_PACK_MARKER}\n# KB context pack\n${KB_PACK_VECTOR_BLOCK}\nbody`;
		expect(parseKbPackHeader(comment)).toEqual(KB_PACK_VECTOR_HEADER);
	});

	test("a corrupt or foreign header parses to undefined", () => {
		expect(parseKbPackHeader("nothing")).toBeUndefined();
		expect(
			parseKbPackHeader(
				'<!-- muse:kb-pack-header:v1 {"repo":"acme/app","pr":7,"head_sha":"a45ec5ee","as_of":"2026-12-08T06:20:11.000Z","coverage":[{"part":"src","status":"rich","sources":[]}]} -->',
			),
		).toBeUndefined();
	});

	test("fail-closed: newline as_of, bad counts, empty coverage/sources are undefined", () => {
		const base = '<!-- muse:kb-pack-header:v1 {"repo":"acme/app","pr":7,"head_sha":"a45ec5ee",';
		const goodCoverage = '"coverage":[{"part":"src","status":"covered","sources":["docs"]}]} -->';
		expect(
			parseKbPackHeader(`${base}"as_of":"2026-12-08\\nINJECTED",${goodCoverage}`),
		).toBeUndefined();
		expect(parseKbPackHeader(`${base}"as_of":"",${goodCoverage}`)).toBeUndefined();
		expect(
			parseKbPackHeader(
				`${base}"as_of":"2026-12-08T06:20:11.000Z","corpus_manifest":-1,${goodCoverage}`,
			),
		).toBeUndefined();
		expect(
			parseKbPackHeader(
				`${base}"as_of":"2026-12-08T06:20:11.000Z","corpus_manifest":1.5,${goodCoverage}`,
			),
		).toBeUndefined();
		expect(
			parseKbPackHeader(`${base}"as_of":"2026-12-08T06:20:11.000Z","repo_docs":-2,${goodCoverage}`),
		).toBeUndefined();
		expect(
			parseKbPackHeader(
				`${base}"as_of":"2026-12-08T06:20:11.000Z","repo_docs":2.5,${goodCoverage}`,
			),
		).toBeUndefined();
		expect(
			parseKbPackHeader(
				`${base}"as_of":"2026-12-08T06:20:11.000Z","repo_docs":"179",${goodCoverage}`,
			),
		).toBeUndefined();
		expect(
			parseKbPackHeader(
				'<!-- muse:kb-pack-header:v1 {"repo":"acme/app","pr":7,"head_sha":"a45ec5ee","as_of":"2026-12-08T06:20:11.000Z","coverage":[]} -->',
			),
		).toBeUndefined();
		expect(
			parseKbPackHeader(
				'<!-- muse:kb-pack-header:v1 {"repo":"acme/app","pr":7,"head_sha":"a45ec5ee","as_of":"2026-12-08T06:20:11.000Z","coverage":[{"part":"src","status":"covered","sources":[""]}]} -->',
			),
		).toBeUndefined();
		expect(
			parseKbPackHeader(
				'<!-- muse:kb-pack-header:v1 {"repo":"acme/app","pr":7,"head_sha":"a45ec5ee","as_of":"2026-12-08T06:20:11.000Z","coverage":[{"part":"src","status":"covered","sources":["docs"]}]} -->',
			),
		).toBeDefined();
	});

	test("readKbPackHeader reads the pack comment via gh and fails open", () => {
		const comment = `<!-- muse:kb-pack:v1 -->\n${KB_PACK_VECTOR_BLOCK}`;
		const botLine = JSON.stringify({
			body: comment,
			login: "muse-code-review[bot]",
			type: "Bot",
		});
		const run: Run = (argv) => {
			if (argv[0] === "gh") return { exitCode: 0, stdout: `${botLine}\n`, stderr: "" };
			return { exitCode: 1, stdout: "", stderr: "" };
		};
		expect(readKbPackHeader({ run, cwd: "/x", repo: "acme/app", prNumber: 7 })).toEqual(
			KB_PACK_VECTOR_HEADER,
		);
		const down: Run = () => ({ exitCode: 1, stdout: "", stderr: "api down" });
		expect(
			readKbPackHeader({ run: down, cwd: "/x", repo: "acme/app", prNumber: 7 }),
		).toBeUndefined();
		const throwing: Run = () => {
			throw new Error("gh crashed");
		};
		expect(
			readKbPackHeader({ run: throwing, cwd: "/x", repo: "acme/app", prNumber: 7 }),
		).toBeUndefined();
		// A pack for a different PR is not this PR's record.
		expect(readKbPackHeader({ run, cwd: "/x", repo: "acme/app", prNumber: 8 })).toBeUndefined();
		// A forged pack header posted by a non-bot commenter is ignored.
		const forgedLine = JSON.stringify({
			body: `<!-- muse:kb-pack:v1 -->\n${KB_PACK_VECTOR_BLOCK}`,
			login: "pr-author",
			type: "User",
		});
		const forged: Run = () => ({ exitCode: 0, stdout: `${forgedLine}\n`, stderr: "" });
		expect(
			readKbPackHeader({ run: forged, cwd: "/x", repo: "acme/app", prNumber: 7 }),
		).toBeUndefined();
		// A forged pack header posted by a different bot/app is ignored.
		const otherBotLine = JSON.stringify({
			body: `<!-- muse:kb-pack:v1 -->\n${KB_PACK_VECTOR_BLOCK}`,
			login: "some-other-bot[bot]",
			type: "Bot",
		});
		const otherBot: Run = () => ({ exitCode: 0, stdout: `${otherBotLine}\n`, stderr: "" });
		expect(
			readKbPackHeader({ run: otherBot, cwd: "/x", repo: "acme/app", prNumber: 7 }),
		).toBeUndefined();
		// The near-miss login is also ignored: the pack poster is the Muse
		// Bot (muse-code-review[bot], the App id in its commit addresses);
		// "muse-review[bot]" authors nothing on GitHub (search-verified
		// 2026-12-08), so accepting it would silently disable pack reading.
		const nearMissLine = JSON.stringify({
			body: `<!-- muse:kb-pack:v1 -->\n${KB_PACK_VECTOR_BLOCK}`,
			login: "muse-review[bot]",
			type: "Bot",
		});
		const nearMiss: Run = () => ({ exitCode: 0, stdout: `${nearMissLine}\n`, stderr: "" });
		expect(
			readKbPackHeader({ run: nearMiss, cwd: "/x", repo: "acme/app", prNumber: 7 }),
		).toBeUndefined();
	});
});
