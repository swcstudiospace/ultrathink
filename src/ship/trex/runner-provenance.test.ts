// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createRunnerProvenanceVerifier } from "./runner-provenance.ts";

const HEAD = "a".repeat(40);
const TREE = "c".repeat(40);
const ENV = { REPO: "acme/app", PR_NUMBER: "41", GH_TOKEN: "token-by-name-only" };

interface GitState {
	head: string;
	porcelain: string;
	inside: boolean;
	tree?: string;
	lsFiles?: string;
	replace?: string;
	config?: string;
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
		throw new Error(`unexpected git call: ${joined}`);
	};
}

function fetchStub(options: { fork?: boolean; failPath?: string } = {}) {
	return async (path: string) => {
		if (options.failPath && path.includes(options.failPath)) {
			throw new Error("api unavailable");
		}
		if (path === "/repos/acme/app") return { default_branch: "main" };
		if (path === "/repos/acme/app/branches/main") return { commit: { sha: HEAD } };
		if (path === `/repos/acme/app/commits/${HEAD}`) return { commit: { tree: { sha: TREE } } };
		if (path === "/repos/acme/app/pulls/41") {
			return {
				head: { repo: { full_name: options.fork ? "attacker/app" : "acme/app" } },
				base: { repo: { full_name: "acme/app" } },
			};
		}
		throw new Error(`unexpected api path: ${path}`);
	};
}

function verifier(state: GitState, options: { fork?: boolean; failPath?: string } = {}) {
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
});
