// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run } from "../ship/types.ts";
import { parseGitRemote, runKbCli, type KbCliDeps } from "./cli.ts";
import type { KbFetch } from "./lifecycle.ts";

const SHA = "abc1234deadbeef";
const FIXED_NOW = new Date("2026-12-05T00:00:00.000Z");

/** Catalog + docs in the real WikiCatalogResponse / WikiDocResponse JSON shapes. */
const CATALOG = JSON.stringify({
	owner: "acme",
	repo: "widgets",
	defaultPath: "overview",
	items: [
		{ title: "Overview", path: "overview", order: 0, hasContent: true, children: [] },
		{ title: "Setup", path: "guide/setup", order: 1, hasContent: true, children: [] },
	],
});

const DOCS: Record<string, string> = {
	overview: "# Overview\n",
	"guide/setup": "# Setup\n",
};

function fakeFetch(opts: { failDocPath?: string; failAll?: boolean; failRepo?: string } = {}): {
	fetch: KbFetch;
	calls: { url: string; headers: Record<string, string> }[];
} {
	const calls: { url: string; headers: Record<string, string> }[] = [];
	const fetchFn: KbFetch = async (url, init) => {
		calls.push({ url, headers: init?.headers ?? {} });
		if (opts.failRepo && url.includes(`/wiki/${opts.failRepo}/`))
			return { status: 500, text: async () => "boom" };
		if (opts.failAll) return { status: 500, text: async () => "boom" };
		if (url.endsWith("/catalog")) return { status: 200, text: async () => CATALOG };
		const path = decodeURIComponent(url.slice(url.indexOf("/doc/") + "/doc/".length));
		if (path === opts.failDocPath) return { status: 500, text: async () => "boom" };
		const content = DOCS[path];
		if (content === undefined) return { status: 404, text: async () => "missing" };
		return { status: 200, text: async () => JSON.stringify({ path, title: path, content }) };
	};
	return { fetch: fetchFn, calls };
}

interface FakeGit {
	branch?: string;
	headSha?: string;
	remote?: string | null;
}

function fakeRun(git: FakeGit = {}): Run {
	return (argv) => {
		const joined = argv.join(" ");
		if (joined === "git rev-parse --abbrev-ref HEAD")
			return { exitCode: 0, stdout: `${git.branch ?? "main"}\n`, stderr: "" };
		if (joined === "git rev-parse HEAD")
			return { exitCode: 0, stdout: `${git.headSha ?? SHA}\n`, stderr: "" };
		if (joined === "git remote get-url origin") {
			if (git.remote === null) return { exitCode: 1, stdout: "", stderr: "No such remote" };
			return {
				exitCode: 0,
				stdout: `${git.remote ?? "git@github.com:acme/widgets.git"}\n`,
				stderr: "",
			};
		}
		return { exitCode: 1, stdout: "", stderr: `unexpected: ${joined}` };
	};
}

function harness(overrides: Partial<KbCliDeps> = {}): {
	deps: KbCliDeps;
	output: () => string;
	errors: () => string;
	dir: string;
} {
	const chunks: string[] = [];
	const errorChunks: string[] = [];
	const root = mkdtempSync(join(tmpdir(), "ultrathink-kb-cli-"));
	const dir = join(root, ".ultrathink", "kb");
	const deps: KbCliDeps = {
		run: fakeRun(),
		fetch: fakeFetch().fetch,
		stdout: (text) => chunks.push(text),
		stderr: (text) => errorChunks.push(text),
		cwd: root,
		now: () => FIXED_NOW,
		...overrides,
		env: { XDG_CONFIG_HOME: join(root, "no-shared-config"), ...(overrides.env ?? {}) },
	};
	return { deps, output: () => chunks.join(""), errors: () => errorChunks.join(""), dir };
}

function snapshot(dir: string): Map<string, string> {
	const files = new Map<string, string>();
	const walk = (current: string, prefix: string): void => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(join(current, entry.name), rel);
			else files.set(rel, readFileSync(join(current, entry.name), "utf8"));
		}
	};
	if (existsSync(dir)) walk(dir, "");
	return files;
}

