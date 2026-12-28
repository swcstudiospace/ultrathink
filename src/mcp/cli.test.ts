// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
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
	ensureAnchorKey,
	sessionsLexical,
	verifyOriginSeal,
	withOriginSeal,
} from "../claude/origin-seal.ts";
import type { SessionRecord } from "../claude/state.ts";
import { resolveOpenRouterKey } from "../decisions/gate.ts";
import { appendAttempts, writeShip } from "../ship/state.ts";
import type { Tracker } from "../track/gateway.ts";
import type { TrackingRefs } from "../track/types.ts";
import { checkOne, feedLoginInput, main, prepareRedirect } from "./cli.ts";
import type { McpProviderId } from "./providers.ts";
import type { Run } from "./redirect.ts";
import { readStore, writeStore } from "./store.ts";

const CLI = join(import.meta.dir, "cli.ts");

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ut-mcp-cli-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

type CliResult = { code: number | null; stdout: string; stderr: string };

/** Runs the real CLI with its config files, credential store and cwd all inside `root`; never the machine's OpenRouter key. */
function run(...args: string[]): Promise<CliResult> {
	return runWith({}, ...args);
}

/** Async so the event loop stays free while a cold `bun` child starts; a blocking spawn made the suite depend on host load. */
async function runWith(opts: { stdin?: string }, ...args: string[]): Promise<CliResult> {
	const {
		OPENROUTER_API_KEY: _legacyKey,
		ULTRATHINK_OPENROUTER_KEY: _jevKey,
		...env
	} = process.env;
	const proc = Bun.spawn([process.execPath, CLI, ...args], {
		cwd: root,
		env: {
			...env,
			HOME: join(root, "home"),
			XDG_CONFIG_HOME: join(root, "xdg"),
			CLAUDE_CONFIG_DIR: join(root, "claude"),
			ULTRATHINK_MCP_STORE: join(root, "credentials.json"),
		},
		stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, stdout, stderr };
}

describe("notion init", () => {
	test("without --parent is a usage error", async () => {
		const { code, stderr } = await run("notion", "init", "--write-config");
		expect(code).toBe(2);
		expect(stderr).toContain("notion init needs --parent <notion page url or id>");
		expect(stderr).toContain("ultrathink-mcp notion init --parent");
	}, 60_000);

	test("a --parent without a page id is a usage error", async () => {
		const { code, stderr } = await run("notion", "init", "--parent", "https://www.notion.so/acme");
		expect(code).toBe(2);
		expect(stderr).toContain("--parent is not a Notion page url or id");
	}, 60_000);

	test("--from-template without a value is a usage error", async () => {
		const { code, stderr } = await run(
			"notion",
			"init",
			"--parent",
			"0123456789abcdef0123456789abcdef",
			"--from-template",
		);
		expect(code).toBe(2);
		expect(stderr).toContain("--from-template needs a value");
	}, 60_000);

	test("a missing --from-template file is a usage error naming the path, before any login check", async () => {
		const missing = join(root, "no-template.json");
		const { code, stderr } = await run(
			"notion",
			"init",
			"--parent",
			"0123456789abcdef0123456789abcdef",
			"--from-template",
			missing,
		);
		expect(code).toBe(2);
		expect(stderr).toContain(`task graph template not found: ${missing}`);
		expect(stderr).toContain("ultrathink-mcp notion init --parent");
	}, 60_000);

	test("a malformed --from-template file is a usage error naming the file", async () => {
		const bad = join(root, "bad-template.json");
		writeFileSync(bad, JSON.stringify({ version: 1, title: "X" }));
		const { code, stderr } = await run(
			"notion",
			"init",
			"--parent",
			"0123456789abcdef0123456789abcdef",
			"--from-template",
			bad,
		);
		expect(code).toBe(2);
		expect(stderr).toContain(`task graph template ${bad}:`);
	}, 60_000);

	test("without a Notion login fails with the login command and writes no config", async () => {
		const { code, stderr } = await run(
			"notion",
			"init",
			"--parent",
			"0123456789abcdef0123456789abcdef",
			"--write-config",
		);
		expect(code).toBe(1);
		expect(stderr).toContain("notion is not logged in: run: ultrathink-mcp auth login notion");
		expect(stderr).not.toContain("set-key");
		expect(existsSync(join(root, "xdg", "ultrathink", "config.json"))).toBe(false);
	}, 60_000);
});

describe("track complete", () => {
	const record: SessionRecord = {
		sessionId: "s1",
		at: 1,
		result: { xml: "<BUILD_PROMPT/>", original: "ship it", root: "/repo", source: "llm" },
		plan: {
			graphId: "ut-test",
			task: {
				graphId: "ut-test",
				item: "Ship it",
				description: "ship it",
				upliftedPrompt: "<BUILD_PROMPT/>",
				agent: "claude-code",
				status: "Planning",
				linearState: "Todo",
			},
			issues: [],
			subIssues: [],
			linearIssues: [],
			linearSubIssues: [],
			hitl: { blocking: [], nonBlocking: [] },
		},
	};

	/** A session file in <root>/state/sessions, with control.json beside sessions/ and an optional user config. */
	function session(
		control: Record<string, unknown> | undefined,
		config: Record<string, unknown> | undefined,
	): string {
		const stateDir = join(root, "state");
		mkdirSync(join(stateDir, "sessions"), { recursive: true });
		if (control) writeFileSync(join(stateDir, "control.json"), JSON.stringify(control));
		if (config) {
			mkdirSync(join(root, "xdg", "ultrathink"), { recursive: true });
			writeFileSync(join(root, "xdg", "ultrathink", "config.json"), JSON.stringify(config));
		}
		const path = join(stateDir, "sessions", "s1.json");
		writeFileSync(path, JSON.stringify(record));
		return path;
	}

	test("tracking off (/ultrathink-track off) exits 0 without touching the session, even when configured", async () => {
		const path = session({ trackEnabled: false }, { linear: { team: "Acme" } });
		const { code, stdout, stderr } = await run("track", "complete", "--state", path);
		expect(code).toBe(0);
		expect(stderr).toContain("ultrathink-mcp: tracking is off (/ultrathink-track on to enable)");
		expect(stdout).toBe("");
		expect(readFileSync(path, "utf8")).toBe(JSON.stringify(record));
		expect(existsSync(path.replace(/\.json$/, ".xml"))).toBe(false);
	}, 60_000);

	test("a --state path that does not end in .json is refused, and the file it names keeps its record", async () => {
		const stateDir = join(root, "state");
		mkdirSync(join(stateDir, "sessions"), { recursive: true });
		mkdirSync(join(root, "xdg", "ultrathink"), { recursive: true });
		writeFileSync(
			join(root, "xdg", "ultrathink", "config.json"),
			JSON.stringify({ linear: { team: "Acme" } }),
		);
		const path = join(stateDir, "sessions", "s1.txt");
		writeFileSync(path, JSON.stringify(record));
		const tracker: Tracker = async () => ({ ...refsFor("n1"), status: "complete" });
		const { code, stderr } = await inProcess(path, tracker);
		expect(code).toBe(2);
		expect(stderr).toContain("--state");
		expect(readFileSync(path, "utf8")).toBe(JSON.stringify(record));
		expect(existsSync(join(stateDir, "sessions", "s1.xml"))).toBe(false);
	}, 60_000);

	test("a sealed record stays verified once the tracking rows are written into its spec", async () => {
		const path = session(undefined, { linear: { team: "Acme" } });
		const stateDir = join(root, "state");
		ensureAnchorKey(sessionsLexical(stateDir), false);
		writeFileSync(path, JSON.stringify(withOriginSeal(record, "s1", stateDir)));
		await inProcess(path, async () => ({ ...refsFor("n1"), status: "complete" }));
		const saved = JSON.parse(readFileSync(path, "utf8")) as SessionRecord;
		expect(saved.result.xml).not.toBe(record.result.xml);
		expect(verifyOriginSeal(saved, "s1", stateDir)).toBe(true);
	}, 60_000);

	test("no linear.team or notion.dataSourceUrl exits 0 and names the config file and notion init", async () => {
		const path = session(undefined, undefined);
		const { code, stderr } = await run("track", "complete", "--state", path);
		expect(code).toBe(0);
		expect(stderr).toContain(
			`ultrathink-mcp: tracking not configured: set linear.team and/or notion.dataSourceUrl in ${join(root, "xdg", "ultrathink", "config.json")}`,
		);
		expect(stderr).toContain("ultrathink-mcp notion init --parent <page>");
		expect(readFileSync(path, "utf8")).toBe(JSON.stringify(record));
	}, 60_000);

	test("tracking on with a configured team goes on to the tracker", async () => {
		const path = session({ trackEnabled: true }, { linear: { team: "Acme" } });
		const { code, stderr } = await run("track", "complete", "--state", path);
		expect(code).toBe(1);
		expect(stderr).toContain("no tracker credentials");
	}, 60_000);

	/** Live refs holding one Linear issue per node id. */
	const refsFor = (...nodes: string[]): TrackingRefs => ({
		graphId: "ut-test",
		status: "partial",
		linear: {
			nodes: Object.fromEntries(
				nodes.map((n) => [
					n,
					{ id: n, identifier: n.toUpperCase(), url: `https://linear.app/${n}`, title: n },
				]),
			),
			steps: {},
		},
		notion: { nodes: {}, steps: {} },
		errors: [],
		updatedAt: 9,
	});

	async function inProcess(
		path: string,
		tracker: Tracker,
	): Promise<{ code: number; stdout: string; stderr: string }> {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const writes = { out: process.stdout.write, err: process.stderr.write };
		process.stdout.write = ((chunk: string | Uint8Array) =>
			stdout.push(String(chunk)) > 0) as unknown as typeof process.stdout.write;
		process.stderr.write = ((chunk: string | Uint8Array) =>
			stderr.push(String(chunk)) > 0) as unknown as typeof process.stderr.write;
		let code: number;
		try {
			code = await main(["track", "complete", "--state", path], { tracker: () => tracker });
		} finally {
			process.stdout.write = writes.out;
			process.stderr.write = writes.err;
		}
		return { code, stdout: stdout.join(""), stderr: stderr.join("") };
	}

	test("hands the tracker the record's degraded fills and checkpoints every created row into the record while it runs", async () => {
		const path = session(undefined, undefined);
		writeFileSync(
			path,
			JSON.stringify({ ...record, degraded: ["uplift", "fill:n2", "fill:n4", "clarify"] }),
		);
		const seen: {
			degradedNodes?: readonly string[];
			afterFirst?: string[];
			afterSecond?: string[];
		} = {};
		const nodesInRecord = (): string[] =>
			Object.keys(
				(JSON.parse(readFileSync(path, "utf8")) as SessionRecord).tracking?.linear.nodes ?? {},
			);
		const tracker: Tracker = async (input) => {
			seen.degradedNodes = input.degradedNodes;
			input.onRef?.(refsFor("n1"));
			seen.afterFirst = nodesInRecord();
			input.onRef?.(refsFor("n2"));
			seen.afterSecond = nodesInRecord();
			return { ...refsFor("n1", "n2"), status: "complete" };
		};
		const result = await inProcess(path, tracker);
		expect(result.code).toBe(0);
		expect(seen.degradedNodes).toEqual(["n2", "n4"]);
		expect(seen.afterFirst).toEqual(["n1"]);
		expect(seen.afterSecond?.sort()).toEqual(["n1", "n2"]);
		const final = JSON.parse(readFileSync(path, "utf8")) as SessionRecord;
		expect(final.tracking?.status).toBe("complete");
		expect(final.degraded).toEqual(["uplift", "fill:n2", "fill:n4", "clarify"]);
	});

	test("a checkpoint for a plan the record no longer holds is skipped, and the final write still reports the newer plan", async () => {
		const path = session(undefined, undefined);
		const tracker: Tracker = async (input) => {
			// The record is replaced under the tracker by a newer plan: its checkpoint declines silently, the run still finishes.
			writeFileSync(
				path,
				JSON.stringify({ ...record, plan: { ...record.plan, graphId: "ut-other" } }),
			);
			input.onRef?.(refsFor("n1"));
			return { ...refsFor("n1"), status: "complete" };
		};
		const result = await inProcess(path, tracker);
		expect(result.stderr).toContain("newer plan");
		expect(result.code).toBe(1);
		expect(JSON.parse(readFileSync(path, "utf8")).tracking).toBeUndefined();
	});
});

describe("session mark", () => {
	const record: SessionRecord = {
		sessionId: "s1",
		at: 1,
		host: "hermes",
		result: { xml: "<BUILD_PROMPT/>", original: "ship it", root: "/repo", source: "llm" },
		skill: { name: "gsd-quick", source: "slash" },
	};

	function session(value: unknown): string {
		mkdirSync(join(root, "state", "sessions"), { recursive: true });
		const path = join(root, "state", "sessions", "s1.json");
		writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
		return path;
	}

	test("kicked-off sets kickedOff, keeps every other field, and prints nothing", async () => {
		const path = session(record);
		const { code, stdout, stderr } = await run("session", "mark", "--state", path, "kicked-off");
		expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ...record, kickedOff: true });
	}, 60_000);

	test("synced sets synced without clearing an earlier kickedOff, whatever the argument order", async () => {
		const path = session({ ...record, kickedOff: true });
		const { code } = await run("session", "mark", "synced", "--state", path);
		expect(code).toBe(0);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			...record,
			kickedOff: true,
			synced: true,
		});
	}, 60_000);

	test("keeps a ship update written just before it and rewrites the record owner-only with no lock or temporary file left", async () => {
		const path = session(record);
		chmodSync(path, 0o644);
		expect(writeShip(path, { phase: "pr-open", nudgedAt: 9 }, 5)?.phase).toBe("pr-open");
		expect((await run("session", "mark", "--state", path, "kicked-off")).code).toBe(0);
		const saved = JSON.parse(readFileSync(path, "utf8")) as SessionRecord;
		expect(saved.kickedOff).toBe(true);
		expect(saved.ship).toEqual({ phase: "pr-open", rounds: [], nudgedAt: 9, updatedAt: 5 });
		if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readdirSync(join(root, "state", "sessions"))).toEqual(["s1.json"]);
	}, 60_000);

	test("marks racing with ship writes lose neither: every mark and every attempt survives", async () => {
		const path = session(record);
		const children = Array.from({ length: 8 }, (_, i) =>
			Bun.spawn(
				[
					process.execPath,
					CLI,
					"session",
					"mark",
					"--state",
					path,
					i % 2 === 0 ? "kicked-off" : "synced",
				],
				{
					cwd: root,
					env: {
						PATH: process.env.PATH,
						HOME: join(root, "home"),
						XDG_CONFIG_HOME: join(root, "xdg"),
						CLAUDE_CONFIG_DIR: join(root, "claude"),
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			),
		);
		// A long lock wait, as the children use: a lock timeout would run an update unlocked and lose a mark or an attempt.
		const lock = { timeoutMs: 120_000 };
		for (let i = 0; i < 40; i++) {
			expect(
				appendAttempts(
					path,
					[{ at: i, step: "review", headSha: "abc", outcome: "waiting" }],
					i,
					lock,
				),
			).toBeDefined();
		}
		expect(await Promise.all(children.map((child) => child.exited))).toEqual(
			Array<number>(8).fill(0),
		);
		const saved = JSON.parse(readFileSync(path, "utf8")) as SessionRecord;
		expect(saved.kickedOff).toBe(true);
		expect(saved.synced).toBe(true);
		expect(saved.ship?.attempts).toHaveLength(40);
		expect(readdirSync(join(root, "state", "sessions"))).toEqual(["s1.json"]);
	}, 180_000);

	test("an unknown, missing or doubled mark is a usage error and leaves the file alone", async () => {
		const path = session(record);
		for (const marks of [["kickedOff"], [], ["kicked-off", "synced"]]) {
			const { code, stderr } = await run("session", "mark", "--state", path, ...marks);
			expect(code).toBe(2);
			expect(stderr).toContain("session mark needs one of kicked-off, synced");
			expect(stderr).toContain("ultrathink-mcp session mark --state");
		}
		expect(readFileSync(path, "utf8")).toBe(JSON.stringify(record));
	}, 60_000);

	test("a missing or unreadable session file exits 1 with one line and writes nothing", async () => {
		const missing = join(root, "state", "sessions", "gone.json");
		const gone = await run("session", "mark", "--state", missing, "kicked-off");
		expect(gone.code).toBe(1);
		expect(gone.stderr).toBe(`ultrathink-mcp: cannot read session record: ${missing}\n`);
		expect(existsSync(missing)).toBe(false);
		for (const garbage of ["{not json", "null", JSON.stringify({ sessionId: "s1" })]) {
			const path = session(garbage);
			const { code, stderr } = await run("session", "mark", "--state", path, "kicked-off");
			expect(code).toBe(1);
			expect(stderr).toBe(`ultrathink-mcp: cannot read session record: ${path}\n`);
			expect(readFileSync(path, "utf8")).toBe(garbage);
		}
	}, 60_000);
});

