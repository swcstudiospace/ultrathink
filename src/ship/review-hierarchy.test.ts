// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { MUSE_OAUTH_TOKEN_ENV } from "../muse/complete.ts";
import type { MuseCompleter } from "../muse/complete.ts";
import {
	AnthropicApiError,
	type AnthropicCompleter,
	type AnthropicCompletion,
	CLAUDE_API_REVIEW_MODEL,
} from "../review/anthropic-api.ts";
import { OMP_OPENROUTER_DEFAULT_MODEL } from "../review/omp-openrouter.ts";
import { QWEN_REVIEW_MODEL } from "../review/qwen.ts";
import { MUSE_REVIEW_EFFORT, MUSE_REVIEW_MODEL, type reviewWithMuse } from "./muse-review.ts";
import {
	anyHierarchyLegCredentialed,
	createHierarchySession,
	hierarchyEnabled,
	resolveClaudeApiBudgetTokens,
	resolveClaudeApiModel,
	resolveHierarchyOpenRouterModel,
	reviewWithHierarchy,
	usesHierarchyReviewer,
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
	});

	test("credential-absent legs are skipped with reasons and never spawned", async () => {
		const { run, calls } = diffRun();
		let museCalled = false;
		const museReview = (async () => {
			museCalled = true;
			return completed();
		}) as typeof reviewWithMuse;
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		const openrouter = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: { HOME: NO_HOME },
				museReview,
				providers: { qwen: qwen.complete, openrouter: openrouter.complete },
			}),
		);
		expect(result.status).toBe("failed");
		expect(museCalled).toBe(false);
		expect(qwen.calls).toHaveLength(0);
		expect(openrouter.calls).toHaveLength(0);
		expect(calls).toHaveLength(0);
		expect(result.error).toContain(`muse: skipped (no ${MUSE_OAUTH_TOKEN_ENV}`);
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
});