describe("parseGitRemote", () => {
	test("ssh and https github forms yield org/name", () => {
		expect(parseGitRemote("git@github.com:acme/widgets.git")).toBe("acme/widgets");
		expect(parseGitRemote("git@github.com:acme/widgets")).toBe("acme/widgets");
		expect(parseGitRemote("ssh://git@github.com/acme/widgets.git")).toBe("acme/widgets");
		expect(parseGitRemote("https://github.com/acme/widgets.git")).toBe("acme/widgets");
		expect(parseGitRemote("https://github.com/acme/widgets/")).toBe("acme/widgets");
		expect(parseGitRemote("https://github.com/acme/widgets")).toBe("acme/widgets");
	});

	test("unusable remotes return null", () => {
		expect(parseGitRemote("")).toBeNull();
		expect(parseGitRemote("/local/path/only")).toBeNull();
		expect(parseGitRemote("https://github.com/acme")).toBeNull();
	});
});

describe("runKbCli status", () => {
	test("missing dir reports missing and exits 0", async () => {
		const { deps, output } = harness();
		const code = await runKbCli(["status", "--json"], deps);
		expect(code).toBe(0);
		const parsed = JSON.parse(output()) as { status: string; docCount: number };
		expect(parsed.status).toBe("missing");
		expect(parsed.docCount).toBe(0);
	});

	test("multi-repo registry dir reports fresh with repos and docCount; JSON gains repos", async () => {
		const { deps, output, dir } = harness();
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "kb-state.json"),
			JSON.stringify({
				docCount: 2,
				repos: [
					{ repo: "acme/widgets", branch: "main", headSha: SHA, docCount: 1 },
					{ repo: "acme/gadgets", branch: "main", headSha: "othersha", docCount: 1 },
				],
			}),
		);
		writeFileSync(join(dir, "overview.md"), "# Overview\n");
		writeFileSync(join(dir, "setup.md"), "# Setup\n");
		expect(await runKbCli(["status"], deps)).toBe(0);
		expect(output()).toContain("status: fresh");
		expect(output()).toContain("repos: 2");
		expect(output()).toContain("docCount: 2");
		const chunks: string[] = [];
		expect(
			await runKbCli(["status", "--json"], {
				...deps,
				stdout: (text) => chunks.push(text),
			}),
		).toBe(0);
		const parsed = JSON.parse(chunks.join("")) as {
			status: string;
			docCount: number;
			repos: { repo: string }[];
		};
		expect(parsed.status).toBe("fresh");
		expect(parsed.repos).toHaveLength(2);
		expect(parsed.repos[0]?.repo).toBe("acme/widgets");
	});

	test("status and sync read deps.knowledgeDir when no --dir or env is set", async () => {
		const customDir = join(mkdtempSync(join(tmpdir(), "ultrathink-kb-config-")), "custom-kb");
		const { deps, output, dir } = harness({ knowledgeDir: customDir });
		expect(await runKbCli(["status", "--json"], deps)).toBe(0);
		const missing = JSON.parse(output()) as { status: string; dir: string };
		expect(missing.status).toBe("missing");
		expect(missing.dir).toBe(customDir);

		expect(await runKbCli(["sync", "--repo", "acme/widgets"], deps)).toBe(0);
		expect(readFileSync(join(customDir, "overview.md"), "utf8")).toBe("# Overview\n");
		expect(existsSync(dir)).toBe(false);

		const statusChunks: string[] = [];
		expect(
			await runKbCli(["status", "--json"], { ...deps, stdout: (text) => statusChunks.push(text) }),
		).toBe(0);
		const fresh = JSON.parse(statusChunks.join("")) as { status: string; dir: string };
		expect(fresh.status).toBe("fresh");
		expect(fresh.dir).toBe(customDir);
	});

	test("unknown command and bad flags are usage errors (exit 2)", async () => {
		const { deps, errors } = harness();
		expect(await runKbCli(["bogus"], deps)).toBe(2);
		expect(await runKbCli(["status", "--nope"], deps)).toBe(2);
		expect(await runKbCli(["sync", "--repo", "not-a-repo"], deps)).toBe(2);
		expect(errors()).toContain("usage: ultrathink-kb");
	});
});