describe("auth login redirect", () => {
	const DNS = "vps.example.ts.net";
	const sshEnv = { SSH_CONNECTION: "198.51.100.4 51234 203.0.113.7 22", USER: "alice" };
	const SERVE = [
		"tailscale",
		"serve",
		"--bg",
		"--https=443",
		"--set-path=/ultrathink-oauth",
		"http://127.0.0.1:8765",
	];

	/** A host where Tailscale is running with HTTPS certificates; `serveExit` is what `tailscale serve` returns. */
	function tailnetHost(serveExit = 0): { run: Run; calls: string[][] } {
		const calls: string[][] = [];
		const status = JSON.stringify({
			BackendState: "Running",
			Self: { DNSName: `${DNS}.` },
			CertDomains: [DNS],
		});
		return {
			calls,
			run: (argv) => {
				calls.push(argv);
				return argv[1] === "status"
					? { exitCode: 0, stdout: status }
					: { exitCode: serveExit, stdout: "" };
			},
		};
	}

	test("over SSH on a tailnet host without the opt-in, no tailscale command runs and the loopback route is used", () => {
		const { run, calls } = tailnetHost();
		const { plan, mount } = prepareRedirect({ args: [], env: sshEnv, port: 8765, run });
		expect(calls).toEqual([]);
		expect(mount).toBeUndefined();
		expect(plan).toMatchObject({
			mode: "loopback",
			redirectUri: "http://127.0.0.1:8765/callback",
			remote: true,
		});
		const hint = plan.hint.join("\n");
		expect(hint).toContain("ssh -L 8765:127.0.0.1:8765 alice@203.0.113.7");
		expect(hint).toContain("pasting the redirected URL");
		expect(hint).toContain("--tailscale");
	});

	test("--tailscale or ULTRATHINK_OAUTH_TAILSCALE=1 mounts the tailscale serve route", () => {
		const cases: [string[], Record<string, string>][] = [
			[["--tailscale"], sshEnv],
			[[], { ...sshEnv, ULTRATHINK_OAUTH_TAILSCALE: "1" }],
		];
		for (const [args, env] of cases) {
			const { run, calls } = tailnetHost();
			const { plan, mount } = prepareRedirect({ args, env, port: 8765, run });
			expect(calls).toEqual([["tailscale", "status", "--json"], SERVE]);
			expect(mount).toEqual({
				https: 443,
				path: "/ultrathink-oauth",
				target: "http://127.0.0.1:8765",
			});
			expect(plan).toMatchObject({
				mode: "tailscale",
				redirectUri: `https://${DNS}/ultrathink-oauth/callback`,
			});
		}
	});

	test("ULTRATHINK_OAUTH_TAILSCALE other than 1 is not an opt-in", () => {
		const { run, calls } = tailnetHost();
		const { plan } = prepareRedirect({
			args: [],
			env: { ...sshEnv, ULTRATHINK_OAUTH_TAILSCALE: "0" },
			port: 8765,
			run,
		});
		expect(calls).toEqual([]);
		expect(plan.mode).toBe("loopback");
	});

	test("an explicit redirect wins over --tailscale and runs no tailscale command", () => {
		const { run, calls } = tailnetHost();
		const { plan, mount } = prepareRedirect({
			args: ["--tailscale", "--redirect", "https://auth.example.com/cb"],
			env: sshEnv,
			port: 8765,
			run,
		});
		expect(calls).toEqual([]);
		expect(mount).toBeUndefined();
		expect(plan).toMatchObject({ mode: "override", redirectUri: "https://auth.example.com/cb" });
	});

	test("a failed tailscale serve falls back to the loopback route and reports why", () => {
		const { run, calls } = tailnetHost(1);
		const { plan, mount } = prepareRedirect({
			args: ["--tailscale"],
			env: sshEnv,
			port: 8765,
			run,
		});
		expect(calls).toEqual([["tailscale", "status", "--json"], SERVE]);
		expect(mount).toBeUndefined();
		expect(plan).toMatchObject({ mode: "loopback", redirectUri: "http://127.0.0.1:8765/callback" });
		expect(plan.mount).toBeUndefined();
		expect(plan.hint[0]).toContain("could not be set up");
		expect(plan.hint.join("\n")).toContain("ssh -L 8765:127.0.0.1:8765 alice@203.0.113.7");
	});

	test("the usage text lists --tailscale for auth login", async () => {
		const { code, stderr } = await run("auth", "login");
		expect(code).toBe(2);
		expect(stderr).toContain(
			"auth login <provider> [--port <n>] [--redirect <url>] [--tailscale] [--no-listen]",
		);
	}, 60_000);
});