describe("hierarchy helpers", () => {
	test("anyHierarchyLegCredentialed is true when exactly one leg is credentialed", () => {
		expect(anyHierarchyLegCredentialed({ HOME: NO_HOME })).toBe(false);
		expect(anyHierarchyLegCredentialed({ HOME: NO_HOME, [MUSE_OAUTH_TOKEN_ENV]: "tok" })).toBe(
			true,
		);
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

describe("claude-api leg (P-SPE-21 metered backup)", () => {
	const envApi: Record<string, string | undefined> = {
		...envAll,
		ANTHROPIC_API_KEY: "<redacted>",
		ULTRATHINK_CLAUDE_API_BUDGET_TOKENS: "100000",
	};

	function fakeAnthropic(reply: AnthropicCompletion | Error) {
		const calls: { system: string; user: string }[] = [];
		const complete: AnthropicCompleter = async (system, user) => {
			calls.push({ system, user });
			if (reply instanceof Error) throw reply;
			return reply;
		};
		return { complete, calls };
	}

	const verdict = (score = 5): AnthropicCompletion => ({
		text: JSON.stringify({ score, comments: [] }),
		usage: { inputTokens: 1000, outputTokens: 200 },
	});

	test("engages second when Muse is exhausted, wins ahead of qwen/openrouter, stamps provenance + usage", async () => {
		const { run } = diffRun();
		const api = fakeAnthropic(verdict());
		const qwen = fakeCompleter("{}");
		const openrouter = fakeCompleter("{}");
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: envApi,
				museReview: failedMuse("muse usage exhausted: 429"),
				providers: {
					claudeApi: api.complete,
					qwen: qwen.complete,
					openrouter: openrouter.complete,
				},
			}),
		);
		expect(result.status).toBe("completed");
		expect(result.score).toBe(5);
		expect(result.model).toBe(CLAUDE_API_REVIEW_MODEL);
		expect(result.model).toBe("claude-haiku-5.5");
		expect(result.signalSource).toBe("claude-api");
		expect(result.tokenUsage).toEqual({
			inputTokens: 1000,
			outputTokens: 200,
			budgetTokens: 100000,
			usedTokens: 1200,
		});
		expect(api.calls).toHaveLength(1);
		expect(qwen.calls).toHaveLength(0);
		expect(openrouter.calls).toHaveLength(0);
	});

	test("skipped without the secret: the chain falls to qwen exactly as before", async () => {
		const { run } = diffRun();
		const api = fakeAnthropic(verdict());
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		const envNoKey = { ...envApi, ANTHROPIC_API_KEY: undefined };
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: envNoKey,
				museReview: failedMuse(),
				providers: { claudeApi: api.complete, qwen: qwen.complete },
			}),
		);
		expect(result.status).toBe("completed");
		expect(result.signalSource).toBe("qwen-code");
		expect(api.calls).toHaveLength(0);
	});

	test("inert at budget 0 even with the secret present", async () => {
		const { run } = diffRun();
		const api = fakeAnthropic(verdict());
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		const envNoBudget = { ...envApi, ULTRATHINK_CLAUDE_API_BUDGET_TOKENS: undefined };
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: envNoBudget,
				museReview: failedMuse(),
				providers: { claudeApi: api.complete, qwen: qwen.complete },
			}),
		);
		expect(result.signalSource).toBe("qwen-code");
		expect(api.calls).toHaveLength(0);
	});

	test("a 429 classifies leg-exhausted and falls through to qwen", async () => {
		const { run } = diffRun();
		const api = fakeAnthropic(
			new AnthropicApiError("claude-api review failed: HTTP 429 rate_limit_error", {
				classification: "exhausted",
				status: 429,
				errorType: "rate_limit_error",
			}),
		);
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: envApi,
				museReview: failedMuse(),
				providers: { claudeApi: api.complete, qwen: qwen.complete },
			}),
		);
		expect(result.status).toBe("completed");
		expect(result.signalSource).toBe("qwen-code");
		expect(api.calls).toHaveLength(1);
	});

	test("all legs down: the failure trail names the API leg's classification and fails closed", async () => {
		const { run } = diffRun();
		const api = fakeAnthropic(
			new AnthropicApiError("claude-api review failed: HTTP 401 authentication_error", {
				classification: "auth",
				status: 401,
				errorType: "authentication_error",
			}),
		);
		const qwen = fakeCompleter(new Error("qwen down"));
		const openrouter = fakeCompleter(new Error("openrouter down"));
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: envApi,
				museReview: failedMuse(),
				providers: {
					claudeApi: api.complete,
					qwen: qwen.complete,
					openrouter: openrouter.complete,
				},
			}),
		);
		expect(result.status).toBe("failed");
		expect(result.score).toBeNull();
		expect(result.error).toContain("claude-api: auth failure (http 401, authentication_error)");
		expect(result.error).toContain("ANTHROPIC_API_KEY");
	});

	test("an over-budget verdict is discarded as leg-exhausted and the chain falls through", async () => {
		const { run } = diffRun();
		const api = fakeAnthropic({
			text: '{"score": 5, "comments": []}',
			usage: { inputTokens: 900, outputTokens: 200 },
		});
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		const session = createHierarchySession();
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: { ...envApi, ULTRATHINK_CLAUDE_API_BUDGET_TOKENS: "1000" },
				session,
				museReview: failedMuse(),
				providers: { claudeApi: api.complete, qwen: qwen.complete },
			}),
		);
		expect(result.signalSource).toBe("qwen-code");
		expect(session.claudeApiTokensUsed).toBe(1100);
	});

	test("a budget already consumed by earlier rounds skips the API call entirely", async () => {
		const { run } = diffRun();
		const api = fakeAnthropic(verdict());
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		const session = createHierarchySession();
		session.claudeApiTokensUsed = 1000;
		const result = await reviewWithHierarchy(
			baseInput({
				run,
				env: { ...envApi, ULTRATHINK_CLAUDE_API_BUDGET_TOKENS: "1000" },
				session,
				museReview: failedMuse(),
				providers: { claudeApi: api.complete, qwen: qwen.complete },
			}),
		);
		expect(result.signalSource).toBe("qwen-code");
		expect(api.calls).toHaveLength(0);
	});

	test("usage accumulates across rounds of one run against the one budget", async () => {
		const { run } = diffRun();
		const session = createHierarchySession();
		const env = { ...envApi, ULTRATHINK_CLAUDE_API_BUDGET_TOKENS: "1500" };
		const first = fakeAnthropic({
			text: '{"score": 5, "comments": []}',
			usage: { inputTokens: 500, outputTokens: 100 },
		});
		const round1 = await reviewWithHierarchy(
			baseInput({
				run,
				env,
				session,
				museReview: failedMuse(),
				providers: { claudeApi: first.complete },
			}),
		);
		expect(round1.signalSource).toBe("claude-api");
		expect(session.claudeApiTokensUsed).toBe(600);
		const second = fakeAnthropic({
			text: '{"score": 5, "comments": []}',
			usage: { inputTokens: 800, outputTokens: 200 },
		});
		const qwen = fakeCompleter('{"score": 5, "comments": []}');
		const round2 = await reviewWithHierarchy(
			baseInput({
				run,
				env,
				session,
				museReview: failedMuse(),
				providers: { claudeApi: second.complete, qwen: qwen.complete },
			}),
		);
		expect(round2.signalSource).toBe("qwen-code");
		expect(session.claudeApiTokensUsed).toBe(1600);
	});
});

