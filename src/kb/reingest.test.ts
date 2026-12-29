// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { GenerationProviderError } from "./generation-provider.ts";
import type { SyncAllKbResult } from "./lifecycle.ts";
import {
	type InstanceClient,
	type InstanceRepository,
	type ProjectGateDecision,
	type ReingestDeps,
	type ReingestProject,
	type RepositorySubmission,
	orderProjects,
	parseGenerationStatus,
	parseInstanceRepository,
	runReingest,
} from "./reingest.ts";

const PROJECTS: ReingestProject[] = [
	{ repo: "swcstudiospace/zeta", gitUrl: "https://github.com/swcstudiospace/zeta.git" },
	{ repo: "swcstudiospace/ultrathink", gitUrl: "https://github.com/swcstudiospace/ultrathink.git" },
	{ repo: "swcstudiospace/alpha", gitUrl: "https://github.com/swcstudiospace/alpha.git" },
	{ repo: "swcstudiospace/substrate", gitUrl: "https://github.com/swcstudiospace/substrate.git" },
];

function repoWithStatus(
	org: string,
	name: string,
	status: InstanceRepository["branches"][0]["status"],
): InstanceRepository {
	return { org, name, branches: [{ branch: "main", status }] };
}

class FakeInstance implements InstanceClient {
	submitted: RepositorySubmission[] = [];
	private lists: InstanceRepository[][];
	private call = 0;
	constructor(lists: InstanceRepository[][]) {
		this.lists = lists;
	}
	async listRepositories(): Promise<InstanceRepository[]> {
		const list = this.lists[Math.min(this.call, this.lists.length - 1)] as InstanceRepository[];
		this.call += 1;
		return list;
	}
	async submitRepository(submission: RepositorySubmission): Promise<void> {
		this.submitted.push(submission);
	}
}

class FakeFs {
	paths = new Set<string>();
	renames: { from: string; to: string }[] = [];
	removes: string[] = [];
	writes: { path: string; content: string }[] = [];
	symlinks = new Set<string>();
	constructor(existing: string[]) {
		for (const path of existing) this.paths.add(path);
	}
	exists = (path: string): boolean => this.paths.has(path);
	isSymlink = (path: string): boolean => this.symlinks.has(path);
	rename = (from: string, to: string): void => {
		this.renames.push({ from, to });
		this.paths.delete(from);
		this.paths.add(to);
	};
	remove = (path: string): void => {
		this.removes.push(path);
		this.paths.delete(path);
	};
	writeFile = (path: string, content: string): void => {
		this.writes.push({ path, content });
		this.paths.add(path);
	};
}

const PASS_GATE: ProjectGateDecision = { pass: true, proseCjk: 0, failingFiles: 0, pages: 3 };

function baseDeps(overrides: Partial<ReingestDeps>): ReingestDeps {
	return {
		env: {},
		instance: new FakeInstance([[]]),
		syncAll: async (args): Promise<SyncAllKbResult> => ({
			dir: args.dir,
			synced: args.repos.map((entry) => ({
				repo: entry.repo,
				dir: args.dir,
				docCount: 3,
				changedDocs: [],
				removedDocs: [],
				alreadyCurrent: false,
			})),
			failed: [],
			docCount: args.repos.length * 3,
		}),
		gateStore: () => new Map(PROJECTS.map((project) => [project.repo, PASS_GATE])),
		fs: new FakeFs(["/store"]),
		sleep: () => Promise.resolve(),
		now: () => new Date("2026-12-29T13:00:00.000Z"),
		...overrides,
	};
}

const OPTIONS = {
	projects: PROJECTS,
	baseUrl: "http://localhost:5265",
	storeDir: "/store",
	besideDir: "/store.next",
	previousDir: "/store.previous",
	pollMs: 1,
	timeoutMs: 60_000,
};

const ALL_COMPLETED: InstanceRepository[][] = [
	[],
	[
		repoWithStatus("swcstudiospace", "substrate", "completed"),
		repoWithStatus("swcstudiospace", "ultrathink", "completed"),
		repoWithStatus("swcstudiospace", "zeta", "completed"),
		repoWithStatus("swcstudiospace", "alpha", "completed"),
	],
];