describe("runKbCli sync", () => {
	test("syncs using the repo parsed from the ssh origin remote, then status is fresh", async () => {
		const { deps, output, dir } = harness();
		expect(await runKbCli(["sync"], deps)).toBe(0);
		expect(output()).toContain("synced 2 docs for acme/widgets@");
		expect(readFileSync(join(dir, "guide", "setup.md"), "utf8")).toBe("# Setup\n");

		const statusChunks: string[] = [];
		const code = await runKbCli(["status", "--dir", dir, "--json"], {
			...deps,
			stdout: (text) => statusChunks.push(text),
		});
		expect(code).toBe(0);
		const statusResult = JSON.parse(statusChunks.join("")) as { status: string };
		expect(statusResult.status).toBe("fresh");
	});

	test("second sync reports already current", async () => {
		const { deps, output } = harness();
		expect(await runKbCli(["sync"], deps)).toBe(0);
		expect(await runKbCli(["sync"], deps)).toBe(0);
		expect(output()).toContain("already current");
	});

	test("an unparseable origin remote is a usage error naming --repo", async () => {
		const { deps, errors } = harness({ run: fakeRun({ remote: null }) });
		expect(await runKbCli(["sync"], deps)).toBe(2);
		expect(errors()).toContain("--repo");
	});

	test("a 500 mid-sync exits 1 and preserves the previous dir bytes", async () => {
		const ok = harness();
		expect(await runKbCli(["sync"], ok.deps)).toBe(0);
		const before = snapshot(ok.dir);

		const errorChunks: string[] = [];
		const failingDeps: KbCliDeps = {
			...ok.deps,
			run: fakeRun({ headSha: "newsha" }),
			fetch: fakeFetch({ failDocPath: "guide/setup" }).fetch,
			stderr: (text) => errorChunks.push(text),
		};
		const code = await runKbCli(["sync", "--repo", "acme/widgets"], failingDeps);
		expect(code).toBe(1);
		expect(errorChunks.join("")).toContain("500");
		expect(snapshot(ok.dir)).toEqual(before);
	});

	test("a held lock exits 1 naming the holder and writes nothing", async () => {
		const { deps, errors, dir } = harness();
		mkdirSync(join(dir, ".."), { recursive: true });
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, ".sync.lock"), "pid=4242 startedAt=2026-12-05T00:00:00.000Z\n");
		// Point the CLI at this dir explicitly (harness cwd is its parent root).
		const code = await runKbCli(["sync", "--dir", dir, "--repo", "acme/widgets"], deps);
		expect(code).toBe(1);
		expect(errors()).toContain("4242");
		// Nothing added: the dir holds only the other holder's lock, left in place.
		expect(readdirSync(dir).sort()).toEqual([".sync.lock"]);
	});

	test("token env is sent as a bearer header and never leaks into CLI error text", async () => {
		const token = "sekret-token-value";
		const { fetch: fetchFn, calls } = fakeFetch({ failAll: true });
		const { deps, errors, output } = harness({
			fetch: fetchFn,
			env: { ULTRATHINK_KB_TOKEN: token },
		});
		expect(await runKbCli(["sync", "--repo", "acme/widgets"], deps)).toBe(1);
		expect(calls[0]?.headers.authorization).toBe(`Bearer ${token}`);
		expect(errors()).not.toContain(token);
		expect(output()).not.toContain(token);
	});
});

