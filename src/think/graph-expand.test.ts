// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Wave B1 tests: strict validation rejects malformed XML with line/node/reason
 * (State unchanged), expansion is deterministic + idempotent (empty diff on
 * re-run), every markdown carries the header, and `manifest.json` pins sha256.
 * Non-strict mode returns a recorded refusal and writes nothing.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	commitGraphPointer,
	expandGraphXml,
	headerFor,
	isInvalidTransitionError,
	parseGraphXml,
	sha256Hex,
	validateExpansionIdempotence,
	validateGraphEdges,
	type ExpandSuccess,
} from "./graph-expand.ts";

const VALID_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GRAPH_OF_THOUGHT id="gsd-n6-18-plugin-connection" version="1">
  <NODE id="n2" kind="decompose" stateBinding="planning">
    <QUESTION>What is the boundary?</QUESTION>
    <RATIONALE>One module owns the FSM.</RATIONALE>
    <CONCLUSION>Split states, events, guards out.</CONCLUSION>
  </NODE>
  <NODE id="n1" kind="understand">
    <QUESTION>What exists today?</QUESTION>
    <DEPENDS_ON></DEPENDS_ON>
    <RATIONALE>Read the loop first.</RATIONALE>
    <CONCLUSION>Phase loop has no graphId.</CONCLUSION>
  </NODE>
  <NODE id="n3" kind="generate" stateBinding="executing">
    <QUESTION>What ships?</QUESTION>
    <DEPENDS_ON>n1, n2</DEPENDS_ON>
    <RATIONALE>Nodes after deps.</RATIONALE>
    <CONCLUSION>Three nodes suffice.</CONCLUSION>
  </NODE>
  <EDGE from="n1" to="n3" guard="state_persisted(n1)" />
  <EDGE from="n2" to="n3" guard="verified" />
  <EDGE from="n3" to="merged" guard="ingest_acked" />
  <TERMINAL id="merged" />
  <TERMINAL id="failed" />
