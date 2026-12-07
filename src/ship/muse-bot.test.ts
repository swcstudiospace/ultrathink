// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { botRun, museBotAuthor, resolveMuseBotConfig } from "./muse-bot.ts";
import type { Run } from "./types.ts";

const PEM = "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----";

describe("resolveMuseBotConfig", () => {
	test("reads the identity from env, PEM inline or by path", () => {
		expect(
			resolveMuseBotConfig({ MUSE_BOT_APP_ID: "6102545", MUSE_BOT_PRIVATE_KEY: PEM })?.appId,
		).toBe("6102545");
		expect(
			resolveMuseBotConfig(
				{ MUSE_BOT_APP_ID: "6102545", MUSE_BOT_PRIVATE_KEY_PATH: "/host/bot.pem" },
				() => PEM,
			)?.appId,
		).toBe("6102545");
	});

	test("absent or malformed pieces resolve to undefined (workflow-token identity)", () => {
		expect(resolveMuseBotConfig({})).toBeUndefined();
		expect(resolveMuseBotConfig({ MUSE_BOT_APP_ID: "6102545" })).toBeUndefined();
		expect(
			resolveMuseBotConfig({ MUSE_BOT_APP_ID: "6102545", MUSE_BOT_PRIVATE_KEY: "not a pem" }),
		).toBeUndefined();
		expect(
			resolveMuseBotConfig(
				{ MUSE_BOT_APP_ID: "6102545", MUSE_BOT_PRIVATE_KEY_PATH: "/missing" },
				() => {
					throw new Error("ENOENT");
				},
			),
		).toBeUndefined();
	});
});

describe("museBotAuthor", () => {
	test("is the app bot identity with its noreply email", () => {
		expect(museBotAuthor("6102545")).toEqual({
			name: "muse-code-review[bot]",
			email: "6102545+muse-code-review[bot]@users.noreply.github.com",
		});
	});
});

describe("botRun", () => {
	function recorder() {
		const seen: { argv: string[]; env?: Record<string, string> }[] = [];
		const base: Run = (argv, opts) => {
			seen.push({ argv, env: opts?.env });
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		return { base, seen };
	}

	test("gh children carry the token as GH_TOKEN", () => {
		const { base, seen } = recorder();
		botRun(base, "tok-fixture")(["gh", "api", "repos/a/b/check-runs"]);
		expect(seen[0]?.env?.GH_TOKEN).toBe("tok-fixture");
	});

	test("git children carry the token via env for the credential helper, never in argv", () => {
		const { base, seen } = recorder();
		botRun(base, "tok-fixture")(["git", "push", "origin", "HEAD:feat/x"]);
		expect(seen[0]?.env?.MUSE_BOT_TOKEN).toBe("tok-fixture");
		expect(seen[0]?.env?.GIT_CONFIG_VALUE_0).toContain("password=$MUSE_BOT_TOKEN");
		expect(seen[0]?.argv.join(" ")).not.toContain("tok-fixture");
	});

	test("model children run untouched (no token in their env)", () => {
		const { base, seen } = recorder();
		const wrapped = botRun(base, "tok-fixture");
		wrapped(["env", "ULTRATHINK_CHILD=1", "muse", "exec"]);
		wrapped(["muse", "exec", "--json"]);
		expect(seen[0]?.env).toBeUndefined();
		expect(seen[1]?.env).toBeUndefined();
	});

	test("model children never carry the App secret env, even when explicitly passed", () => {
		const { base, seen } = recorder();
		const wrapped = botRun(base, "tok-fixture");
		wrapped(["muse", "exec", "--json"], {
			env: {
				MUSE_BOT_APP_ID: "6102545",
				MUSE_BOT_PRIVATE_KEY: PEM,
				MUSE_BOT_PRIVATE_KEY_PATH: "/host/bot.pem",
				MUSE_BOT_TOKEN: "installation-token-fixture",
			},
		});
		expect(seen[0]?.env?.MUSE_BOT_APP_ID).toBeUndefined();
		expect(seen[0]?.env?.MUSE_BOT_PRIVATE_KEY).toBeUndefined();
		expect(seen[0]?.env?.MUSE_BOT_PRIVATE_KEY_PATH).toBeUndefined();
		expect(seen[0]?.env?.MUSE_BOT_TOKEN).toBeUndefined();
	});

	test("gh and git children never carry the App private key env", () => {
		const { base, seen } = recorder();
		const wrapped = botRun(base, "tok-fixture");
		wrapped(["gh", "api", "x"], { env: { MUSE_BOT_PRIVATE_KEY: PEM } });
		wrapped(["git", "push"], { env: { MUSE_BOT_PRIVATE_KEY: PEM } });
		expect(seen[0]?.env?.MUSE_BOT_PRIVATE_KEY).toBeUndefined();
		expect(seen[1]?.env?.MUSE_BOT_PRIVATE_KEY).toBeUndefined();
		expect(seen[1]?.env?.MUSE_BOT_TOKEN).toBe("tok-fixture");
	});
});
