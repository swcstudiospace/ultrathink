// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, spyOn, test } from "bun:test";
import { MUSE_OAUTH_TOKEN_ENV } from "../muse/complete.ts";
import type { MuseCompleter } from "../muse/complete.ts";
import { OMP_OPENROUTER_DEFAULT_MODEL } from "../review/omp-openrouter.ts";
import { QWEN_REVIEW_MODEL } from "../review/qwen.ts";
import { MUSE_REVIEW_EFFORT, MUSE_REVIEW_MODEL, type reviewWithMuse } from "./muse-review.ts";
import {
	anyHierarchyLegCredentialed,
	completeWithHierarchy,
	createHierarchySession,
	extractJsonObjectReply,
	hierarchyEnabled,
	resolveHierarchyOpenRouterModel,
	reviewWithHierarchy,
	usesHierarchyReviewer,
	type HierarchyCompletionInput,
	type HierarchyReviewInput,
} from "./review-hierarchy.ts";
import type { ReviewResult, Run } from "./types.ts";

const DIFF = "diff --git a/src/x.ts b/src/x.ts\n+const x = 1;\n";
const NO_HOME = "/nonexistent-hierarchy-home";

const envAll: Record<string, string | undefined> = {
	HOME: NO_HOME,
	[MUSE_OAUTH_TOKEN_ENV]: "muse-token-test",
	QWEN_API_KEY: "qwen-key-test",
	ULTRATHINK_OPENROUTER_KEY: "sk-or-test-key",
};

/** Fake gh/git run for the completer legs' diff acquisition; records every call. */
function diffRun() {
	const calls: string[][] = [];
	const run: Run = (argv) => {
		calls.push(argv);
		if (argv[0] === "gh") return { exitCode: 0, stdout: '{"baseRefName":"master"}', stderr: "" };
		if (argv[0] === "git" && argv[1] === "fetch") return { exitCode: 0, stdout: "", stderr: "" };
		if (argv[0] === "git" && argv[1] === "diff") return { exitCode: 0, stdout: DIFF, stderr: "" };
		throw new Error(`unexpected argv ${argv.join(" ")}`);
	};
	return { run, calls };
}

const completed = (over: Partial<ReviewResult> = {}): ReviewResult => ({
	source: "cli",
	status: "completed",
	score: 5,
	comments: [],
	headSha: "abc123",
	at: 42,
	...over,
});

const failedMuse = (error = "muse boom"): typeof reviewWithMuse =>
	(async () => ({
		source: "cli",
		status: "failed" as const,
		score: null,
		comments: [],
		headSha: "abc123",
		error,
		at: 42,
	})) as typeof reviewWithMuse;

function baseInput(over: Partial<HierarchyReviewInput> = {}): HierarchyReviewInput {
	return {
		cwd: "/repo",
		repo: "acme/app",
		prNumber: 7,
		headSha: "abc123",
		timeoutMs: 1000,
		env: envAll,
		now: () => 42,
		...over,
	};
}

/** A completer fake recording its (system, user) calls. */
function fakeCompleter(reply: string | Error) {
	const calls: { system: string; user: string }[] = [];
	const complete: MuseCompleter = async (system, user) => {
		calls.push({ system, user });
		if (reply instanceof Error) throw reply;
		return reply;
	};
	return { complete, calls };
}