describe("openrouter API-key provider", () => {
	const K = "sk-or-v1-UTTESTKEY-0123456789abcdef";
	const REFUSAL =
		"ultrathink-mcp: openrouter is an API-key provider, not an MCP server: store its key with ultrathink-mcp auth set-key openrouter --stdin";
	const store = (): string => join(root, "credentials.json");
	const storeKey = (): void =>
		writeStore(store(), {
			version: 1,
			providers: { openrouter: { kind: "api_key", apiKey: K, updatedAt: 1 } },
		});
	const noLeak = (...outputs: string[]): void => {
		for (const output of outputs) {
			expect(output).not.toContain(K);
			expect(output).not.toContain("Bearer sk-or-");
		}
	};

	test("set-key --stdin stores the key 0600 and prints only its length", async () => {
		const { code, stdout, stderr } = await runWith(
			{ stdin: `${K}\n` },
			"auth",
			"set-key",
			"openrouter",
			"--stdin",
			"--no-verify",
		);
		expect(code).toBe(0);
		expect(stdout).toBe(
			"openrouter: api key stored (35 chars)\nJev reads it from the credential store first, then ULTRATHINK_OPENROUTER_KEY.\n",
		);
		noLeak(stdout, stderr);
		expect(statSync(store()).mode & 0o777).toBe(0o600);
		expect(resolveOpenRouterKey(store(), {})).toEqual({ key: K, source: "store" });
	}, 60_000);

	test("set-key --env-file --var stores the key from an env file", async () => {
		const file = join(root, "openrouter.env");
		writeFileSync(file, `# keys\nULTRATHINK_OPENROUTER_KEY=${K}\n`);
		const { code, stdout, stderr } = await run(
			"auth",
			"set-key",
			"openrouter",
			"--env-file",
			file,
			"--var",
			"ULTRATHINK_OPENROUTER_KEY",
			"--no-verify",
		);
		expect(code).toBe(0);
		expect(stdout).toBe(
			"openrouter: api key stored (35 chars)\nJev reads it from the credential store first, then ULTRATHINK_OPENROUTER_KEY.\n",
		);
		noLeak(stdout, stderr);
		expect(statSync(store()).mode & 0o777).toBe(0o600);
		expect(resolveOpenRouterKey(store(), {})).toEqual({ key: K, source: "store" });
	}, 60_000);

	test("auth status lists openrouter by key length, or as not configured, never the key", async () => {
		const empty = await run("auth", "status");
		expect(empty.code).toBe(0);
		expect(empty.stdout.split("\n")).toContain("openrouter  none  not ready  not configured");
		storeKey();
		const stored = await run("auth", "status");
		expect(stored.code).toBe(0);
		expect(stored.stdout.split("\n")).toContain(
			"openrouter  api_key  ready  api key set (35 chars)",
		);
		noLeak(stored.stdout, stored.stderr);
	}, 60_000);

	test("auth logout openrouter removes only its key", async () => {
		writeStore(store(), {
			version: 1,
			providers: {
				openrouter: { kind: "api_key", apiKey: K, updatedAt: 1 },
				linear: { kind: "api_key", apiKey: "lin_api_x", updatedAt: 1 },
			},
		});
		const { code, stdout } = await run("auth", "logout", "openrouter");
		expect(code).toBe(0);
		expect(stdout).toBe("openrouter: logged out\n");
		expect(Object.keys(readStore(store()).providers)).toEqual(["linear"]);
	}, 60_000);

	test.each<string[]>([
		["serve", "openrouter"],
		["check", "openrouter"],
		["auth", "login", "openrouter"],
	])(
		"%s … openrouter is a usage error that names set-key, with no relay, connection or login",
		async (...args) => {
			storeKey();
			const before = readFileSync(store(), "utf8");
			const { code, stdout, stderr } = await run(...args);
			expect(code).toBe(2);
			expect(stderr.split("\n")[0]).toBe(REFUSAL);
			expect(stderr).toContain("usage:\n");
			expect(stdout).toBe("");
			noLeak(stdout, stderr);
			expect(readFileSync(store(), "utf8")).toBe(before);
		},
		60_000,
	);

	test("the usage text says openrouter, hindsight, ragflow, coderabbit and plane are API-key only", async () => {
		const { stderr } = await run("auth", "set-key");
		expect(stderr).toContain(
			"  ultrathink-mcp auth set-key <provider> (--stdin | --env-file <path> --var <NAME>)\n  (openrouter, hindsight, ragflow, coderabbit and plane are API-key only: set-key, status and logout; never serve, check or login)\n",
		);
	}, 60_000);

	describe("check in process", () => {
		let savedStore: string | undefined;
		beforeEach(() => {
			savedStore = process.env.ULTRATHINK_MCP_STORE;
			process.env.ULTRATHINK_MCP_STORE = store();
			storeKey();
		});
		afterEach(() => {
			if (savedStore === undefined) delete process.env.ULTRATHINK_MCP_STORE;
			else process.env.ULTRATHINK_MCP_STORE = savedStore;
		});

		/** main() with stdout/stderr captured and every provider check recorded instead of connecting. */
		async function check(
			argv: string[],
		): Promise<{ code: number; stdout: string; stderr: string; attempted: McpProviderId[] }> {
			const attempted: McpProviderId[] = [];
			const stdout: string[] = [];
			const stderr: string[] = [];
			const writes = { out: process.stdout.write, err: process.stderr.write };
			process.stdout.write = ((chunk: string | Uint8Array) =>
				stdout.push(String(chunk)) > 0) as unknown as typeof process.stdout.write;
			process.stderr.write = ((chunk: string | Uint8Array) =>
				stderr.push(String(chunk)) > 0) as unknown as typeof process.stderr.write;
			let code: number;
			try {
				code = await main(argv, {
					checkOne: async (id) => {
						attempted.push(id);
						return 3;
					},
				});
			} finally {
				process.stdout.write = writes.out;
				process.stderr.write = writes.err;
			}
			return { code, stdout: stdout.join(""), stderr: stderr.join(""), attempted };
		}

		test("check with no ids connects to the MCP servers only, never openrouter", async () => {
			const result = await check(["check"]);
			expect(result.code).toBe(0);
			expect(result.attempted).toEqual(["notion", "linear", "greptile"]);
			expect(result.stdout).toBe("notion: OK 3 tools\nlinear: OK 3 tools\ngreptile: OK 3 tools\n");
			expect(result.stdout).not.toContain("openrouter");
			noLeak(result.stdout, result.stderr);
		});

		test("check openrouter, alone or among MCP ids, fails before any connection attempt", async () => {
			for (const argv of [
				["check", "openrouter"],
				["check", "linear", "openrouter"],
			]) {
				const result = await check(argv);
				expect(result.code).toBe(2);
				expect(result.attempted).toEqual([]);
				expect(result.stderr.split("\n")[0]).toBe(REFUSAL);
				noLeak(result.stdout, result.stderr);
			}
		});
	});
});

