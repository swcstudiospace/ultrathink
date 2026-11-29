// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
//
// Coverage floors gate (program Phase 7 - see
// .planning/phases/126-coverage-mutation-property/126-PLAN.md). Enforces
// per-file line-coverage floors for src/workflow/*.ts so coverage can only
// ratchet upward. Follows the scripts/grep-gate.ts pure-predicate pattern:
// the exported functions below are pure over in-memory text/records; the
// CLI main feeds them `bun test --coverage` lcov output; tests feed them
// fixtures.
//
// Ratchet rule: floors move UP only, in the same PR as the justifying tests.

/** Floors file: repo-relative source path -> minimum line-coverage percent. */
export type Floors = Record<string, number>;

/** Per-file line hits parsed from lcov DA records. */
export interface FileLineHits {
	found: number;
	hit: number;
}

export type CoverageResult = { ok: true } | { ok: false; failures: string[] };

/**
 * Pure predicate: parse lcov text into per-file DA hit counts. Malformed
 * lines (bad DA rows, records without SF) are tolerated and skipped; a file
 * with zero DA records reports found 0.
 */
export function parseLcov(lcovText: string): Map<string, FileLineHits> {
	const perFile = new Map<string, FileLineHits>();
	let current: string | null = null;
	for (const rawLine of lcovText.split("\n")) {
		const line = rawLine.trim();
		if (line.startsWith("SF:")) {
			current = normalizeSfPath(line.slice(3).trim());
			if (!perFile.has(current)) perFile.set(current, { found: 0, hit: 0 });
		} else if (line.startsWith("DA:")) {
			if (current === null) continue;
			const rest = line.slice(3);
			const hits = rest.split(",")[1]?.trim();
			if (hits === undefined || hits === "" || !/^\d+$/.test(hits)) continue;
			const entry = perFile.get(current);
			if (entry === undefined) continue;
			entry.found += 1;
			if (Number(hits) > 0) entry.hit += 1;
		} else if (line === "end_of_record") {
			current = null;
		}
	}
	return perFile;
}

/**
 * Pure predicate: compare per-file line-coverage percent against floors.
 * Every floored file missing from the lcov parse fails by name; every file
 * below its floor fails naming file + floor vs actual (2 decimals).
 */
/**
 * Validates a parsed floors file: documentation keys (leading `_`, e.g.
 * `_comment` carrying the ratchet rule) are dropped; every other value
 * must be a number or the file is rejected instead of silently misread.
 */
export function withoutDocKeys(raw: Record<string, unknown>): Floors {
	const floors: Record<string, number> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (key.startsWith("_")) continue;
		if (typeof value !== "number" || !Number.isFinite(value)) {
			throw new Error(`coverage floors: ${key} must be a number`);
		}
		floors[key] = value;
	}
	return floors;
}

/**
 * Pure predicate: compare per-file line-coverage percent against floors.
 * Every floored file missing from the lcov parse fails by name; every file
 * below its floor fails naming file + floor vs actual (2 decimals).
 */
export function checkCoverage(perFile: Map<string, FileLineHits>, floors: Floors): CoverageResult {
	const failures: string[] = [];
	for (const [path, floor] of Object.entries(floors)) {
		if (path.startsWith("_")) continue; // documentation keys like "_comment" are not files.
		const entry = perFile.get(path);
		if (entry === undefined) {
			failures.push(`${path}: no coverage data (floor ${floor}%)`);
			continue;
		}
		const actual = entry.found === 0 ? 100 : (entry.hit / entry.found) * 100;
		if (actual < floor) {
			failures.push(`${path}: ${actual.toFixed(2)}% below floor ${floor}%`);
		}
	}
	return failures.length > 0 ? { ok: false, failures } : { ok: true };
}

/** Normalize an SF path to the repo-relative `src/workflow/<name>.ts` key. */
function normalizeSfPath(sf: string): string {
	const marker = "src/workflow/";
	const idx = sf.lastIndexOf(marker);
	if (idx >= 0) return sf.slice(idx);
	return sf;
}

// CLI mode: `bun scripts/check-coverage.ts [floorsPath] [lcovPath]` runs
// `bun test --coverage --coverage-reporter=lcov <targetDir>`, parses
// coverage/lcov.info DA records per file, and exits 1 naming file + floor
// vs actual. Paths configurable so tests can point at fixtures.
if (import.meta.main) {
	const floorsPath = Bun.argv[2] ?? "scripts/check/coverage-floors.json";
	const lcovPath = Bun.argv[3] ?? "coverage/lcov.info";
	const targetDir = process.env.COVERAGE_TARGET_DIR ?? "src/workflow";

	const floors: Floors = withoutDocKeys(
		(await Bun.file(floorsPath).json()) as Record<string, unknown>,
	);

	const proc = Bun.spawnSync(["bun", "test", "--coverage", "--coverage-reporter=lcov", targetDir], {
		stdout: "inherit",
		stderr: "inherit",
	});
	if (!proc.success) {
		console.error("check-coverage FAIL: bun test --coverage failed");
		process.exit(1);
	}

	const lcovFile = Bun.file(lcovPath);
	if (!(await lcovFile.exists())) {
		console.error(`check-coverage FAIL: no lcov output at ${lcovPath}`);
		process.exit(1);
	}
	const result = checkCoverage(parseLcov(await lcovFile.text()), floors);
	if (!result.ok) {
		for (const f of result.failures) console.error(`check-coverage FAIL: ${f}`);
		process.exit(1);
	}
	console.log(`check-coverage OK: ${Object.keys(floors).length} workflow files meet their floors`);
}
