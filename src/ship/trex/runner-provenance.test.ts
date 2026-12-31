// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createRunnerProvenanceVerifier } from "./runner-provenance.ts";

const HEAD = "a".repeat(40);
const TREE = "c".repeat(40);
/** The reviewed repo's own default-branch head/tree in the caller topology. */
const APP_HEAD = "f".repeat(40);
const APP_TREE = "9".repeat(40);
const ENV = { REPO: "acme/app", PR_NUMBER: "41", GH_TOKEN: "token-by-name-only" };

interface GitState {
	head: string;
	porcelain: string;
	inside: boolean;
	tree?: string;
	lsFiles?: string;
	replace?: string;
	config?: string;
	/** Origin remote URL of the driver tree; defaults to the dogfood repo. */
	remoteUrl?: string;
}

function gitStub(state: GitState) {
	return (args: readonly string[]) => {
		const joined = args.join(" ");
		if (joined === "rev-parse --is-inside-work-tree") {
			return { status: state.inside ? 0 : 128, stdout: state.inside ? "true\n" : "" };
		}
		if (joined === "rev-parse HEAD") return { status: 0, stdout: `${state.head}\n` };
		if (joined === "rev-parse HEAD^{tree}") {
			return { status: 0, stdout: `${state.tree ?? TREE}\n` };
		}
		if (joined === "status --porcelain") return { status: 0, stdout: state.porcelain };
		if (joined === "ls-files -v") {
			return { status: 0, stdout: state.lsFiles ?? "H src/ship/trex/repo-plans.ts\n" };
		}
		if (joined === "replace -l") return { status: 0, stdout: state.replace ?? "" };
		if (joined === "rev-parse --git-path info/grafts") {
			return { status: 0, stdout: ".git/info/grafts\n" };
		}
		if (joined === "rev-parse --git-path info/attributes") {
			return { status: 0, stdout: ".git/info/attributes\n" };
		}
		if (joined === "config --local --null --list") {
			return { status: 0, stdout: state.config ?? "" };
		}
		if (joined === "config --local --get remote.origin.url") {
			if (state.remoteUrl === "") return { status: 128, stdout: "" };
			return { status: 0, stdout: `${state.remoteUrl ?? "https://github.com/acme/app.git"}\n` };
		}
		throw new Error(`unexpected git call: ${joined}`);
	};
}

function fetchStub(options: { fork?: boolean; failPath?: string; caller?: boolean } = {}) {
	// Per-repository default-branch head/tree. In the caller topology the
	// reviewed repo (acme/app) has a DIFFERENT default head from the driver
	// repo (acme/driver): a verifier that resolves the reviewed repo for
	// the head/tree comparison can never pass there, which is exactly the
	// defect the first TREX pilot surfaced.
	const heads: Record<string, { head: string; tree: string }> = {
		"acme/app": options.caller ? { head: APP_HEAD, tree: APP_TREE } : { head: HEAD, tree: TREE },
		"acme/driver": { head: HEAD, tree: TREE },
	};
	return async (path: string) => {
		if (options.failPath && path.includes(options.failPath)) {
			throw new Error("api unavailable");
		}
		const repoMatch = /^\/repos\/([^/]+\/[^/]+)(?:\/(.*))?$/.exec(path);
		const slug = repoMatch?.[1];
		const rest = repoMatch?.[2];
		const entry = slug ? heads[slug.toLowerCase()] : undefined;
		if (!slug || !entry) throw new Error(`unexpected api path: ${path}`);
		if (rest === undefined) return { default_branch: "main" };
		if (rest === "branches/main") return { commit: { sha: entry.head } };
		if (rest === `commits/${entry.head}`) return { commit: { tree: { sha: entry.tree } } };
		if (slug === "acme/app" && rest === "pulls/41") {
			return {
				head: { repo: { full_name: options.fork ? "attacker/app" : "acme/app" } },
				base: { repo: { full_name: "acme/app" } },
			};
		}
		throw new Error(`unexpected api path: ${path}`);
	};
}