</GRAPH_OF_THOUGHT>
`;

function mutate(xml: string, from: string, to: string): string {
	if (!xml.includes(from)) throw new Error(`fixture missing: ${from}`);
	return xml.replace(from, to);
}

function expectStrictThrow(xml: string, match: RegExp, fromState = "PLANNING"): void {
	let caught: unknown;
	try {
		parseGraphXml(xml, fromState);
	} catch (error) {
		caught = error;
	}
	expect(isInvalidTransitionError(caught)).toBe(true);
	if (!isInvalidTransitionError(caught)) return;
	expect(caught.name).toBe("InvalidTransitionError");
	expect(caught.kind).toBe("rejection");
	expect(caught.fromState).toBe(fromState);
	expect(caught.event).toBe("graph_validated");
	expect(caught.allowedEvents).toEqual([]);
	expect(typeof caught.reason).toBe("string");
	expect(caught.reason).toMatch(match);
	expect(typeof caught.line).toBe("number");
}

function expandOnce(xml: string, cursor = "n1"): { dir: string; result: ExpandSuccess } {
	const dir = mkdtempSync(join(tmpdir(), "graph-expand-"));
	const result = expandGraphXml(xml, { outDir: dir, cursor, lifecycle: "PLANNING" });
	if (!result.ok) throw new Error(`expected success: ${result.reason}`);
	return { dir, result };
}

describe("parseGraphXml strict validation", () => {
	test("accepts a valid guarded graph", () => {
		const graph = parseGraphXml(VALID_XML, "PLANNING");
		expect(graph.id).toBe("gsd-n6-18-plugin-connection");
		expect(graph.version).toBe(1);
		expect(graph.nodes.map((n) => n.id).sort()).toEqual(["n1", "n2", "n3"]);
		expect(graph.terminals).toEqual(["failed", "merged"]);
		expect(graph.digest).toBe(sha256Hex(VALID_XML));
	});

	test("rejects unknown node kind with line/node/reason", () => {
		expectStrictThrow(
			mutate(VALID_XML, 'kind="decompose"', 'kind=" brainstorm"'),
			/unknown node kind/,
		);
	});

	test("rejects dangling edge target", () => {
		expectStrictThrow(mutate(VALID_XML, 'to="merged"', 'to="nope"'), /unknown node or terminal/);
	});

	test("rejects dangling edge source", () => {
		expectStrictThrow(mutate(VALID_XML, 'from="n1"', 'from="ghost"'), /unknown node/);
	});

	test("rejects cyclic edges", () => {
		const cyclic = mutate(
			VALID_XML,
			'<EDGE from="n1" to="n3" guard="state_persisted(n1)" />',
			'<EDGE from="n3" to="n1" guard="verified" />',
		);
		expectStrictThrow(cyclic, /cyclic dependency/);
	});

	test("rejects cyclic DEPENDS_ON", () => {
		const cyclic = mutate(
			VALID_XML,
			"<DEPENDS_ON>n1, n2</DEPENDS_ON>",
			"<DEPENDS_ON>n1</DEPENDS_ON>",
		);
		const cyclic2 = mutate(cyclic, "<DEPENDS_ON></DEPENDS_ON>", "<DEPENDS_ON>n3</DEPENDS_ON>");
		expectStrictThrow(cyclic2, /cyclic dependency/);
	});

	test("rejects self-dependency", () => {
		expectStrictThrow(
			mutate(VALID_XML, "<DEPENDS_ON>n1, n2</DEPENDS_ON>", "<DEPENDS_ON>n3</DEPENDS_ON>"),
			/depends on itself/,
		);
	});

	test("rejects a missing terminal", () => {
		expectStrictThrow(
			mutate(VALID_XML, '  <TERMINAL id="failed" />\n', ""),
			/exactly the two terminals/,
		);
	});

	test("rejects a wrong terminal id", () => {
		expectStrictThrow(
			mutate(VALID_XML, '<TERMINAL id="failed" />', '<TERMINAL id="done" />'),
			/exactly the two terminals/,
		);
	});

	test("rejects an unknown guard", () => {
		expectStrictThrow(
			mutate(VALID_XML, 'guard="verified"', 'guard="eventually"'),
			/unknown edge guard/,
		);
	});

	test("rejects a guard argument referencing an unknown node", () => {
		expectStrictThrow(
			mutate(VALID_XML, 'guard="state_persisted(n1)"', 'guard="state_persisted(zz)"'),
			/unknown node "zz"/,
		);
	});

	test("rejects an unknown element (closed markup)", () => {
		expectStrictThrow(
			mutate(VALID_XML, '  <EDGE from="n2"', '  <FILTER on="n2"\n  <EDGE from="n2"'),
			/unknown element/,
		);
	});

	test("rejects an unknown attribute (closed markup)", () => {
		expectStrictThrow(
			mutate(VALID_XML, 'kind="understand"', 'kind="understand" degraded="true"'),
			/unknown attribute/,
		);
	});

	test("rejects duplicate node ids", () => {
		expectStrictThrow(mutate(VALID_XML, 'id="n2"', 'id="n1"'), /duplicate node id/);
	});

	test("rejects a non-positive version", () => {
		expectStrictThrow(mutate(VALID_XML, 'version="1"', 'version="0"'), /positive integer/);
	});

	test("rejects a node that reaches no terminal", () => {
		const stranded = mutate(
			VALID_XML,
			'  <EDGE from="n3" to="merged" guard="ingest_acked" />\n',
			"",
		);
		expectStrictThrow(stranded, /reaches no terminal/);
	});

	test("rejects DEPENDS_ON referencing an unknown node", () => {
		expectStrictThrow(
			mutate(VALID_XML, "<DEPENDS_ON>n1, n2</DEPENDS_ON>", "<DEPENDS_ON>n1, ghost</DEPENDS_ON>"),
			/unknown node "ghost"/,
		);
	});

	test("error carries the XML line of the offending node", () => {
		let caught: unknown;
		try {
			parseGraphXml(mutate(VALID_XML, 'kind="decompose"', 'kind="nope"'), "PLANNING");
		} catch (error) {
			caught = error;
		}
		if (!isInvalidTransitionError(caught)) throw new Error("expected InvalidTransitionError");
		expect(caught.nodeId).toBe("n2");
		expect(caught.line).toBe(3);
	});
});

describe("expandGraphXml determinism and idempotency", () => {
	test("writes snapshot first: fsm-snapshot.json pins id/version/digest/cursor", () => {
		const { dir } = expandOnce(VALID_XML);
		const snapshot = JSON.parse(readFileSync(join(dir, "fsm-snapshot.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(snapshot.graphId).toBe("gsd-n6-18-plugin-connection");
		expect(snapshot.graphVersion).toBe(1);
		expect(snapshot.cursor).toBe("n1");
		expect(snapshot.digest).toBe(sha256Hex(VALID_XML));
		expect(snapshot.order).toEqual(["n1", "n2", "n3"]);
		rmSync(dir, { recursive: true, force: true });
	});

	test("expand twice into fresh dirs yields byte-identical files (empty diff)", () => {
		const first = expandOnce(VALID_XML);
		const second = expandOnce(VALID_XML);
		expect(second.result.files).toEqual(first.result.files);
		for (const file of first.result.files) {
			const a = readFileSync(join(first.dir, file), "utf8");
			const b = readFileSync(join(second.dir, file), "utf8");
			expect(b).toBe(a);
		}
		rmSync(first.dir, { recursive: true, force: true });
		rmSync(second.dir, { recursive: true, force: true });
	});

	test("re-expansion into the same dir is idempotent", () => {
		const { dir } = expandOnce(VALID_XML);
		const before = new Map<string, string>();
		for (const file of readdirSync(dir)) {
			before.set(file, readFileSync(join(dir, file), "utf8"));
		}
		const again = expandGraphXml(VALID_XML, { outDir: dir, cursor: "n1", lifecycle: "PLANNING" });
		if (!again.ok) throw new Error(`expected success: ${again.reason}`);
		for (const file of readdirSync(dir)) {
			const prior = before.get(file);
			if (prior === undefined) throw new Error(`new file on re-expansion: ${file}`);
			expect(readFileSync(join(dir, file), "utf8")).toBe(prior);
		}
		rmSync(dir, { recursive: true, force: true });
	});

	test("input order does not change output bytes", () => {
		const reordered = `<?xml version="1.0" encoding="UTF-8"?>
