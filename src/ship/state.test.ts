// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendAttempts,
	archiveShip,
	bindShip,
	markShipMerged,
	readShip,
	writeShip,
} from "./state.ts";
import { MAX_ATTEMPTS, MAX_SHIP_HISTORY } from "./types.ts";
import type { PrRef, ShipAttempt, ShipState } from "./types.ts";

let dir: string;
let statePath: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ultrathink-ship-state-"));
	statePath = join(dir, "s1.json");
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const BASE = {
	sessionId: "s1",
	at: 1,
	result: { xml: "<X/>", original: "x", root: "X", source: "llm" },
};

function seed(extra: Record<string, unknown> = {}): void {
	writeFileSync(statePath, `${JSON.stringify({ ...BASE, ...extra }, null, 2)}\n`);
}

function saved(): Record<string, unknown> {
	return JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
}

function attempt(n: number, detail?: string): ShipAttempt {
	return {
		at: n,
		step: "review",
		headSha: `sha${n}`,
		outcome: "needs-fixes",
		...(detail === undefined ? {} : { detail }),
	};
}

function strayFiles(): string[] {
	return readdirSync(dir).filter(
		(name) => name.endsWith(".tmp") || name.endsWith(".lock") || name.endsWith(".stale"),
	);
}

describe("writeShip", () => {
	test("starts a ship with defaults when the record has none, stamping updatedAt", () => {
		seed();
		const ship = writeShip(
			statePath,
			{
				pr: {
					number: 7,
					url: "https://github.com/acme/widgets/pull/7",
					head: "abc1234" + "0".repeat(33),
					base: "main",
				},
			},
			1234,
		);
		expect(ship).toEqual({
			phase: "not-done",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/acme/widgets/pull/7",
				head: "abc1234" + "0".repeat(33),
				base: "main",
			},
			updatedAt: 1234,
		});
		expect(readShip(statePath)).toEqual(ship);
	});

	test("merges the patch over the existing ship and keeps every other field of the record", () => {
		seed({ kickedOff: true, ship: { phase: "pr-open", rounds: [], nudgedAt: 5, updatedAt: 10 } });
		const ship = writeShip(statePath, { phase: "needs-fixes" }, 99);
		expect(ship).toEqual({ phase: "needs-fixes", rounds: [], nudgedAt: 5, updatedAt: 99 });
		const record = saved();
		expect(record.kickedOff).toBe(true);
		expect(record.sessionId).toBe("s1");
		expect(record.ship).toEqual(ship as ShipState);
	});

	test("keeps the two-space JSON format with a trailing newline, owner-only, and leaves no temporary or lock file", () => {
		seed();
		writeShip(statePath, { phase: "blocked", blockedReason: "no remote" }, 1);
		const text = readFileSync(statePath, "utf8");
		expect(text).toBe(`${JSON.stringify(JSON.parse(text), null, 2)}\n`);
		if (process.platform !== "win32") expect(statSync(statePath).mode & 0o777).toBe(0o600);
		expect(strayFiles()).toEqual([]);
	});

	test("a missing or non-object state file returns undefined and creates nothing", () => {
		expect(writeShip(statePath, { phase: "ready" })).toBeUndefined();
		expect(archiveShip(statePath)).toBeUndefined();
		expect(appendAttempts(statePath, [attempt(1)])).toBeUndefined();
		expect(readdirSync(dir)).toEqual([]);
		for (const garbage of ["[1,2]", "null", "42", "{not json"]) {
			writeFileSync(statePath, garbage);
			expect(writeShip(statePath, { phase: "ready" })).toBeUndefined();
			expect(archiveShip(statePath)).toBeUndefined();
			expect(appendAttempts(statePath, [attempt(1)])).toBeUndefined();
			expect(readFileSync(statePath, "utf8")).toBe(garbage);
		}
		expect(strayFiles()).toEqual([]);
	});

	test("a state path inside a missing directory returns undefined and does not create the directory", () => {
		const missing = join(dir, "no-such-dir", "s1.json");
		expect(writeShip(missing, { phase: "ready" })).toBeUndefined();
		expect(existsSync(join(dir, "no-such-dir"))).toBe(false);
	});
});