describe.each([
	{ id: "hindsight", envVar: "HINDSIGHT_API_KEY", key: "hs-UTTESTKEY-0123456789abcdef" },
	{ id: "ragflow", envVar: "RAGFLOW_API_KEY", key: "ragflow-UTTESTKEY-0123456789abcdef" },
	{ id: "coderabbit", envVar: "CODERABBIT_API_KEY", key: "cr-UTTESTKEY-0123456789abcdef" },
	{ id: "plane", envVar: "PLANE_API_KEY", key: "plane-UTTESTKEY-0123456789abcdef" },
] as const)("$id API-key provider", ({ id, envVar, key }) => {
	const refusal = `ultrathink-mcp: ${id} is an API-key provider, not an MCP server: store its key with ultrathink-mcp auth set-key ${id} --stdin`;
	const store = (): string => join(root, "credentials.json");
	const storeKey = (): void =>
		writeStore(store(), {
			version: 1,
			providers: { [id]: { kind: "api_key", apiKey: key, updatedAt: 1 } },
		});
	const noLeak = (...outputs: string[]): void => {
		for (const output of outputs) expect(output).not.toContain(key);
	};

	test("set-key --stdin stores the key 0600 and prints only its length", async () => {
		const { code, stdout, stderr } = await runWith(
			{ stdin: `${key}\n` },
			"auth",
			"set-key",
			id,
			"--stdin",
		);
		expect(code).toBe(0);
		expect(stdout).toBe(`${id}: api key stored (${key.length} chars)\n`);
		noLeak(stdout, stderr);
		expect(statSync(store()).mode & 0o777).toBe(0o600);
		expect(readStore(store()).providers[id]).toMatchObject({ kind: "api_key", apiKey: key });
	}, 60_000);

	test("set-key --env-file --var stores the key from an env file", async () => {
		const file = join(root, `${id}.env`);
		writeFileSync(file, `# keys\nexport ${envVar}="${key}"\n`);
		const { code, stdout, stderr } = await run(
			"auth",
			"set-key",
			id,
			"--env-file",
			file,
			"--var",
			envVar,
		);
		expect(code).toBe(0);
		expect(stdout).toBe(`${id}: api key stored (${key.length} chars)\n`);
		noLeak(stdout, stderr);
		expect(readStore(store()).providers[id]).toMatchObject({ kind: "api_key", apiKey: key });
	}, 60_000);

	test("auth status lists it by key length, or as not configured, never the key", async () => {
		const empty = await run("auth", "status");
		expect(empty.code).toBe(0);
		expect(empty.stdout.split("\n")).toContain(`${id}  none  not ready  not configured`);
		storeKey();
		const stored = await run("auth", "status");
		expect(stored.code).toBe(0);
		expect(stored.stdout.split("\n")).toContain(
			`${id}  api_key  ready  api key set (${key.length} chars)`,
		);
		noLeak(stored.stdout, stored.stderr);
	}, 60_000);

	test("auth logout removes only its key", async () => {
		writeStore(store(), {
			version: 1,
			providers: {
				[id]: { kind: "api_key", apiKey: key, updatedAt: 1 },
				linear: { kind: "api_key", apiKey: "lin_api_x", updatedAt: 1 },
			},
		});
		const { code, stdout } = await run("auth", "logout", id);
		expect(code).toBe(0);
		expect(stdout).toBe(`${id}: logged out\n`);
		expect(Object.keys(readStore(store()).providers)).toEqual(["linear"]);
	}, 60_000);

	test.each<string[]>([["serve"], ["check"], ["auth", "login"]])(
		"%s is a usage error that names set-key, with no relay, connection or login",
		async (...head) => {
			storeKey();
			const before = readFileSync(store(), "utf8");
			const args = head.length === 1 ? [head[0] as string, id] : [...head, id];
			const { code, stdout, stderr } = await run(...args);
			expect(code).toBe(2);
			expect(stderr.split("\n")[0]).toBe(refusal);
			expect(stderr).toContain("usage:\n");
			expect(stdout).toBe("");
			noLeak(stdout, stderr);
			expect(readFileSync(store(), "utf8")).toBe(before);
		},
		60_000,
	);
});