<GRAPH_OF_THOUGHT id="gsd-n6-18-plugin-connection" version="1">
  <NODE id="n3" kind="generate" stateBinding="executing">
    <QUESTION>What ships?</QUESTION>
    <DEPENDS_ON>n1, n2</DEPENDS_ON>
    <RATIONALE>Nodes after deps.</RATIONALE>
    <CONCLUSION>Three nodes suffice.</CONCLUSION>
  </NODE>
  <NODE id="n2" kind="decompose" stateBinding="planning">
    <QUESTION>What is the boundary?</QUESTION>
    <RATIONALE>One module owns the FSM.</RATIONALE>
    <CONCLUSION>Split states, events, guards out.</CONCLUSION>
  </NODE>
  <NODE id="n1" kind="understand">
    <QUESTION>What exists today?</QUESTION>
    <DEPENDS_ON></DEPENDS_ON>
    <RATIONALE>Read the loop first.</RATIONALE>
    <CONCLUSION>Phase loop has no graphId.</CONCLUSION>
  </NODE>
  <EDGE from="n3" to="merged" guard="ingest_acked" />
  <EDGE from="n2" to="n3" guard="verified" />
  <EDGE from="n1" to="n3" guard="state_persisted(n1)" />
  <TERMINAL id="failed" />
  <TERMINAL id="merged" />