describe("archiveShip", () => {
	test("moves the current ship, without its own history, to the end of history and starts a fresh one", () => {
		const earlier = { phase: "merged" as const, rounds: [], updatedAt: 1 };
		seed({
			ship: { phase: "blocked", rounds: [], blockedReason: "x", history: [earlier], updatedAt: 2 },
		});
		const ship = archiveShip(statePath, 50);
		expect(ship).toEqual({
			phase: "not-done",
			rounds: [],
			history: [earlier, { phase: "blocked", rounds: [], blockedReason: "x", updatedAt: 2 }],
			updatedAt: 50,
		});
		expect(readShip(statePath)).toEqual(ship);
	});

	test(`keeps only the newest ${MAX_SHIP_HISTORY} finished ships`, () => {
		const history = Array.from({ length: MAX_SHIP_HISTORY }, (_, i) => ({
			phase: "merged" as const,
			rounds: [],
			updatedAt: i,
		}));
		seed({ ship: { phase: "pr-open", rounds: [], history, updatedAt: 100 } });
		const ship = archiveShip(statePath, 200);
		expect(ship?.history).toHaveLength(MAX_SHIP_HISTORY);
		expect(ship?.history?.[0]?.updatedAt).toBe(1);
		expect(ship?.history?.at(-1)).toEqual({ phase: "pr-open", rounds: [], updatedAt: 100 });
	});

	test("a record with no ship archives an empty finished ship", () => {
		seed();
		const ship = archiveShip(statePath, 3);
		expect(ship?.history).toHaveLength(1);
		expect(Object.keys(ship?.history?.[0] ?? { unexpected: true })).toEqual([]);
		expect(ship?.phase).toBe("not-done");
	});

	test("F-11: archived entries strip assessment and unenumerated fields", () => {
		seed({
			ship: {
				phase: "merged",
				rounds: [],
				pr: PR7,
				mergedAt: 9,
				assessment: { done: true },
				evil: "forged",
				updatedAt: 2,
			} as unknown as Record<string, unknown>,
		});
		const ship = archiveShip(statePath, 50);
		const entry = ship?.history?.[0] as Record<string, unknown> | undefined;
		expect(entry).toMatchObject({ phase: "merged", mergedAt: 9 });
		expect(entry).not.toHaveProperty("assessment");
		expect(entry).not.toHaveProperty("evil");
	});
});

describe("appendAttempts", () => {
	test("starts the log on an existing ship, keeps its other fields and appends on later calls", () => {
		seed({ ship: { phase: "needs-fixes", rounds: [], nudgedAt: 4, updatedAt: 1 } });
		const ship = appendAttempts(statePath, [attempt(1), attempt(2)], 77);
		expect(ship?.attempts).toEqual([attempt(1), attempt(2)]);
		expect(ship).toMatchObject({ phase: "needs-fixes", nudgedAt: 4, updatedAt: 77 });
		expect(readShip(statePath)).toEqual(ship);
		expect(appendAttempts(statePath, [attempt(3)], 78)?.attempts).toEqual([
			attempt(1),
			attempt(2),
			attempt(3),
		]);
	});

	test("starts from a not-done ship when the record has none", () => {
		seed();
		expect(appendAttempts(statePath, [attempt(1)], 5)).toEqual({
			phase: "not-done",
			rounds: [],
			attempts: [attempt(1)],
			updatedAt: 5,
		});
	});

	test(`keeps only the newest ${MAX_ATTEMPTS} attempts`, () => {
		seed();
		appendAttempts(
			statePath,
			Array.from({ length: MAX_ATTEMPTS }, (_, i) => attempt(i)),
			1,
		);
		const ship = appendAttempts(statePath, [attempt(1000), attempt(1001)], 2);
		expect(ship?.attempts).toHaveLength(MAX_ATTEMPTS);
		expect(ship?.attempts?.[0]?.at).toBe(2);
		expect(ship?.attempts?.at(-1)?.at).toBe(1001);
	});

	test("collapses whitespace in a detail to one line and caps it at 200 characters", () => {
		seed();
		const ship = appendAttempts(
			statePath,
			[attempt(1, "  first\n\tsecond   third \n"), attempt(2, "y".repeat(500)), attempt(3)],
			1,
		);
		expect(ship?.attempts?.[0]?.detail).toBe("first second third");
		expect(ship?.attempts?.[1]?.detail).toBe("y".repeat(200));
		expect(ship?.attempts?.[2]).not.toHaveProperty("detail");
	});

	test("a ship write and an attempt append in turn both land, with one writer's fields never replacing the other's", () => {
		seed();
		appendAttempts(statePath, [attempt(1)], 1);
		writeShip(statePath, { phase: "ready", waiting: { headSha: "sha1", since: 3 } }, 2);
		appendAttempts(statePath, [attempt(2)], 3);
		expect(readShip(statePath)).toEqual({
			phase: "ready",
			rounds: [],
			waiting: { headSha: "sha1", since: 3 },
			attempts: [attempt(1), attempt(2)],
			updatedAt: 3,
		});
		expect(strayFiles()).toEqual([]);
	});
});

const PR7: PrRef = {
	number: 7,
	url: "https://github.com/acme/widgets/pull/7",
	head: "abc1234" + "0".repeat(33),
	base: "main",
	repo: "acme/widgets",
};
const PR8: PrRef = {
	number: 8,
	url: "https://github.com/acme/widgets/pull/8",
	head: "def5678" + "0".repeat(33),
	base: "main",
	repo: "acme/widgets",
};