describe("reviewWithHierarchy", () => {
	test("muse leg runs pinned: muse-ember-1.1 at max effort, stamped on the result", async () => {
		const seen: string[][] = [];
		const run: Run = (argv) => {
			seen.push(argv);
			if (argv[0] === "muse") {
				const text = JSON.stringify({
					payload_type: "run.terminal.completed",
					payload: {
						terminal: "completed",
						reason: "completed",
						text: '{"score": 5, "comments": []}',
					},
				});
				return { exitCode: 0, stdout: `${text}\n`, stderr: "" };
			}
			if (argv[0] === "gh") return { exitCode: 0, stdout: '{"baseRefName":"master"}', stderr: "" };
			if (argv[0] === "git" && argv[1] === "fetch") return { exitCode: 0, stdout: "", stderr: "" };
			if (argv[0] === "git" && argv[1] === "diff") return { exitCode: 0, stdout: DIFF, stderr: "" };
			throw new Error(`unexpected argv ${argv.join(" ")}`);
		};
		const openrouter = fakeCompleter("{}");
		const result = await reviewWithHierarchy(
			baseInput({ run, providers: { openrouter: openrouter.complete } }),
		);
		expect(result.status).toBe("completed");
		expect(result.score).toBe(5);
		expect(result.model).toBe(MUSE_REVIEW_MODEL);
		expect(result.model).toBe("muse-ember-1.1");
		expect(result.signalSource).toBe("muse-ember");
		const museArgv = seen.find((argv) => argv[0] === "muse") ?? [];
		expect(museArgv[museArgv.indexOf("--model") + 1]).toBe("muse-ember-1.1");
		expect(museArgv[museArgv.indexOf("--reasoning-effort") + 1]).toBe(MUSE_REVIEW_EFFORT);
		expect(museArgv[museArgv.indexOf("--reasoning-effort") + 1]).toBe("max");
		expect(openrouter.calls).toHaveLength(0);
	});

	test("ULTRATHINK_QWEN_REVIEW_MODEL selects the qwen leg's model and stamps it on the result", async () => {
		const { run } = diffRun();
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: { ...envAll, ULTRATHINK_QWEN_REVIEW_MODEL: "qwen3.8-flash" },
				museReview: failedMuse(),
				providers: { qwen: qwen.complete },
			}),
		);
		expect(result.status).toBe("completed");
		expect(result.model).toBe("qwen3.8-flash");
		expect(result.signalSource).toBe("qwen-code");
	});

	test("muse failure falls through to qwen, which wins with its stamp", async () => {
		const { run } = diffRun();
		const qwen = fakeCompleter('{"score": 4, "comments": [{"body": "bug in x"}]}');
		const openrouter = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				museReview: failedMuse(),
				providers: { qwen: qwen.complete, openrouter: openrouter.complete },
			}),
		);
		expect(result.status).toBe("completed");
		expect(result.score).toBe(4);
		expect(result.model).toBe(QWEN_REVIEW_MODEL);
		expect(result.model).toBe("qwen4-max");
		expect(result.signalSource).toBe("qwen-code");
		expect(result.comments[0]?.body).toBe("bug in x");
		// The qwen leg replicates muse's diff acquisition and fences it with a fresh nonce.
		expect(qwen.calls).toHaveLength(1);
		expect(qwen.calls[0]?.system).toContain("You review a GitHub pull request diff");
		expect(qwen.calls[0]?.user).toContain("<<<UNTRUSTED_PR_DIFF_BEGIN ");
		expect(qwen.calls[0]?.user).toContain(DIFF.trim());
		expect(openrouter.calls).toHaveLength(0);
	});

	test("muse and qwen failures fall through to openrouter with the configured model", async () => {
		const { run } = diffRun();
		const qwen = fakeCompleter(new Error("qwen boom"));
		const openrouter = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				museReview: failedMuse(),
				openrouterModel: "acme/review-model",
				providers: { qwen: qwen.complete, openrouter: openrouter.complete },
			}),
		);
		expect(result.status).toBe("completed");
		expect(result.model).toBe("acme/review-model");
		expect(result.signalSource).toBe("omp-openrouter");
		expect(qwen.calls).toHaveLength(1);
		expect(openrouter.calls).toHaveLength(1);
	});
	test("a fence-wrapped JSON reply from the omp leg completes with the parsed score", async () => {
		const { run } = diffRun();
		const fence = String.fromCharCode(96).repeat(3);
		const openrouter = fakeCompleter(
			`${fence}json\n{"score": 4, "comments": [{"body": "bug in x"}]}\n${fence}`,
		);
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				museReview: failedMuse(),
				providers: {
					qwen: fakeCompleter(new Error("qwen boom")).complete,
					openrouter: openrouter.complete,
				},
			}),
		);
		expect(result.status).toBe("completed");
		expect(result.score).toBe(4);
		expect(result.comments[0]?.body).toBe("bug in x");
		expect(result.signalSource).toBe("omp-openrouter");
		expect(openrouter.calls).toHaveLength(1);
		expect(openrouter.calls[0]?.system).toContain(
			"Reply with ONLY a single JSON object and nothing else",
		);
	});

	test("a prose preamble before the JSON object still completes on the completer leg", async () => {
		const { run } = diffRun();
		const reply = `Reviewing the diff for correctness... findings.${JSON.stringify({ score: 3, comments: [{ body: "bug in x" }] })}`;
		const openrouter = fakeCompleter(reply);
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				museReview: failedMuse(),
				providers: {
					qwen: fakeCompleter(new Error("qwen boom")).complete,
					openrouter: openrouter.complete,
				},
			}),
		);
		expect(result.status).toBe("completed");
		expect(result.score).toBe(3);
		expect(result.comments[0]?.body).toBe("bug in x");
		expect(result.signalSource).toBe("omp-openrouter");
		expect(openrouter.calls).toHaveLength(1);
	});

	test("braces inside JSON string values do not truncate extraction", async () => {
		const { run } = diffRun();
		const body = 'opens { and closes } with "quoted } text"';
		const reply = `Findings follow: ${JSON.stringify({ score: 4, comments: [{ body }] })}`;
		const openrouter = fakeCompleter(reply);
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				museReview: failedMuse(),
				providers: {
					qwen: fakeCompleter(new Error("qwen boom")).complete,
					openrouter: openrouter.complete,
				},
			}),
		);
		expect(result.status).toBe("completed");
		expect(result.score).toBe(4);
		expect(result.comments[0]?.body).toBe(body);
	});

	test("an emoji inside a JSON string value does not drift extraction", async () => {
		const { run } = diffRun();
		const body = "emoji \u{1F600} before the closing brace";
		const reply = `Findings follow: ${JSON.stringify({ score: 4, comments: [{ body }] })}`;
		const openrouter = fakeCompleter(reply);
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				museReview: failedMuse(),
				providers: {
					qwen: fakeCompleter(new Error("qwen boom")).complete,
					openrouter: openrouter.complete,
				},
			}),
		);
		expect(result.status).toBe("completed");
		expect(result.score).toBe(4);
		expect(result.comments[0]?.body).toBe(body);
	});

	test("pure prose without braces still fails the completer legs", async () => {
		const { run } = diffRun();
		const qwen = fakeCompleter("no findings here, all good in prose");
		const openrouter = fakeCompleter("still only prose, no score at all");
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				museReview: failedMuse(),
				providers: { qwen: qwen.complete, openrouter: openrouter.complete },
			}),
		);
		expect(result.status).toBe("failed");
		expect(result.score).toBeNull();
		expect(result.comments).toEqual([]);
		expect(result.error).toContain("qwen:");
		expect(result.error).toContain("openrouter:");
		expect(result.error).toContain("review reply is not JSON");
		expect(qwen.calls).toHaveLength(1);
		expect(openrouter.calls).toHaveLength(1);
	});

	test("completer legs get reference text after the diff, never in the system prompt", async () => {
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		let seen: { user: string; system: string } | undefined;
		await reviewWithHierarchy(
			baseInput({
				run: diffRun().run,
				env: envAll,
				museReview: failedMuse(),
				reference: "WIKI PAGES",
				providers: {
					qwen: async (system, user) => {
						seen = { system, user };
						return qwen.complete(system, user);
					},
				},
			}),
		);
		expect(seen?.user.endsWith("\n\nWIKI PAGES")).toBe(true);
		expect(seen?.system).not.toContain("WIKI PAGES");
	});

	test("completer legs receive a JSON-only system instruction", async () => {
		const { run } = diffRun();
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				museReview: failedMuse(),
				providers: { qwen: qwen.complete },
			}),
		);
		expect(result.status).toBe("completed");
		expect(qwen.calls).toHaveLength(1);
		expect(qwen.calls[0]?.system).toContain("You review a GitHub pull request diff");
		expect(qwen.calls[0]?.system).toContain(
			"Reply with ONLY a single JSON object and nothing else: no markdown code fences, no commentary before or after it.",
		);
	});

	test("a score/findings mismatch fails the leg instead of fabricating consistency", async () => {
		const { run } = diffRun();
		const qwen = fakeCompleter('{"score": 5, "comments": ["bug"]}');
		const openrouter = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				museReview: failedMuse(),
				providers: { qwen: qwen.complete, openrouter: openrouter.complete },
			}),
		);
		expect(result.model).toBe(OMP_OPENROUTER_DEFAULT_MODEL);
		expect(result.signalSource).toBe("omp-openrouter");
	});

	test("all legs failing returns a failed result naming each leg's error", async () => {
		const { run } = diffRun();
		const qwen = fakeCompleter(new Error("qwen boom"));
		const openrouter = fakeCompleter("not json at all");
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				museReview: failedMuse("muse boom"),
				providers: { qwen: qwen.complete, openrouter: openrouter.complete },
			}),
		);
		expect(result.status).toBe("failed");
		expect(result.score).toBeNull();
		expect(result.comments).toEqual([]);
		expect(result.error).toContain("all hierarchy review legs failed");
		expect(result.error).toContain("muse: muse boom");
		expect(result.error).toContain("qwen: qwen boom");
		expect(result.error).toContain("openrouter:");
		expect(result.error).toContain("not JSON");
		expect(result.error).toContain("claude: skipped (no ANTHROPIC_API_KEY");
		expect(result.error).toContain("deepseek: skipped (no DEEPSEEK_API_KEY");
	});

	test("all five legs failing names every leg's error", async () => {
		const { run } = diffRun();
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: { ...envAll, ANTHROPIC_API_KEY: "sk-ant-test", DEEPSEEK_API_KEY: "ds-test" },
				museReview: failedMuse("muse boom"),
				providers: {
					claude: fakeCompleter(new Error("claude boom")).complete,
					deepseek: fakeCompleter(new Error("deepseek boom")).complete,
					qwen: fakeCompleter(new Error("qwen boom")).complete,
					openrouter: fakeCompleter("not json at all").complete,
				},
			}),
		);
		expect(result.status).toBe("failed");
		expect(result.error).toContain("muse: muse boom");
		expect(result.error).toContain("claude: claude boom");
		expect(result.error).toContain("deepseek: deepseek boom");
		expect(result.error).toContain("qwen: qwen boom");
		expect(result.error).toContain("openrouter:");
	});

	test("credential-absent legs are skipped with reasons and never spawned", async () => {
		const { run, calls } = diffRun();
		let museCalled = false;
		const museReview = (async () => {
			museCalled = true;
			return completed();
		}) as typeof reviewWithMuse;
		const claude = fakeCompleter('{"score": 5, "comments": []}');
		const deepseek = fakeCompleter('{"score": 5, "comments": []}');
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		const openrouter = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: { HOME: NO_HOME },
				museReview,
				providers: {
					claude: claude.complete,
					deepseek: deepseek.complete,
					qwen: qwen.complete,
					openrouter: openrouter.complete,
				},
			}),
		);
		expect(result.status).toBe("failed");
		expect(museCalled).toBe(false);
		expect(claude.calls).toHaveLength(0);
		expect(deepseek.calls).toHaveLength(0);
		expect(qwen.calls).toHaveLength(0);
		expect(openrouter.calls).toHaveLength(0);
		expect(calls).toHaveLength(0);
		expect(result.error).toContain(`muse: skipped (no ${MUSE_OAUTH_TOKEN_ENV}`);
		expect(result.error).toContain("claude: skipped (no ANTHROPIC_API_KEY");
		expect(result.error).toContain("deepseek: skipped (no DEEPSEEK_API_KEY");
		expect(result.error).toContain("qwen: skipped (no qwen auth");
		expect(result.error).toContain("openrouter: skipped (no OpenRouter key");
	});

	test("only the credentialed leg runs: muse skipped, qwen wins", async () => {
		const { run } = diffRun();
		let museCalled = false;
		const museReview = (async () => {
			museCalled = true;
			return completed({ score: 5 });
		}) as typeof reviewWithMuse;
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: { HOME: NO_HOME, QWEN_API_KEY: "qwen-key-test" },
				museReview,
				providers: { qwen: qwen.complete },
			}),
		);
		expect(museCalled).toBe(false);
		expect(result.status).toBe("completed");
		expect(result.signalSource).toBe("qwen-code");
	});

	test("sticky session tries the winning leg first on later calls", async () => {
		const { run } = diffRun();
		const session = createHierarchySession();
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		let museCalls = 0;
		const museReview = (async () => {
			museCalls++;
			return {
				source: "cli" as const,
				status: "failed" as const,
				score: null,
				comments: [],
				headSha: "abc123",
				error: "muse boom",
				at: 42,
			};
		}) as typeof reviewWithMuse;
		const first = await reviewWithHierarchy(
			baseInput({ run, museReview, session, providers: { qwen: qwen.complete } }),
		);
		expect(first.signalSource).toBe("qwen-code");
		expect(session.leg).toBe("qwen");
		expect(museCalls).toBe(1);

		// Even with muse now healthy, the sticky leg goes first and wins before muse is tried.
		const healthyMuse = (async () => {
			museCalls++;
			return completed();
		}) as typeof reviewWithMuse;
		const second = await reviewWithHierarchy(
			baseInput({ run, museReview: healthyMuse, session, providers: { qwen: qwen.complete } }),
		);
		expect(second.signalSource).toBe("qwen-code");
		expect(museCalls).toBe(1);
		expect(qwen.calls).toHaveLength(2);
	});

	test("a sticky leg that then fails falls through the rest of the chain", async () => {
		const { run } = diffRun();
		const session = createHierarchySession("qwen");
		const qwen = fakeCompleter(new Error("qwen now down"));
		const openrouter = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				museReview: failedMuse(),
				session,
				providers: { qwen: qwen.complete, openrouter: openrouter.complete },
			}),
		);
		expect(result.signalSource).toBe("omp-openrouter");
		expect(session.leg).toBe("openrouter");
	});

	test("env ULTRATHINK_REVIEW_MODEL overrides the configured openrouter model", async () => {
		const { run } = diffRun();
		const openrouter = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: { ...envAll, ULTRATHINK_REVIEW_MODEL: "openrouter:env/model-2" },
				museReview: failedMuse(),
				openrouterModel: "acme/review-model",
				providers: {
					qwen: fakeCompleter(new Error("qwen boom")).complete,
					openrouter: openrouter.complete,
				},
			}),
		);
		expect(result.model).toBe("env/model-2");
	});

	test("muse failure falls through to claude with its API stamp and default model", async () => {
		const { run } = diffRun();
		const claude = fakeCompleter('{"score": 4, "comments": [{"body": "bug in x"}]}');
		const deepseek = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: { ...envAll, ANTHROPIC_API_KEY: "sk-ant-test" },
				museReview: failedMuse("muse boom"),
				providers: { claude: claude.complete, deepseek: deepseek.complete },
			}),
		);
		expect(result.status).toBe("completed");
		expect(result.score).toBe(4);
		expect(result.signalSource).toBe("claude-api");
		expect(result.model).toBe("claude-haiku-5-5");
		expect(claude.calls).toHaveLength(1);
		expect(deepseek.calls).toHaveLength(0);
	});

	test("claude then qwen failure fall through to deepseek with its API stamp and default model", async () => {
		const { run } = diffRun();
		const claude = fakeCompleter(new Error("claude boom"));
		const qwen = fakeCompleter(new Error("qwen boom"));
		const deepseek = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: { ...envAll, ANTHROPIC_API_KEY: "sk-ant-test", DEEPSEEK_API_KEY: "ds-test" },
				museReview: failedMuse(),
				providers: { claude: claude.complete, qwen: qwen.complete, deepseek: deepseek.complete },
			}),
		);
		expect(result.signalSource).toBe("deepseek-api");
		expect(result.model).toBe("deepseek-v4-flash-vision-exp");
		expect(claude.calls).toHaveLength(1);
		expect(qwen.calls).toHaveLength(1);
		expect(deepseek.calls).toHaveLength(1);
	});

	test("claude failure falls through to qwen BEFORE deepseek, which is never called", async () => {
		const { run } = diffRun();
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		const deepseek = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: { ...envAll, ANTHROPIC_API_KEY: "sk-ant-test", DEEPSEEK_API_KEY: "ds-test" },
				museReview: failedMuse(),
				providers: {
					claude: fakeCompleter(new Error("claude boom")).complete,
					qwen: qwen.complete,
					deepseek: deepseek.complete,
				},
			}),
		);
		expect(result.signalSource).toBe("qwen-code");
		expect(qwen.calls).toHaveLength(1);
		expect(deepseek.calls).toHaveLength(0);
	});

	test("every leg failing names the legs in chain order: muse, claude, qwen, deepseek, openrouter", async () => {
		const { run } = diffRun();
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: { ...envAll, ANTHROPIC_API_KEY: "sk-ant-test", DEEPSEEK_API_KEY: "ds-test" },
				museReview: failedMuse("muse boom"),
				providers: {
					claude: fakeCompleter(new Error("claude boom")).complete,
					qwen: fakeCompleter(new Error("qwen boom")).complete,
					deepseek: fakeCompleter(new Error("deepseek boom")).complete,
					openrouter: fakeCompleter(new Error("openrouter boom")).complete,
				},
			}),
		);
		expect(result.status).toBe("failed");
		const error = result.error ?? "";
		const positions = ["muse", "claude", "qwen", "deepseek", "openrouter"].map((leg) =>
			error.indexOf(`${leg}: `),
		);
		expect(positions.every((at) => at >= 0)).toBe(true);
		expect([...positions].sort((a, b) => a - b)).toEqual(positions);
	});

	test("model env overrides stamp the claude and deepseek legs", async () => {
		const { run } = diffRun();
		const claudeResult = await reviewWithHierarchy(
			baseInput({
				run,
				env: {
					...envAll,
					ANTHROPIC_API_KEY: "sk-ant-test",
					ULTRATHINK_CLAUDE_REVIEW_MODEL: "claude-haiku-5-5-1m",
				},
				museReview: failedMuse(),
				providers: { claude: fakeCompleter('{"score": 5, "comments": []}').complete },
			}),
		);
		expect(claudeResult.signalSource).toBe("claude-api");
		expect(claudeResult.model).toBe("claude-haiku-5-5-1m");

		const deepseekResult = await reviewWithHierarchy(
			baseInput({
				run,
				env: {
					...envAll,
					ANTHROPIC_API_KEY: "sk-ant-test",
					DEEPSEEK_API_KEY: "ds-test",
					ULTRATHINK_DEEPSEEK_REVIEW_MODEL: "deepseek-v4-pro",
				},
				museReview: failedMuse(),
				providers: {
					claude: fakeCompleter(new Error("claude boom")).complete,
					qwen: fakeCompleter(new Error("qwen boom")).complete,
					deepseek: fakeCompleter('{"score": 5, "comments": []}').complete,
				},
			}),
		);
		expect(deepseekResult.signalSource).toBe("deepseek-api");
		expect(deepseekResult.model).toBe("deepseek-v4-pro");
	});
});