describe("runKbCli reconcile", () => {
	test("on a feature branch it skips with exit 0 and never fetches", async () => {
		const { fetch: fetchFn, calls } = fakeFetch();
		const { deps, output, dir } = harness({
			run: fakeRun({ branch: "feat/thing" }),
			fetch: fetchFn,
		});
		expect(await runKbCli(["reconcile", "--repo", "acme/widgets"], deps)).toBe(0);
		expect(output()).toContain("reconcile skipped: not on main");
		expect(calls).toEqual([]);
		expect(existsSync(dir)).toBe(false);
	});

	test("on main with a stale dir it syncs; once fresh it does not fetch again", async () => {
		const { deps, output, dir } = harness();
		expect(await runKbCli(["sync", "--repo", "acme/widgets"], deps)).toBe(0);

		const moved = fakeFetch();
		const staleDeps: KbCliDeps = {
			...deps,
			run: fakeRun({ branch: "main", headSha: "newsha" }),
			fetch: moved.fetch,
		};
		expect(await runKbCli(["reconcile", "--repo", "acme/widgets"], staleDeps)).toBe(0);
		expect(moved.calls.length).toBeGreaterThan(0);
		const state = JSON.parse(readFileSync(join(dir, "kb-state.json"), "utf8")) as {
			headSha: string;
		};
		expect(state.headSha).toBe("newsha");

		const fresh = fakeFetch();
		expect(
			await runKbCli(["reconcile", "--repo", "acme/widgets"], { ...staleDeps, fetch: fresh.fetch }),
		).toBe(0);
		expect(fresh.calls).toEqual([]);
		expect(output()).toContain("synced 2 docs");
	});

	test("a custom --branch is the reconcile target", async () => {
		const { deps, output } = harness({ run: fakeRun({ branch: "release" }) });
		expect(
			await runKbCli(["reconcile", "--branch", "release", "--repo", "acme/widgets"], deps),
		).toBe(0);
		expect(output()).toContain("synced 2 docs");
	});

	test("a fresh multi-repo registry dir is already fresh and never single-repo synced", async () => {
		const { fetch: fetchFn, calls } = fakeFetch();
		const { deps, output, dir } = harness({ fetch: fetchFn });
		mkdirSync(dir, { recursive: true });
		const registry = {
			docCount: 1,
			repos: [{ repo: "acme/widgets", branch: "main", headSha: SHA, docCount: 1 }],
		};
		writeFileSync(join(dir, "kb-state.json"), JSON.stringify(registry));
		writeFileSync(join(dir, "overview.md"), "# Overview\n");
		expect(await runKbCli(["reconcile", "--repo", "acme/widgets"], deps)).toBe(0);
		expect(output()).toContain("already fresh");
		expect(calls).toEqual([]);
		expect(JSON.parse(readFileSync(join(dir, "kb-state.json"), "utf8"))).toEqual(registry);
	});

	test("a stale multi-repo registry without a manifest instructs sync --all and fetches nothing", async () => {
		const { fetch: fetchFn, calls } = fakeFetch();
		const { deps, output, dir } = harness({ fetch: fetchFn });
		mkdirSync(dir, { recursive: true });
		const registry = {
			docCount: 1,
			repos: [{ repo: "acme/widgets", branch: "main", headSha: "oldsha", docCount: 1 }],
		};
		writeFileSync(join(dir, "kb-state.json"), JSON.stringify(registry));
		writeFileSync(join(dir, "overview.md"), "# Overview\n");
		expect(await runKbCli(["reconcile", "--repo", "acme/widgets"], deps)).toBe(0);
		expect(output()).toContain("bin/ultrathink-kb sync --all --manifest");
		expect(calls).toEqual([]);
		expect(JSON.parse(readFileSync(join(dir, "kb-state.json"), "utf8"))).toEqual(registry);
		expect(existsSync(join(dir, "acme--widgets"))).toBe(false);
	});

	test("single-repo sync over a multi-repo registry refuses and fetches nothing", async () => {
		const { fetch: fetchFn, calls } = fakeFetch();
		const { deps, errors, dir } = harness({ fetch: fetchFn });
		mkdirSync(dir, { recursive: true });
		const registry = {
			docCount: 1,
			repos: [{ repo: "acme/widgets", branch: "main", headSha: "oldsha", docCount: 1 }],
		};
		writeFileSync(join(dir, "kb-state.json"), JSON.stringify(registry));
		writeFileSync(join(dir, "overview.md"), "# Overview\n");
		expect(await runKbCli(["sync", "--repo", "acme/widgets"], deps)).toBe(1);
		expect(errors()).toContain("refusing single-repo sync over multi-repo KB");
		expect(calls).toEqual([]);
		expect(JSON.parse(readFileSync(join(dir, "kb-state.json"), "utf8"))).toEqual(registry);
		expect(readFileSync(join(dir, "overview.md"), "utf8")).toBe("# Overview\n");
	});

	test("a stale multi-repo registry with --manifest runs sync --all instead of a single-repo sync", async () => {
		const { deps, output, dir } = harness();
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "kb-state.json"),
			JSON.stringify({
				docCount: 1,
				repos: [{ repo: "acme/widgets", branch: "main", headSha: "oldsha", docCount: 1 }],
			}),
		);
		writeFileSync(join(dir, "overview.md"), "# Overview\n");
		const manifestDir = join(dir, "..", "..", "kb");
		mkdirSync(manifestDir, { recursive: true });
		writeFileSync(
			join(manifestDir, "repos.json"),
			JSON.stringify({ repos: [{ repo: "acme/widgets", branch: "main" }] }),
		);
		expect(await runKbCli(["reconcile", "--manifest", "kb/repos.json"], deps)).toBe(0);
		expect(output()).toContain("sync --all:");
		const rootState = JSON.parse(readFileSync(join(dir, "kb-state.json"), "utf8")) as {
			repos: { repo: string; branch: string; headSha: string; docCount: number }[];
		};
		expect(rootState.repos).toEqual([
			{ repo: "acme/widgets", branch: "main", headSha: SHA, docCount: 2 },
		]);
		expect(existsSync(join(dir, "acme--widgets", "overview.md"))).toBe(true);
	});

	test("reconcile --manifest with --repo is a usage error and fetches nothing", async () => {
		const { fetch: fetchFn, calls } = fakeFetch();
		const { deps, errors } = harness({ fetch: fetchFn });
		expect(
			await runKbCli(["reconcile", "--manifest", "kb/repos.json", "--repo", "acme/widgets"], deps),
		).toBe(2);
		expect(errors()).toContain("--manifest conflicts with --repo");
		expect(calls).toEqual([]);
	});
});