describe("bindShip", () => {
	test("binds a first PR: a pr-open ship with the ref, no history, updatedAt stamped", () => {
		seed();
		const result = bindShip(statePath, PR7, {}, 100);
		expect(result.outcome).toBe("bound");
		expect(result.ship).toEqual({ phase: "pr-open", rounds: [], pr: PR7, updatedAt: 100 });
		expect(readShip(statePath)).toEqual(result.ship);
		expect(saved().sessionId).toBe("s1");
	});

	test("refuses a different in-flight PR and writes nothing", () => {
		seed({ ship: { phase: "needs-fixes", rounds: [], pr: PR7, updatedAt: 5 } });
		const before = readFileSync(statePath, "utf8");
		const result = bindShip(statePath, PR8, {}, 100);
		expect(result.outcome).toBe("refused");
		expect(result.reason).toContain("#7");
		expect(readFileSync(statePath, "utf8")).toBe(before);
	});

	test("archives a finished PR and starts the new ship clean", () => {
		seed({
			ship: {
				phase: "merged",
				rounds: [
					{ source: "cli", status: "completed", score: 5, comments: [], headSha: PR7.head, at: 1 },
				],
				pr: PR7,
				mergedAt: 9,
				reviewWaiver: { reviewer: "none", headSha: PR7.head, at: 1, reason: "forged" },
				attempts: [{ at: 1, step: "review", headSha: PR7.head, outcome: "passed" }],
				pending: { headSha: PR7.head, source: "pr", since: 1 },
				waiting: { headSha: PR7.head, since: 1 },
				blockedReason: "stale",
				history: [
					{
						phase: "merged",
						rounds: [
							{
								source: "cli",
								status: "completed",
								score: 5,
								comments: [],
								headSha: PR7.head,
								at: 1,
							},
						],
						pr: PR7,
						mergedAt: 3,
						attempts: [{ at: 1, step: "merge", headSha: PR7.head, outcome: "passed" }],
						updatedAt: 2,
					},
				],
				updatedAt: 5,
			},
		});
		const result = bindShip(statePath, PR8, {}, 100);
		expect(result.outcome).toBe("bound");
		expect(result.archivedPr).toEqual(PR7);
		expect(result.displaced).toBeUndefined();
		// F-8 policy: carried/archived history merge provenance is stripped on
		// every stamp; only a fresh GitHub-verified mark-merged records it.
		expect(result.ship).toEqual({
			phase: "pr-open",
			rounds: [],
			pr: PR8,
			history: [
				{
					phase: "merged",
					rounds: [],
					pr: PR7,
					updatedAt: 2,
				},
				{ phase: "merged", rounds: [], pr: PR7, updatedAt: 5 },
			],
			updatedAt: 100,
		});
	});

	test("replace archives an in-flight PR and names it displaced", () => {
		seed({ ship: { phase: "pr-open", rounds: [], pr: PR7, updatedAt: 5 } });
		const result = bindShip(statePath, PR8, { replace: true }, 100);
		expect(result.outcome).toBe("bound");
		expect(result.archivedPr).toEqual(PR7);
		expect(result.displaced).toEqual(PR7);
		expect(result.ship?.history).toHaveLength(1);
		expect(result.ship?.pr).toEqual(PR8);
	});

	test("F-6: re-binding the same PR at the same head strips review provenance but keeps phase", () => {
		const round = {
			source: "cli" as const,
			status: "completed" as const,
			score: 5,
			comments: [],
			headSha: "sha7",
			at: 1,
		};
		seed({
			ship: {
				phase: "needs-fixes",
				rounds: [round],
				attempts: [attempt(1)],
				pr: PR7,
				updatedAt: 5,
			},
		});
		const result = bindShip(statePath, { ...PR7 }, {}, 100);
		expect(result.outcome).toBe("updated");
		expect(result.ship?.phase).toBe("needs-fixes");
		expect(result.ship?.attempts).toBeUndefined();
		expect(result.ship?.rounds).toEqual([]);
	});

	test("F-6: re-binding the same commit as an uppercase/short head strips rounds, waiver and waits but keeps phase", () => {
		const full = "ABCDEF1234567890abcdef1234567890abcdef12";
		const round = {
			source: "cli" as const,
			status: "completed" as const,
			score: 5,
			comments: [],
			headSha: full,
			at: 1,
		};
		seed({
			ship: {
				phase: "needs-fixes",
				rounds: [round],
				attempts: [attempt(1)],
				reviewWaiver: { reviewer: "none" as const, headSha: full, at: 1, reason: "x" },
				waiting: { headSha: full, since: 1 },
				pending: { headSha: full, source: "cli" as const, since: 1 },
				pr: { ...PR7, head: full.toLowerCase() },
				updatedAt: 5,
			},
		});
		const result = bindShip(statePath, { ...PR7, head: full.toUpperCase() }, {}, 100);
		expect(result.outcome).toBe("updated");
		expect(result.ship?.phase).toBe("needs-fixes");
		expect(result.ship?.rounds).toEqual([]);
		expect(result.ship?.reviewWaiver).toBeUndefined();
		expect(result.ship?.waiting).toBeUndefined();
		expect(result.ship?.pending).toBeUndefined();
	});

	test("a different head sharing only the 7-char prefix is a head change: review state resets", () => {
		const round = {
			source: "cli" as const,
			status: "completed" as const,
			score: 5,
			comments: [],
			headSha: "abc1234" + "0".repeat(33),
			at: 1,
		};
		seed({
			ship: {
				phase: "ready",
				rounds: [round],
				pr: { ...PR7, head: round.headSha },
				updatedAt: 5,
			},
		});
		const result = bindShip(statePath, { ...PR7, head: "abc1234" + "f".repeat(33) }, {}, 100);
		expect(result.outcome).toBe("updated");
		expect(result.ship?.phase).toBe("pr-open");
		expect(result.ship?.rounds).toEqual([]);
	});

	test("a short legacy prior head vs a full head sharing its prefix resets instead of spreading prior state", () => {
		const full = "abc1234" + "f".repeat(33);
		seed({
			ship: {
				phase: "ready",
				rounds: [
					{
						source: "cli" as const,
						status: "completed" as const,
						score: 5,
						comments: [],
						headSha: "abc1234",
						at: 1,
					},
				],
				reviewWaiver: { reviewer: "none" as const, headSha: "abc1234", at: 1, reason: "x" },
				waiting: { headSha: "abc1234", since: 1 },
				pending: { headSha: "abc1234", source: "cli" as const, since: 1 },
				pr: { ...PR7, head: "abc1234" },
				updatedAt: 5,
			},
		});
		// A locked expected-prior snapshot at the full head must not prefix-match the short prior.
		expect(
			bindShip(statePath, { ...PR7, head: full }, { expectedPriorPr: { ...PR7, head: full } }, 100)
				.outcome,
		).toBe("mismatch");
		const result = bindShip(statePath, { ...PR7, head: full }, {}, 100);
		expect(result.outcome).toBe("updated");
		expect(result.ship?.phase).toBe("pr-open");
		expect(result.ship?.rounds).toEqual([]);
		expect(result.ship?.reviewWaiver).toBeUndefined();
		expect(result.ship?.waiting).toBeUndefined();
		expect(result.ship?.pending).toBeUndefined();
		expect(result.ship?.pr?.head).toBe(full);
	});

	test("a null prior pr binds as no prior PR instead of throwing (expectedPriorPr null and valued)", () => {
		seed({ ship: { phase: "pr-open", rounds: [], pr: null, updatedAt: 5 } });
		expect(bindShip(statePath, PR7, { expectedPriorPr: PR7 }, 100).outcome).toBe("mismatch");
		const result = bindShip(statePath, PR7, { expectedPriorPr: null }, 100);
		expect(result.outcome).toBe("bound");
		expect(result.ship?.pr).toEqual(PR7);
	});

	test("expectedOrigins and the full expectedPriorPr snapshot are rechecked under lock (F-4)", () => {
		seed({
			workRepos: ["evil/repo"],
			ship: { phase: "pr-open", rounds: [], pr: PR7, updatedAt: 5 },
		});
		const before = readFileSync(statePath, "utf8");
		expect(bindShip(statePath, PR7, { expectedOrigins: ["acme/widgets"] }, 100).outcome).toBe(
			"mismatch",
		);
		expect(readFileSync(statePath, "utf8")).toBe(before);
		seed({
			workRepos: ["acme/widgets"],
			ship: { phase: "pr-open", rounds: [], pr: { ...PR7, author: "dev" }, updatedAt: 5 },
		});
		expect(
			bindShip(statePath, PR7, { expectedPriorPr: { ...PR7, author: "mallory" } }, 100).outcome,
		).toBe("mismatch");
		expect(
			bindShip(statePath, PR7, { expectedPriorPr: { ...PR7, author: "dev", base: "develop" } }, 100)
				.outcome,
		).toBe("mismatch");
	});

	test("the confined path refuses when expectedOrigins is absent (F-1 / V3-2)", () => {
		seed({ workRepos: ["acme/widgets"] });
		const confine = () => true;
		const before = readFileSync(statePath, "utf8");
		expect(bindShip(statePath, PR7, { confine }, 100).outcome).toBe("mismatch");
		expect(readFileSync(statePath, "utf8")).toBe(before);
		expect(
			bindShip(statePath, PR7, { confine, expectedOrigins: ["acme/widgets"] }, 100).outcome,
		).toBe("bound");
		expect(markShipMerged(statePath, { confine }, 200).outcome).toBe("mismatch");
		expect(
			markShipMerged(
				statePath,
				{ confine, expectedOrigins: ["acme/widgets"], expectedPr: PR7 },
				200,
			).outcome,
		).toBe("merged");
	});

	test("expectedDev/expectedIno from the caller's snapshot are rechecked under lock (F-6)", () => {
		seed();
		const st = lstatSync(statePath);
		expect(
			bindShip(statePath, PR7, { expectedDev: st.dev, expectedIno: st.ino + 1 }, 100).outcome,
		).toBe("mismatch");
		expect(readShip(statePath)?.pr).toBeUndefined();
		expect(
			bindShip(statePath, PR7, { expectedDev: st.dev, expectedIno: st.ino }, 100).outcome,
		).toBe("bound");
	});

	test("re-binding the same PR with a new head resets review/merge state (attempts log kept)", () => {
		const round = {
			source: "cli" as const,
			status: "completed" as const,
			score: 5,
			comments: [],
			headSha: "sha7",
			at: 1,
		};
		seed({
			ship: {
				phase: "ready",
				rounds: [round],
				attempts: [attempt(1)],
				pr: PR7,
				mergedAt: 9,
				reviewWaiver: { reviewer: "none" as const, headSha: "sha7", at: 1, reason: "x" },
				waiting: { headSha: "sha7", since: 1 },
				pending: { headSha: "sha7", source: "cli" as const, since: 1 },
				updatedAt: 5,
			},
		});
		const moved = { ...PR7, head: "c".repeat(40) };
		const result = bindShip(statePath, moved, {}, 100);
		expect(result.outcome).toBe("updated");
		expect(result.ship?.pr).toEqual(moved);
		expect(result.ship?.phase).toBe("pr-open");
		expect(result.ship?.rounds).toEqual([]);
		expect(result.ship?.mergedAt).toBeUndefined();
		expect(result.ship?.reviewWaiver).toBeUndefined();
		expect(result.ship?.waiting).toBeUndefined();
		expect(result.ship?.pending).toBeUndefined();
		// Attempts for the old head (any outcome) do not survive a head change.
		expect(result.ship?.attempts).toBeUndefined();
	});

	test("re-binding the same PR after merged/blocked archives it and starts clean in pr-open", () => {
		for (const phase of ["merged", "blocked"] as const) {
			seed({
				ship: {
					phase,
					rounds: [],
					pr: PR7,
					mergedAt: 9,
					blockedReason: "x",
					attempts: [attempt(1)],
					updatedAt: 5,
				},
			});
			const result = bindShip(statePath, { ...PR7, head: "c".repeat(40) }, {}, 100);
			expect(result.outcome).toBe("bound");
			expect(result.archivedPr).toEqual(PR7);
			expect(result.ship?.phase).toBe("pr-open");
			expect(result.ship?.mergedAt).toBeUndefined();
			expect(result.ship?.blockedReason).toBeUndefined();
			expect(result.ship?.history?.[0]?.pr).toEqual(PR7);
		}
	});

	test("a stray mergedAt on an in-flight phase is not finished: bind refuses, replace displaces it", () => {
		seed({ ship: { phase: "needs-fixes", rounds: [], pr: PR7, mergedAt: 9, updatedAt: 5 } });
		const before = readFileSync(statePath, "utf8");
		const refused = bindShip(statePath, PR8, {}, 100);
		expect(refused.outcome).toBe("refused");
		expect(readFileSync(statePath, "utf8")).toBe(before);
		const replaced = bindShip(statePath, PR8, { replace: true }, 100);
		expect(replaced.outcome).toBe("bound");
		expect(replaced.displaced).toEqual(PR7);
	});

	test("same number in another repo is not the same PR, even for a legacy record without repo", () => {
		const legacy: PrRef = {
			number: 7,
			url: "https://github.com/acme/widgets/pull/7",
			head: "sha7",
			base: "main",
		};
		seed({ ship: { phase: "needs-fixes", rounds: [], pr: legacy, updatedAt: 5 } });
		const before = readFileSync(statePath, "utf8");
		const cross = bindShip(
			statePath,
			{ ...PR7, repo: "other/widgets", url: "https://github.com/other/widgets/pull/7" },
			{},
			100,
		);
		expect(cross.outcome).toBe("refused");
		expect(readFileSync(statePath, "utf8")).toBe(before);
		// The same repo, recovered from the legacy url, still re-binds in place.
		const same = bindShip(statePath, { ...PR7, head: "c".repeat(40) }, {}, 100);
		expect(same.outcome).toBe("updated");
		expect(same.ship?.pr?.head).toBe("c".repeat(40));
	});

	test("a missing or garbage state file reports missing and creates nothing", () => {
		expect(bindShip(statePath, PR7).outcome).toBe("missing");
		expect(readdirSync(dir)).toEqual([]);
		writeFileSync(statePath, "{not json");
		expect(bindShip(statePath, PR7).outcome).toBe("missing");
		expect(readFileSync(statePath, "utf8")).toBe("{not json");
	});
});