describe("hierarchy helpers", () => {
	test("anyHierarchyLegCredentialed is true when exactly one leg is credentialed", () => {
		expect(anyHierarchyLegCredentialed({ HOME: NO_HOME })).toBe(false);
		expect(anyHierarchyLegCredentialed({ HOME: NO_HOME, [MUSE_OAUTH_TOKEN_ENV]: "tok" })).toBe(
			true,
		);
		expect(anyHierarchyLegCredentialed({ HOME: NO_HOME, ANTHROPIC_API_KEY: "k" })).toBe(true);
		expect(anyHierarchyLegCredentialed({ HOME: NO_HOME, DEEPSEEK_API_KEY: "k" })).toBe(true);
		expect(anyHierarchyLegCredentialed({ HOME: NO_HOME, QWEN_API_KEY: "k" })).toBe(true);
		expect(
			anyHierarchyLegCredentialed({ HOME: NO_HOME, ULTRATHINK_OPENROUTER_KEY: "sk-or-x" }),
		).toBe(true);
		expect(anyHierarchyLegCredentialed({ HOME: NO_HOME, OPENROUTER_API_KEY: "k" })).toBe(true);
	});

	test('hierarchyEnabled defaults on and only "off" disables', () => {
		expect(hierarchyEnabled({})).toBe(true);
		expect(hierarchyEnabled({ ULTRATHINK_REVIEW_HIERARCHY: "off" })).toBe(false);
		expect(hierarchyEnabled({ ULTRATHINK_REVIEW_HIERARCHY: " OFF " })).toBe(false);
		expect(hierarchyEnabled({ ULTRATHINK_REVIEW_HIERARCHY: "on" })).toBe(true);
	});

	test("resolveHierarchyOpenRouterModel precedence: env selection > configured > default", () => {
		expect(resolveHierarchyOpenRouterModel({}, undefined)).toBe(OMP_OPENROUTER_DEFAULT_MODEL);
		expect(resolveHierarchyOpenRouterModel({}, "acme/m")).toBe("acme/m");
		expect(resolveHierarchyOpenRouterModel({ ULTRATHINK_REVIEW_MODEL: "env/m" }, "acme/m")).toBe(
			"env/m",
		);
		expect(
			resolveHierarchyOpenRouterModel({ ULTRATHINK_REVIEW_MODEL: "openrouter:env/m" }, "acme/m"),
		).toBe("env/m");
		// A muse-shaped env selection is not an OpenRouter override.
		expect(
			resolveHierarchyOpenRouterModel({ ULTRATHINK_REVIEW_MODEL: "muse-ember-1.0" }, "acme/m"),
		).toBe("acme/m");
	});

	test("usesHierarchyReviewer selects only reviewer hierarchy", () => {
		expect(usesHierarchyReviewer({ reviewer: "hierarchy" })).toBe(true);
		expect(usesHierarchyReviewer({ reviewer: "muse" })).toBe(false);
		expect(usesHierarchyReviewer({ reviewer: "greptile" })).toBe(false);
	});
});