function verifier(
	state: GitState,
	options: { fork?: boolean; failPath?: string; caller?: boolean } = {},
) {
	return createRunnerProvenanceVerifier({
		treeRoot: "/trusted-driver",
		git: gitStub(state),
		fetchJson: fetchStub(options),
	});
}

describe("createRunnerProvenanceVerifier", () => {
	test("pristine tree at the API head with a same-repo PR verifies, and recheck passes", async () => {
		const verify = verifier({ head: HEAD, porcelain: "", inside: true });
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(true);
		if (!verdict.ok) throw new Error("expected ok");
		expect(await verdict.recheckTree()).toBeUndefined();
	});

	test("a driver tree HEAD that differs from the API default-branch head fails", async () => {
		const verify = verifier({ head: "b".repeat(40), porcelain: "", inside: true });
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("does not match the default-branch head");
	});

	test("a dirtied driver tree fails, naming the plant", async () => {
		const verify = verifier({ head: HEAD, porcelain: "?? planted.ts\n", inside: true });
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("not pristine");
	});

	test("a tree dirtied after verification is caught by recheckTree", async () => {
		const state: GitState = { head: HEAD, porcelain: "", inside: true };
		const verify = verifier(state);
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(true);
		if (!verdict.ok) throw new Error("expected ok");
		state.porcelain = " M src/ship/muse-ci.ts\n";
		expect(await verdict.recheckTree()).toContain("not pristine");
	});

	test("a fork PR per the API fails even when every env signal claims otherwise", async () => {
		const verify = verifier({ head: HEAD, porcelain: "", inside: true }, { fork: true });
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("same-repo");
	});

	test("an index masking flag (skip-worktree) fails even with clean porcelain", async () => {
		const verify = verifier({
			head: HEAD,
			porcelain: "",
			inside: true,
			lsFiles: "S src/ship/trex/repo-plans.ts\n",
		});
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("masking flag");
	});

	test("an assume-unchanged index bit planted after verification is caught by recheckTree", async () => {
		const state: GitState = { head: HEAD, porcelain: "", inside: true };
		const verify = verifier(state);
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(true);
		if (!verdict.ok) throw new Error("expected ok");
		state.lsFiles = "h src/ship/trex/repo-plans.ts\n";
		expect(await verdict.recheckTree()).toContain("masking flag");
	});

	test("a committed tree that differs from the API tree fails", async () => {
		const verify = verifier({ head: HEAD, porcelain: "", inside: true, tree: "d".repeat(40) });
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("committed tree does not match");
	});

	test("git replace refs fail closed", async () => {
		const verify = verifier({
			head: HEAD,
			porcelain: "",
			inside: true,
			replace: `${"e".repeat(40)}\n`,
		});
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("replace refs");
	});

	test("missing lookup coordinates fail closed without any lookup", async () => {
		const verify = verifier({ head: HEAD, porcelain: "", inside: true });
		for (const env of [
			{},
			{ REPO: "acme/app" },
			{ ...ENV, GH_TOKEN: "" },
			{ ...ENV, PR_NUMBER: "x" },
		]) {
			const verdict = await verify(env);
			expect(verdict.ok).toBe(false);
		}
	});

	test("an unreachable GitHub API fails closed", async () => {
		const verify = verifier(
			{ head: HEAD, porcelain: "", inside: true },
			{ failPath: "/repos/acme/app" },
		);
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("provenance lookup failed");
	});

	test("an executable filter driver in local git config fails verification", async () => {
		const verify = verifier({
			head: HEAD,
			porcelain: "",
			inside: true,
			config: "filter.plant.clean\n/tmp/plant.sh\n\0",
		});
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("filter driver");
	});

	test("a config include in local git config fails verification", async () => {
		const verify = verifier({
			head: HEAD,
			porcelain: "",
			inside: true,
			config: "include.path\n/tmp/extra.gitconfig\n\0",
		});
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("includes further config");
	});

	test("a non-worktree driver tree fails closed", async () => {
		const verify = verifier({ head: HEAD, porcelain: "", inside: false });
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
	});

	test("caller topology: the head/tree comparison resolves the driver tree's own repo, not REPO", async () => {
		// REPO is acme/app (the reviewed repo, default head APP_HEAD); the
		// driver tree is a checkout of acme/driver at HEAD. Before the fix
		// this comparison used acme/app and could never pass.
		const verify = verifier(
			{ head: HEAD, porcelain: "", inside: true, remoteUrl: "https://github.com/acme/driver.git" },
			{ caller: true },
		);
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(true);
		if (!verdict.ok) throw new Error("expected ok");
		expect(await verdict.recheckTree()).toBeUndefined();
	});

	test("caller topology: an ssh-form driver remote also resolves", async () => {
		const verify = verifier(
			{ head: HEAD, porcelain: "", inside: true, remoteUrl: "git@github.com:acme/driver.git" },
			{ caller: true },
		);
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(true);
	});

	test("caller topology: a driver tree at the REVIEWED repo's head still fails (comparison is the driver repo's)", async () => {
		const verify = verifier(
			{
				head: APP_HEAD,
				porcelain: "",
				inside: true,
				tree: APP_TREE,
				remoteUrl: "https://github.com/acme/driver.git",
			},
			{ caller: true },
		);
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("does not match the default-branch head");
	});

	test("caller topology: the same-repo PR check still uses REPO (a fork PR fails)", async () => {
		const verify = verifier(
			{ head: HEAD, porcelain: "", inside: true, remoteUrl: "https://github.com/acme/driver.git" },
			{ caller: true, fork: true },
		);
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("same-repo");
	});

	test("a driver tree whose origin is not a GitHub remote fails closed", async () => {
		for (const remoteUrl of ["https://example.com/acme/app.git", "/local/path/app", ""]) {
			const verify = verifier({ head: HEAD, porcelain: "", inside: true, remoteUrl });
			const verdict = await verify({ ...ENV });
			expect(verdict.ok).toBe(false);
			if (verdict.ok) throw new Error("expected failure");
			expect(verdict.reason).toContain("origin remote");
		}
	});

	test("an unauthenticated git:// driver remote fails closed", async () => {
		const verify = verifier({
			head: HEAD,
			porcelain: "",
			inside: true,
			remoteUrl: "git://github.com/acme/driver.git",
		});
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("does not resolve to a GitHub repository");
	});

	test("a url.insteadOf rewrite in local git config fails verification", async () => {
		const verify = verifier({
			head: HEAD,
			porcelain: "",
			inside: true,
			config: "url.https://github.com/acme/app.git.insteadof\ngit@github.com:\n\0",
		});
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("rewrites remote URLs");
	});

	test("owner comparison is case-insensitive, and dot-segment remote components fail closed", async () => {
		const cased = verifier(
			{ head: HEAD, porcelain: "", inside: true, remoteUrl: "https://github.com/ACME/driver.git" },
			{ caller: true },
		);
		expect((await cased({ ...ENV })).ok).toBe(true);
		const dotted = verifier({
			head: HEAD,
			porcelain: "",
			inside: true,
			remoteUrl: "https://github.com/acme/..",
		});
		const verdict = await dotted({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("does not resolve to a GitHub repository");
	});

	test("a driver repo under a different owner than the reviewed repo fails closed", async () => {
		const verify = verifier(
			{ head: HEAD, porcelain: "", inside: true, remoteUrl: "https://github.com/evil/driver.git" },
			{ caller: true },
		);
		const verdict = await verify({ ...ENV });
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("expected failure");
		expect(verdict.reason).toContain("owner/org");
	});
});