describe("runKbCli sync --all", () => {
	function writeManifest(dir: string, repos: unknown[], name = join("kb", "repos.json")): string {
		const path = join(dir, "..", "..", name);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, JSON.stringify({ repos }));
		return path;
	}

	test("syncs every manifest repo into per-repo subdirs and skips null-branch repos", async () => {
		const { deps, output, errors, dir } = harness();
		writeManifest(dir, [
			{ repo: "acme/widgets", branch: "main" },
			{ repo: "acme/gadgets", branch: null },
			{ repo: "other/tools", branch: "main" },
		]);
		expect(await runKbCli(["sync", "--all"], deps)).toBe(0);
		expect(errors()).toBe("");
		expect(output()).toContain("synced 2 docs for acme/widgets");
		expect(output()).toContain("synced 2 docs for other/tools");
		expect(output()).toContain("skipped acme/gadgets");
		expect(output()).toContain("sync --all: 2 synced, 0 failed, 1 skipped, 4 docs");
		expect(readFileSync(join(dir, "acme--widgets", "overview.md"), "utf8")).toBe("# Overview\n");
		expect(readFileSync(join(dir, "other--tools", "guide", "setup.md"), "utf8")).toBe("# Setup\n");
		expect(existsSync(join(dir, "acme--gadgets"))).toBe(false);
		const index = readFileSync(join(dir, "index.md"), "utf8");
		expect(index).toContain("## other/tools (2 docs)");
		expect(index).toContain("- Overview -> [`other--tools/overview.md`](other--tools/overview.md)");
		const state = JSON.parse(readFileSync(join(dir, "kb-state.json"), "utf8")) as {
			docCount: number;
			repos: { repo: string; branch: string; headSha: string; docCount: number }[];
		};
		expect(state.docCount).toBe(4);
		expect(state.repos).toEqual([
			{ repo: "acme/widgets", branch: "main", headSha: SHA, docCount: 2 },
			{ repo: "other/tools", branch: "main", headSha: SHA, docCount: 2 },
		]);
		expect(Object.keys(state).sort()).toEqual(["docCount", "repos"]);
	});

	test("--manifest selects the manifest and --all conflicts with --repo", async () => {
		const { deps, output, errors, dir } = harness();
		const manifest = writeManifest(
			dir,
			[{ repo: "acme/widgets", branch: "main" }],
			join("custom", "repos.json"),
		);
		expect(await runKbCli(["sync", "--all", "--repo", "acme/widgets"], deps)).toBe(2);
		expect(errors()).toContain("--all conflicts with --repo");
		expect(await runKbCli(["sync", "--manifest", manifest], deps)).toBe(2);
		expect(errors()).toContain("--manifest only applies with --all");
		expect(await runKbCli(["sync", "--all", "--manifest", manifest], deps)).toBe(0);
		expect(output()).toContain("synced 2 docs for acme/widgets");
		expect(existsSync(join(dir, "acme--widgets", "overview.md"))).toBe(true);
	});

	test("a failing repo exits 1, is listed, and does not abort the rest", async () => {
		const { deps, output, errors, dir } = harness({
			fetch: fakeFetch({ failRepo: "acme/broken" }).fetch,
		});
		writeManifest(dir, [
			{ repo: "acme/broken", branch: "main" },
			{ repo: "acme/widgets", branch: "main" },
		]);
		expect(await runKbCli(["sync", "--all"], deps)).toBe(1);
		expect(errors()).toContain("acme/broken");
		expect(output()).toContain("synced 2 docs for acme/widgets");
		expect(output()).toContain("sync --all: 1 synced, 1 failed, 0 skipped, 2 docs");
		expect(existsSync(join(dir, "acme--widgets", "overview.md"))).toBe(true);
		expect(existsSync(join(dir, "acme--broken"))).toBe(false);
	});

	test("a missing manifest is a usage error exit 2", async () => {
		const { deps, errors } = harness();
		expect(await runKbCli(["sync", "--all"], deps)).toBe(2);
		expect(errors()).toContain("manifest");
	});

	test("all-skipped manifest reports prior registry docCount, not zero", async () => {
		const { deps, output, dir } = harness();
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "kb-state.json"),
			JSON.stringify({
				docCount: 7,
				repos: [{ repo: "acme/widgets", branch: "main", headSha: SHA, docCount: 7 }],
			}),
		);
		writeFileSync(join(dir, "overview.md"), "# Overview\n");
		writeManifest(dir, [{ repo: "acme/widgets", branch: null }]);
		expect(await runKbCli(["sync", "--all"], deps)).toBe(0);
		expect(output()).toContain("skipped acme/widgets");
		expect(output()).toContain("7 docs in");
		const chunks: string[] = [];
		expect(
			await runKbCli(["sync", "--all", "--json"], {
				...deps,
				stdout: (text) => chunks.push(text),
			}),
		).toBe(0);
		const parsed = JSON.parse(chunks.join("")) as { docCount: number; skipped: string[] };
		expect(parsed.docCount).toBe(7);
		expect(parsed.skipped).toEqual(["acme/widgets"]);
	});
});

