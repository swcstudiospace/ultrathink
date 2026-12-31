// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRecord } from "../claude/state.ts";
import type { TrackPlan } from "../track/types.ts";
import { classifyChecks, createGithub, failedCheckNames } from "./github.ts";
import type { ReviewThread, ReviewThreads } from "./github.ts";
import { mergeGate } from "./merge.ts";
import { buildPr } from "./pr-body.ts";
import { DEFAULT_SHIP_CONFIG } from "./types.ts";
import type { Assessment, PrStatus, ReviewResult, Run } from "./types.ts";

type Reply = { exitCode?: number; stdout?: string; stderr?: string };

function fakeRun(respond: (argv: string[]) => Reply) {
	const calls: { argv: string[]; stdin?: string; timeoutMs?: number; cwd?: string }[] = [];
	const run: Run = (argv, opts) => {
		calls.push({ argv, stdin: opts?.stdin, timeoutMs: opts?.timeoutMs, cwd: opts?.cwd });
		const r = respond(argv);
		return { exitCode: r.exitCode ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
	};
	return { run, calls };
}

const PR_JSON = {
	number: 7,
	url: "https://github.com/o/r/pull/7",
	headRefName: "feat",
	baseRefName: "master",
};

describe("createGithub", () => {
	test("repo parses name and default branch; failure is undefined", () => {
		const { run, calls } = fakeRun(() => ({
			stdout: JSON.stringify({ nameWithOwner: "o/r", defaultBranchRef: { name: "master" } }),
		}));
		expect(createGithub({ cwd: "/w", run }).repo()).toEqual({
			name: "o/r",
			defaultBranch: "master",
		});
		expect(calls[0]?.cwd).toBe("/w");
		expect(
			createGithub({ cwd: "/w", run: fakeRun(() => ({ stdout: "nope" })).run }).repo(),
		).toBeUndefined();
		expect(
			createGithub({ cwd: "/w", run: fakeRun(() => ({ exitCode: 1 })).run }).repo(),
		).toBeUndefined();
	});

	test("push reports the first stderr line on failure", () => {
		const { run, calls } = fakeRun(() => ({
			exitCode: 1,
			stderr: "rejected: non-fast-forward\nhint",
		}));
		expect(createGithub({ cwd: "/w", run }).push("feat")).toEqual({
			ok: false,
			error: "rejected: non-fast-forward",
		});
		expect(calls[0]?.argv).toEqual([
			"git",
			"push",
			"-u",
			"origin",
			"refs/heads/feat:refs/heads/feat",
		]);
		expect(calls[0]?.timeoutMs).toBe(180_000);
	});

	test("a credential-bearing URL in git stderr is masked in the push error", () => {
		const { run } = fakeRun(() => ({
			exitCode: 128,
			stderr:
				"fatal: unable to access 'https://x-access-token:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/o/r.git/': denied",
		}));
		const result = createGithub({ cwd: "/w", run }).push("feat");
		expect(result.ok).toBe(false);
		expect(result.error).toContain("https://[redacted]@github.com/o/r.git/");
		expect(result.error).not.toContain("x-access-token");
		expect(result.error).not.toContain("ghp_");
	});

	test("push and deleteRemoteBranch refuse a branch name that git would read as an option, without spawning", () => {
		const { run, calls } = fakeRun(() => ({}));
		const gh = createGithub({ cwd: "/w", run });
		expect(gh.push("-f")).toEqual({ ok: false, error: 'refusing branch name "-f"' });
		expect(gh.deleteRemoteBranch("--force", "abc")).toEqual({
			ok: false,
			error: 'refusing branch name "--force"',
		});
		expect(gh.syncBase({ base: "master", branch: "-f" })).toEqual({
			ok: false,
			error: 'refusing branch name "-f"',
		});
		expect(calls).toHaveLength(0);
	});

	test("findOpenPr returns none or the first PR", () => {
		expect(
			createGithub({ cwd: "/w", run: fakeRun(() => ({ stdout: "[]" })).run }).findOpenPr("feat"),
		).toBeUndefined();
		const gh = createGithub({
			cwd: "/w",
			run: fakeRun(() => ({ stdout: JSON.stringify([PR_JSON]) })).run,
		});
		expect(gh.findOpenPr("feat")).toEqual({
			number: 7,
			url: PR_JSON.url,
			head: "feat",
			base: "master",
		});
	});

	test("latestPrNumber reads the newest PR number; any doubt is undefined", () => {
		const { run, calls } = fakeRun(() => ({ stdout: JSON.stringify([{ number: 42 }]) }));
		expect(createGithub({ cwd: "/w", run }).latestPrNumber()).toEqual({ number: 42 });
		expect(calls[0]?.argv).toEqual([
			"gh",
			"pr",
			"list",
			"--state",
			"all",
			"--limit",
			"1",
			"--json",
			"number",
		]);
		for (const reply of [
			{ exitCode: 1, stderr: "nope" },
			{ stdout: "[]" },
			{ stdout: "{}" },
			{ stdout: "nope" },
			{ stdout: JSON.stringify([{ url: "https://github.com/o/r/pull/7" }]) },
			{ stdout: JSON.stringify([{ number: "7" }]) },
		]) {
			const gh = createGithub({ cwd: "/w", run: fakeRun(() => reply).run });
			expect(gh.latestPrNumber()).toBeUndefined();
		}
	});

	test("createPr pipes body on stdin and reads back the PR", () => {
		const { run, calls } = fakeRun((argv) =>
			argv[2] === "create"
				? { stdout: `Creating...\n${PR_JSON.url}\n` }
				: { stdout: JSON.stringify(PR_JSON) },
		);
		const pr = createGithub({ cwd: "/w", run }).createPr({
			base: "master",
			head: "feat",
			title: "T",
			body: "B\nody",
		});
		expect(pr).toEqual({ number: 7, url: PR_JSON.url, head: "feat", base: "master" });
		expect(calls[0]?.argv).toEqual([
			"gh",
			"pr",
			"create",
			"--base",
			"master",
			"--head",
			"feat",
			"--title",
			"T",
			"--body-file",
			"-",
		]);
		expect(calls[0]?.stdin).toBe("B\nody");
		expect(calls[1]?.argv.slice(0, 4)).toEqual(["gh", "pr", "view", PR_JSON.url]);
	});

	test("createPr failure returns error", () => {
		const gh = createGithub({
			cwd: "/w",
			run: fakeRun(() => ({ exitCode: 1, stderr: "already exists" })).run,
		});
		expect(gh.createPr({ base: "m", head: "h", title: "t", body: "b" })).toEqual({
			error: "already exists",
		});
	});

	test.each([
		[[], "none"],
		[undefined, "none"],
		[[{ status: "COMPLETED", conclusion: "SUCCESS" }, { state: "SUCCESS" }], "passing"],
		[[{ status: "COMPLETED", conclusion: "NEUTRAL" }], "passing"],
		[[{ status: "IN_PROGRESS" }], "pending"],
		[[{ status: "QUEUED" }], "pending"],
		[[{ state: "PENDING" }], "pending"],
		[[{ state: "EXPECTED" }], "pending"],
		[[{ status: "IN_PROGRESS" }, { status: "COMPLETED", conclusion: "FAILURE" }], "failing"],
		[[{ status: "COMPLETED", conclusion: "CANCELLED" }], "failing"],
		[[{ status: "COMPLETED", conclusion: "TIMED_OUT" }], "failing"],
		[[{ status: "COMPLETED", conclusion: "ACTION_REQUIRED" }], "failing"],
		[[{ status: "COMPLETED", conclusion: "STARTUP_FAILURE" }], "failing"],
		[[{ state: "ERROR" }], "failing"],
		[[{ state: "FAILURE" }], "failing"],
		// The gate's own checks are not CI: the review job's check (born by the
		// "Muse Review" workflow) and the API-posted verdict check (no workflow).
		[
			[
				{
					__typename: "CheckRun",
					name: "Ultrathink Muse Review",
					workflowName: "Muse Review",
					status: "IN_PROGRESS",
				},
			],
			"none",
		],
		[
			[
				{
					__typename: "CheckRun",
					name: "Ultrathink Muse Review",
					workflowName: "",
					status: "COMPLETED",
					conclusion: "SUCCESS",
				},
			],
			"none",
		],
		[
			[
				{
					__typename: "CheckRun",
					name: "Ultrathink Muse Review",
					workflowName: "Muse Review",
					status: "COMPLETED",
					conclusion: "FAILURE",
				},
				{ status: "COMPLETED", conclusion: "SUCCESS" },
			],
			"passing",
		],
		// Identity is the exact (name, workflow) pair: a like-named check born by
		// another workflow is CI and still gates.
		[
			[
				{
					__typename: "CheckRun",
					name: "Ultrathink Muse Review",
					workflowName: "Other",
					status: "IN_PROGRESS",
				},
			],
			"pending",
		],
	] as [unknown, PrStatus["checks"]][])("classifyChecks %j -> %s", (rollup, expected) => {
		expect(classifyChecks(rollup)).toBe(expected);
	});

	test("classifyChecks: the review job's own in-progress check does not deadlock the CI wait", () => {
		// The substrate #305/#309/#311 shape: every real check concluded while the
		// review job's own check is still IN_PROGRESS - it cannot complete until
		// the driver exits, and the driver is waiting on this very rollup.
		const rollup = [
			{
				__typename: "CheckRun",
				name: "Ultrathink Muse Review",
				workflowName: "Muse Review",
				status: "IN_PROGRESS",
				conclusion: null,
			},
			{
				__typename: "CheckRun",
				name: "Typecheck, lint, tests and repo locks",
				workflowName: "CI",
				status: "COMPLETED",
				conclusion: "SUCCESS",
			},
			{
				__typename: "CheckRun",
				name: "Known-vulnerability audit",
				workflowName: "CI",
				status: "COMPLETED",
				conclusion: "SKIPPED",
			},
			{
				__typename: "CheckRun",
				name: "Ultrathink Muse Review",
				workflowName: "",
				status: "COMPLETED",
				conclusion: "SUCCESS",
			},
		];
		expect(classifyChecks(rollup)).toBe("passing");
	});

	test("classifyChecks: a stale API-posted verdict filed under another workflow does not fail green CI (PR #147 shape)", () => {
		// Omega-Prime PR #147, head 4ccaa382: the 2026-12-18 degraded verdict
		// was posted under the workflow token and filed by GitHub under
		// workflowName "ci" with a bare /runs/ details URL. The 2026-12-19
		// re-drive scored 5/5, yet the driver read this historical
		// ACTION_REQUIRED as failing CI and exited 1 (run 50486952996).
		const rollup = [
			{
				__typename: "CheckRun",
				name: "Ultrathink Muse Review",
				workflowName: "Muse Review",
				status: "COMPLETED",
				conclusion: "FAILURE",
				detailsUrl:
					"https://github.com/swcstudiospace/Omega-Prime/actions/runs/50194992154/job/154801593874",
			},
			{
				__typename: "CheckRun",
				name: "Ultrathink Muse Review",
				workflowName: "ci",
				status: "COMPLETED",
				conclusion: "ACTION_REQUIRED",
				detailsUrl: "https://github.com/swcstudiospace/Omega-Prime/runs/154802940254",
				startedAt: "2026-12-18T00:46:35Z",
				completedAt: "2026-12-18T00:46:35Z",
			},
			{
				__typename: "CheckRun",
				name: "Ultrathink Muse Review",
				workflowName: "",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				detailsUrl: "https://github.com/swcstudiospace",
			},
			{
				__typename: "CheckRun",
				name: "verify (3.12)",
				workflowName: "ci",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				detailsUrl:
					"https://github.com/swcstudiospace/Omega-Prime/actions/runs/50194992180/job/154801594063",
			},
		];
		expect(classifyChecks(rollup)).toBe("passing");
		expect(failedCheckNames(rollup)).toEqual([]);
	});

	test("classifyChecks: a like-named job from another workflow still counts as CI", () => {
		const rollup = [
			{
				__typename: "CheckRun",
				name: "Ultrathink Muse Review",
				workflowName: "ci",
				status: "COMPLETED",
				conclusion: "FAILURE",
				detailsUrl:
					"https://github.com/swcstudiospace/Omega-Prime/actions/runs/50194992154/job/154801593874",
			},
			{
				__typename: "CheckRun",
				name: "verify (3.12)",
				workflowName: "ci",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				detailsUrl:
					"https://github.com/swcstudiospace/Omega-Prime/actions/runs/50194992180/job/154801594063",
			},
		];
		expect(classifyChecks(rollup)).toBe("failing");
		expect(failedCheckNames(rollup)).toEqual(["Ultrathink Muse Review"]);
	});

	test("classifyChecks: a like-named check with a custom details URL still counts as CI (PR #558 F-1)", () => {
		// The provenance arm admits only GitHub's bare check-page shape; a
		// third-party check that borrows the gate's name but links elsewhere
		// is CI evidence, never the gate.
		const rollup = [
			{
				__typename: "CheckRun",
				name: "Ultrathink Muse Review",
				workflowName: "external-ci",
				status: "COMPLETED",
				conclusion: "FAILURE",
				detailsUrl: "https://ci.example.com/checks/12345",
			},
			{
				__typename: "CheckRun",
				name: "verify (3.12)",
				workflowName: "ci",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				detailsUrl:
					"https://github.com/swcstudiospace/Omega-Prime/actions/runs/50194992180/job/154801594063",
			},
		];
		expect(classifyChecks(rollup)).toBe("failing");
		expect(failedCheckNames(rollup)).toEqual(["Ultrathink Muse Review"]);
	});

	test("classifyChecks: a like-named third-party check whose URL ends in /runs/<digits> still counts as CI (PR #558 F-4)", () => {
		// Only github.com's `/<owner>/<repo>/runs/<id>` page is the gate's
		// shape; a matching suffix on another host or a deeper path is not.
		for (const detailsUrl of [
			"https://ci.example.com/builds/runs/42",
			"https://github.com/o/r/extra/runs/42",
		]) {
			const rollup = [
				{
					__typename: "CheckRun",
					name: "Ultrathink Muse Review",
					workflowName: "external-ci",
					status: "COMPLETED",
					conclusion: "FAILURE",
					detailsUrl,
				},
			];
			expect(classifyChecks(rollup)).toBe("failing");
			expect(failedCheckNames(rollup)).toEqual(["Ultrathink Muse Review"]);
		}
	});

	test("classifyChecks: a bare-URL entry with a real duration still counts as CI (PR #558 F-4 masking case)", () => {
		// The masking case the F-1 arm must not swallow: an entry with the
		// gate's name and GitHub's bare check-page URL shape, but with a
		// job-like duration (started before it completed) is not an
		// API-posted check - it classifies as CI and its failure stands.
		const rollup = [
			{
				__typename: "CheckRun",
				name: "Ultrathink Muse Review",
				workflowName: "ci",
				status: "COMPLETED",
				conclusion: "FAILURE",
				detailsUrl: "https://github.com/swcstudiospace/Omega-Prime/runs/154802940254",
				startedAt: "2026-12-18T00:45:58Z",
				completedAt: "2026-12-18T00:46:35Z",
			},
		];
		expect(classifyChecks(rollup)).toBe("failing");
		expect(failedCheckNames(rollup)).toEqual(["Ultrathink Muse Review"]);
	});

	test("failedCheckNames: cancelled and timed-out checks are failures (PR #558 F-2)", () => {
		// The rollup derivation is the single source for the merge-held
		// evidence list; its failing set deliberately includes CANCELLED
		// and TIMED_OUT alongside FAILURE (FAILED_CONCLUSIONS in github.ts),
		// matching the buckets `gh pr checks` reported as fail.
		const rollup = [
			{
				__typename: "CheckRun",
				name: "slow suite",
				workflowName: "ci",
				status: "COMPLETED",
				conclusion: "TIMED_OUT",
				detailsUrl: "https://github.com/o/r/actions/runs/1/job/2",
			},
			{
				__typename: "CheckRun",
				name: "cancelled suite",
				workflowName: "ci",
				status: "COMPLETED",
				conclusion: "CANCELLED",
				detailsUrl: "https://github.com/o/r/actions/runs/1/job/3",
			},
			{
				__typename: "CheckRun",
				name: "green suite",
				workflowName: "ci",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				detailsUrl: "https://github.com/o/r/actions/runs/1/job/4",
			},
		];
		expect(classifyChecks(rollup)).toBe("failing");
		expect(failedCheckNames(rollup)).toEqual(["slow suite", "cancelled suite"]);
	});

	test("prStatus parses fields and normalizes mergeable", () => {
		const { run } = fakeRun(() => ({
			stdout: JSON.stringify({
				state: "OPEN",
				headRefOid: "abc",
				mergeable: "WHATEVER",
				statusCheckRollup: [{ status: "QUEUED" }],
				url: PR_JSON.url,
			}),
		}));
		expect(createGithub({ cwd: "/w", run }).prStatus(7)).toEqual({
			state: "OPEN",
			headSha: "abc",
			mergeable: "UNKNOWN",
			checks: "pending",
			url: PR_JSON.url,
		});
		expect(
			createGithub({ cwd: "/w", run: fakeRun(() => ({ stdout: "{}" })).run }).prStatus(7),
		).toBeUndefined();
	});

	test("prStatus unnamed unknown-field fallback drops low-priority fields within budget and keeps author/mergedAt/mergeCommit", () => {
		const { run } = fakeRun((argv) => {
			// Unnamed rejection (no quoted field name in the error) for as long
			// as baseRefName is requested - a late-priority field under the old
			// drop order, unreachable within the old shrinking loop bound.
			if (argv.join(",").includes("baseRefName"))
				return { exitCode: 1, stderr: "unknown field in --json value" };
			return {
				stdout: JSON.stringify({
					state: "MERGED",
					headRefOid: "abc1234",
					url: PR_JSON.url,
					author: { login: "dev" },
					mergedAt: "2026-01-01T00:00:00Z",
					mergeCommit: { oid: "d".repeat(40) },
					headRepository: { nameWithOwner: "o/r" },
					isCrossRepository: false,
				}),
			};
		});
		// F-7: the unnamed rejection of baseRefName must not sacrifice the
		// fork-proof fields - losing them fails forkUnproven closed.
		expect(createGithub({ cwd: "/w", run }).prStatus(7)).toMatchObject({
			state: "MERGED",
			author: "dev",
			mergedAt: "2026-01-01T00:00:00Z",
			mergeSha: "d".repeat(40),
			headRepo: "o/r",
			isCrossRepository: false,
		});
	});

	test("prStatus unnamed rejection of mergeCommit alone keeps author/base/fork fields (F-8)", () => {
		const { run } = fakeRun((argv) => {
			if (argv.join(",").includes("mergeCommit"))
				return { exitCode: 1, stderr: "unknown field in --json value" };
			return {
				stdout: JSON.stringify({
					state: "MERGED",
					headRefOid: "abc1234",
					url: PR_JSON.url,
					author: { login: "dev" },
					baseRefName: "main",
					mergedAt: "2026-01-01T00:00:00Z",
					headRepository: { nameWithOwner: "o/r" },
					isCrossRepository: false,
				}),
			};
		});
		expect(createGithub({ cwd: "/w", run }).prStatus(7)).toMatchObject({
			state: "MERGED",
			author: "dev",
			base: "main",
			mergedAt: "2026-01-01T00:00:00Z",
			headRepo: "o/r",
			isCrossRepository: false,
		});
	});

	test("prStatus unnamed rejection of mergeCommit+headRepository keeps author/base/mergedAt (F-6)", () => {
		const { run } = fakeRun((argv) => {
			const joined = argv.join(",");
			if (joined.includes("mergeCommit") || joined.includes("headRepository"))
				return { exitCode: 1, stderr: "unknown field in --json value" };
			return {
				stdout: JSON.stringify({
					state: "MERGED",
					headRefOid: "abc1234",
					url: PR_JSON.url,
					author: { login: "dev" },
					baseRefName: "main",
					mergedAt: "2026-01-01T00:00:00Z",
					isCrossRepository: false,
				}),
			};
		});
		expect(createGithub({ cwd: "/w", run }).prStatus(7)).toMatchObject({
			state: "MERGED",
			author: "dev",
			base: "main",
			mergedAt: "2026-01-01T00:00:00Z",
			isCrossRepository: false,
		});
	});

	const prView = (state: string) => ({
		stdout: JSON.stringify({
			state,
			headRefOid: "sha1",
			mergeable: "UNKNOWN",
			statusCheckRollup: [],
			url: "u",
		}),
	});

	test.each([
		["no marker", false, "fix: thing", "none"],
		["a skip marker", false, "docs [skip ci]", "pending"],
		["a skip-checks trailer", false, "docs\n\nskip-checks: true", "pending"],
		["a fork head", true, "fix: thing", "pending"],
	])("an empty check rollup with %s reads as %s", (_name, fork, message, checks) => {
		const { run } = fakeRun((argv) =>
			argv[1] === "api"
				? { stdout: message }
				: {
						stdout: JSON.stringify({
							state: "OPEN",
							headRefOid: "sha1",
							statusCheckRollup: [],
							url: "u",
							isCrossRepository: fork,
						}),
					},
		);
		expect(createGithub({ cwd: "/w", run }).prStatus(7)?.checks).toBe(checks as "none" | "pending");
	});

	test.each(["squash", "merge", "rebase"] as const)(
		"merge --%s never deletes the branch and confirms MERGED",
		(method) => {
			const { run, calls } = fakeRun((argv) => (argv[2] === "view" ? prView("MERGED") : {}));
			expect(
				createGithub({ cwd: "/w", run }).merge({ number: 7, method, headSha: "sha1" }),
			).toEqual({ ok: true });
			expect(calls[0]?.argv).toEqual([
				"gh",
				"pr",
				"merge",
				"7",
				`--${method}`,
				"--match-head-commit",
				"sha1",
			]);
			expect(calls[1]?.argv.slice(0, 4)).toEqual(["gh", "pr", "view", "7"]);
		},
	);

	test("merge is not ok unless the PR reads back MERGED", () => {
		const failed = fakeRun((argv) =>
			argv[2] === "view" ? prView("OPEN") : { exitCode: 1, stderr: "head commit mismatch" },
		);
		expect(
			createGithub({ cwd: "/w", run: failed.run }).merge({
				number: 7,
				method: "squash",
				headSha: "x",
			}),
		).toEqual({
			ok: false,
			error: "head commit mismatch",
		});
		const queued = fakeRun((argv) => (argv[2] === "view" ? prView("OPEN") : {}));
		expect(
			createGithub({ cwd: "/w", run: queued.run }).merge({
				number: 7,
				method: "squash",
				headSha: "x",
			}),
		).toEqual({
			ok: false,
			error: "PR is OPEN after merge",
		});
		// A non-zero exit whose merge actually landed still counts.
		const landed = fakeRun((argv) =>
			argv[2] === "view" ? prView("MERGED") : { exitCode: 1, stderr: "local fail" },
		);
		expect(
			createGithub({ cwd: "/w", run: landed.run }).merge({
				number: 7,
				method: "squash",
				headSha: "x",
			}).ok,
		).toBe(true);
	});

	test("a merge that exits 0 but whose state cannot be read is unverified, not refused", () => {
		const unread = fakeRun((argv) =>
			argv[2] === "view" ? { exitCode: 1, stderr: "gh: HTTP 502" } : {},
		);
		expect(
			createGithub({ cwd: "/w", run: unread.run }).merge({
				number: 7,
				method: "squash",
				headSha: "x",
			}),
		).toEqual({ ok: false, error: "state unverified after merge" });
	});

	test("a credential-bearing URL in gh stderr is masked in the merge error", () => {
		const denied = fakeRun((argv) =>
			argv[2] === "view"
				? prView("OPEN")
				: {
						exitCode: 1,
						stderr:
							"failed to merge: https://bot:hunter2secretvalue@api.github.com/repos/o/r denied",
					},
		);
		const result = createGithub({ cwd: "/w", run: denied.run }).merge({
			number: 7,
			method: "squash",
			headSha: "x",
		});
		expect(result.ok).toBe(false);
		expect(result.error).toContain("https://[redacted]@api.github.com/repos/o/r");
		expect(result.error).not.toContain("hunter2secretvalue");
	});

	test("deleteRemoteBranch deletes only a branch still at the merged head", () => {
		const root = mkdtempSync(join(tmpdir(), "ship-remote-"));
		try {
			const git = (cwd: string, ...args: string[]) => {
				const r = Bun.spawnSync(
					["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
					{ cwd },
				);
				if (r.exitCode !== 0) throw new Error(r.stderr.toString());
				return r.stdout.toString().trim();
			};
			const work = join(root, "work");
			git(root, "init", "--quiet", "--bare", "origin.git");
			git(root, "clone", "--quiet", "origin.git", "work");
			git(work, "commit", "--quiet", "--allow-empty", "-m", "merged");
			const merged = git(work, "rev-parse", "HEAD");
			git(work, "push", "--quiet", "origin", "HEAD:refs/heads/done", "HEAD:refs/heads/moved");
			git(work, "commit", "--quiet", "--allow-empty", "-m", "later");
			git(work, "push", "--quiet", "origin", "HEAD:refs/heads/moved");
			const run: Run = (argv, opts) => {
				const r = Bun.spawnSync(argv, { cwd: opts?.cwd });
				return { exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
			};
			const gh = createGithub({ cwd: work, run });
			expect(gh.deleteRemoteBranch("moved", merged)).toEqual({
				ok: false,
				error: "remote branch kept: it moved past the merged head",
			});
			expect(gh.deleteRemoteBranch("done", merged)).toEqual({ ok: true });
			expect(gh.deleteRemoteBranch("done", merged)).toEqual({ ok: true });
			expect(git(work, "ls-remote", "--heads", "origin")).toBe(
				`${git(work, "rev-parse", "HEAD")}\trefs/heads/moved`,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("coderabbitReviewed needs a completed status or a CodeRabbit review on that commit", () => {
		const reviewed = (status: object[], reviews: string) =>
			createGithub({
				cwd: "/w",
				run: fakeRun((argv) => ({
					stdout: argv.join(" ").includes("/statuses") ? JSON.stringify(status) : reviews,
				})).run,
			}).coderabbitReviewed?.(7, "abc");
		const status = (state: string, description: string, login = "coderabbitai[bot]") => ({
			context: "CodeRabbit",
			state,
			description,
			creator: { login },
		});
		const yes = { ok: true, reviewed: true } as const;
		const no = { ok: true, reviewed: false } as const;
		expect(reviewed([status("success", "Review completed")], "")).toEqual(yes);
		expect(reviewed([status("success", "Review completed", "CodeRabbitAI[bot]")], "")).toEqual(yes);
		expect(reviewed([], "abc\tCodeRabbitAI\tCOMMENTED\t5\n")).toEqual(yes);
		expect(reviewed([status("success", "Review skipped")], "")).toEqual(no);
		expect(reviewed([status("success", "Review completed", "mallory")], "")).toEqual(no);
		expect(reviewed([], "abc\tcoderabbitai[bot]\tCOMMENTED\t120\n")).toEqual(yes);
		expect(reviewed([], "old\tcoderabbitai[bot]\tCOMMENTED\t120\n")).toEqual(no);
		expect(reviewed([], "abc\tcoderabbitai[bot]\tCOMMENTED\t0\n")).toEqual(no);
		expect(reviewed([status("pending", "Review in progress")], "")).toEqual(no);
		// A skip verdict is final, whatever review sits on the commit.
		expect(
			reviewed([status("success", "Review skipped")], "abc\tcoderabbitai[bot]\tCOMMENTED\t120\n"),
		).toEqual(no);
		// A failed review is a verification failure, not "not finished yet".
		expect(reviewed([status("error", "Review failed")], "")).toMatchObject({ ok: false });
		expect(reviewed([status("failure", "Review failed")], "")).toMatchObject({ ok: false });
		// The newest entry governs: a re-run supersedes an older completion.
		expect(
			reviewed(
				[status("pending", "Review in progress"), status("success", "Review completed")],
				"",
			),
		).toEqual(no);
	});

	test("comment pipes the body on stdin", () => {
		const { run, calls } = fakeRun(() => ({}));
		expect(createGithub({ cwd: "/w", run }).comment(7, "score 3/5")).toEqual({ ok: true });
		expect(calls[0]?.argv).toEqual(["gh", "pr", "comment", "7", "--body-file", "-"]);
		expect(calls[0]?.stdin).toBe("score 3/5");
	});

	test("mergeMethods lists allowed methods; empty on failure", () => {
		const { run } = fakeRun(() => ({
			stdout: JSON.stringify({
				squashMergeAllowed: true,
				mergeCommitAllowed: false,
				rebaseMergeAllowed: true,
			}),
		}));
		expect(createGithub({ cwd: "/w", run }).mergeMethods()).toEqual(["squash", "rebase"]);
		expect(
			createGithub({ cwd: "/w", run: fakeRun(() => ({ exitCode: 1 })).run }).mergeMethods(),
		).toEqual([]);
		expect(
			createGithub({ cwd: "/w", run: fakeRun(() => ({ stdout: "x" })).run }).mergeMethods(),
		).toEqual([]);
	});

	const node = (
		o: { resolved?: boolean; outdated?: boolean; login?: string | null; line?: number | null } = {},
	) => ({
		id: "T1",
		isResolved: o.resolved ?? false,
		isOutdated: o.outdated ?? false,
		comments: {
			nodes: [
				{
					author: o.login === null ? null : { login: o.login ?? "greptile-apps" },
					path: "a.ts",
					line: o.line === undefined ? 3 : o.line,
					originalLine: 9,
					body: "fix",
				},
			],
		},
	});
	const graphql = (nodes: unknown[], hasNextPage = false) => ({
		stdout: JSON.stringify({
			data: {
				repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage }, nodes } } },
			},
		}),
	});
	const thread = {
		id: "T1",
		isResolved: false,
		isOutdated: false,
		author: "greptile-apps",
		path: "a.ts",
		line: 3,
		body: "fix",
	};

	test.each<[string, Reply, ReviewThreads]>([
		["open", graphql([node()]), { ok: true, threads: [thread] }],
		[
			"resolved",
			graphql([node({ resolved: true })]),
			{ ok: true, threads: [{ ...thread, isResolved: true }] },
		],
		[
			"outdated falls back to its original line",
			graphql([node({ outdated: true, line: null })]),
			{ ok: true, threads: [{ ...thread, isOutdated: true, line: 9 }] },
		],
		[
			"non-Greptile and deleted authors are dropped",
			graphql([node({ login: "octocat" }), node({ login: null })]),
			{ ok: true, threads: [] },
		],
		[
			"a look-alike login is not Greptile",
			graphql([node({ login: "greptile-fan" })]),
			{ ok: true, threads: [] },
		],
		[
			"the [bot] login is Greptile, matched case-insensitively",
			graphql([node({ login: "Greptile-Apps[bot]" })]),
			{ ok: true, threads: [{ ...thread, author: "Greptile-Apps[bot]" }] },
		],
		[
			"gh failure",
			{ exitCode: 1, stderr: "gh: HTTP 502\nmore" },
			{ ok: false, error: "gh: HTTP 502" },
		],
		[
			"graphql errors",
			{ stdout: JSON.stringify({ errors: [{ message: "Could not resolve to a PullRequest" }] }) },
			{ ok: false, error: "Could not resolve to a PullRequest" },
		],
		[
			"missing pull request",
			{ stdout: JSON.stringify({ data: { repository: { pullRequest: null } } }) },
			{ ok: false, error: "pull request review threads missing" },
		],
	])("reviewThreads: %s", (_name, reply, expected) => {
		const { run, calls } = fakeRun((argv) =>
			argv[1] === "repo"
				? { stdout: JSON.stringify({ nameWithOwner: "o/r", defaultBranchRef: { name: "master" } }) }
				: reply,
		);
		expect(createGithub({ cwd: "/w", run }).reviewThreads(7)).toEqual(expected);
		const argv = calls[1]?.argv ?? [];
		expect(argv.slice(0, 3)).toEqual(["gh", "api", "graphql"]);
		expect(argv.slice(-6)).toEqual(["-f", "owner=o", "-f", "name=r", "-F", "number=7"]);
		expect(argv.some((a) => a.startsWith("after="))).toBe(false);
		expect(calls).toHaveLength(2);
	});

	test("reviewThreads with provider coderabbit returns only CodeRabbit threads; the default returns only Greptile", () => {
		const mixed = graphql([
			node({ login: "coderabbitai" }),
			node({ login: "CoderabbitAI[bot]" }),
			node({ login: "greptile-apps" }),
			node({ login: "greptile-apps[bot]" }),
		]);
		// node() shares id T1, so tell providers apart by author alone.
		const runFor = () =>
			fakeRun((argv) =>
				argv[1] === "repo"
					? {
							stdout: JSON.stringify({
								nameWithOwner: "o/r",
								defaultBranchRef: { name: "master" },
							}),
						}
					: mixed,
			).run;
		const cr = createGithub({ cwd: "/w", run: runFor() }).reviewThreads(7, {
			provider: "coderabbit",
		});
		expect(cr.ok).toBe(true);
		if (cr.ok)
			expect(cr.threads.map((t) => t.author)).toEqual(["coderabbitai", "CoderabbitAI[bot]"]);
		const gr = createGithub({ cwd: "/w", run: runFor() }).reviewThreads(7);
		expect(gr.ok).toBe(true);
		if (gr.ok)
			expect(gr.threads.map((t) => t.author)).toEqual(["greptile-apps", "greptile-apps[bot]"]);
		const grExplicit = createGithub({ cwd: "/w", run: runFor() }).reviewThreads(7, {
			provider: "greptile",
		});
		expect(grExplicit).toEqual(gr);
	});

	describe("reviewThreads pagination", () => {
		const REPO_REPLY = {
			stdout: JSON.stringify({ nameWithOwner: "o/r", defaultBranchRef: { name: "master" } }),
		};
		/** A page of `count` thread nodes; every third one is by another author, every fifth resolved, every seventh outdated. */
		const pageNodes = (tag: string, count: number) =>
			Array.from({ length: count }, (_unused, i) => ({
				id: `${tag}-${i}`,
				isResolved: i % 5 === 0,
				isOutdated: i % 7 === 0,
				comments: {
					nodes: [
						{
							author: { login: i % 3 === 0 ? "octocat" : "greptile-apps" },
							path: "a.ts",
							line: i + 1,
							originalLine: 0,
							body: `finding ${tag}-${i}`,
						},
					],
				},
			}));
		const expectedThreads = (tag: string, count: number): ReviewThread[] =>
			pageNodes(tag, count).flatMap((n) => {
				const comment = n.comments.nodes[0];
				if (!comment || comment.author.login !== "greptile-apps") return [];
				return [
					{
						id: n.id,
						isResolved: n.isResolved,
						isOutdated: n.isOutdated,
						author: "greptile-apps",
						path: "a.ts",
						line: comment.line,
						body: comment.body,
					},
				];
			});
		const page = (
			nodes: unknown[],
			endCursor?: string | null,
			hasNextPage = endCursor !== undefined,
		) => ({
			stdout: JSON.stringify({
				data: {
					repository: {
						pullRequest: {
							reviewThreads: {
								pageInfo: hasNextPage ? { hasNextPage, endCursor } : { hasNextPage },
								nodes,
							},
						},
					},
				},
			}),
		});
		const after = (argv: string[]) => argv.find((a) => a.startsWith("after="));
		/** Answers `gh repo view`, then hands each GraphQL call the next scripted reply (the last one repeats). */
		const threadsOf = (...replies: Reply[]) => {
			let n = 0;
			const fake = fakeRun((argv) =>
				argv[1] === "repo" ? REPO_REPLY : (replies[Math.min(n++, replies.length - 1)] ?? {}),
			);
			const result = createGithub({ cwd: "/w", run: fake.run }).reviewThreads(7);
			return { result, graphqlCalls: fake.calls.filter((c) => c.argv[1] === "api") };
		};

		test("100 or fewer threads take one request without a cursor", () => {
			const { result, graphqlCalls } = threadsOf(page(pageNodes("a", 100)));
			expect(result).toEqual({ ok: true, threads: expectedThreads("a", 100) });
			expect(graphqlCalls).toHaveLength(1);
			expect(graphqlCalls[0]?.argv.some((a) => a.includes("after="))).toBe(false);
		});

		test("follows cursors across three pages and keeps page order and thread flags", () => {
			const { result, graphqlCalls } = threadsOf(
				page(pageNodes("p1", 100), "c1"),
				page(pageNodes("p2", 100), "c2"),
				page(pageNodes("p3", 50)),
			);
			expect(result).toEqual({
				ok: true,
				threads: [
					...expectedThreads("p1", 100),
					...expectedThreads("p2", 100),
					...expectedThreads("p3", 50),
				],
			});
			expect(graphqlCalls).toHaveLength(3);
			expect(after(graphqlCalls[0]?.argv ?? [])).toBeUndefined();
			expect(after(graphqlCalls[1]?.argv ?? [])).toBe("after=c1");
			expect(after(graphqlCalls[2]?.argv ?? [])).toBe("after=c2");
			expect(graphqlCalls[1]?.argv.slice(-2)).toEqual(["-f", "after=c1"]);
			if (result.ok) {
				expect(result.threads.some((t) => t.isResolved)).toBe(true);
				expect(result.threads.some((t) => t.isOutdated)).toBe(true);
				expect(result.threads.every((t) => t.author === "greptile-apps")).toBe(true);
			}
		});

		test.each<[string, Reply, string]>([
			[
				"graphql errors",
				{ stdout: JSON.stringify({ errors: [{ message: "rate limited" }] }) },
				"rate limited",
			],
			["a non-zero exit", { exitCode: 1, stderr: "gh: HTTP 502\nmore" }, "gh: HTTP 502"],
			["unparseable output", { stdout: "<html>" }, "unparseable review threads response"],
			[
				"a malformed thread",
				page([{ id: "x", comments: { nodes: [] } }]),
				"malformed review thread",
			],
			[
				"a Greptile thread without a boolean flag",
				page([
					{
						id: "x",
						isResolved: "no",
						isOutdated: false,
						comments: { nodes: [{ author: { login: "greptile-apps" }, body: "b" }] },
					},
				]),
				"malformed review thread",
			],
		])("a later page failing (%s) fails closed with no partial threads", (_name, bad, error) => {
			const { result, graphqlCalls } = threadsOf(page(pageNodes("p1", 100), "c1"), bad);
			expect(result).toEqual({ ok: false, error });
			expect("threads" in result).toBe(false);
			expect(graphqlCalls).toHaveLength(2);
		});

		test.each<[string, string | null | undefined]>([
			["null", null],
			["empty", ""],
			["missing", undefined],
		])("hasNextPage with a %s endCursor fails closed", (_name, cursor) => {
			const first = threadsOf(page(pageNodes("p1", 100), cursor, true));
			expect(first.result).toEqual({
				ok: false,
				error: "review threads pagination did not advance",
			});
			expect(first.graphqlCalls).toHaveLength(1);
			const later = threadsOf(
				page(pageNodes("p1", 100), "c1"),
				page(pageNodes("p2", 100), cursor, true),
			);
			expect(later.result).toEqual({
				ok: false,
				error: "review threads pagination did not advance",
			});
			expect(later.graphqlCalls).toHaveLength(2);
		});

		test("a non-string endCursor fails closed", () => {
			const reply = {
				stdout: JSON.stringify({
					data: {
						repository: {
							pullRequest: {
								reviewThreads: { pageInfo: { hasNextPage: true, endCursor: 5 }, nodes: [] },
							},
						},
					},
				}),
			};
			expect(threadsOf(reply).result).toEqual({
				ok: false,
				error: "review threads pagination did not advance",
			});
		});

		test.each([{ pageInfo: undefined }, { pageInfo: [] }, { pageInfo: { hasNextPage: "false" } }])(
			"invalid pageInfo fails closed without partial threads (%p)",
			({ pageInfo }) => {
				const malformed = {
					stdout: JSON.stringify({
						data: {
							repository: {
								pullRequest: { reviewThreads: { pageInfo, nodes: pageNodes("later", 1) } },
							},
						},
					}),
				};
				const { result } = threadsOf(page(pageNodes("first", 100), "next"), malformed);
				expect(result).toEqual({ ok: false, error: "malformed review threads pageInfo" });
			},
		);

		test.each([undefined, "greptile-apps", { login: 7 }])(
			"malformed author classification fails closed (%p)",
			(author) => {
				const malformed = page([
					{
						id: "x",
						isResolved: false,
						isOutdated: false,
						comments: { nodes: [{ author, body: "finding" }] },
					},
				]);
				expect(threadsOf(malformed).result).toEqual({
					ok: false,
					error: "malformed review thread",
				});
			},
		);

		test("a repeated cursor stops the loop", () => {
			const { result, graphqlCalls } = threadsOf(page(pageNodes("p1", 100), "same"));
			expect(result).toEqual({ ok: false, error: "review threads pagination did not advance" });
			expect(graphqlCalls).toHaveLength(2);
			expect(after(graphqlCalls[1]?.argv ?? [])).toBe("after=same");
		});

		test("an endless server is cut off at 20 pages", () => {
			let n = 0;
			const fake = fakeRun((argv) =>
				argv[1] === "repo" ? REPO_REPLY : page(pageNodes("p", 100), `c${++n}`),
			);
			const result = createGithub({ cwd: "/w", run: fake.run }).reviewThreads(7);
			expect(result).toEqual({ ok: false, error: "more than 2000 review threads" });
			expect(fake.calls.filter((c) => c.argv[1] === "api")).toHaveLength(20);
		});

		test("a scan past its deadline stops early with no partial threads", () => {
			// Each page burns 30s off the caller's 100s wait budget via the injected clock: no sleeps, no timers.
			let now = 0;
			const fake = fakeRun((argv) => {
				if (argv[1] === "repo") return REPO_REPLY;
				now += 30_000;
				return page(pageNodes(`p${now}`, 100), `c${now}`);
			});
			const result = createGithub({ cwd: "/w", run: fake.run }).reviewThreads(7, {
				deadlineMs: 100_000,
				now: () => now,
			});
			expect(result).toEqual({ ok: false, error: "review threads scan exceeded its deadline" });
			expect("threads" in result).toBe(false);
			const graphqlCalls = fake.calls.filter((c) => c.argv[1] === "api");
			expect(graphqlCalls.length).toBeGreaterThan(0);
			expect(graphqlCalls.length).toBeLessThan(20);
		});

		test("an already-spent deadline fails closed without paging", () => {
			const fake = fakeRun((argv) =>
				argv[1] === "repo" ? REPO_REPLY : page(pageNodes("p", 100), "c1"),
			);
			const result = createGithub({ cwd: "/w", run: fake.run }).reviewThreads(7, {
				deadlineMs: 100_000,
				now: () => 100_000,
			});
			expect(result).toEqual({ ok: false, error: "review threads scan exceeded its deadline" });
			expect(fake.calls.filter((c) => c.argv[1] === "api")).toHaveLength(0);
		});

		test.each(["repo", "page"])("a late %s response cannot authorize a completed scan", (late) => {
			let now = 0;
			const fake = fakeRun((argv) => {
				const lookup = argv[1] === "repo";
				if (lookup === (late === "repo")) now = 1000;
				return lookup ? REPO_REPLY : page(pageNodes("terminal", 1));
			});
			expect(
				createGithub({ cwd: "/w", run: fake.run }).reviewThreads(7, {
					deadlineMs: 1000,
					now: () => now,
				}),
			).toEqual({ ok: false, error: "review threads scan exceeded its deadline" });
		});

		test("a scan within its deadline still pages to the end", () => {
			const replies = Array.from({ length: 3 }, (_unused, i) =>
				page(pageNodes(`p${i}`, 100), i < 2 ? `c${i}` : undefined),
			);
			let n = 0;
			const fake = fakeRun((argv) =>
				argv[1] === "repo" ? REPO_REPLY : (replies[Math.min(n++, replies.length - 1)] ?? {}),
			);
			const result = createGithub({ cwd: "/w", run: fake.run }).reviewThreads(7, {
				deadlineMs: 100_000,
				now: () => 0,
			});
			expect(result).toEqual({
				ok: true,
				threads: [
					...expectedThreads("p0", 100),
					...expectedThreads("p1", 100),
					...expectedThreads("p2", 100),
				],
			});
			expect(fake.calls.filter((c) => c.argv[1] === "api")).toHaveLength(3);
		});

		test("exactly 20 full pages still succeed", () => {
			const replies = Array.from({ length: 20 }, (_unused, i) =>
				page(pageNodes(`p${i}`, 100), i < 19 ? `c${i}` : undefined),
			);
			const { result, graphqlCalls } = threadsOf(...replies);
			expect(result.ok).toBe(true);
			expect(graphqlCalls).toHaveLength(20);
		});
	});

	test("reviewThreads fails without a resolvable repo", () => {
		const { run, calls } = fakeRun(() => ({ exitCode: 1 }));
		expect(createGithub({ cwd: "/w", run }).reviewThreads(7)).toEqual({
			ok: false,
			error: "could not resolve GitHub repo",
		});
		expect(calls.length).toBe(1);
	});

	describe("deleteLocalBranch", () => {
		const TIP = "beef2";
		const PORCELAIN = [
			"worktree /repo",
			"HEAD 1111111",
			"branch refs/heads/master",
			"",
			"worktree /wt/feat",
			`HEAD ${TIP}`,
			"branch refs/heads/feat",
			"",
		].join("\0");
		const DETACHED = [
			"worktree /repo",
			"HEAD 1111111",
			"branch refs/heads/master",
			"",
			"worktree /wt/feat",
			`HEAD ${TIP}`,
			"detached",
			"",
		].join("\0");
		const reply = (status: string) => {
			let detached = false;
			return fakeRun((argv) => {
				const cmd = argv.join(" ");
				if (cmd === "git rev-parse --verify --quiet refs/heads/feat") {
					return { stdout: `${TIP}\n` };
				}
				if (cmd === "git worktree list --porcelain -z") {
					return { stdout: detached ? DETACHED : PORCELAIN };
				}
				if (cmd === "git -C /wt/feat status --porcelain") return { stdout: status };
				if (cmd === "git -C /wt/feat checkout --detach") detached = true;
				if (cmd === "git -C /wt/feat symbolic-ref -q HEAD") {
					return detached ? { exitCode: 1 } : { stdout: "refs/heads/feat\n" };
				}
				if (cmd === "git -C /wt/feat rev-parse --verify --quiet HEAD") {
					return { stdout: `${TIP}\n` };
				}
				return {};
			});
		};

		test("an absent local branch is ok with nothing to do", () => {
			const { run, calls } = fakeRun((argv) => (argv[2] === "--verify" ? { exitCode: 1 } : {}));
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: true });
			expect(calls.map((c) => c.argv)).toEqual([
				["git", "rev-parse", "--verify", "--quiet", "refs/heads/feat"],
			]);
		});

		test("a tip that differs from the merged head is kept", () => {
			const { run, calls } = fakeRun(() => ({ stdout: "cafe1\n" }));
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: true, kept: "tip differs from merged head" });
			expect(calls).toHaveLength(1);
		});

		test("a clean worktree holding the branch is detached, then the local branch is deleted; no remote call", () => {
			const { run, calls } = reply("");
			expect(
				createGithub({ cwd: "/wt/feat", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: true });
			expect(calls.map((c) => c.argv)).toEqual([
				["git", "rev-parse", "--verify", "--quiet", "refs/heads/feat"],
				["git", "worktree", "list", "--porcelain", "-z"],
				["git", "-C", "/wt/feat", "rev-parse", "--git-dir"],
				["git", "-C", "/wt/feat", "status", "--porcelain"],
				["git", "-C", "/wt/feat", "symbolic-ref", "-q", "HEAD"],
				["git", "-C", "/wt/feat", "checkout", "--detach"],
				["git", "-C", "/wt/feat", "rev-parse", "--verify", "--quiet", "HEAD"],
				["git", "-C", "/wt/feat", "symbolic-ref", "-q", "HEAD"],
				["git", "worktree", "list", "--porcelain", "-z"],
				["git", "-C", "/wt/feat", "rev-parse", "--git-dir"],
				["git", "config", "-z", "--local", "--get-regexp", "^branch\\."],
				["git", "config", "--remove-section", "branch.feat"],
				["git", "update-ref", "-d", "refs/heads/feat", TIP],
			]);
			expect(calls.some((c) => c.argv.includes("push") || c.argv.includes("--delete"))).toBe(false);
		});

		test("a dirty worktree keeps the branch and is never detached", () => {
			const { run, calls } = reply(" M src/a.ts\n");
			expect(
				createGithub({ cwd: "/wt/feat", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: true, kept: "worktree dirty" });
			expect(calls.map((c) => c.argv.join(" "))).not.toContain("git -C /wt/feat checkout --detach");
			expect(calls.some((c) => c.argv[1] === "branch")).toBe(false);
		});

		test("a branch in no worktree is deleted only while it still points at the merged head", () => {
			const { run, calls } = fakeRun((argv) =>
				argv[2] === "--verify"
					? { stdout: `${TIP}\n` }
					: argv.join(" ") === "git worktree list --porcelain -z"
						? { stdout: "worktree /repo\0HEAD 1111111\0branch refs/heads/master\0\0" }
						: {},
			);
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: true });
			expect(calls.at(-2)?.argv).toEqual(["git", "config", "--remove-section", "branch.feat"]);
			expect(calls.at(-1)?.argv).toEqual(["git", "update-ref", "-d", "refs/heads/feat", TIP]);
		});

		test("a failed update-ref with the tip still at the merged head is an error", () => {
			const { run, calls } = fakeRun((argv) =>
				argv[1] === "update-ref"
					? { exitCode: 1, stderr: "error: cannot lock ref 'refs/heads/feat'" }
					: argv[2] === "--verify"
						? { stdout: `${TIP}\n` }
						: {},
			);
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: false, error: "error: cannot lock ref 'refs/heads/feat'" });
			expect(calls.some((c) => c.argv.includes("-D"))).toBe(false);
		});

		test("a branch that moved after the tip check is kept, with no force delete", () => {
			let reads = 0;
			const { run, calls } = fakeRun((argv) => {
				if (argv[2] === "--verify") {
					reads += 1;
					return { stdout: `${reads === 1 ? TIP : "f00d1"}\n` };
				}
				if (argv[1] === "update-ref") {
					return { exitCode: 1, stderr: "error: cannot lock ref: is at f00d1 but expected beef2" };
				}
				return {};
			});
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: true, kept: "tip differs from merged head" });
			expect(calls.map((c) => c.argv)).toContainEqual([
				"git",
				"update-ref",
				"-d",
				"refs/heads/feat",
				TIP,
			]);
			expect(calls.some((c) => c.argv[1] === "branch" || c.argv.includes("-D"))).toBe(false);
		});

		test("a detach that does not land on headSha reports an error and deletes nothing", () => {
			const { run, calls } = fakeRun((argv) => {
				const cmd = argv.join(" ");
				if (cmd === "git rev-parse --verify --quiet refs/heads/feat") {
					return { stdout: `${TIP}\n` };
				}
				if (cmd === "git worktree list --porcelain -z") return { stdout: PORCELAIN };
				if (cmd === "git -C /wt/feat status --porcelain") return { stdout: "" };
				if (cmd === "git -C /wt/feat rev-parse --verify --quiet HEAD") {
					return { stdout: "f00d1\n" };
				}
				if (cmd === "git -C /wt/feat symbolic-ref -q HEAD") return { stdout: "refs/heads/feat\n" };
				return {};
			});
			expect(
				createGithub({ cwd: "/wt/feat", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: false, error: "worktree did not detach at the merged head" });
			expect(calls.some((c) => c.argv[1] === "update-ref")).toBe(false);
			expect(calls.some((c) => c.argv[1] === "branch")).toBe(false);
		});

		test("a failed lookup of the branch is an error, not a missing branch", () => {
			const { run, calls } = fakeRun(() => ({ exitCode: 128, stderr: "fatal: permission denied" }));
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: false, error: "fatal: permission denied" });
			expect(calls).toHaveLength(1);
		});

		test("a symlinked cwd is this session's worktree, so its merged branch is cleaned up", () => {
			const root = mkdtempSync(join(tmpdir(), "ship-link-"));
			try {
				const real = join(realpathSync(root), "wt");
				mkdirSync(real);
				const link = join(root, "link");
				symlinkSync(real, link);
				const listing = [
					"worktree /repo",
					"HEAD 1111111",
					"branch refs/heads/master",
					"",
					`worktree ${real}`,
					`HEAD ${TIP}`,
					"branch refs/heads/feat",
					"",
				].join("\0");
				const detachedListing = [
					"worktree /repo",
					"HEAD 1111111",
					"branch refs/heads/master",
					"",
					`worktree ${real}`,
					`HEAD ${TIP}`,
					"detached",
					"",
				].join("\0");
				let detached = false;
				const { run, calls } = fakeRun((argv) => {
					const cmd = argv.join(" ");
					if (cmd === "git rev-parse --verify --quiet refs/heads/feat") {
						return { stdout: `${TIP}\n` };
					}
					if (cmd === "git worktree list --porcelain -z") {
						return { stdout: detached ? detachedListing : listing };
					}
					if (cmd === `git -C ${real} status --porcelain`) return { stdout: "" };
					if (cmd === `git -C ${real} symbolic-ref -q HEAD`) {
						return detached ? { exitCode: 1 } : { stdout: "refs/heads/feat\n" };
					}
					if (cmd === `git -C ${real} checkout --detach`) detached = true;
					if (cmd === `git -C ${real} rev-parse --verify --quiet HEAD`) {
						return { stdout: `${TIP}\n` };
					}
					return {};
				});
				expect(
					createGithub({ cwd: link, run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
				).toEqual({ ok: true });
				expect(calls.at(-1)?.argv).toEqual(["git", "update-ref", "-d", "refs/heads/feat", TIP]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test("a failing HEAD read is reported as that error, not as the branch being left", () => {
			const { run, calls } = fakeRun((argv) => {
				const cmd = argv.join(" ");
				if (cmd === "git rev-parse --verify --quiet refs/heads/feat") return { stdout: `${TIP}\n` };
				if (cmd === "git worktree list --porcelain -z") return { stdout: PORCELAIN };
				if (cmd === "git -C /wt/feat status --porcelain") return { stdout: "" };
				if (cmd === "git -C /wt/feat symbolic-ref -q HEAD") {
					return { exitCode: 128, stderr: "fatal: unable to read HEAD" };
				}
				return {};
			});
			expect(
				createGithub({ cwd: "/wt/feat", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: false, error: "fatal: unable to read HEAD" });
			expect(calls.some((c) => c.argv.includes("checkout"))).toBe(false);
			expect(calls.some((c) => c.argv[1] === "update-ref")).toBe(false);
		});

		test("a rebase in progress keeps the branch, with no checkout and no delete", () => {
			const gitDir = mkdtempSync(join(tmpdir(), "ship-gitdir-"));
			try {
				mkdirSync(join(gitDir, "rebase-merge"));
				const { run, calls } = fakeRun((argv) => {
					const cmd = argv.join(" ");
					if (cmd === "git rev-parse --verify --quiet refs/heads/feat")
						return { stdout: `${TIP}\n` };
					if (cmd === "git worktree list --porcelain -z") return { stdout: PORCELAIN };
					if (cmd === "git -C /wt/feat rev-parse --git-dir") return { stdout: `${gitDir}\n` };
					return {};
				});
				expect(
					createGithub({ cwd: "/wt/feat", run }).deleteLocalBranch({
						branch: "feat",
						headSha: TIP,
					}),
				).toEqual({
					ok: true,
					kept: "git operation in progress (rebase, merge, cherry-pick, revert or bisect), left alone",
				});
				expect(calls.some((c) => c.argv.includes("checkout") || c.argv[1] === "update-ref")).toBe(
					false,
				);
			} finally {
				rmSync(gitDir, { recursive: true, force: true });
			}
		});

		test("a MERGE_HEAD marker keeps the branch", () => {
			const gitDir = mkdtempSync(join(tmpdir(), "ship-gitdir-"));
			try {
				writeFileSync(join(gitDir, "MERGE_HEAD"), `${TIP}\n`);
				const { run, calls } = fakeRun((argv) => {
					const cmd = argv.join(" ");
					if (cmd === "git rev-parse --verify --quiet refs/heads/feat")
						return { stdout: `${TIP}\n` };
					if (cmd === "git worktree list --porcelain -z") return { stdout: PORCELAIN };
					if (cmd === "git -C /wt/feat rev-parse --git-dir") return { stdout: `${gitDir}\n` };
					return {};
				});
				expect(
					createGithub({ cwd: "/wt/feat", run }).deleteLocalBranch({
						branch: "feat",
						headSha: TIP,
					}),
				).toEqual({
					ok: true,
					kept: "git operation in progress (rebase, merge, cherry-pick, revert or bisect), left alone",
				});
				expect(calls.some((c) => c.argv.includes("checkout") || c.argv[1] === "update-ref")).toBe(
					false,
				);
			} finally {
				rmSync(gitDir, { recursive: true, force: true });
			}
		});

		test("another session's worktree is left alone: kept with its reason and no checkout runs", () => {
			const { run, calls } = reply("");
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: true, kept: "shared worktree, left alone" });
			expect(calls.some((c) => c.argv.includes("checkout"))).toBe(false);
			expect(calls.some((c) => c.argv[1] === "update-ref")).toBe(false);
		});

		test("two worktrees on the branch are both left alone", () => {
			const two = [
				"worktree /wt/feat",
				`HEAD ${TIP}`,
				"branch refs/heads/feat",
				"",
				"worktree /wt/feat-2",
				`HEAD ${TIP}`,
				"branch refs/heads/feat",
				"",
			].join("\0");
			const { run, calls } = fakeRun((argv) => {
				const cmd = argv.join(" ");
				if (cmd === "git rev-parse --verify --quiet refs/heads/feat") return { stdout: `${TIP}\n` };
				if (cmd === "git worktree list --porcelain -z") return { stdout: two };
				return {};
			});
			expect(
				createGithub({ cwd: "/wt/feat", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: true, kept: "shared worktree, left alone" });
			expect(calls.some((c) => c.argv.includes("checkout"))).toBe(false);
		});

		test("a holder switched to another branch after the scan is kept, with no detach", () => {
			const { run, calls } = fakeRun((argv) => {
				const cmd = argv.join(" ");
				if (cmd === "git rev-parse --verify --quiet refs/heads/feat") return { stdout: `${TIP}\n` };
				if (cmd === "git worktree list --porcelain -z") return { stdout: PORCELAIN };
				if (cmd === "git -C /wt/feat status --porcelain") return { stdout: "" };
				if (cmd === "git -C /wt/feat symbolic-ref -q HEAD") return { stdout: "refs/heads/other\n" };
				return {};
			});
			expect(
				createGithub({ cwd: "/wt/feat", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: true, kept: "worktree no longer on the branch" });
			expect(calls.some((c) => c.argv.includes("checkout"))).toBe(false);
			expect(calls.some((c) => c.argv[1] === "update-ref")).toBe(false);
		});

		test("a worktree path with a backslash and an accent is used literally", () => {
			const path = "/wt/caf\u00e9\\feat";
			const listing = [
				"worktree /repo",
				"HEAD 1111111",
				"branch refs/heads/master",
				"",
				`worktree ${path}`,
				`HEAD ${TIP}`,
				"branch refs/heads/feat",
				"",
			].join("\0");
			const detachedListing = [
				"worktree /repo",
				"HEAD 1111111",
				"branch refs/heads/master",
				"",
				`worktree ${path}`,
				`HEAD ${TIP}`,
				"detached",
				"",
			].join("\0");
			let detached = false;
			const { run, calls } = fakeRun((argv) => {
				const cmd = argv.join(" ");
				if (cmd === "git rev-parse --verify --quiet refs/heads/feat") return { stdout: `${TIP}\n` };
				if (cmd === "git worktree list --porcelain -z") {
					return { stdout: detached ? detachedListing : listing };
				}
				if (cmd === `git -C ${path} checkout --detach`) detached = true;
				if (cmd === `git -C ${path} symbolic-ref -q HEAD`) {
					return detached ? { exitCode: 1 } : { stdout: "refs/heads/feat\n" };
				}
				if (cmd === `git -C ${path} rev-parse --verify --quiet HEAD`) {
					return { stdout: `${TIP}\n` };
				}
				return {};
			});
			expect(
				createGithub({ cwd: path, run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: true });
			expect(calls.map((c) => c.argv)).toContainEqual(["git", "-C", path, "checkout", "--detach"]);
			expect(calls.at(-2)?.argv).toEqual(["git", "config", "--remove-section", "branch.feat"]);
			expect(calls.at(-1)?.argv).toEqual(["git", "update-ref", "-d", "refs/heads/feat", TIP]);
		});

		test("a branch another session checks out after the scan is kept, with no delete", () => {
			const scanned = "worktree /repo\0HEAD 1111111\0branch refs/heads/master\0\0";
			const later = `${scanned}worktree /other\0HEAD ${TIP}\0branch refs/heads/feat\0\0`;
			let listed = 0;
			const { run, calls } = fakeRun((argv) => {
				const cmd = argv.join(" ");
				if (cmd === "git rev-parse --verify --quiet refs/heads/feat") return { stdout: `${TIP}\n` };
				if (cmd === "git worktree list --porcelain -z") {
					listed += 1;
					return { stdout: listed === 1 ? scanned : later };
				}
				return {};
			});
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: true, kept: "checked out in a worktree" });
			expect(calls.some((c) => c.argv[1] === "update-ref" || c.argv[1] === "config")).toBe(false);
			expect(calls.some((c) => c.argv.includes("-D"))).toBe(false);
		});

		test("a successful delete removes the settings before the ref delete", () => {
			const { run, calls } = fakeRun((argv) => {
				if (argv[2] === "--verify") return { stdout: `${TIP}\n` };
				if (argv[2] === "-z") {
					return { stdout: "branch.feat.remote\norigin\0branch.feat.merge\nrefs/heads/feat\0" };
				}
				return {};
			});
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: true });
			const order = calls.map((c) => c.argv.join(" "));
			const read = order.indexOf("git config -z --local --get-regexp ^branch\\.");
			const remove = order.indexOf("git config --remove-section branch.feat");
			const drop = order.indexOf(`git update-ref -d refs/heads/feat ${TIP}`);
			expect(read).toBeGreaterThanOrEqual(0);
			expect(remove).toBeGreaterThan(read);
			expect(drop).toBeGreaterThan(remove);
			expect(order.some((c) => c.startsWith("git config --add"))).toBe(false);
		});

		test("a branch with no settings section is still deleted", () => {
			const { run } = fakeRun((argv) => {
				if (argv[2] === "--verify") return { stdout: `${TIP}\n` };
				if (argv[2] === "--remove-section") {
					return { exitCode: 128, stderr: "fatal: no such section: branch.feat" };
				}
				return {};
			});
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: true });
		});

		test("a failed settings removal is reported, not swallowed", () => {
			const { run } = fakeRun((argv) => {
				if (argv[2] === "--verify") return { stdout: `${TIP}\n` };
				if (argv[2] === "--remove-section") {
					return { exitCode: 255, stderr: "error: could not lock config file .git/config" };
				}
				return {};
			});
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: false, error: "error: could not lock config file .git/config" });
		});

		test("a refused delete restores every saved setting with its value", () => {
			const { run, calls } = fakeRun((argv) => {
				if (argv[2] === "--verify") return { stdout: `${TIP}\n` };
				if (argv[2] === "-z") {
					return {
						stdout:
							"branch.feat.remote\norigin\0branch.feat.merge\nrefs/heads/feat\0branch.other.remote\nupstream\0",
					};
				}
				if (argv[1] === "update-ref") {
					return { exitCode: 1, stderr: "error: cannot lock ref 'refs/heads/feat'" };
				}
				return {};
			});
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: false, error: "error: cannot lock ref 'refs/heads/feat'" });
			expect(calls.map((c) => c.argv)).toContainEqual([
				"git",
				"config",
				"--add",
				"branch.feat.remote",
				"origin",
			]);
			expect(calls.map((c) => c.argv)).toContainEqual([
				"git",
				"config",
				"--add",
				"branch.feat.merge",
				"refs/heads/feat",
			]);
			expect(calls.some((c) => c.argv.includes("branch.other.remote"))).toBe(false);
		});

		test("a failed restore of a saved setting is reported", () => {
			const { run } = fakeRun((argv) => {
				if (argv[2] === "--verify") return { stdout: `${TIP}\n` };
				if (argv[2] === "-z") return { stdout: "branch.feat.remote\norigin\0" };
				if (argv[1] === "update-ref") return { exitCode: 1, stderr: "error: cannot lock ref" };
				if (argv[2] === "--add") {
					return { exitCode: 255, stderr: "error: could not lock config file" };
				}
				return {};
			});
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({
				ok: false,
				error:
					"could not restore branch settings: branch.feat.remote: error: could not lock config file",
			});
		});

		test("only the local branch section is saved: other subsections are never restored", () => {
			const { run, calls } = fakeRun((argv) => {
				if (argv[2] === "--verify") return { stdout: `${TIP}\n` };
				if (argv[2] === "-z") {
					return {
						stdout:
							"branch.feat.remote\norigin\0branch.feat.other.remote\nupstream\0branch.feat.other.merge\nrefs/heads/x\0",
					};
				}
				if (argv[1] === "update-ref") return { exitCode: 1, stderr: "error: cannot lock ref" };
				return {};
			});
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: false, error: "error: cannot lock ref" });
			expect(calls.filter((c) => c.argv[2] === "--add").map((c) => c.argv.slice(3))).toEqual([
				["branch.feat.remote", "origin"],
			]);
		});

		test("an inherited value is never saved or written back", () => {
			const { run, calls } = fakeRun((argv) => {
				if (argv[2] === "--verify") return { stdout: `${TIP}\n` };
				if (argv[2] === "-z") {
					// Without --local git would also list the inherited global value; only a local read may be used.
					return { stdout: argv.includes("--local") ? "" : "branch.feat.remote\nglobal-origin\0" };
				}
				if (argv[1] === "update-ref") return { exitCode: 1, stderr: "error: cannot lock ref" };
				return {};
			});
			expect(
				createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP }),
			).toEqual({ ok: false, error: "error: cannot lock ref" });
			expect(calls.find((c) => c.argv[2] === "-z")?.argv).toContain("--local");
			expect(calls.some((c) => c.argv[2] === "--add")).toBe(false);
		});

		test("a restore after a refused delete writes each saved key once", () => {
			const { run, calls } = fakeRun((argv) => {
				if (argv[2] === "--verify") return { stdout: `${TIP}\n` };
				if (argv[2] === "-z") {
					return { stdout: "branch.feat.remote\norigin\0branch.feat.merge\nrefs/heads/feat\0" };
				}
				if (argv[1] === "update-ref") return { exitCode: 1, stderr: "error: cannot lock ref" };
				return {};
			});
			createGithub({ cwd: "/w", run }).deleteLocalBranch({ branch: "feat", headSha: TIP });
			const adds = calls
				.map((c) => c.argv.join(" "))
				.filter((c) => c.startsWith("git config --add "));
			expect(adds).toEqual([
				"git config --add branch.feat.remote origin",
				"git config --add branch.feat.merge refs/heads/feat",
			]);
		});
	});
});

