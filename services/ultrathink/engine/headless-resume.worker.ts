// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Test worker for headless-resume.test.ts: `bun headless-resume.worker.ts <root> <sessionId> <call>` runs the hosted
 * planner on the state in <root> and hangs at the given model call, having printed `reached`, so the test can kill the
 * service there. The test process opens the same state through {@link openService} afterwards.
 */
import { join } from "node:path";
import type { ClaudeCompleter } from "../../../src/claude/complete.ts";
import { Bill, fakeModel, PROMPT } from "../../../src/claude/resumable-planning.worker.ts";
import { loadConfig } from "../config/config.ts";
import { createLedger } from "../cost/ledger.ts";
import { openStore, type Store } from "../store/store.ts";
import { createHeadlessPlanner, type HeadlessOptions, type HeadlessPlanner } from "./headless.ts";

interface Service {
	planner: HeadlessPlanner;
	store: Store;
	stateDir: string;
}

/** Starts the planner as a service process does, on the job files and the database an earlier one left in `root`. */
export function openService(
	root: string,
	completer: ClaudeCompleter,
	options: Partial<HeadlessOptions> = {},
	env: Record<string, string> = {},
): Service {
	const stateDir = join(root, "state");
	const config = loadConfig({
		ULTRATHINK_PUBLIC_ORIGIN: "https://ultrathink.example.test",
		ULTRATHINK_OWNER_PASSWORD_HASH: Bun.password.hashSync("not-a-real-password", {
			algorithm: "argon2id",
			memoryCost: 1024,
			timeCost: 1,
		}),
		ULTRATHINK_SESSION_SECRET: "s".repeat(64),
		ULTRATHINK_PLAINTEXT_LOOPBACK: "1",
		ULTRATHINK_SERVER_PLANNING: "1",
		ULTRATHINK_STATE_DIR: stateDir,
		...env,
	});
	const store = openStore(config.dbPath);
	const ledger = createLedger(store, config);
	return {
		planner: createHeadlessPlanner({ config, store, ledger, completer, ...options }),
		store,
		stateDir,
	};
}

if (import.meta.main) {
	const [root, sessionId, call] = process.argv.slice(2);
	if (!root || !sessionId || !Number(call)) {
		process.stderr.write("usage: headless-resume.worker.ts <root> <sessionId> <call>\n");
		process.exit(2);
	}
	const model = fakeModel(new Bill(root), async (position) => {
		if (position < Number(call)) return;
		if (position === Number(call)) {
			// Calls that run beside this one get to store their answers first, so the test knows what was paid for.
			await Bun.sleep(300);
			process.stdout.write("reached\n");
		}
		await Bun.sleep(600_000);
	});
	await openService(root, model).planner.start({ prompt: PROMPT, sessionId });
	await Bun.sleep(600_000);
}