describe("runKbCli daemon start --manifest", () => {
	function writeDefaultManifest(dir: string): void {
		const manifestDir = join(dir, "..", "..", "kb");
		mkdirSync(manifestDir, { recursive: true });
		writeFileSync(
			join(manifestDir, "repos.json"),
			JSON.stringify({ repos: [{ repo: "acme/widgets", branch: "main" }] }),
		);
	}

	test("daemon start --manifest presyncs before the once build; sync --manifest without --all still exits 2", async () => {
		const { deps, errors, dir } = harness();
		writeDefaultManifest(dir);
		expect(await runKbCli(["sync", "--manifest", "kb/repos.json"], deps)).toBe(2);
		expect(errors()).toContain("--manifest only applies with --all");
		// Parse is accepted for daemon start: presync syncs the manifest repo
		// into the KB dir, then the build fails closed (no embed endpoint in
		// the harness env), so the run exits 1 rather than usage-error 2.
		expect(await runKbCli(["daemon", "start", "--once", "--manifest", "kb/repos.json"], deps)).toBe(
			1,
		);
		expect(existsSync(join(dir, "acme--widgets", "overview.md"))).toBe(true);
		expect(errors()).toContain('"event":"run-fail"');
	});

	test("daemon start without --manifest never auto-discovers kb/repos.json", async () => {
		const { deps, dir } = harness();
		writeDefaultManifest(dir);
		expect(await runKbCli(["daemon", "start", "--once"], deps)).toBe(1);
		expect(existsSync(join(dir, "acme--widgets", "overview.md"))).toBe(false);
	});
});