describe("claude-api leg configuration", () => {
	test("resolveClaudeApiBudgetTokens: env wins when present, configured applies when absent, invalid resolves to inert 0", () => {
		expect(resolveClaudeApiBudgetTokens({}, 5000)).toBe(5000);
		expect(
			resolveClaudeApiBudgetTokens({ ULTRATHINK_CLAUDE_API_BUDGET_TOKENS: "2500" }, 5000),
		).toBe(2500);
		expect(resolveClaudeApiBudgetTokens({ ULTRATHINK_CLAUDE_API_BUDGET_TOKENS: "abc" }, 5000)).toBe(
			0,
		);
		expect(resolveClaudeApiBudgetTokens({ ULTRATHINK_CLAUDE_API_BUDGET_TOKENS: "2500" })).toBe(
			2500,
		);
		expect(resolveClaudeApiBudgetTokens({ ULTRATHINK_CLAUDE_API_BUDGET_TOKENS: "abc" })).toBe(0);
		expect(resolveClaudeApiBudgetTokens({ ULTRATHINK_CLAUDE_API_BUDGET_TOKENS: "-5" })).toBe(0);
		expect(resolveClaudeApiBudgetTokens({ ULTRATHINK_CLAUDE_API_BUDGET_TOKENS: "1.5" })).toBe(0);
		expect(resolveClaudeApiBudgetTokens({})).toBe(0);
	});

	test("resolveClaudeApiModel: env override > configured > pinned Haiku literal", () => {
		expect(resolveClaudeApiModel({ ULTRATHINK_CLAUDE_API_MODEL: "claude-haiku-x" }, "other")).toBe(
			"claude-haiku-x",
		);
		expect(resolveClaudeApiModel({}, "other")).toBe("other");
		expect(resolveClaudeApiModel({})).toBe("claude-haiku-5.5");
	});

	test("anyHierarchyLegCredentialed: the API leg counts only with secret AND budget", () => {
		const base = { HOME: NO_HOME };
		expect(
			anyHierarchyLegCredentialed({
				...base,
				ANTHROPIC_API_KEY: "<redacted>",
				ULTRATHINK_CLAUDE_API_BUDGET_TOKENS: "1000",
			}),
		).toBe(true);
		expect(anyHierarchyLegCredentialed({ ...base, ANTHROPIC_API_KEY: "<redacted>" })).toBe(false);
		expect(
			anyHierarchyLegCredentialed({ ...base, ULTRATHINK_CLAUDE_API_BUDGET_TOKENS: "1000" }),
		).toBe(false);
	});
});
