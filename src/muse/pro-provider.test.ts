// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import type { MuseOAuthStore } from "../github-app/oauth-store.ts";
import { abortError } from "../claude/complete.ts";
import type {
	RouteAccountingSink,
	RouteFallbackRecord,
	RouteSpendRecord,
} from "../route-defaults.ts";
import { resolveMuseRoute } from "../route-defaults.ts";
import { MUSE_OAUTH_TOKEN_ENV, type MuseCompleteOptions } from "./complete.ts";
import {
	PRO_BACKUP_ROUTE,
	PRO_PRIMARY_ROUTE,
	classifyProFailure,
	completePro,
	ProCompletionError,
	proBackupRouteArmed,
	type ProCompleter,
	type ProRouteId,
} from "./pro-provider.ts";

const USER_TOKEN = "<redacted>";
const SHARED_TOKEN = "<redacted>";

function storeWith(tokens: Record<string, string>): MuseOAuthStore {
	return {
		get: (login) => tokens[login.toLowerCase()],
		set: () => false,
		remove: () => false,
		has: (login) => tokens[login.toLowerCase()] !== undefined,
	};
}

function emptyStore(): MuseOAuthStore {
	return storeWith({});
}

interface SeenCall {
	env: Record<string, string | undefined>;
	model?: string;
}

/** A completer that plays a scripted outcome per call and records what it was handed. */
function scriptedCompleter(outcomes: (Error | string)[]): {
	completer: ProCompleter;
	calls: SeenCall[];
} {
	const calls: SeenCall[] = [];
	const completer: ProCompleter = async (_system, _user, opts: MuseCompleteOptions) => {
		calls.push({ env: opts.env ?? {}, model: opts.model });
		const outcome = outcomes[calls.length - 1];
		if (outcome instanceof Error) throw outcome;
		return outcome ?? "ok";
	};
	return { completer, calls };
}

function accountingSink(): {
	sink: RouteAccountingSink;
	spends: RouteSpendRecord[];
	fallbacks: RouteFallbackRecord[];
} {
	const spends: RouteSpendRecord[] = [];
	const fallbacks: RouteFallbackRecord[] = [];
	return {
		sink: {
			recordSpend: (record) => spends.push(record),
			recordFallback: (record) => fallbacks.push(record),
		},
		spends,
		fallbacks,
	};
}

describe("classifyProFailure", () => {
	test("maps the bridge taxonomy onto the UT-9 fallback reasons", () => {
		expect(classifyProFailure(new Error("muse timed out after 300000ms"))).toBe("timeout");
		expect(classifyProFailure(new Error("subscription_exhausted"))).toBe("credits");
		expect(classifyProFailure(new Error("rate limit hit (429)"))).toBe("credits");
		expect(classifyProFailure(new Error("weekly quota exhausted"))).toBe("credits");
		expect(classifyProFailure(new Error("muse spawn failed (ENOENT)"))).toBe("upstream");
		expect(classifyProFailure("plain string failure")).toBe("upstream");
	});
});