describe("completeWithHierarchy", () => {
	const baseCompletion = (over: Partial<HierarchyCompletionInput>): HierarchyCompletionInput => ({
		muse: () => fakeCompleter("muse-unused").complete,
		system: "system prompt",
		user: "user prompt",
		cwd: "/repo",
		timeoutMs: 1000,
		env: { HOME: NO_HOME },
		...over,
	});

	test("muse primary when credentialed, without touching the claude seam", async () => {
		const muse = fakeCompleter("muse-reply");
		const claude = fakeCompleter(new Error("claude must not run"));
		const outcome = await completeWithHierarchy(
			baseCompletion({
				env: { HOME: NO_HOME, MUSE_OAUTH_TOKEN: "muse-token-test" },
				muse: () => muse.complete,
				providers: { claude: claude.complete },
			}),
		);
		expect(outcome).toMatchObject({
			ok: true,
			leg: "muse",
			model: MUSE_REVIEW_MODEL,
			signalSource: "muse-ember",
			text: "muse-reply",
		});
		expect(claude.calls).toHaveLength(0);
	});

	test("muse failure falls through to the claude seam", async () => {
		const muse = fakeCompleter(new Error("quota exhausted"));
		const reply = '{"findings": []}';
		const claude = fakeCompleter(reply);
		const outcome = await completeWithHierarchy(
			baseCompletion({
				env: {
					HOME: NO_HOME,
					MUSE_OAUTH_TOKEN: "muse-token-test",
					ANTHROPIC_API_KEY: "sk-ant-test",
				},
				muse: () => muse.complete,
				providers: { claude: claude.complete },
			}),
		);
		expect(outcome).toMatchObject({
			ok: true,
			leg: "claude",
			model: "claude-haiku-5-5",
			signalSource: "claude-api",
			text: reply,
		});
	});

	test("uncredentialed legs are skipped and never called", async () => {
		const muse = fakeCompleter(new Error("muse must not run"));
		const claude = fakeCompleter(new Error("claude must not run"));
		const deepseek = fakeCompleter("ds-reply");
		const outcome = await completeWithHierarchy(
			baseCompletion({
				env: { HOME: NO_HOME, DEEPSEEK_API_KEY: "ds-test" },
				muse: () => muse.complete,
				providers: { claude: claude.complete, deepseek: deepseek.complete },
			}),
		);
		expect(outcome).toMatchObject({
			ok: true,
			leg: "deepseek",
			model: "deepseek-v4-flash-vision-exp",
			signalSource: "deepseek-api",
			text: "ds-reply",
		});
		expect(muse.calls).toHaveLength(0);
		expect(claude.calls).toHaveLength(0);
	});

	test("validation rejection falls through to the next credentialed leg", async () => {
		const claude = fakeCompleter("garbage");
		const deepseek = fakeCompleter("good");
		const outcome = await completeWithHierarchy(
			baseCompletion({
				env: {
					HOME: NO_HOME,
					ANTHROPIC_API_KEY: "sk-ant-test",
					DEEPSEEK_API_KEY: "ds-test",
				},
				providers: { claude: claude.complete, deepseek: deepseek.complete },
				validate: (text) => (text === "good" ? undefined : "not valid"),
			}),
		);
		expect(outcome).toMatchObject({ ok: true, leg: "deepseek", text: "good" });
	});

	test("sticky session starts from the sticky leg", async () => {
		const muse = fakeCompleter(new Error("muse must not run"));
		const claude = fakeCompleter("c");
		const outcome = await completeWithHierarchy(
			baseCompletion({
				env: {
					HOME: NO_HOME,
					MUSE_OAUTH_TOKEN: "muse-token-test",
					ANTHROPIC_API_KEY: "sk-ant-test",
				},
				session: { leg: "claude" },
				muse: () => muse.complete,
				providers: { claude: claude.complete },
			}),
		);
		expect(outcome).toMatchObject({ ok: true, leg: "claude", text: "c" });
		expect(muse.calls).toHaveLength(0);
	});

	test("all legs failing enumerates every leg", async () => {
		const muse = fakeCompleter(new Error("muse boom"));
		const claude = fakeCompleter(new Error("claude boom"));
		const outcome = await completeWithHierarchy(
			baseCompletion({
				env: {
					HOME: NO_HOME,
					MUSE_OAUTH_TOKEN: "muse-token-test",
					ANTHROPIC_API_KEY: "sk-ant-test",
				},
				muse: () => muse.complete,
				providers: { claude: claude.complete },
			}),
		);
		expect(outcome.ok).toBe(false);
		const error = outcome.error ?? "";
		expect(error).toContain("all hierarchy legs failed");
		expect(error).toContain("muse: muse boom");
		expect(error).toContain("claude: claude boom");
		expect(error).toContain("deepseek: skipped");
		expect(error).toContain("qwen: skipped");
		expect(error).toContain("openrouter: skipped");
	});

	test("ULTRATHINK_REVIEW_HIERARCHY=off pins Muse", async () => {
		const muse = fakeCompleter(new Error("muse down"));
		const claude = fakeCompleter(new Error("claude must not run"));
		const outcome = await completeWithHierarchy(
			baseCompletion({
				env: {
					HOME: NO_HOME,
					ULTRATHINK_REVIEW_HIERARCHY: "off",
					MUSE_OAUTH_TOKEN: "muse-token-test",
					ANTHROPIC_API_KEY: "sk-ant-test",
				},
				muse: () => muse.complete,
				providers: { claude: claude.complete },
			}),
		);
		expect(outcome.ok).toBe(false);
		const error = outcome.error ?? "";
		expect(error).toContain("muse: muse down");
		expect(error).not.toContain("claude:");
		expect(claude.calls).toHaveLength(0);
	});

	test("museOnly pins Muse with the hierarchy on", async () => {
		const muse = fakeCompleter(new Error("muse down"));
		const claude = fakeCompleter("claude must not run");
		const outcome = await completeWithHierarchy(
			baseCompletion({
				env: {
					HOME: NO_HOME,
					MUSE_OAUTH_TOKEN: "muse-token-test",
					ANTHROPIC_API_KEY: "sk-ant-test",
				},
				museOnly: true,
				muse: () => muse.complete,
				providers: { claude: claude.complete },
			}),
		);
		expect(outcome.ok).toBe(false);
		expect(outcome.error ?? "").not.toContain("claude:");
		expect(claude.calls).toHaveLength(0);
	});

	test("timeoutMs bounds the chain: a leg spending it skips the remaining legs", async () => {
		let clock = 1_000;
		const nowSpy = spyOn(Date, "now").mockImplementation(() => clock);
		const budgets: number[] = [];
		const claude = fakeCompleter("claude must not run");
		try {
			const outcome = await completeWithHierarchy(
				baseCompletion({
					timeoutMs: 50,
					env: {
						HOME: NO_HOME,
						MUSE_OAUTH_TOKEN: "muse-token-test",
						ANTHROPIC_API_KEY: "sk-ant-test",
					},
					muse: (timeoutMs) => {
						budgets.push(timeoutMs);
						return async () => {
							clock += 60;
							throw new Error("muse hung");
						};
					},
					providers: { claude: claude.complete },
				}),
			);
			expect(outcome.ok).toBe(false);
			expect(budgets).toEqual([50]);
			expect(outcome.error ?? "").toContain("claude: skipped (stage timeout of 50ms spent)");
			expect(claude.calls).toHaveLength(0);
		} finally {
			nowSpy.mockRestore();
		}
	});

	test("extractJsonObjectReply strips fences and extracts the first object", () => {
		expect(extractJsonObjectReply('```json\n{"a":1}\n```')).toBe('{"a":1}');
		expect(extractJsonObjectReply('here: {"a":1} trailing')).toBe('{"a":1}');
		expect(extractJsonObjectReply("no json")).toBe("no json");
		// A reasoning reply restates the schema, quotes unbalanced code, then answers: the answer wins.
		const answer = '{"score":4,"comments":[]}';
		expect(extractJsonObjectReply(`Schema {"score": <int>} ... Final: ${answer}`)).toBe(answer);
		expect(extractJsonObjectReply(`Plan: { step one. Final: ${answer}`)).toBe(answer);
		// No scored object anywhere: the first balanced object is returned so the parser names the defect.
		expect(extractJsonObjectReply('see {"a":1} and {"b":2}')).toBe('{"a":1}');
	});
});
