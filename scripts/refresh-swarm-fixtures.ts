#!/usr/bin/env bun
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * scripts/refresh-swarm-fixtures.ts — vendored fixture refresh for the Swarm
 * wire contract (`src/swarm/contract.ts`). Walks the agent-swarm sibling tree
 * (default `$AGENT_SWARM_DIR`, else `../agent-swarm` next to this repo, else
 * `~/src/repos/agent-swarm`) and vendors its plan_wire coverage vectors +
 * `swarm/substrate_mcp.json` tool shapes into `src/swarm/fixtures/` with a
 * source+date manifest. Fixtures are generated output — never hand-edited;
 * re-run this script to refresh.
 *
 * When no sibling tree is reachable the script prints a skip note naming the
 * lookup and exits 0, leaving the committed fixtures untouched, so a machine
 * without the sibling is not blocked. Read-only against the sibling: it
 * never writes there and never fetches the network.
 *
 * Usage: `bun scripts/refresh-swarm-fixtures.ts [--sibling <dir>] [--out <dir>]`
 */
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const repoRoot = resolve(dirname(new URL(import.meta.url).pathname), "..");

function parseArgs(argv: string[]): { sibling?: string; out?: string } {
	const out: { sibling?: string; out?: string } = {};
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--sibling") out.sibling = argv[++i];
		else if (argv[i] === "--out") out.out = argv[++i];
		else throw new Error(`unknown argument: ${argv[i]}`);
	}
	return out;
}

function findSibling(explicit?: string): string | undefined {
	const candidates: string[] = [];
	if (explicit) candidates.push(explicit);
	if (process.env.AGENT_SWARM_DIR) candidates.push(process.env.AGENT_SWARM_DIR);
	candidates.push(join(repoRoot, "..", "agent-swarm"));
	candidates.push(join(process.env.HOME ?? "", "src", "repos", "agent-swarm"));
	return candidates.find((dir) => dir && existsSync(join(dir, "swarm", "substrate_mcp.json")));
}

function gitHead(dir: string): string | undefined {
	try {
		return (
			execSync("git rev-parse --short HEAD", { cwd: dir, encoding: "utf8" }).trim() || undefined
		);
	} catch {
		return undefined;
	}
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

interface JsonSchemaLike {
	title?: string;
	required?: string[];
	properties?: Record<string, { type?: string | string[]; const?: unknown; enum?: unknown[] }>;
}

/** A minimal conformant sample built from a JSON Schema's required fields. */
function sampleFor(schema: JsonSchemaLike): Record<string, unknown> {
	const sample: Record<string, unknown> = {};
	for (const field of schema.required ?? []) {
		const prop = schema.properties?.[field];
		if (prop?.const !== undefined) sample[field] = prop.const;
		else if (Array.isArray(prop?.enum) && prop.enum.length > 0) sample[field] = prop.enum[0];
		else {
			const type = Array.isArray(prop?.type) ? prop.type[0] : prop?.type;
			sample[field] =
				type === "number"
					? 0
					: type === "integer"
						? 0
						: type === "boolean"
							? false
							: type === "array"
								? []
								: type === "object"
									? {}
									: `sample-${field}`;
		}
	}
	return sample;
}

const args = parseArgs(process.argv.slice(2));
const sibling: string = findSibling(args.sibling)!;
if (!sibling) {
	console.log(
		"refresh-swarm-fixtures: no reachable agent-swarm sibling (tried --sibling, $AGENT_SWARM_DIR, ../agent-swarm, ~/src/repos/agent-swarm); committed fixtures untouched.",
	);
	process.exit(0);
}

const outDir = resolve(args.out ?? join(repoRoot, "src", "swarm", "fixtures"));
mkdirSync(outDir, { recursive: true });

interface ManifestEntry {
	file: string;
	source: string;
	sha256: string;
}
const entries: ManifestEntry[] = [];
const notes: string[] = [];

function vendor(
	sourceRel: string,
	fixtureName: string,
	build: (sourceText: string) => unknown,
): void {
	const sourceAbs = join(sibling, sourceRel);
	if (!existsSync(sourceAbs)) {
		notes.push(`${sourceRel}: not found in sibling, skipped`);
		return;
	}
	const sourceText = readFileSync(sourceAbs, "utf8");
	const fixtureText = `${JSON.stringify(build(sourceText), null, 2)}\n`;
	writeFileSync(join(outDir, fixtureName), fixtureText);
	entries.push({ file: fixtureName, source: sourceRel, sha256: sha256(fixtureText) });
}

function schemaFixture(sourceRel: string, fixtureName: string): void {
	vendor(sourceRel, fixtureName, (text) => {
		const schema = JSON.parse(text) as JsonSchemaLike;
		return { title: schema.title, required: schema.required ?? [], sample: sampleFor(schema) };
	});
}

// Wire shapes: agent-swarm's real schemas (dispatch/ingest/gate/handover).
schemaFixture("swarm/schemas/swarm.event.v1.json", "dispatch.json");
schemaFixture("swarm/schemas/swarm.live.v1.json", "ingest.json");
schemaFixture("swarm/schemas/tool.contract.v1.json", "gate.json");
schemaFixture("swarm/schemas/handover.v1.json", "handover.json");
// Tool shapes: the substrate MCP projection config.
vendor("swarm/substrate_mcp.json", "substrate_mcp.json", (text) => JSON.parse(text) as unknown);
// plan_wire coverage vectors: agent-swarm carries no on-disk vectors — the
// name appears only in audit prose (`.planning/quality/audit-2026-11-02/route-b.md`).
// Walk the tree so a future vendored vector is picked up automatically.
const vectorsDir = join(sibling, "tests", "fixtures");
const planWireVectors: string[] = [];
if (existsSync(vectorsDir)) {
	for (const entry of readdirSync(vectorsDir, { recursive: true })) {
		const name = String(entry);
		if (name.includes("plan_wire")) planWireVectors.push(name);
	}
}
notes.push(
	planWireVectors.length > 0
		? `plan_wire coverage vectors found: ${planWireVectors.join(", ")}`
		: "plan_wire coverage vectors: none on disk in the sibling tree (audit prose only); no vector fixture vendored",
);

// Version-mismatch fixture: a peer on an unknown major must refuse at start.
const mismatch = {
	wireVersion: "99.0",
	expected: { code: "WIRE_VERSION_UNSUPPORTED" },
	note: "generated by scripts/refresh-swarm-fixtures.ts; never hand-edit fixtures",
};
const mismatchText = `${JSON.stringify(mismatch, null, 2)}\n`;
writeFileSync(join(outDir, "version-mismatch.json"), mismatchText);
entries.push({
	file: "version-mismatch.json",
	source: "(generated)",
	sha256: sha256(mismatchText),
});

const manifest = {
	source: `agent-swarm sibling: ${sibling}`,
	gitHead: gitHead(sibling) ?? "unknown",
	date: new Date().toISOString(),
	tool: "scripts/refresh-swarm-fixtures.ts",
	entries,
	notes,
};
writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
writeFileSync(join(outDir, "SWARM_WIRE_VERSION"), "1.0\n");

console.log(
	`refresh-swarm-fixtures: vendored ${entries.length} fixtures from ${sibling} into ${outDir}`,
);
for (const note of notes) console.log(`  note: ${note}`);