describe("check through the real client", () => {
	test("counts the tools of every tools/list page, following nextCursor until none is left", async () => {
		const storePath = join(root, "credentials.json");
		writeStore(storePath, {
			version: 1,
			providers: { linear: { kind: "api_key", apiKey: "lin_api_UTTESTKEY", updatedAt: 1 } },
		});
		const cursors: Array<string | undefined> = [];
		const stubFetch = (async (_url: unknown, init?: RequestInit) => {
			const rpc = JSON.parse(String(init?.body)) as {
				id?: number;
				method: string;
				params?: { cursor?: string };
			};
			if (rpc.id === undefined) return new Response(null, { status: 202 });
			let result: Record<string, unknown> = { protocolVersion: "2025-06-18", capabilities: {} };
			if (rpc.method === "tools/list") {
				cursors.push(rpc.params?.cursor);
				result =
					rpc.params?.cursor === undefined
						? { tools: [{ name: "a" }, { name: "b" }], nextCursor: "page-2" }
						: { tools: [{ name: "c" }] };
			}
			return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
		}) as unknown as typeof fetch;
		expect(await checkOne("linear", { storePath, fetch: stubFetch })).toBe(3);
		expect(cursors).toEqual([undefined, "page-2"]);
	});
});

describe("auth login stdin wait", () => {
	test("a stdin read error with no callback listener rejects the wait with that error", async () => {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.error(new Error("stdin broke"));
			},
		});
		const rejections: unknown[] = [];
		await feedLoginInput(stream, new AbortController().signal, false, {
			resolve() {
				// reason: this test only records rejections; a resolved line is not under test here
			},
			reject: (reason) => {
				rejections.push(reason);
			},
		});
		expect(rejections).toHaveLength(1);
		expect((rejections[0] as Error).message).toBe("stdin broke");
	});
});

