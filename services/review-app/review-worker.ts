// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Review worker entrypoint (Phase 170), run as the dedicated `ultrathink-muse` user whose home
 * holds the Muse subscription login. It serves review bundles over its Unix socket: Ember review
 * plus the adversary through fresh Muse completers (empty scratch cwd, allowlisted child env),
 * prover witnesses through the bubblewrap sandbox. It holds no GitHub token, no database, and no
 * App key - bundles in, outcomes out.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createFallbackCompleter,
	createMuseCompleter,
	type MuseCompleter,
} from "../../src/muse/complete.ts";
import { createMuseCoder } from "../../src/muse/coder.ts";
import { resolveReviewModels } from "../../src/muse/types.ts";
import { runReviewPipeline } from "./review-pipeline.ts";
import { runFixPipeline } from "./fix-pipeline.ts";
import { createSandboxRunner } from "./sandbox.ts";
import { createWorkerServer } from "./worker-protocol.ts";

const DEFAULT_SOCKET_PATH = "/run/ultrathink-review/worker.sock";
const MODEL_TIMEOUT_MS = 300_000;

if (import.meta.main) {
	const socketPath = process.env.ULTRATHINK_REVIEW_WORKER_SOCKET?.trim() || DEFAULT_SOCKET_PATH;
	// Resolve at startup so an unknown ULTRATHINK_REVIEW_MODEL or
	// ULTRATHINK_REVIEW_FALLBACK_MODEL throws here, naming the variable, and the
	// worker never serves a review on a model outside the allowlist.
	const { model, fallbackModel } = resolveReviewModels(process.env);
	// Muse runs in an empty scratch directory: the diff arrives in the bundle, never via the cwd.
	const scratchDir = mkdtempSync(join(tmpdir(), "ultrathink-review-worker-"));
	// A real review needs more than the one-step default: the model does not
	// reach a terminal state within 1 step (verified against the Ember core's
	// strict reply contract - under-budget runs fail closed to neutral).
	const completerOptions = {
		model,
		cwd: scratchDir,
		timeoutMs: MODEL_TIMEOUT_MS,
		maxModelSteps: 25,
	} as const;
	const fallback =
		fallbackModel === undefined
			? undefined
			: { model: fallbackModel, options: { ...completerOptions, model: fallbackModel } };
	// The review completer is not wrapped: runEmberReviewV2 already falls back at the core
	// level and attributes the result to the fallback model. The adversary and the fix
	// coder record no model label, so they ride this composite instead; findings rescued
	// by the fallback are then refuted on a working transport instead of degrading on
	// the failed primary.
	const rescuedCompleter = (): MuseCompleter =>
		createFallbackCompleter(
			createMuseCompleter(completerOptions),
			fallback === undefined ? undefined : createMuseCompleter(fallback.options),
		);
	const server = createWorkerServer({
		socketPath,
		runReview: (input) =>
			runReviewPipeline(input, {
				completer: createMuseCompleter(completerOptions),
				adversaryCompleter: rescuedCompleter(),
				...(fallback === undefined
					? {}
					: {
							fallbackCompleter: createMuseCompleter(fallback.options),
							fallbackModel: fallback.model,
						}),
				runner: createSandboxRunner(),
				model,
			}),
		runFix: (input) =>
			runFixPipeline(input, {
				coder: createMuseCoder(rescuedCompleter()),
				runner: createSandboxRunner({ writableWork: true }),
			}),
	});
	await server.listen();
	process.stderr.write(`ultrathink-review-worker listening on ${socketPath} model=${model}\n`);
	let stopping = false;
	const stop = (): void => {
		if (stopping) return;
		stopping = true;
		void server.close().finally(() => {
			rmSync(scratchDir, { recursive: true, force: true });
			process.exit(0);
		});
	};
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
}