describe("orderProjects", () => {
	test("review-feeding projects first (substrate, ultrathink), rest in manifest order", () => {
		expect(orderProjects(PROJECTS).map((project) => project.repo)).toEqual([
			"swcstudiospace/substrate",
			"swcstudiospace/ultrathink",
			"swcstudiospace/zeta",
			"swcstudiospace/alpha",
		]);
	});
});

describe("status and list parsing", () => {
	test("numeric and string statuses map to the driver states", () => {
		expect(parseGenerationStatus(0)).toBe("pending");
		expect(parseGenerationStatus(1)).toBe("processing");
		expect(parseGenerationStatus(2)).toBe("completed");
		expect(parseGenerationStatus(3)).toBe("failed");
		expect(parseGenerationStatus(4)).toBe("cancelled");
		expect(parseGenerationStatus("Completed")).toBe("completed");
		expect(parseGenerationStatus("bogus")).toBe("unknown");
		expect(parseGenerationStatus(undefined)).toBe("unknown");
	});

	test("list items parse in both casings", () => {
		expect(
			parseInstanceRepository({
				OrgName: "swcstudiospace",
				RepoName: "substrate",
				Branches: [{ BranchName: "main", GenerationStatus: 2 }],
			}),
		).toEqual({
			org: "swcstudiospace",
			name: "substrate",
			branches: [{ branch: "main", status: "completed" }],
		});
		expect(
			parseInstanceRepository({
				orgName: "swcstudiospace",
				repoName: "ultrathink",
				branches: [{ branchName: "main", generationStatus: "Processing" }],
			}),
		).toEqual({
			org: "swcstudiospace",
			name: "ultrathink",
			branches: [{ branch: "main", status: "processing" }],
		});
		expect(parseInstanceRepository({ nope: true })).toBeNull();
	});
});

