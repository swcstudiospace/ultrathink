// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Test worker for muse-ci-resume.test.ts: `bun muse-ci-resume.worker.ts <world> [step]` runs the CI review driver on
 * a fresh clone of the pull request, as a runner does, and kills itself with SIGKILL when it reaches `step`, such as
 * `push 1 after`. Git is real. The world outlives the process: the remote repository, the verdict comment and a log
 * of what was done. The reviewer finds every line that says `bad`; the fixer repairs the first one.
 */
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Github } from "./github.ts";
import { runMuseCiReview } from "./muse-ci.ts";
import { defaultRun } from "./run.ts";
import { DEFAULT_SHIP_CONFIG, type ReviewResult, type Run } from "./types.ts";

const BRANCH = "feat/x";
const FILE = "src/f.ts";

export interface World {
	remote: string;
	comment: string;
	log: string;
}

export function worldAt(dir: string): World {
	return {
		remote: join(dir, "remote.git"),
		comment: join(dir, "comment.md"),
		log: join(dir, "log.txt"),
	};
}

export function git(cwd: string, ...args: string[]): string {
	const ran = defaultRun(["git", "-c", "user.name=t", "-c", "user.email=t@test.invalid", ...args], {
		cwd,
	});
	if (ran.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`);
	return ran.stdout.trim();
}

/** A pull request whose file has `bad` lines to fix, far enough apart that each is its own finding. */
export function createWorld(dir: string, bad: number): World {
	const world = worldAt(dir);
	const seed = join(dir, "seed");
	mkdirSync(join(seed, "src"), { recursive: true });
	const lines = Array.from({ length: bad * 40 }, (_, i) =>
		i % 40 === 10 ? `bad line ${i}` : `line ${i}`,
	);
	writeFileSync(join(seed, FILE), `${lines.join("\n")}\n`);
	git(dir, "init", "--quiet", "--bare", world.remote);
	git(seed, "init", "--quiet", "--initial-branch", BRANCH);
	git(seed, "add", "-A");
	git(seed, "commit", "--quiet", "-m", "the pull request");
	git(seed, "push", "--quiet", world.remote, BRANCH);
	return world;
}

export const headOf = (world: World): string => git(world.remote, "rev-parse", BRANCH);

export function logged(world: World): string[] {
	return existsSync(world.log) ? readFileSync(world.log, "utf8").split("\n").slice(0, -1) : [];
}

async function runDriver(dir: string, killAt: string | undefined): Promise<void> {
	const world = worldAt(dir);
	const cwd = join(mkdtempSync(join(dir, "runner-")), "checkout");
	git(dir, "clone", "--quiet", "--branch", BRANCH, world.remote, cwd);
	git(cwd, "remote", "set-url", "origin", "https://github.com/acme/app.git");

	const counts = new Map<string, number>();
	/** Does one outside effect, dying just before or just after it when the test asked for that. */
	const step = <T>(kind: string, detail: string, effect: () => T): T => {
		const name = `${kind} ${(counts.get(kind) ?? 0) + 1}`;
		counts.set(kind, (counts.get(kind) ?? 0) + 1);
		if (killAt === `${name} before`) process.kill(process.pid, "SIGKILL");
		const value = effect();
		appendFileSync(world.log, `${kind} ${detail}\n`);
		if (killAt === `${name} after`) process.kill(process.pid, "SIGKILL");
		return value;
	};
	const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });

	const run: Run = (argv, options) => {
		if (argv[0] === "env") {
			return step("fix", git(cwd, "rev-parse", "HEAD"), () => {
				const path = join(cwd, FILE);
				writeFileSync(path, readFileSync(path, "utf8").replace("bad", "good"));
				// An edit in the same second as the commit makes git rewrite its index on the next status,
				// which the driver takes for tampering. A real fixer is never that fast.
				const earlier = new Date(Date.now() - 60_000);
				utimesSync(path, earlier, earlier);
				return ok();
			});
		}
		if (argv[0] === "gh") {
			if (argv.includes("isCrossRepository")) return ok("false\n");
			if (argv.some((arg) => arg.endsWith("/issues/7/comments")) && argv.includes("--jq")) {
				if (argv.includes("POST")) {
					return step("comment", "", () => {
						writeFileSync(world.comment, JSON.parse(options?.stdin ?? "").body);
						return ok("1\n");
					});
				}
				if (!existsSync(world.comment)) return ok();
				return ok(argv.at(-1)?.endsWith(".id") ? "1\n" : readFileSync(world.comment, "utf8"));
			}
			if (argv.includes("PATCH")) {
				return step("comment", "", () => {
					writeFileSync(world.comment, JSON.parse(options?.stdin ?? "").body);
					return ok();
				});
			}
			return ok();
		}
		if (argv[0] === "git" && argv.includes("push")) {
			const local = argv.map((arg) => (arg === "origin" ? world.remote : arg));
			return step("push", argv.at(-1)?.split(":")[0] ?? "", () => defaultRun(local, options));
		}
		return defaultRun(argv, options);
	};

	const review = async (headSha: string): Promise<ReviewResult> =>
		step("review", headSha, () => {
			const comments = git(cwd, "show", `${headSha}:${FILE}`)
				.split("\n")
				.flatMap((text, index) =>
					text.startsWith("bad")
						? [{ body: `${text} is wrong`, path: FILE, line: index + 1, severity: "major" }]
						: [],
				);
			return {
				source: "cli",
				status: "completed",
				score: comments.length === 0 ? 5 : 3,
				comments,
				headSha,
				at: 1_000,
			};
		});

	const maxRounds = process.env.MAX_ROUNDS;
	const outcome = await runMuseCiReview({
		run,
		cwd,
		repo: "acme/app",
		prNumber: 7,
		headRef: BRANCH,
		config: DEFAULT_SHIP_CONFIG,
		...(maxRounds ? { maxRounds: Number(maxRounds) } : {}),
		env: {},
		review,
		github: {
			prStatus: () => ({
				state: "OPEN",
				headSha: headOf(world),
				mergeable: "MERGEABLE",
				checks: "passing",
				url: "u",
			}),
		} as unknown as Github,
		securityStages: () => ({
			stageRuns: ["sca", "opengrep", "ai-security"].map((stage) => ({ stage, status: "ran" })),
			raws: [],
			waivers: [],
		}),
		hostSecretValues: () => [],
		readDispositionComments: () => [],
		readKbPack: () => undefined,
		postCheck: () => ({ ok: true }),
		postLineComments: () => ({ posted: 0, failed: 0 }),
		postComment: () => step("return", headOf(world), () => ({ ok: true })),
		armAutoMerge: () => step("arm", headOf(world), () => ({ ok: true, merged: false })),
		inFlightReviewRuns: () => [],
		prHeadOid: () => headOf(world),
		sleepMs: () => Promise.resolve(),
		failedChecks: () => [],
	});
	const { status } = outcome;
	const reason = "reason" in outcome ? outcome.reason : undefined;
	const rounds = outcome.rounds.map(({ score, driverScore, comments }) => ({
		score,
		driverScore: driverScore?.score,
		comments: comments.map(({ findingId, path, line, body }) => [findingId, path, line, body]),
	}));
	writeFileSync(join(dir, "outcome.json"), JSON.stringify({ status, reason, rounds }));
}

if (import.meta.main) {
	const [dir, killAt] = process.argv.slice(2);
	if (!dir) {
		process.stderr.write("usage: muse-ci-resume.worker.ts <world> [step]\n");
		process.exit(2);
	}
	await runDriver(dir, killAt);
}