describe("buildPr", () => {
	/** A buildPr record. Overrides are typed as Partial<SessionRecord>, so a misspelled or mistyped top-level field fails typecheck. */
	const makeRecord = (overrides: Partial<SessionRecord> = {}): SessionRecord =>
		({
			sessionId: "s",
			at: 1,
			result: {
				xml: "",
				original: "Fix the widget\nmore detail in /root/secret/file.ts",
				root: "",
				source: "llm",
			},
			...overrides,
		}) as SessionRecord;
	const base = makeRecord();

	test("title from first line of original, sections without assessment", () => {
		const { title, body } = buildPr(base);
		expect(title).toBe("Fix the widget");
		expect(body).toContain("## Summary");
		expect(body).not.toContain("/root/");
		expect(body).not.toContain("## Assessment");
		expect(body).not.toContain("## Linked issues");
		expect(body).not.toContain("ultrathink graph");
	});

	test("goal truncated to 72 chars; linked issues, assessment and footer", () => {
		const record = makeRecord({
			graph: { goal: "x".repeat(100), nodes: [] },
			plan: { graphId: "g-1" } as TrackPlan,
			tracking: {
				graphId: "g-1",
				status: "complete",
				linear: {
					nodes: {
						n1: {
							id: "1",
							identifier: "ENG-12",
							url: "https://linear.app/i/ENG-12",
							title: "Do\u0007 it",
						},
					},
					steps: {},
				},
				notion: { taskUrl: "https://notion.so/t", nodes: {}, steps: {} },
				errors: [],
				updatedAt: 1,
			},
		});
		const { title, body } = buildPr(record, {
			done: true,
			confidence: 0.9,
			summary: "All phases verified",
			gaps: ["docs"],
			signals: { git: { onBase: false, ahead: 1, dirty: [], untracked: 0, pushed: true } },
			source: "llm",
			at: 1,
		});
		expect(title).toHaveLength(72);
		expect(title.endsWith("…")).toBe(true);
		expect(body).toContain("## Summary\n\nAll phases verified");
		expect(body).toContain("Fixes ENG-12 — Do it\nhttps://linear.app/i/ENG-12");
		expect(body).toContain("https://notion.so/t");
		expect(body).toContain("- Done: yes");
		expect(body).toContain("  - docs");
		expect(body).toContain("ultrathink graph g-1");
	});

	const assessment: Assessment = {
		done: true,
		confidence: 0.6,
		summary: "ok",
		gaps: [],
		signals: { git: { onBase: false, ahead: 1, dirty: [], untracked: 0, pushed: true } },
		source: "llm",
		at: 1,
	};

	test("advisory assessment renders the judge verdict, error and notes, scrubbed", () => {
		const { body } = buildPr(base, {
			...assessment,
			mode: "advisory",
			judge: {
				done: false,
				confidence: 0.6,
				summary: "",
				gaps: ["docs in /root/x.md", "tests"],
				error: "timeout\u0007",
			},
		});
		expect(body).toContain("- Judge (advisory): done no, confidence 0.6, error: timeout\n");
		expect(body).toContain("- Judge notes:\n  - docs in <local path>\n  - tests");
		expect(body).not.toContain("/root/");
	});

	test("gate assessment renders no judge line", () => {
		const { body } = buildPr(base, {
			...assessment,
			mode: "gate",
			judge: { done: false, confidence: 0.6, summary: "", gaps: ["docs"] },
		});
		expect(body).toContain("- Done: yes");
		expect(body).not.toContain("Judge");
	});
});

