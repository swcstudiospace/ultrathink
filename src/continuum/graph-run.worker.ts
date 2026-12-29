// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Test worker for graph-run.test.ts: `bun graph-run.worker.ts <dir> <name> <before|after>` runs {@link reviewGraph}
 * and hangs just before or just after the outside effect `name` happens, having printed `reached`, so the test can
 * kill it there. The graph is a small review and fix cycle that unfolds round by round.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type NodeDefinition, runGraph } from "./graph-run.ts";

export const RUN_ID = "owner/repo#7";

/** Everything the graph did outside its log, one idempotency key a line. It outlives any process, as a remote does. */
export class World {
	readonly #path: string;
	constructor(dir: string) {
		this.#path = join(dir, "world.txt");
	}
	do(key: string): void {
		appendFileSync(this.#path, `${key}\n`);
	}
	done(): string[] {
		return existsSync(this.#path) ? readFileSync(this.#path, "utf8").split("\n").slice(0, -1) : [];
	}
}

/** Called around each outside effect, with its node and name. */
type Around = (effect: string, when: "before" | "after") => Promise<void>;

/** Round 1 scores 3 and asks for a fix, round 2 scores 5. `summary` waits for nothing. */
export function reviewGraph(
	world: World,
	around: Around = async () => undefined,
): NodeDefinition[] {
	const act = async <T>(effect: string, key: string, value: T): Promise<T> => {
		await around(effect, "before");
		world.do(key);
		await around(effect, "after");
		return value;
	};
	const recover = async (key: string) =>
		world.done().includes(key) ? { value: "found" } : undefined;

	const review = (round: number): NodeDefinition => ({
		id: `review-${round}`,
		title: `Review round ${round}`,
		owner: "review",
		needs: round === 1 ? [] : [`fix-${round - 1}`],
		run: ({ effect }) =>
			effect("model", (key) => act(`review-${round}.model`, key, { score: round === 1 ? 3 : 5 }), {
				repeatable: true,
			}),
		next: (result) => ((result as { score: number }).score < 5 ? [fix(round)] : []),
	});
	const fix = (round: number): NodeDefinition => ({
		id: `fix-${round}`,
		title: `Fix round ${round}`,
		owner: "review",
		needs: [`review-${round}`],
		run: async ({ effect }) => {
			await effect("commit", (key) => act(`fix-${round}.commit`, key, "made"), { recover });
			await effect("push", (key) => act(`fix-${round}.push`, key, "made"), { recover });
			return null;
		},
		next: () => [review(round + 1)],
	});
	const summary: NodeDefinition = {
		id: "summary",
		title: "Summary",
		owner: "review",
		run: async ({ effect }) =>
			effect("post", (key) => act("summary.post", key, "made"), { recover }),
	};
	return [review(1), summary];
}

if (import.meta.main) {
	const [dir, name, when] = process.argv.slice(2);
	if (!dir || !name || (when !== "before" && when !== "after")) {
		process.stderr.write("usage: graph-run.worker.ts <dir> <effect> <before|after>\n");
		process.exit(2);
	}
	const nodes = reviewGraph(new World(dir), async (effect, at) => {
		if (effect !== name || at !== when) return;
		process.stdout.write("reached\n");
		await Bun.sleep(600_000);
	});
	await runGraph({ dir, runId: RUN_ID, nodes, concurrency: 1 });
}