describe("runReingest", () => {
	test("happy path: submits missing repos in en-AU, syncs beside, gates, swaps", async () => {
		const instance = new FakeInstance(ALL_COMPLETED);
		const fs = new FakeFs(["/store"]);
		const manifest = await runReingest(baseDeps({ instance, fs }), OPTIONS);
		expect(manifest.swapped).toBe(true);
		expect(manifest.failures).toEqual([]);
		expect(manifest.provider.kind).toBe("session");
		expect(manifest.language).toBe("en-au");
		expect(instance.submitted.length).toBe(4);
		expect(instance.submitted[0]?.repoName).toBe("substrate");
		expect(instance.submitted.every((s) => s.languageCode === "en-au")).toBe(true);
		expect(fs.renames).toEqual([
			{ from: "/store", to: "/store.previous" },
			{ from: "/store.next", to: "/store" },
		]);
		const manifestWrite = fs.writes.find((write) => write.path === "/store/reingest-manifest.json");
		expect(manifestWrite).toBeDefined();
		expect(JSON.parse(manifestWrite?.content as string).swapped).toBe(true);
	});

	test("a generation already in flight is polled, not resubmitted", async () => {
		const processing: InstanceRepository[] = [
			repoWithStatus("swcstudiospace", "substrate", "processing"),
			repoWithStatus("swcstudiospace", "ultrathink", "processing"),
			repoWithStatus("swcstudiospace", "zeta", "processing"),
			repoWithStatus("swcstudiospace", "alpha", "processing"),
		];
		const instance = new FakeInstance([processing, ALL_COMPLETED[1] as InstanceRepository[]]);
		const manifest = await runReingest(baseDeps({ instance }), OPTIONS);
		expect(instance.submitted).toEqual([]);
		expect(manifest.swapped).toBe(true);
	});

	test("a completed repo is resubmitted so the en-AU pin regenerates it", async () => {
		const instance = new FakeInstance([
			ALL_COMPLETED[1] as InstanceRepository[],
			ALL_COMPLETED[1] as InstanceRepository[],
		]);
		const manifest = await runReingest(baseDeps({ instance }), OPTIONS);
		expect(instance.submitted.length).toBe(4);
		expect(manifest.swapped).toBe(true);
	});

	test("an earlier previous store is archived, never deleted", async () => {
		const fs = new FakeFs(["/store", "/store.previous"]);
		const manifest = await runReingest(
			baseDeps({ instance: new FakeInstance(ALL_COMPLETED), fs }),
			OPTIONS,
		);
		expect(manifest.swapped).toBe(true);
		expect(fs.renames[0]?.from).toBe("/store.previous");
		expect(fs.renames[0]?.to).toStartWith("/store.previous-");
	});

	test("a failed generation blocks the swap and is named", async () => {
		const lists: InstanceRepository[][] = [
			[],
			[
				repoWithStatus("swcstudiospace", "substrate", "completed"),
				repoWithStatus("swcstudiospace", "ultrathink", "failed"),
				repoWithStatus("swcstudiospace", "zeta", "completed"),
				repoWithStatus("swcstudiospace", "alpha", "completed"),
			],
		];
		const fs = new FakeFs(["/store"]);
		const manifest = await runReingest(
			baseDeps({ instance: new FakeInstance(lists), fs }),
			OPTIONS,
		);
		expect(manifest.swapped).toBe(false);
		expect(manifest.failures).toEqual(["swcstudiospace/ultrathink: generation failed"]);
		expect(fs.renames).toEqual([]);
	});

	test("a gate failure blocks the swap and names the counts", async () => {
		const failGate: ProjectGateDecision = { pass: false, proseCjk: 42, failingFiles: 2, pages: 5 };
		const gateStore = (): Map<string, ProjectGateDecision> =>
			new Map(
				PROJECTS.map((project) => [
					project.repo,
					project.repo.endsWith("/zeta") ? failGate : PASS_GATE,
				]),
			);
		const fs = new FakeFs(["/store"]);
		const manifest = await runReingest(
			baseDeps({ instance: new FakeInstance(ALL_COMPLETED), fs, gateStore }),
			OPTIONS,
		);
		expect(manifest.swapped).toBe(false);
		expect(manifest.failures).toEqual([
			"swcstudiospace/zeta: language gate failed (42 prose CJK characters in 2 files)",
		]);
		expect(fs.renames).toEqual([]);
	});

	test("a sync failure blocks the swap", async () => {
		const syncAll = async (args: {
			dir: string;
			repos: { repo: string }[];
		}): Promise<SyncAllKbResult> => ({
			dir: args.dir,
			synced: [],
			failed: [{ repo: "swcstudiospace/alpha", error: "HTTP 500" }],
			docCount: 0,
		});
		const fs = new FakeFs(["/store"]);
		const manifest = await runReingest(
			baseDeps({ instance: new FakeInstance(ALL_COMPLETED), fs, syncAll }),
			OPTIONS,
		);
		expect(manifest.swapped).toBe(false);
		expect(manifest.failures.some((failure) => failure.includes("sync failed"))).toBe(true);
		expect(fs.renames).toEqual([]);
	});

	test("the paid api provider is refused before any instance call", async () => {
		const instance = new FakeInstance(ALL_COMPLETED);
		let caught: unknown;
		try {
			await runReingest(
				baseDeps({ env: { ULTRATHINK_KB_GENERATION_PROVIDER: "api" }, instance }),
				OPTIONS,
			);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(GenerationProviderError);
		expect((caught as GenerationProviderError).code).toBe("paid-route-excluded");
		expect(instance.submitted).toEqual([]);
	});

	test("a manifest repo without a gitUrl is a run-level error", async () => {
		const projects: ReingestProject[] = [{ repo: "swcstudiospace/broken", gitUrl: "" }];
		await expect(runReingest(baseDeps({}), { ...OPTIONS, projects })).rejects.toThrow("no gitUrl");
	});
});

describe("runReingest review fixes", () => {
	test("the US spelling Canceled maps to cancelled", () => {
		expect(parseGenerationStatus("Canceled")).toBe("cancelled");
		expect(parseGenerationStatus("Cancelled")).toBe("cancelled");
	});

	test("a nameless branch entry is skipped, never guessed as the pinned branch", () => {
		const parsed = parseInstanceRepository({
			orgName: "acme",
			repoName: "widgets",
			branches: [{ generationStatus: "Completed" }, { branchName: "dev", generationStatus: 0 }],
		});
		expect(parsed?.branches).toEqual([{ branch: "dev", status: "pending" }]);
	});

	test("an unrelated branch's completion does not count for the pinned branch", async () => {
		const project: ReingestProject = {
			repo: "acme/widgets",
			gitUrl: "https://github.com/acme/widgets",
			branch: "main",
		};
		const lists: InstanceRepository[][] = [
			[{ org: "acme", name: "widgets", branches: [{ branch: "dev", status: "completed" }] }],
		];
		const manifest = await runReingest(baseDeps({ instance: new FakeInstance(lists) }), {
			...OPTIONS,
			projects: [project],
			timeoutMs: 25,
			pollMs: 1,
		});
		expect(manifest.swapped).toBe(false);
		expect(manifest.projects[0]?.error).toContain("last status unknown");
		expect(manifest.failures).toEqual(["acme/widgets: generation failed"]);
	});

	test("one project's submission failure is recorded and the rest still run", async () => {
		class FlakyInstance extends FakeInstance {
			override async submitRepository(submission: RepositorySubmission): Promise<void> {
				if (submission.repoName === "zeta") throw new Error("HTTP 500 on submit");
				await super.submitRepository(submission);
			}
		}
		const fs = new FakeFs(["/store"]);
		const manifest = await runReingest(
			baseDeps({ instance: new FlakyInstance(ALL_COMPLETED), fs }),
			OPTIONS,
		);
		expect(manifest.swapped).toBe(false);
		expect(manifest.failures).toEqual([
			"swcstudiospace/zeta: submission failed: HTTP 500 on submit",
		]);
		expect(fs.renames).toEqual([]);
	});

	test("the beside store is cleared before syncing", async () => {
		const fs = new FakeFs(["/store", "/store.next"]);
		const manifest = await runReingest(
			baseDeps({ instance: new FakeInstance(ALL_COMPLETED), fs }),
			OPTIONS,
		);
		expect(manifest.swapped).toBe(true);
		expect(fs.removes).toContain("/store.next");
	});

	test("a mid-swap failure rolls the previous store back", async () => {
		class SwapFailFs extends FakeFs {
			override rename = (from: string, to: string): void => {
				if (from === "/store.next") throw new Error("rename across devices");
				this.renames.push({ from, to });
				this.paths.delete(from);
				this.paths.add(to);
			};
		}
		const fs = new SwapFailFs(["/store"]);
		const manifest = await runReingest(
			baseDeps({ instance: new FakeInstance(ALL_COMPLETED), fs }),
			OPTIONS,
		);
		expect(manifest.swapped).toBe(false);
		expect(manifest.failures.some((failure) => failure.includes("swap failed"))).toBe(true);
		expect(fs.paths.has("/store")).toBe(true);
		expect(fs.renames).toContainEqual({ from: "/store.previous", to: "/store" });
	});

	test("a symlinked store path refuses the swap", async () => {
		const fs = new FakeFs(["/store"]);
		fs.symlinks.add("/store");
		const manifest = await runReingest(
			baseDeps({ instance: new FakeInstance(ALL_COMPLETED), fs }),
			OPTIONS,
		);
		expect(manifest.swapped).toBe(false);
		expect(manifest.failures.some((failure) => failure.includes("symlinks"))).toBe(true);
		expect(fs.renames).toEqual([]);
	});

	test("duplicate manifest repos are a run-level error", async () => {
		const projects: ReingestProject[] = [
			{ repo: "acme/widgets", gitUrl: "https://github.com/acme/widgets" },
			{ repo: "acme/widgets", gitUrl: "https://github.com/acme/widgets" },
		];
		await expect(runReingest(baseDeps({}), { ...OPTIONS, projects })).rejects.toThrow(
			"appears more than once",
		);
	});
});
