// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
//
// Tests for policy/projection-check.ts. Nothing here touches the network. Scratch roots live under the OS temp dir
// and are removed in afterAll. The real generator (src/workflow/projection.ts, another lane) is never imported: the
// check shells out to it as a black box, so these tests point the check at a stub generator that implements the exact
// argv contract the real one must honor:
//
//   bun <generator> --check --root <dir>
//     - regenerates every fragment in memory from <dir>/record.json, writes nothing;
//     - exit 0 with no output when every stamped checksum matches;
//     - exit 1 printing exactly one line per stale fragment and nothing else:
//         `<fragment path>: expected <sha256> actual <sha256>`
//       (`expected` = recomputed over the canonical record JSON, `actual` = stamped in the fragment);
//     - exit 2 on usage errors.
//
// The fixture record carries the `"correlationId": null` stub, which is part of the checksummed canonical bytes.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CHECK = resolve(import.meta.dir, "projection-check.ts");
const BUN = process.execPath;

let scratch = "";

beforeAll(() => {
	scratch = mkdtempSync(join(tmpdir(), "projection-check-"));
});

afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

type RunResult = { exitCode: number; stdout: string; stderr: string };

async function runCheck(root: string, extraArgs: string[] = []): Promise<RunResult> {
	const proc = Bun.spawn([BUN, CHECK, "--check", "--root", root, ...extraArgs], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { exitCode, stdout, stderr };
}

function canonicalize(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
			a < b ? -1 : a > b ? 1 : 0,
		);
		return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalize(entry)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

function checksumOf(record: unknown): string {
	return createHash("sha256").update(canonicalize(record)).digest("hex");
}

function sha(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

// A stub generator implementing the argv contract above: regenerates <root>/STATE.fragment.md byte-for-byte from
// <root>/record.json (content lines plus a `checksum: <hex>` trailer over the canonical record JSON) and compares
// the bytes with the file on disk. Any hand-edit — content or stamp — changes the on-disk bytes and fails.
const STUB_GENERATOR = `#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
function canonicalize(value) {
	if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
	if (value !== null && typeof value === "object") {
		const keys = Object.keys(value).sort();
		return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalize(value[k])).join(",") + "}";
	}
	return JSON.stringify(value);
}
function sha(text) {
	return createHash("sha256").update(text).digest("hex");
}
const args = process.argv.slice(2);
if (args[0] !== "--check" || args[1] !== "--root" || typeof args[2] !== "string") {
	console.error("usage: bun projection.ts --check --root <dir>");
	process.exit(2);
}
const root = args[2];
const record = JSON.parse(readFileSync(join(root, "record.json"), "utf8"));
const expected = sha(canonicalize(record));
const regenerated = "# STATE (generated)\\n\\nDo not edit by hand: regenerate from the phase-loop record.\\n\\nstatus: " + record.status + "\\nseq: " + record.seq + "\\nchecksum: " + expected + "\\n";
const fragment = join(root, "STATE.fragment.md");
const onDisk = readFileSync(fragment, "utf8");
if (onDisk !== regenerated) {
	console.log(fragment + ": expected " + sha(regenerated) + " actual " + sha(onDisk));
	process.exit(1);
}
`;

const RECORD = {
	runtimeId: "rt-fixture-001",
	seq: 3,
	status: "running",
	correlationId: null,
	transitions: [
		{ seq: 1, to: "running" },
		{ seq: 2, to: "paused" },
		{ seq: 3, to: "running" },
	],
};

// A temp root with a fixture record, a freshly generated fragment, and the stub generator at the default location
// (<root>/src/workflow/projection.ts) so the check runs without --generator.
function freshRoot(): { root: string; fragment: string; checksum: string } {
	const root = mkdtempSync(join(scratch, "root-"));
	const checksum = checksumOf(RECORD);
	const fragment = join(root, "STATE.fragment.md");
	writeFileSync(join(root, "record.json"), `${canonicalize(RECORD)}\n`);
	writeFileSync(
		fragment,
		`# STATE (generated)\n\nDo not edit by hand: regenerate from the phase-loop record.\n\nstatus: running\nseq: 3\nchecksum: ${checksum}\n`,
	);
	mkdirSync(join(root, "src", "workflow"), { recursive: true });
	writeFileSync(join(root, "src", "workflow", "projection.ts"), STUB_GENERATOR);
	return { root, fragment, checksum };
}

test("a clean fixture passes with no output", async () => {
	const { root } = freshRoot();
	const result = await runCheck(root);
	expect(result.exitCode).toBe(0);
	expect(result.stdout).toBe("");
	expect(result.stderr).toBe("");
});

test("a seeded hand-edit fails naming the file with expected vs actual checksum only", async () => {
	const { root, fragment } = freshRoot();
	const pristine = readFileSync(fragment, "utf8");
	// Seed a hand-edit: change generated content without regenerating the stamped checksum.
	const edited = pristine.replace("status: running", "status: done");
	expect(edited).not.toBe(pristine);
	writeFileSync(fragment, edited);

	const result = await runCheck(root);
	expect(result.exitCode).toBe(1);
	const lines = `${result.stdout}${result.stderr}`.trim().split("\n");
	expect(lines).toHaveLength(1);
	expect(lines[0]).toBe(`${fragment}: expected ${sha(pristine)} actual ${sha(edited)}`);
});

test("a record change without regeneration fails the same way", async () => {
	const { root, fragment } = freshRoot();
	const stale = readFileSync(fragment, "utf8");
	const moved = { ...RECORD, seq: 4 };
	writeFileSync(join(root, "record.json"), `${canonicalize(moved)}\n`);

	const result = await runCheck(root);
	expect(result.exitCode).toBe(1);
	const lines = `${result.stdout}${result.stderr}`.trim().split("\n");
	expect(lines).toHaveLength(1);
	const regenerated =
		`# STATE (generated)\n\nDo not edit by hand: regenerate from the phase-loop record.\n\nstatus: running\nseq: 4\nchecksum: ${checksumOf(moved)}\n`;
	expect(lines[0]).toBe(`${fragment}: expected ${sha(regenerated)} actual ${sha(stale)}`);
});

test("a missing generator fails closed naming its path", async () => {
	const root = mkdtempSync(join(scratch, "nogenerator-"));
	const result = await runCheck(root);
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain(join(root, "src", "workflow", "projection.ts"));
});

test("an unknown flag is a usage error", async () => {
	const proc = Bun.spawn([BUN, CHECK, "--frobnicate"], { stdout: "pipe", stderr: "pipe" });
	const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
	expect(exitCode).toBe(2);
	expect(stderr).toContain("unknown argument: --frobnicate");
});