describe("runKbCli reingest", () => {
	type Init = { method?: string; headers?: Record<string, string>; body?: string };

	function reingestFetch(): {
		fetch: (url: string, init?: Init) => Promise<{ status: number; text: () => Promise<string> }>;
		calls: { url: string; method: string }[];
	} {
		const calls: { url: string; method: string }[] = [];
		let listCalls = 0;
		const fetchFn = async (url: string, init?: Init) => {
			calls.push({ url, method: init?.method ?? "GET" });
			if (url.endsWith("/api/v1/repositories/submit"))
				return { status: 200, text: async () => "{}" };
			if (url.endsWith("/api/v1/repositories/list")) {
				listCalls += 1;
				if (listCalls === 1) return { status: 200, text: async () => "[]" };
				return {
					status: 200,
					text: async () =>
						JSON.stringify([
							{
								orgName: "acme",
								repoName: "widgets",
								branches: [{ branchName: "main", generationStatus: "Completed" }],
							},
						]),
				};
			}
			if (url.endsWith("/catalog")) return { status: 200, text: async () => CATALOG };
			const path = decodeURIComponent(url.slice(url.indexOf("/doc/") + "/doc/".length));
			const content = DOCS[path];
			if (content === undefined) return { status: 404, text: async () => "missing" };
			return { status: 200, text: async () => JSON.stringify({ path, title: path, content }) };
		};
		return { fetch: fetchFn, calls };
	}

	function writeManifest(root: string): string {
		const manifestPath = join(root, "repos.json");
		writeFileSync(
			manifestPath,
			JSON.stringify({
				repos: [{ repo: "acme/widgets", url: "https://github.com/acme/widgets", branch: "main" }],
			}),
		);
		return manifestPath;
	}

	test("submits, syncs beside, gates and swaps the store in", async () => {
		const { fetch, calls } = reingestFetch();
		const h = harness({ fetch: fetch as KbFetch });
		const manifestPath = writeManifest(h.deps.cwd as string);
		mkdirSync(h.dir, { recursive: true });
		writeFileSync(join(h.dir, "old-marker.txt"), "previous store\n");
		const code = await runKbCli(
			["reingest", "--dir", h.dir, "--manifest", manifestPath, "--poll-ms", "1"],
			h.deps,
		);
		expect(code).toBe(0);
		expect(h.output()).toContain("swapped=true");
		expect(calls.filter((call) => call.method === "POST").length).toBe(1);
		const after = snapshot(h.dir);
		expect(after.get("reingest-manifest.json")).toContain('"swapped": true');
		expect([...after.keys()].some((key) => key.startsWith("acme--widgets/"))).toBe(true);
		const previous = snapshot(`${h.dir}.previous`);
		expect(previous.get("old-marker.txt")).toBe("previous store\n");
	});

	test("a CJK doc fails the gate and the live store stays untouched", async () => {
		const { fetch } = reingestFetch();
		const cjkFetch = async (url: string, init?: Init) => {
			const response = await fetch(url, init);
			if (url.includes("/doc/overview")) {
				return {
					status: 200,
					text: async () =>
						JSON.stringify({ path: "overview", title: "overview", content: "# 概述\n" }),
				};
			}
			return response;
		};
		const h = harness({ fetch: cjkFetch as KbFetch });
		const manifestPath = writeManifest(h.deps.cwd as string);
		mkdirSync(h.dir, { recursive: true });
		writeFileSync(join(h.dir, "old-marker.txt"), "previous store\n");
		const code = await runKbCli(
			["reingest", "--dir", h.dir, "--manifest", manifestPath, "--poll-ms", "1"],
			h.deps,
		);
		expect(code).toBe(1);
		expect(h.output()).toContain("swapped=false");
		expect(snapshot(h.dir).get("old-marker.txt")).toBe("previous store\n");
		expect(existsSync(`${h.dir}.previous`)).toBe(false);
	});

	test("reingest-only flags are rejected elsewhere and misfits are rejected on reingest", async () => {
		const h = harness();
		expect(await runKbCli(["sync", "--beside", "x"], h.deps)).toBe(2);
		expect(h.errors()).toContain("only apply to `reingest`");
		const h2 = harness();
		expect(await runKbCli(["reingest", "--repo", "acme/widgets"], h2.deps)).toBe(2);
		expect(h2.errors()).toContain("--repo does not apply to `reingest`");
		const h3 = harness();
		expect(await runKbCli(["reingest", "--poll-ms", "abc"], h3.deps)).toBe(2);
		expect(h3.errors()).toContain("--poll-ms needs a positive integer");
	});

	test("--json keeps stdout as pure JSON (progress goes to stderr)", async () => {
		const { fetch } = reingestFetch();
		const h = harness({ fetch: fetch as KbFetch });
		const manifestPath = writeManifest(h.deps.cwd as string);
		mkdirSync(h.dir, { recursive: true });
		const code = await runKbCli(
			["reingest", "--dir", h.dir, "--manifest", manifestPath, "--poll-ms", "1", "--json"],
			h.deps,
		);
		expect(code).toBe(0);
		const parsed = JSON.parse(h.output()) as { swapped: boolean; failures: string[] };
		expect(parsed.swapped).toBe(true);
		expect(parsed.failures).toEqual([]);
		expect(h.errors()).toContain("reingest: provider session");
	});

	test("a manifest entry without a branch refuses the run", async () => {
		const h = harness();
		const manifestPath = join(h.deps.cwd as string, "repos.json");
		writeFileSync(manifestPath, JSON.stringify({ repos: [{ repo: "acme/widgets" }] }));
		const code = await runKbCli(["reingest", "--dir", h.dir, "--manifest", manifestPath], h.deps);
		expect(code).toBe(1);
		expect(h.errors()).toContain("no branch in manifest for acme/widgets");
	});

	test("a manifest url that is not the repo's own GitHub URL is a usage error", async () => {
		const h = harness();
		const manifestPath = join(h.deps.cwd as string, "repos.json");
		writeFileSync(
			manifestPath,
			JSON.stringify({
				repos: [{ repo: "acme/widgets", url: "https://example.com/other/repo", branch: "main" }],
			}),
		);
		const code = await runKbCli(["reingest", "--dir", h.dir, "--manifest", manifestPath], h.deps);
		expect(code).toBe(2);
		expect(h.errors()).toContain("must be its https://github.com/acme/widgets URL");
	});

	test("colliding store paths are a usage error", async () => {
		const { fetch } = reingestFetch();
		const h = harness({ fetch: fetch as KbFetch });
		const manifestPath = writeManifest(h.deps.cwd as string);
		const code = await runKbCli(
			["reingest", "--dir", h.dir, "--manifest", manifestPath, "--beside", h.dir],
			h.deps,
		);
		expect(code).toBe(2);
		expect(h.errors()).toContain("three distinct paths");
	});
});