describe("completePro route order", () => {
	test("primary success serves without touching the backup route", async () => {
		const { completer, calls } = scriptedCompleter(["primary text"]);
		const result = await completePro("sys", "usr", {
			env: { [MUSE_OAUTH_TOKEN_ENV]: SHARED_TOKEN },
			login: "ove",
			store: storeWith({ ove: USER_TOKEN }),
			completer,
		});
		expect(result.text).toBe("primary text");
		expect(result.route).toBe(PRO_PRIMARY_ROUTE);
		expect(result.model).toBe("muse-wonder-full-1.0");
		expect(result.fallbacks).toEqual([]);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.model).toBe("muse-wonder-full-1.0");
		expect(calls[0]?.env[MUSE_OAUTH_TOKEN_ENV]).toBe(SHARED_TOKEN);
	});

	test("credits failure on the primary falls back to the enrolled app-subscription token", async () => {
		const { completer, calls } = scriptedCompleter([
			new Error("subscription_exhausted: weekly window spent"),
			"backup text",
		]);
		const result = await completePro("sys", "usr", {
			env: {},
			login: "ove",
			store: storeWith({ ove: USER_TOKEN }),
			completer,
		});
		expect(result.text).toBe("backup text");
		expect(result.route).toBe(PRO_BACKUP_ROUTE);
		expect(result.fallbacks).toHaveLength(1);
		expect(result.fallbacks[0]?.route).toBe(PRO_PRIMARY_ROUTE);
		expect(result.fallbacks[0]?.reason).toBe("credits");
		expect(calls).toHaveLength(2);
		// The backup child env carries the user's token; the caller's env object is untouched.
		expect(calls[1]?.env[MUSE_OAUTH_TOKEN_ENV]).toBe(USER_TOKEN);
	});

	test("timeout on the primary also falls back, classified as timeout", async () => {
		const { completer } = scriptedCompleter([
			new Error("muse timed out after 1000ms"),
			"backup text",
		]);
		const result = await completePro("sys", "usr", {
			env: {},
			login: "ove",
			store: storeWith({ ove: USER_TOKEN }),
			completer,
		});
		expect(result.route).toBe(PRO_BACKUP_ROUTE);
		expect(result.fallbacks[0]?.reason).toBe("timeout");
	});

	test("no login means no backup route: one failure ends the completion", async () => {
		const { completer, calls } = scriptedCompleter([new Error("subscription_exhausted")]);
		const error = await completePro("sys", "usr", { env: {}, completer }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ProCompletionError);
		expect((error as ProCompletionError).failures).toHaveLength(1);
		expect(calls).toHaveLength(1);
	});

	test("an unenrolled login arms no backup route", async () => {
		const { completer, calls } = scriptedCompleter([new Error("muse spawn failed (ENOENT)")]);
		const error = await completePro("sys", "usr", {
			env: {},
			login: "ove",
			store: emptyStore(),
			completer,
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ProCompletionError);
		expect(calls).toHaveLength(1);
	});

	test("both routes failing throws with both classified failures", async () => {
		const { completer } = scriptedCompleter([
			new Error("rate limit (429)"),
			new Error("muse timed out after 5ms"),
		]);
		const error = await completePro("sys", "usr", {
			env: {},
			login: "ove",
			store: storeWith({ ove: USER_TOKEN }),
			completer,
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ProCompletionError);
		const failures = (error as ProCompletionError).failures;
		const routesSeen: ProRouteId[] = failures.map((f) => f.route);
		expect(routesSeen).toEqual([PRO_PRIMARY_ROUTE, PRO_BACKUP_ROUTE]);
		expect(failures.map((f) => [f.route, f.reason])).toEqual([
			[PRO_PRIMARY_ROUTE, "credits"],
			[PRO_BACKUP_ROUTE, "timeout"],
		]);
	});
});

describe("completePro non-availability failures", () => {
	test("a caller abort is rethrown untouched and records no fallback", async () => {
		const { sink, fallbacks } = accountingSink();
		const { completer, calls } = scriptedCompleter([abortError()]);
		const error = await completePro("sys", "usr", {
			env: {},
			login: "ove",
			store: storeWith({ ove: USER_TOKEN }),
			completer,
			runtimeId: "rt-1",
			nodeId: "n-1",
			accounting: sink,
		}).catch((e: unknown) => e);
		expect((error as Error).name).toBe("AbortError");
		expect(calls).toHaveLength(1);
		expect(fallbacks).toEqual([]);
	});

	test("a truncated reply is rethrown, not retried on the other subscription", async () => {
		const { completer, calls } = scriptedCompleter([new Error("muse reply was truncated")]);
		const error = await completePro("sys", "usr", {
			env: {},
			login: "ove",
			store: storeWith({ ove: USER_TOKEN }),
			completer,
		}).catch((e: unknown) => e);
		expect((error as Error).message).toContain("truncated");
		expect(calls).toHaveLength(1);
	});
});

describe("completePro accounting and secrecy", () => {
	test("fallback and spend records carry the UT-9 shape and per-route attribution", async () => {
		const { sink, spends, fallbacks } = accountingSink();
		const { completer } = scriptedCompleter([new Error("subscription_exhausted"), "backup text"]);
		await completePro("sys", "usr", {
			env: {},
			login: "ove",
			store: storeWith({ ove: USER_TOKEN }),
			completer,
			runtimeId: "rt-1",
			nodeId: "n-1",
			accounting: sink,
			spend: { inputTokens: 10, outputTokens: 5, costUsd: 0.25 },
		});
		expect(fallbacks).toEqual([
			{ runtimeId: "rt-1", nodeId: "n-1", provider: PRO_PRIMARY_ROUTE, reason: "credits" },
		]);
		expect(spends).toEqual([
			{
				runtimeId: "rt-1",
				nodeId: "n-1",
				provider: PRO_BACKUP_ROUTE,
				tier: "pro",
				model: "muse-wonder-full-1.0",
				spend: { inputTokens: 10, outputTokens: 5, costUsd: 0.25 },
			},
		]);
	});

	test("route tokens never surface in the thrown error", async () => {
		const { completer } = scriptedCompleter([
			new Error(`auth rejected for ${SHARED_TOKEN}`),
			new Error(`auth rejected for ${USER_TOKEN}`),
		]);
		const error = await completePro("sys", "usr", {
			env: { [MUSE_OAUTH_TOKEN_ENV]: SHARED_TOKEN },
			login: "ove",
			store: storeWith({ ove: USER_TOKEN }),
			completer,
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ProCompletionError);
		expect((error as Error).message).not.toContain(SHARED_TOKEN);
		expect((error as Error).message).not.toContain(USER_TOKEN);
	});
});

describe("completePro router tie-in", () => {
	test("a non-Pro decision is refused", async () => {
		const { completer, calls } = scriptedCompleter(["unused"]);
		const decision = resolveMuseRoute({ requestClass: "primary" });
		const error = await completePro("sys", "usr", { env: {}, completer, decision }).catch(
			(e: unknown) => e,
		);
		expect((error as Error).message).toContain("pro tier only");
		expect(calls).toHaveLength(0);
	});

	test("a Pro decision supplies the model", async () => {
		const { completer, calls } = scriptedCompleter(["ok"]);
		const decision = resolveMuseRoute({ requestClass: "primary", highStakes: true });
		await completePro("sys", "usr", { env: {}, completer, decision });
		expect(calls[0]?.model).toBe("muse-wonder-full-1.0");
	});
});

describe("proBackupRouteArmed", () => {
	test("true only when the store holds the login's token", () => {
		expect(
			proBackupRouteArmed({ login: "ove", env: {}, store: storeWith({ ove: USER_TOKEN }) }),
		).toBe(true);
		expect(proBackupRouteArmed({ login: "ove", env: {}, store: emptyStore() })).toBe(false);
		expect(proBackupRouteArmed({ env: {}, store: storeWith({ ove: USER_TOKEN }) })).toBe(false);
	});
});