describe("mergeGate", () => {
	const status: PrStatus = {
		state: "OPEN",
		headSha: "h",
		mergeable: "MERGEABLE",
		checks: "passing",
		url: "u",
	};
	const review: ReviewResult = {
		source: "pr",
		status: "completed",
		score: 5,
		comments: [],
		headSha: "h",
		at: 1,
	};
	const config = DEFAULT_SHIP_CONFIG;

	test.each([
		["no review", undefined, {}, "no review"],
		["not completed", { status: "timeout" }, {}, "review timeout"],
		["stale", { headSha: "old" }, {}, "older commit"],
		["null score", { score: null }, {}, "no score"],
		["low score", { score: 4 }, {}, "below"],
		["comments", { comments: [{ body: "fix" }] }, {}, "open review comment"],
		["closed", {}, { state: "CLOSED" }, "PR is closed"],
		["conflicts", {}, { mergeable: "CONFLICTING" }, "merge conflicts"],
		["unknown", {}, { mergeable: "UNKNOWN" }, "not computed mergeability"],
		["failing", {}, { checks: "failing" }, "failing"],
		["pending", {}, { checks: "pending" }, "pending"],
	] as [string, Partial<ReviewResult> | undefined, Partial<PrStatus>, string][])(
		"%s blocks merge",
		(_name, reviewPatch, statusPatch, reason) => {
			const latest = reviewPatch === undefined ? undefined : { ...review, ...reviewPatch };
			const gate = mergeGate({ env: {}, config, status: { ...status, ...statusPatch }, latest });
			expect(gate.ok).toBe(false);
			expect(gate.reason).toContain(reason);
		},
	);

	test("comments allowed when requireNoComments is off; ok case", () => {
		const latest = { ...review, comments: [{ body: "nit" }] };
		expect(
			mergeGate({ env: {}, config: { ...config, requireNoComments: false }, status, latest }),
		).toEqual({
			ok: true,
			reason: "ready to merge",
		});
		expect(mergeGate({ env: {}, config, status, latest: review })).toEqual({
			ok: true,
			reason: "ready to merge",
		});
	});
});