describe("auth status reviewer line", () => {
	/** The user config the CLI subprocess reads: $XDG_CONFIG_HOME/ultrathink/config.json under `root`. */
	const writeReviewer = (reviewer: string): void => {
		const dir = join(root, "xdg", "ultrathink");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "config.json"), JSON.stringify({ ship: { reviewer } }));
	};
	const storeKey = (provider: "greptile" | "coderabbit", apiKey: string): void =>
		writeStore(join(root, "credentials.json"), {
			version: 1,
			providers: { [provider]: { kind: "api_key", apiKey, updatedAt: 1 } },
		});
	const lastLine = (stdout: string): string => stdout.trimEnd().split("\n").at(-1) ?? "";

	test("greptile reviewer reports the greptile provider's readiness as the final line", async () => {
		writeReviewer("greptile");
		const empty = await run("auth", "status");
		expect(empty.code).toBe(0);
		expect(empty.stdout.split("\n")).toContain("greptile  none  not ready  not configured");
		expect(lastLine(empty.stdout)).toBe("reviewer: greptile  not ready  not configured");
		storeKey("greptile", "greptile-test-key");
		const stored = await run("auth", "status");
		expect(stored.code).toBe(0);
		expect(lastLine(stored.stdout)).toBe("reviewer: greptile  ready  api key set (17 chars)");
	}, 60_000);

	test("coderabbit reviewer reports the coderabbit key provider's readiness as the final line", async () => {
		writeReviewer("coderabbit");
		const empty = await run("auth", "status");
		expect(empty.code).toBe(0);
		expect(lastLine(empty.stdout)).toBe("reviewer: coderabbit  not ready  not configured");
		storeKey("coderabbit", "coderabbit-key");
		const stored = await run("auth", "status");
		expect(stored.code).toBe(0);
		expect(lastLine(stored.stdout)).toBe("reviewer: coderabbit  ready  api key set (14 chars)");
	}, 60_000);

	test("none and claude reviewers need no credential on the final line", async () => {
		writeReviewer("none");
		const none = await run("auth", "status");
		expect(none.code).toBe(0);
		expect(lastLine(none.stdout)).toBe("reviewer: none  no credential required");
		writeReviewer("claude");
		const claude = await run("auth", "status");
		expect(claude.code).toBe(0);
		expect(lastLine(claude.stdout)).toBe("reviewer: claude  no credential required");
	}, 60_000);

	test("auth status --json adds the reviewer without changing the provider entries", async () => {
		writeReviewer("coderabbit");
		storeKey("coderabbit", "coderabbit-key");
		const { code, stdout } = await run("auth", "status", "--json");
		expect(code).toBe(0);
		const parsed = JSON.parse(stdout) as {
			providers: { provider: string; kind: string; ready: boolean; detail: string }[];
			store: string;
			reviewer: { reviewer: string; ready: boolean | null; detail: string };
		};
		expect(parsed.store).toBe(join(root, "credentials.json"));
		expect(parsed.providers).toContainEqual({
			provider: "coderabbit",
			kind: "api_key",
			ready: true,
			detail: "api key set (14 chars)",
		});
		expect(parsed.reviewer).toEqual({
			reviewer: "coderabbit",
			ready: true,
			detail: "api key set (14 chars)",
		});
	}, 60_000);
});