describe("markShipMerged", () => {
	test("unbound when no PR is recorded", () => {
		seed();
		expect(markShipMerged(statePath).outcome).toBe("unbound");
		seed({ ship: { phase: "not-done", rounds: [], updatedAt: 1 } });
		expect(markShipMerged(statePath).outcome).toBe("unbound");
	});

	test("stamps the merge, clears block and wait state, and logs the merge attempt against the head SHA", () => {
		seed({
			ship: {
				phase: "ready",
				rounds: [],
				pr: PR7,
				blockedReason: "ci",
				waiting: { headSha: "sha7", since: 3 },
				updatedAt: 5,
			},
		});
		const result = markShipMerged(statePath, { mergeSha: "abc1234" }, 200);
		expect(result.outcome).toBe("merged");
		expect(result.mergedAt).toBeUndefined();
		const ship = readShip(statePath);
		expect(ship?.phase).toBe("merged");
		expect(ship).not.toHaveProperty("mergedAt");
		expect(ship).not.toHaveProperty("blockedReason");
		expect(ship).not.toHaveProperty("waiting");
		expect(ship?.attempts).toEqual([
			{ at: 200, step: "merge", headSha: PR7.head, outcome: "passed", detail: "merge abc1234" },
		]);
	});

	test("a stray mergedAt on a non-merged phase does not short-circuit markShipMerged", () => {
		seed({
			ship: {
				phase: "blocked",
				rounds: [],
				pr: PR7,
				mergedAt: 9,
				blockedReason: "ci",
				waiting: { headSha: "sha7", since: 3 },
				pending: { headSha: "sha7", since: 3 },
				updatedAt: 5,
			},
		});
		const result = markShipMerged(statePath, {}, 200);
		expect(result.outcome).toBe("merged");
		expect(readShip(statePath)?.phase).toBe("merged");
		expect(readShip(statePath)).not.toHaveProperty("blockedReason");
		expect(readShip(statePath)?.attempts).toHaveLength(1);
	});

	test("merged phase with missing/non-numeric mergedAt is still idempotent (no duplicate attempt)", () => {
		for (const bad of [undefined, "9", null] as const) {
			seed({
				ship: {
					phase: "merged",
					rounds: [],
					pr: PR7,
					...(bad === undefined ? {} : { mergedAt: bad }),
					attempts: [{ at: 9, step: "merge", headSha: PR7.head, outcome: "passed" }],
					updatedAt: 5,
				},
			});
			const before = readFileSync(statePath, "utf8");
			const again = markShipMerged(statePath, {}, 300);
			expect(again.outcome).toBe("already-merged");
			expect(again.mergedAt).toBeUndefined();
			expect(readFileSync(statePath, "utf8")).toBe(before);
		}
		// No recorded attempt at all (partial write): phase alone is not authoritative;
		// the call stamps a fresh passed merge attempt instead of trusting the phase.
		seed({ ship: { phase: "merged", rounds: [], pr: PR7, updatedAt: 5 } });
		expect(markShipMerged(statePath, {}, 300).outcome).toBe("merged");
		expect(readShip(statePath)?.attempts).toHaveLength(1);
	});

	test("already-merged does not short-circuit when the recorded merge was for a different head", () => {
		seed({
			ship: {
				phase: "merged",
				rounds: [],
				pr: { ...PR7, head: "c".repeat(40) },
				mergedAt: 9,
				attempts: [{ at: 9, step: "merge", headSha: PR7.head, outcome: "passed" }],
				updatedAt: 5,
			},
		});
		const result = markShipMerged(statePath, {}, 300);
		expect(result.outcome).toBe("merged");
		expect(result.mergedAt).toBeUndefined();
		expect(readShip(statePath)?.attempts).toHaveLength(1);
		expect(readShip(statePath)?.attempts?.at(-1)?.headSha).toBe("c".repeat(40));
	});

	test("expectedPr mismatch under lock stamps nothing; a matching expectedPr merges", () => {
		seed({ ship: { phase: "pr-open", rounds: [], pr: PR8, updatedAt: 5 } });
		const before = readFileSync(statePath, "utf8");
		expect(markShipMerged(statePath, { expectedPr: PR7 }, 200).outcome).toBe("mismatch");
		expect(readFileSync(statePath, "utf8")).toBe(before);
		expect(markShipMerged(statePath, { expectedPr: PR8 }, 200).outcome).toBe("merged");
	});

	test("expectedPr author/base and expectedOrigins are rechecked under lock (F-4)", () => {
		seed({
			workRepos: ["acme/widgets"],
			ship: { phase: "pr-open", rounds: [], pr: { ...PR7, author: "dev" }, updatedAt: 5 },
		});
		const before = readFileSync(statePath, "utf8");
		expect(
			markShipMerged(statePath, { expectedPr: { ...PR7, author: "mallory" } }, 200).outcome,
		).toBe("mismatch");
		expect(
			markShipMerged(statePath, { expectedPr: { ...PR7, author: "dev", base: "develop" } }, 200)
				.outcome,
		).toBe("mismatch");
		expect(
			markShipMerged(
				statePath,
				{ expectedPr: { ...PR7, author: "dev" }, expectedOrigins: ["evil/repo"] },
				200,
			).outcome,
		).toBe("mismatch");
		expect(readFileSync(statePath, "utf8")).toBe(before);
		expect(
			markShipMerged(
				statePath,
				{ expectedPr: { ...PR7, author: "dev" }, expectedOrigins: ["acme/widgets"] },
				200,
			).outcome,
		).toBe("merged");
	});

	test("recorded merge for the same commit in a short/uppercase form is idempotent", () => {
		seed({
			ship: {
				phase: "merged",
				rounds: [],
				pr: { ...PR7, head: "abcdef1" },
				mergedAt: 9,
				attempts: [
					{
						at: 9,
						step: "merge",
						headSha: "ABCDEF1234567890abcdef1234567890abcdef12",
						outcome: "passed",
					},
				],
				updatedAt: 5,
			},
		});
		expect(markShipMerged(statePath, {}, 300).outcome).toBe("already-merged");
		expect(readShip(statePath)?.attempts).toHaveLength(1);
	});

	test("a corrective call repairs a forged mergedAt/merge detail on an already-merged ship (F-4)", () => {
		seed({
			ship: {
				phase: "merged",
				rounds: [
					{ source: "cli", status: "completed", score: 5, comments: [], headSha: PR7.head, at: 1 },
				],
				pr: PR7,
				mergedAt: 999,
				attempts: [
					{ at: 8, step: "review", headSha: PR7.head, outcome: "passed" },
					{
						at: 9,
						step: "merge",
						headSha: PR7.head,
						outcome: "passed",
						detail: `merge ${"e".repeat(40)}`,
					},
				],
				history: [
					{
						phase: "merged",
						rounds: [
							{
								source: "cli",
								status: "completed",
								score: 5,
								comments: [],
								headSha: PR7.head,
								at: 1,
							},
						],
						pr: PR7,
						mergedAt: 3,
						attempts: [{ at: 1, step: "merge", headSha: PR7.head, outcome: "passed" }],
						updatedAt: 2,
					},
				],
				updatedAt: 5,
			},
		});
		const repaired = markShipMerged(statePath, { mergedAt: 42, mergeSha: "d".repeat(40) }, 300);
		expect(repaired.outcome).toBe("already-merged");
		expect(repaired.mergedAt).toBe(42);
		const ship = readShip(statePath);
		expect(ship?.mergedAt).toBe(42);
		expect(ship?.updatedAt).toBe(300);
		// F-7: only the fresh single merge attempt survives a corrective stamp; forged prior attempts/history provenance is stripped.
		expect(ship?.attempts).toEqual([
			{
				at: 300,
				step: "merge",
				headSha: PR7.head,
				outcome: "passed",
				detail: `merge ${"d".repeat(40)}`,
			},
		]);
		expect(ship?.rounds).toEqual([]);
		expect(ship?.history).toEqual([
			{
				phase: "merged",
				rounds: [],
				pr: PR7,
				updatedAt: 2,
			},
		]);
		const again = markShipMerged(statePath, { mergedAt: 42, mergeSha: "d".repeat(40) }, 400);
		expect(again.outcome).toBe("already-merged");
		expect(readShip(statePath)?.updatedAt).toBe(300);
	});

	test("F-4: a head-change rebind strips carried history provenance like the finished/corrective paths", () => {
		seed({
			ship: {
				phase: "pr-open",
				rounds: [],
				pr: PR7,
				history: [
					{
						phase: "merged",
						rounds: [
							{
								source: "cli",
								status: "completed",
								score: 5,
								comments: [],
								headSha: PR8.head,
								at: 1,
							},
						],
						pr: PR8,
						mergedAt: 9,
						attempts: [{ at: 1, step: "merge", headSha: PR8.head, outcome: "passed" }],
						updatedAt: 2,
					},
				],
				updatedAt: 5,
			},
		});
		const result = bindShip(statePath, { ...PR7, head: "c".repeat(40) }, {}, 100);
		expect(result.outcome).toBe("updated");
		const entry = result.ship?.history?.[0] as Record<string, unknown> | undefined;
		expect(entry?.rounds).toEqual([]);
		expect(entry).not.toHaveProperty("mergedAt");
		expect(entry).not.toHaveProperty("attempts");
	});

	test("F-5/F-8: a non-SHA recorded merge token is no recorded SHA, and a finished-prior archive drops forged assessment/extras", () => {
		seed({
			ship: {
				phase: "merged",
				rounds: [],
				pr: PR7,
				mergedAt: 42,
				attempts: [
					{ at: 9, step: "merge", headSha: PR7.head, outcome: "passed", detail: "merge garbage" },
				],
				updatedAt: 5,
			},
		});
		// State-layer callers supplying a non-SHA mergeSha are refused, never compared to the garbage token.
		expect(markShipMerged(statePath, { mergedAt: 42, mergeSha: "garbage" }, 300).outcome).toBe(
			"mismatch",
		);
		const repaired = markShipMerged(statePath, { mergedAt: 42, mergeSha: "d".repeat(40) }, 300);
		expect(repaired.outcome).toBe("already-merged");
		expect(readShip(statePath)?.attempts).toEqual([
			{
				at: 300,
				step: "merge",
				headSha: PR7.head,
				outcome: "passed",
				detail: `merge ${"d".repeat(40)}`,
			},
		]);
		const forged: Record<string, unknown> = {
			phase: "merged",
			rounds: [],
			pr: PR7,
			mergedAt: 9,
			assessment: {
				done: true,
				confidence: 1,
				summary: "forged",
				gaps: [],
				signals: {},
				source: "llm",
				at: 1,
			},
			evil: "forged",
			updatedAt: 5,
		};
		seed({ ship: forged });
		const bound = bindShip(statePath, PR8, {}, 200);
		expect(bound.outcome).toBe("bound");
		const archived = bound.ship?.history?.[0] as Record<string, unknown> | undefined;
		expect(archived).toMatchObject({ phase: "merged", pr: PR7 });
		expect(archived).not.toHaveProperty("assessment");
		expect(archived).not.toHaveProperty("evil");
	});

	test("F-6: a non-SHA recorded token with gh-omitted fields does not trigger a provenance-erasing repair", () => {
		seed({
			ship: {
				phase: "merged",
				rounds: [],
				pr: PR7,
				mergedAt: 999,
				attempts: [
					{ at: 9, step: "merge", headSha: PR7.head, outcome: "passed", detail: "merge garbage" },
				],
				updatedAt: 5,
			},
		});
		const before = readFileSync(statePath, "utf8");
		const again = markShipMerged(statePath, {}, 300);
		expect(again.outcome).toBe("already-merged");
		expect(again.mergedAt).toBe(999);
		expect(readFileSync(statePath, "utf8")).toBe(before);
	});

	test("an explicit mergedAt wins over now, and a repeat call is idempotent", () => {
		seed({ ship: { phase: "pr-open", rounds: [], pr: PR7, updatedAt: 5 } });
		expect(markShipMerged(statePath, { mergedAt: 42 }, 200).mergedAt).toBe(42);
		const again = markShipMerged(statePath, { mergedAt: 42 }, 300);
		expect(again.outcome).toBe("already-merged");
		expect(again.mergedAt).toBe(42);
		expect(readShip(statePath)?.attempts).toHaveLength(1);
		expect(readShip(statePath)?.updatedAt).toBe(200);
	});

	test("F-6: a call omitting mergedAt/mergeSha preserves prior mergedAt/token (gh omission is not a mismatch)", () => {
		seed({
			ship: {
				phase: "merged",
				rounds: [],
				pr: PR7,
				mergedAt: 999,
				attempts: [
					{
						at: 9,
						step: "merge",
						headSha: PR7.head,
						outcome: "passed",
						detail: `merge ${"e".repeat(40)}`,
					},
				],
				updatedAt: 5,
			},
		});
		const repaired = markShipMerged(statePath, {}, 300);
		expect(repaired.outcome).toBe("already-merged");
		expect(repaired.mergedAt).toBe(999);
		const ship = readShip(statePath);
		expect(ship?.mergedAt).toBe(999);
		expect(ship?.updatedAt).toBe(5);
		expect(ship?.attempts).toEqual([
			{
				at: 9,
				step: "merge",
				headSha: PR7.head,
				outcome: "passed",
				detail: `merge ${"e".repeat(40)}`,
			},
		]);
	});
});

describe("unlocked fallback", () => {
	test("a lock held past its timeout still writes the ship, and says so on stderr, naming the lock", () => {
		seed();
		// A live holder with no start identity stays fresh, so the write cannot take the lock and falls back unlocked.
		writeFileSync(
			`${statePath}.lock`,
			JSON.stringify({ pid: process.pid, startTime: "", token: "held" }),
		);
		const written: string[] = [];
		const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			written.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		let ship: ShipState | undefined;
		try {
			ship = writeShip(statePath, { phase: "ready" }, 5, {
				timeoutMs: 0,
				staleMs: Number.MAX_SAFE_INTEGER,
				liveness: { killAlive: () => true },
			});
		} finally {
			spy.mockRestore();
		}
		expect(ship?.phase).toBe("ready");
		expect(readShip(statePath)).toMatchObject({ phase: "ready", updatedAt: 5 });
		const lockLines = written.filter(
			(line) => line.includes("s1.json.lock") && line.includes("writing unlocked"),
		);
		expect(lockLines).toHaveLength(1);
	});
});
