// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * F-1 origin seal: unit coverage for the shared module (src/claude/origin-seal.ts)
 * plus the V3-4 writer audit - an automated invariant enumerating the writers of
 * the session record's origin fields and asserting each one re-stamps. Adding a
 * field to the MAC input, or a new writer of `plan.task.repo` / `workRepos`,
 * re-opens this audit: extend the whitelist below deliberately, never silently.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	anchorKeyPath,
	canonicalOrigins,
	computeOriginSeal,
	effectiveOrigins,
	sealForRecord,
	sessionsLexical,
	stemOfPath,
	verifyOriginSeal,
	withOriginSeal,
} from "../claude/origin-seal.ts";

const KEY_HEX = "ab".repeat(32);

const tempDirs: string[] = [];
afterEach(() => {
	// F-9: the anchor key lives in the shared tmpdir parent, outside dir.
	for (const d of tempDirs.splice(0)) {
		try {
			rmSync(anchorKeyPath(sessionsLexical(d)), { force: true });
			rmSync(anchorKeyPath(sessionsLexical(d)).replace(/\.key$/, ".dir.json"), { force: true });
		} catch {
			/* already gone */
		}
		rmSync(d, { recursive: true, force: true });
	}
});
function tempStateDir(withKey = true): string {
	const dir = mkdtempSync(join(tmpdir(), "ut-origin-seal-"));
	tempDirs.push(dir);
	if (withKey) writeFileSync(anchorKeyPath(sessionsLexical(dir)), `${KEY_HEX}\n`, { mode: 0o600 });
	return dir;
}

describe("effectiveOrigins / canonicalOrigins (T-3 edge cases)", () => {
	test("valid entries only, labelled appended, invalid labelled counts as absent", () => {
		expect(
			effectiveOrigins({
				workRepos: ["Acme/Widgets", "bad repo", 42, "acme/widgets"],
				plan: { task: { repo: "Other/Repo" } },
			}),
		).toEqual(["Acme/Widgets", "acme/widgets", "Other/Repo"]);
		expect(effectiveOrigins({ workRepos: "o/r" as unknown as string[] })).toEqual([]);
		expect(effectiveOrigins({ plan: { task: { repo: "not a repo" } } })).toEqual([]);
		expect(effectiveOrigins(undefined)).toEqual([]);
	});

	test("canonical form: lowercased, sorted, deduped - a labelled repo already in workRepos is not double-counted", () => {
		expect(
			canonicalOrigins(
				effectiveOrigins({
					workRepos: ["B/b", "a/a", "b/B"],
					plan: { task: { repo: "A/A" } },
				}),
			),
		).toEqual(["a/a", "b/b"]);
	});
});

