// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/** Kills the CI review driver with SIGKILL around everything it does outside its process, and runs it again. */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIX_LOOP_RECORD_MARKER, parseFixLoopRecord } from "./fix-loop-record.ts";
import { parseLedgerFromComment } from "./findings.ts";
import {
	createWorld as createWorldAt,
	git,
	headOf,
	logged,
	type World,
} from "./muse-ci-resume.worker.ts";

const WORKER = join(import.meta.dir, "muse-ci-resume.worker.ts");
const ROOT = mkdtempSync(join(tmpdir(), "muse-ci-resume-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
setDefaultTimeout(180_000);

/** The operator's own git settings, credentials and state stay out of it. */
const ENV = {
	PATH: process.env.PATH,
	HOME: ROOT,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
};

interface Outcome {
	status: string;
	reason?: string;
	rounds: { score: number; driverScore?: number; comments: unknown[] }[];
}

function newWorld(bad: number): { dir: string; world: World } {
	const dir = mkdtempSync(join(ROOT, "world-"));
	return { dir, world: createWorldAt(dir, bad) };
}

/** Runs the driver as one CI job. Undefined when the job was killed. */
function job(dir: string, killAt = "", env = {}): Outcome | undefined {
	const child = Bun.spawnSync([process.execPath, WORKER, dir, killAt], {
		env: { ...ENV, ...env },
		stdout: "ignore",
		timeout: 60_000,
	});
	const stderr = child.stderr.toString();
	if (killAt) {
		expect({ killAt, signal: child.signalCode, stderr }).toMatchObject({ signal: "SIGKILL" });
		return undefined;
	}
	expect({ code: child.exitCode, stderr }).toMatchObject({ code: 0 });
	return JSON.parse(readFileSync(join(dir, "outcome.json"), "utf8")) as Outcome;
}

const count = (lines: readonly string[], kind: string) =>
	lines.filter((line) => line.startsWith(`${kind} `)).length;
const fixCommits = (world: World) =>
	git(world.remote, "log", "--reverse", "--format=%s", "feat/x").split("\n").slice(1);

/** Heads whose failing review was saved when the job died: nothing may review them again. */
function savedHeads(world: World): string[] {
	if (!existsSync(world.comment)) return [];
	const body = readFileSync(world.comment, "utf8");
	const ledger = parseLedgerFromComment(body);
	const record = ledger && parseFixLoopRecord(body, ledger);
	return (record?.rounds ?? [])
		.filter(({ result }) => (result.score ?? 0) < 5)
		.map(({ headSha }) => headSha);
}

/** Two findings take three rounds: every outside effect of that run, in order. */
const STEPS = [
	"review 1",
	"comment 1",
	"fix 1",
	"comment 2",
	"push 1",
	"review 2",
	"comment 3",
	"fix 2",
	"comment 4",
	"push 2",
	"review 3",
	"comment 5",
	"arm 1",
	"comment 6",
];

describe("a killed review job", () => {
	test("left alone, fixes one finding a round and saves each round before the next begins", () => {
		const { dir, world } = newWorld(2);
		const outcome = job(dir);
		expect(outcome?.status).toBe("armed");
		expect(outcome?.rounds.map(({ score }) => score)).toEqual([3, 3, 5]);
		expect(logged(world).map((line) => line.split(" ")[0])).toEqual(
			STEPS.map((step) => step.split(" ")[0]),
		);
		expect(readFileSync(world.comment, "utf8")).not.toContain(FIX_LOOP_RECORD_MARKER);
	});

	/** What a run nobody kills makes of the same pull request. */
	let undisturbed: Outcome | undefined;

	test.each(STEPS)("killed right after %s, goes on without repeating a round or a push", (step) => {
		undisturbed ??= job(newWorld(2).dir);

		const { dir, world } = newWorld(2);
		job(dir, `${step} after`);
		const before = logged(world);
		const saved = savedHeads(world);
		const outcome = job(dir);

		const after = logged(world);
		for (const head of saved) {
			expect(after.slice(before.length)).not.toContain(`review ${head}`);
		}
		const pushes = after.filter((line) => line.startsWith("push "));
		expect(new Set(pushes).size).toBe(pushes.length);
		expect(fixCommits(world)).toEqual([
			"ship: address muse review findings (round 1)",
			"ship: address muse review findings (round 2)",
		]);
		expect(outcome?.status).toBe("armed");
		// Once the last round is over the record is gone, and what is left is a review of a finished head.
		if (step !== "comment 6") expect(outcome).toEqual(undisturbed as Outcome);
		expect(readFileSync(world.comment, "utf8")).not.toContain(FIX_LOOP_RECORD_MARKER);
	});

	test("counts its rounds against the cap", () => {
		const { dir, world } = newWorld(3);
		const env = { MAX_ROUNDS: "2" };
		job(dir, "push 1 after", env);
		const outcome = job(dir, "", env);
		expect(outcome?.rounds).toHaveLength(2);
		expect(count(logged(world), "review")).toBe(2);
		expect(count(logged(world), "push")).toBe(1);
		expect(count(logged(world), "return")).toBe(1);
		expect(readFileSync(world.comment, "utf8")).toContain("Round cap reached (2/2)");
	});

	test("does not go on when someone else has pushed, but still counts its rounds", () => {
		const { dir, world } = newWorld(3);
		job(dir, "fix 2 before");
		const seed = join(dir, "seed");
		git(seed, "pull", "--quiet", "--ff-only", world.remote, "feat/x");
		writeFileSync(join(seed, "other.ts"), "export {};\n");
		git(seed, "add", "-A");
		git(seed, "commit", "--quiet", "-m", "someone else");
		git(seed, "push", "--quiet", world.remote, "HEAD:feat/x");
		const head = headOf(world);
		const seen = logged(world).length;

		const outcome = job(dir, "", { MAX_ROUNDS: "3" });

		expect(logged(world)[seen]).toBe(`review ${head}`);
		expect(outcome?.rounds).toHaveLength(1);
		expect(readFileSync(world.comment, "utf8")).toContain("Round cap reached (3/3)");
	});
});