</GRAPH_OF_THOUGHT>
`;
		const first = expandOnce(VALID_XML);
		const dir = mkdtempSync(join(tmpdir(), "graph-expand-"));
		const result = expandGraphXml(reordered, { outDir: dir, cursor: "n1", lifecycle: "PLANNING" });
		if (!result.ok) throw new Error(`expected success: ${result.reason}`);
		// Order-independent outputs (STATE.md order/waves, snapshot order, node files) match;
		// only the digest (raw-bytes pin) differs by construction.
		for (const file of ["STATE.md", "fsm-snapshot.json", "n1.md", "n2.md", "n3.md"]) {
			const a = readFileSync(join(first.dir, file), "utf8");
			const b = readFileSync(join(dir, file), "utf8");
			if (file === "fsm-snapshot.json") {
				const pa = JSON.parse(a) as Record<string, unknown>;
				const pb = JSON.parse(b) as Record<string, unknown>;
				expect(pb.order).toEqual(pa.order);
				expect(pb.edges).toEqual(pa.edges);
				continue;
			}
			const stripDigest = (text: string): string =>
				text
					.split("\n")
					.filter((line) => !line.startsWith("digest: "))
					.join("\n");
			expect(stripDigest(b)).toBe(stripDigest(a));
		}
		rmSync(first.dir, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	});
});

describe("header and manifest shape", () => {
	test("every markdown starts with the graph/version/node/phase header", () => {
		const { dir } = expandOnce(VALID_XML);
		const expected = headerFor("gsd-n6-18-plugin-connection", 1, "n1", "PLANNING");
		expect(expected).toBe(
			"<!-- graph:gsd-n6-18-plugin-connection version:1 node:n1 phase:PLANNING -->",
		);
		for (const file of ["STATE.md", "n1.md", "n2.md", "n3.md"]) {
			const firstLine = readFileSync(join(dir, file), "utf8").split("\n")[0];
			expect(firstLine).toBe(expected);
		}
		rmSync(dir, { recursive: true, force: true });
	});

	test("manifest.json maps every emitted path to its sha256", () => {
		const { dir, result } = expandOnce(VALID_XML);
		const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as {
			graph: { id: string; version: number; digest: string };
			files: Record<string, string>;
		};
		expect(manifest.graph).toEqual({
			id: "gsd-n6-18-plugin-connection",
			version: 1,
			digest: sha256Hex(VALID_XML),
		});
		expect(Object.keys(manifest.files).sort()).toEqual(
			result.files.filter((f) => f !== "manifest.json"),
		);
		for (const [path, hash] of Object.entries(manifest.files)) {
			expect(hash).toMatch(/^[0-9a-f]{64}$/);
			expect(sha256Hex(readFileSync(join(dir, path), "utf8"))).toBe(hash);
		}
		expect(result.manifest).toEqual(manifest.files);
		rmSync(dir, { recursive: true, force: true });
	});
});

describe("non-strict mode", () => {
	test("malformed XML returns a recorded refusal and writes nothing", () => {
		const dir = mkdtempSync(join(tmpdir(), "graph-expand-"));
		writeFileSync(join(dir, "sentinel.txt"), "untouched");
		const bad = mutate(VALID_XML, 'kind="decompose"', 'kind="nope"');
		const result = expandGraphXml(bad, {
			outDir: join(dir, "out"),
			lifecycle: "PLANNING",
			strict: false,
		});
		expect(result.ok).toBe(false);
		if (result.ok) throw new Error("expected refusal");
		expect(result.reason).toMatch(/unknown node kind/);
		expect(result.nodeId).toBe("n2");
		expect(typeof result.line).toBe("number");
		expect(existsSync(join(dir, "out"))).toBe(false);
		expect(readFileSync(join(dir, "sentinel.txt"), "utf8")).toBe("untouched");
		rmSync(dir, { recursive: true, force: true });
	});

	test("valid XML still expands in non-strict mode", () => {
		const dir = mkdtempSync(join(tmpdir(), "graph-expand-"));
		const result = expandGraphXml(VALID_XML, {
			outDir: dir,
			cursor: "n2",
			lifecycle: "READY",
			strict: false,
		});
		expect(result.ok).toBe(true);
		const firstLine = readFileSync(join(dir, "STATE.md"), "utf8").split("\n")[0];
		expect(firstLine).toBe(
			"<!-- graph:gsd-n6-18-plugin-connection version:1 node:n2 phase:READY -->",
		);
		rmSync(dir, { recursive: true, force: true });
	});
});

describe("commitGraphPointer", () => {
	const AT = "2026-11-17T10:00:00.000Z";
	const GRAPH_ID = "gsd-n6-18-plugin-connection";

	function manifestOf(dir: string): Record<string, unknown> {
		return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
	}

	test("pins the pointer into manifest.json and leaves file hashes intact", () => {
		const { dir, result } = expandOnce(VALID_XML);
		const pointer = { graphId: GRAPH_ID, loopSeq: 1, at: AT, graphDigest: result.digest };
		expect(commitGraphPointer(dir, pointer)).toBe(true);
		const manifest = manifestOf(dir);
		expect(manifest.pointer).toEqual(pointer);
		const files = manifest.files as Record<string, string>;
		expect(files).toEqual(result.manifest);
		for (const [path, hash] of Object.entries(files)) {
			expect(sha256Hex(readFileSync(join(dir, path), "utf8"))).toBe(hash);
		}
		expect(JSON.parse(readFileSync(join(dir, "fsm-snapshot.json"), "utf8")).graphId).toBe(GRAPH_ID);
		rmSync(dir, { recursive: true, force: true });
	});

	test("re-commit of the same pointer is idempotent (byte-identical manifest)", () => {
		const { dir, result } = expandOnce(VALID_XML);
		const pointer = { graphId: GRAPH_ID, loopSeq: 1, at: AT, graphDigest: result.digest };
		expect(commitGraphPointer(dir, pointer)).toBe(true);
		const before = readFileSync(join(dir, "manifest.json"), "utf8");
		expect(commitGraphPointer(dir, pointer)).toBe(true);
		expect(readFileSync(join(dir, "manifest.json"), "utf8")).toBe(before);
		rmSync(dir, { recursive: true, force: true });
	});

	test("a newer pointer overwrites and re-commits idempotently", () => {
		const { dir, result } = expandOnce(VALID_XML);
		const first = { graphId: GRAPH_ID, loopSeq: 1, at: AT, graphDigest: result.digest };
		expect(commitGraphPointer(dir, first)).toBe(true);
		const second = { graphId: GRAPH_ID, loopSeq: 2, at: AT, graphDigest: result.digest };
		expect(commitGraphPointer(dir, second)).toBe(true);
		expect(manifestOf(dir).pointer).toEqual(second);
		const before = readFileSync(join(dir, "manifest.json"), "utf8");
		expect(commitGraphPointer(dir, second)).toBe(true);
		expect(readFileSync(join(dir, "manifest.json"), "utf8")).toBe(before);
		rmSync(dir, { recursive: true, force: true });
	});

	test("unknown graph id or digest mismatch reads as skew: false, manifest untouched", () => {
		const { dir, result } = expandOnce(VALID_XML);
		const before = readFileSync(join(dir, "manifest.json"), "utf8");
		expect(commitGraphPointer(dir, { graphId: "other-graph", loopSeq: 1, at: AT })).toBe(false);
		expect(
			commitGraphPointer(dir, { graphId: GRAPH_ID, loopSeq: 1, at: AT, graphDigest: "def456" }),
		).toBe(false);
		expect(readFileSync(join(dir, "manifest.json"), "utf8")).toBe(before);
		expect(manifestOf(dir).pointer).toBeUndefined();
		expect(result.digest).not.toBe("def456");
		rmSync(dir, { recursive: true, force: true });
	});

	test("a pointer without a digest pins without a staleness check", () => {
		const { dir } = expandOnce(VALID_XML);
		const pointer = { graphId: GRAPH_ID, loopSeq: 1, at: AT };
		expect(commitGraphPointer(dir, pointer)).toBe(true);
		expect(manifestOf(dir).pointer).toEqual(pointer);
		rmSync(dir, { recursive: true, force: true });
	});

	test("missing expansion or malformed pointer reads as skew, never throws", () => {
		const dir = mkdtempSync(join(tmpdir(), "graph-expand-"));
		expect(commitGraphPointer(dir, { graphId: GRAPH_ID, loopSeq: 1, at: AT })).toBe(false);
		const { dir: full } = expandOnce(VALID_XML);
		const before = readFileSync(join(full, "manifest.json"), "utf8");
		expect(commitGraphPointer(full, { graphId: "", loopSeq: 1, at: AT })).toBe(false);
		expect(commitGraphPointer(full, { graphId: GRAPH_ID, loopSeq: -1, at: AT })).toBe(false);
		expect(commitGraphPointer(full, { graphId: GRAPH_ID, loopSeq: 1, at: "  " })).toBe(false);
		expect(readFileSync(join(full, "manifest.json"), "utf8")).toBe(before);
		rmSync(dir, { recursive: true, force: true });
		rmSync(full, { recursive: true, force: true });
	});

	describe("validateExpansionIdempotence", () => {
		test("valid: manifest present and digest matches", () => {
			const { dir, result } = expandOnce(VALID_XML);
			const evidence = validateExpansionIdempotence(dir, result.digest);
			expect(evidence.valid).toBe(true);
			expect(evidence.status).toBe("valid");
			expect(evidence.manifestPath).toBe(join(dir, "manifest.json"));
			expect(evidence.graphId).toBe("gsd-n6-18-plugin-connection");
			expect(evidence.digest).toBe(result.digest);
			expect(
				validateExpansionIdempotence(dir, (id) =>
					id === "gsd-n6-18-plugin-connection" ? result.digest : undefined,
				).valid,
			).toBe(true);
			rmSync(dir, { recursive: true, force: true });
		});

		test("stale: digest mismatch", () => {
			const { dir } = expandOnce(VALID_XML);
			const evidence = validateExpansionIdempotence(dir, "def456");
			expect(evidence.valid).toBe(false);
			expect(evidence.status).toBe("stale");
			expect(evidence.manifestPath).toBe(join(dir, "manifest.json"));
			expect(evidence.expectedDigest).toBe("def456");
			rmSync(dir, { recursive: true, force: true });
		});

		test("missing: no manifest", () => {
			const dir = mkdtempSync(join(tmpdir(), "graph-expand-"));
			const evidence = validateExpansionIdempotence(dir, "anything");
			expect(evidence.valid).toBe(false);
			expect(evidence.status).toBe("missing");
			expect(evidence.manifestPath).toBe(join(dir, "manifest.json"));
			rmSync(dir, { recursive: true, force: true });
		});
	});
});

describe("validateGraphEdges", () => {
	const nodes = [
		{ id: "n1", line: 1, dependsOn: [] as string[] },
		{ id: "n2", line: 2, dependsOn: ["n1"] },
		{ id: "n3", line: 3, dependsOn: ["n1", "n2"] },
	];
	const terminals = ["merged", "failed"];
	const edges = [
		{ from: "n1", to: "n3", guard: "state_persisted(n1)", line: 4 },
		{ from: "n3", to: "merged", guard: "ingest_acked", line: 5 },
	];

	test("accepts a valid graph with no refusals", () => {
		expect(
			validateGraphEdges(nodes, terminals, edges, new Map(nodes.map((n) => [n.id, n.dependsOn]))),
		).toEqual([]);
		const graph = parseGraphXml(VALID_XML, "PLANNING");
		expect(validateGraphEdges(graph.nodes, graph.terminals, graph.edges)).toEqual([]);
	});

	test("collects unknown from/to, terminal-from, guard-arg, dangling and self refusals", () => {
		const refusals = validateGraphEdges(
			[
				{ id: "n1", line: 1, dependsOn: ["ghost-dep", "n1"] },
				{ id: "n2", line: 2, dependsOn: [] },
			],
			terminals,
			[
				{ from: "ghost-from", to: "n1", guard: "verified", line: 3 },
				{ from: "merged", to: "n1", guard: "verified", line: 4 },
				{ from: "n1", to: "ghost-to", guard: "verified(ghost-arg)", line: 5 },
			],
			new Map<string, string[]>([["n1", ["ghost-dep", "n1"]]]),
		);
		const reasons = refusals.map((r) => r.reason);
		expect(reasons).toContain('edge from="ghost-from" references unknown node');
		expect(reasons).toContain('edge from="merged" starts at a terminal (edges start at nodes)');
		expect(reasons).toContain('edge to="ghost-to" references unknown node or terminal');
		expect(reasons).toContain(
			'edge guard "verified(ghost-arg)" references unknown node "ghost-arg"',
		);
		expect(reasons).toContain('<DEPENDS_ON> references unknown node "ghost-dep"');
		expect(reasons).toContain('node "n1" depends on itself');
		expect(refusals.find((r) => r.reason.includes("ghost-dep"))?.nodeId).toBe("n1");
		expect(refusals.find((r) => r.reason.includes("ghost-from"))?.line).toBe(3);
	});

	test("reports an edge cycle with the deterministic path", () => {
		const refusals = validateGraphEdges(
			["n1", "n2"],
			terminals,
			[
				{ from: "n1", to: "n2", guard: "verified" },
				{ from: "n2", to: "n1", guard: "verified" },
			],
			new Map(),
		);
		expect(refusals).toHaveLength(1);
		expect(refusals[0]?.reason).toBe("cyclic dependency involving node n1: n1 -> n2 -> n1");
		expect(refusals[0]?.nodeId).toBe("n1");
	});

	test("reports a dependsOn cycle over dep -> node direction", () => {
		const refusals = validateGraphEdges(["n1", "n2"], terminals, [], {
			n1: ["n2"],
			n2: ["n1"],
		});
		expect(refusals[0]?.reason).toBe("cyclic dependency involving node n1: n1 -> n2 -> n1");
	});

	test("parseGraphXml throws the first refusal and expandGraphXml refuses non-strict", () => {
		const cyclic = mutate(
			VALID_XML,
			'<EDGE from="n1" to="n3" guard="state_persisted(n1)" />',
			'<EDGE from="n3" to="n1" guard="verified" />',
		);
		expectStrictThrow(cyclic, /cyclic dependency involving node n1: n1 -> n3 -> n1/);
		const dir = mkdtempSync(join(tmpdir(), "graph-expand-"));
		const refusal = expandGraphXml(cyclic, { outDir: dir, cursor: "n1", strict: false });
		expect(refusal.ok).toBe(false);
		if (!refusal.ok) {
			expect(refusal.reason).toMatch(/cyclic dependency involving node n1: n1 -> n3 -> n1/);
		}
		expect(existsSync(join(dir, "manifest.json"))).toBe(false);
		rmSync(dir, { recursive: true, force: true });
	});
});