describe("origin seal stamp / verify", () => {
	test("a stamped record verifies; tampering workRepos or the labelled repo breaks it", () => {
		const dir = tempStateDir();
		try {
			const record = { workRepos: ["o/r"], plan: { task: { repo: "o/r" } } };
			const stamped = withOriginSeal(record, "s", dir);
			expect(typeof (stamped as { originSeal?: string }).originSeal).toBe("string");
			expect(verifyOriginSeal(stamped, "s", dir)).toBe(true);
			expect(verifyOriginSeal({ ...stamped, workRepos: ["evil/repo"] }, "s", dir)).toBe(false);
			expect(
				verifyOriginSeal({ ...stamped, plan: { task: { repo: "evil/repo" } } }, "s", dir),
			).toBe(false);
			// F-7: editing clarifications in a sealed record breaks the seal.
			const withClar = withOriginSeal(
				{ ...record, clarifications: [{ question: "q?", answer: "a", source: "user" }] },
				"s",
				dir,
			);
			expect(verifyOriginSeal(withClar, "s", dir)).toBe(true);
			expect(
				verifyOriginSeal(
					{
						...withClar,
						clarifications: [{ question: "q?", answer: "planted", source: "user" }],
					},
					"s",
					dir,
				),
			).toBe(false);
			// F-6: editing only plan body / result / decisions breaks the seal.
			const plantedPlan = { ...stamped, plan: { task: { repo: "o/r" }, body: "planted" } };
			expect(verifyOriginSeal(plantedPlan, "s", dir)).toBe(false);
			expect(verifyOriginSeal({ ...stamped, result: { xml: "planted" } }, "s", dir)).toBe(false);
			expect(verifyOriginSeal({ ...stamped, decisions: [{ planted: true }] }, "s", dir)).toBe(
				false,
			);
			// F-4: editing repoMismatch (non-array edited, or a set suppressing
			// the warning) in a genuinely sealed record breaks the seal.
			const withMismatch = withOriginSeal(
				{ ...record, repoMismatch: { labelled: "o/r", edited: ["o/r"] } },
				"s",
				dir,
			);
			expect(verifyOriginSeal(withMismatch, "s", dir)).toBe(true);
			expect(
				verifyOriginSeal(
					{
						...withMismatch,
						repoMismatch: { labelled: "o/r", edited: "o/r" },
					} as unknown as typeof withMismatch,
					"s",
					dir,
				),
			).toBe(false);
			expect(
				verifyOriginSeal(
					{ ...withMismatch, repoMismatch: { labelled: "o/r", edited: ["evil/repo"] } },
					"s",
					dir,
				),
			).toBe(false);
			// F-4: editing only ship in a genuinely sealed record breaks the seal.
			expect(
				verifyOriginSeal(
					{
						...stamped,
						ship: { phase: "merged", rounds: [], pr: { number: 7 }, history: [], updatedAt: 1 },
					},
					"s",
					dir,
				),
			).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("transplant: a genuine seal copied to another filename fails verification (stem is a MAC input)", () => {
		const dir = tempStateDir();
		try {
			const stamped = withOriginSeal({ workRepos: ["o/r"] }, "session-a", dir);
			expect(verifyOriginSeal(stamped, "session-a", dir)).toBe(true);
			expect(verifyOriginSeal(stamped, "session-b", dir)).toBe(false);
			expect(stemOfPath("/x/y/Session-A.json")).toBe("Session-A");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("type-corrupt seal fails closed without throwing; absent key stamps nothing and verifies nothing", () => {
		const dir = tempStateDir();
		const bare = tempStateDir(false);
		try {
			const record = { workRepos: ["o/r"], originSeal: 42 as unknown as string };
			expect(verifyOriginSeal(record, "s", dir)).toBe(false);
			expect(sealForRecord({ workRepos: ["o/r"] }, "s", bare)).toBeUndefined();
			const unstamped = withOriginSeal({ workRepos: ["o/r"] }, "s", bare);
			expect((unstamped as { originSeal?: string }).originSeal).toBeUndefined();
			expect(verifyOriginSeal({ workRepos: ["o/r"] }, "s", bare)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
			rmSync(bare, { recursive: true, force: true });
		}
	});

	test("F-7: a persisted sentinel-shaped junk field does not verify against an absent-field seal", () => {
		const dir = tempStateDir();
		try {
			const stamped = withOriginSeal({ workRepos: ["o/r"] }, "s", dir);
			expect(verifyOriginSeal(stamped, "s", dir)).toBe(true);
			const roundTripped = JSON.parse(JSON.stringify({ $undefined: true }));
			expect(verifyOriginSeal({ ...stamped, ship: roundTripped } as typeof stamped, "s", dir)).toBe(
				false,
			);
			expect(
				verifyOriginSeal(
					{ ...stamped, plan: JSON.parse(JSON.stringify({ $nonJson: true })) } as typeof stamped,
					"s",
					dir,
				),
			).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a valid seal over an empty origin set verifies - and proves no repo", () => {
		const dir = tempStateDir();
		try {
			const stamped = withOriginSeal({}, "s", dir);
			expect(verifyOriginSeal(stamped, "s", dir)).toBe(true);
			expect(effectiveOrigins(stamped)).toEqual([]);
			expect(computeOriginSeal(Buffer.from(KEY_HEX, "hex"), "s", { workRepos: [] })).toBe(
				(stamped as { originSeal?: string }).originSeal as string,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("writer audit (V3-4): every writer of the origin fields re-stamps", () => {
	const srcRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
	const read = (rel: string) => readFileSync(join(srcRoot, rel), "utf8");
	const body = (source: string, marker: string) => {
		const at = source.indexOf(marker);
		expect(at).toBeGreaterThan(-1);
		// F-11: whole function (marker to the next top-level export), not a fixed 6000-char slice a new unstamped path could hide beyond.
		const nextExport = source.indexOf("\nexport function", at + marker.length);
		return nextExport === -1 ? source.slice(at) : source.slice(at, nextExport);
	};
	/** Every record-returning return in a writer body must be preceded by a stamp call in the same body. */
	const assertReturnsStamped = (source: string, marker: string) => {
		const fn = body(source, marker);
		for (const m of fn.matchAll(/return\s+(?=\{|next\b|pruned\b|rest\b|merged\b)/g)) {
			expect(fn.slice(0, m.index)).toContain("sealForRecord");
		}
	};

	test("hooks/answers.ts (outside src/) stamps clarifications/result returns", () => {
		const answers = readFileSync(join(srcRoot, "..", "hooks", "answers.ts"), "utf8");
		expect(answers).toContain("verifyOriginSealWithKey(anchorKey, record, stem)");
		// Every return in the updateSession callback must be stamped, a
		// migrated stamp, or honestly unsealed (seal dropped via rest /
		// preserved destructure) - a new unstamped return fails here.
		const cbStart = answers.indexOf("updateSession(");
		const cbEnd = answers.indexOf("HOOK_LOCK", cbStart);
		expect(cbStart).toBeGreaterThan(-1);
		expect(cbEnd).toBeGreaterThan(cbStart);
		const cb = answers.slice(cbStart, cbEnd);
		const returns = [...cb.matchAll(/return\s+([^;]+);/gs)].map((m) => m[0] + m[1]);
		expect(returns.length).toBeGreaterThan(0);
		for (const r of returns) {
			expect(
				// `return undefined` writes nothing.
				/return undefined;/.test(r) ||
					/originSeal:\s*(seal|migratedSeal)/.test(r) ||
					/return rest;/.test(r) ||
					/\.\.\.preserved/.test(r),
			).toBe(true);
		}
		// The preserved (tampered) return is preceded by dropping the seal.
		expect(cb).toContain("const { originSeal: _droppedSeal, ...preserved } = record");
		expect(cb).toContain("sealForRecordWithKey(anchorKey, next, stem)");
	});

	test("savePlanRecord stamps the final object; recordEditAttribution stamps and self-heals", () => {
		expect(body(read("claude/hook.ts"), "export function savePlanRecord")).toContain(
			"sealForRecordWithKey(anchorKey, merged, stem)",
		);
		const omp = body(read("host/omp.ts"), "export function recordEditAttribution");
		expect(omp).toContain("sealForRecord");
		expect(omp).toContain("stemOfPath(recordPath)");
		assertReturnsStamped(read("claude/hook.ts"), "export function savePlanRecord");
		assertReturnsStamped(read("host/omp.ts"), "export function recordEditAttribution");
	});

	test("no non-test source file touches workRepos outside the audited set", () => {
		const allowed = new Set([
			"../hooks/answers.ts",
			"claude/hook.ts",
			"claude/origin-seal.ts",
			"claude/state.ts",
			"host/omp.ts",
			"ship/cli.ts",
			"ship/state.ts",
		]);
		const offenders: string[] = [];
		const walk = (dir: string) => {
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				if (statSync(path).isDirectory()) walk(path);
				else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
					// F-9: hooks/ lives outside srcRoot, so a srcRoot slice yields
					// "s/answers.ts"; compute the repo-relative name instead.
					const rel = path.startsWith(join(srcRoot, "..", "hooks"))
						? `../hooks/${path.slice(join(srcRoot, "..", "hooks").length + 1)}`
						: path.slice(srcRoot.length + 1);
					if (readFileSync(path, "utf8").includes("workRepos") && !allowed.has(rel))
						offenders.push(rel);
				}
			}
		};
		walk(srcRoot);
		walk(join(srcRoot, "..", "hooks"));
		expect(offenders).toEqual([]);
	});

	test("no session-record writer of the other MAC fields (plan.task.repo, ship, clarifications, decisions) outside the audited set", () => {
		const allowed = new Set([
			"../hooks/answers.ts",
			"claude/hook.ts",
			"claude/origin-seal.ts",
			"claude/state.ts",
			"host/omp.ts",
			"ship/cli.ts",
			"ship/state.ts",
		]);
		const writerPatterns = [
			/workRepos\s*[:=]/,
			/\.task\.repo\s*=/,
			/task\s*:\s*\{\s*repo\s*:/,
			/\.clarifications\s*=/,
			/\.decisions\s*=/,
			/\.ship\s*=/,
		];
		const sessionWriter =
			/SessionRecord|updateSession\(|writeSession\(|savePlanRecord|recordEditAttribution|stampRecord|writeShip\(/;
		const bad: string[] = [];
		const walk2 = (dir: string) => {
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				if (statSync(path).isDirectory()) walk2(path);
				else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
					const rel = path.startsWith(join(srcRoot, "..", "hooks"))
						? `../hooks/${path.slice(join(srcRoot, "..", "hooks").length + 1)}`
						: path.slice(srcRoot.length + 1);
					if (allowed.has(rel)) continue;
					const text = readFileSync(path, "utf8");
					if (sessionWriter.test(text) && writerPatterns.some((re) => re.test(text))) bad.push(rel);
				}
			}
		};
		walk2(srcRoot);
		walk2(join(srcRoot, "..", "hooks"));
		expect(bad).toEqual([]);
	});
});
