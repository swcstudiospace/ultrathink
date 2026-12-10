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
	type MuseCompleter,
} from "../../src/muse/complete.ts";
import { createMuseCoder } from "../../src/muse/coder.ts";
import { resolveEffectiveReviewModels, resolveReviewModels } from "../../src/muse/types.ts";
import { completerForReviewSelection } from "../../src/review/openrouter.ts";
import { runReviewPipeline } from "./review-pipeline.ts";
import { runFixPipeline } from "./fix-pipeline.ts";
import { createSandboxRunner } from "./sandbox.ts";
import { createWorkerServer, type WorkerModelSelection } from "./worker-protocol.ts";

const DEFAULT_SOCKET_PATH = "/run/ultrathink-review/worker.sock";
const MODEL_TIMEOUT_MS = 300_000;

if (import.meta.main) {
	const socketPath = process.env.ULTRATHINK_REVIEW_WORKER_SOCKET?.trim() || DEFAULT_SOCKET_PATH;
	// Resolve at startup so an unknown ULTRATHINK_REVIEW_MODEL or
	// ULTRATHINK_REVIEW_FALLBACK_MODEL throws here, naming the variable, and the
	// worker never serves a review on a model outside the allowlist.
	const serverModels = resolveReviewModels(process.env);
	// Muse runs in an empty scratch directory: the diff arrives in the bundle, never via the cwd.
	const scratchDir = mkdtempSync(join(tmpdir(), "ultrathink-review-worker-"));
	// Transports are built per request so a repo model selection governs that job only.
	// Resolving the selection throws on an unknown model before any pipeline runs, and the
	// worker server turns that into a failed request. The review completer is not wrapped:
	// runEmberReviewV2 already falls back at the core level and attributes the result to
	// the fallback model. The adversary and the fix coder record no model label, so they
	// ride the rescued composite instead; findings rescued by the fallback are then refuted
	// on a working transport instead of degrading on the failed primary.
	// Phase 168: completers are built by resolved provider — an unset selection
	// (model "") runs unpinned on the Muse session, an openrouter: selection
	// runs on OpenRouter and is never pinned onto the muse CLI.
	const transportsFor = (selection?: WorkerModelSelection) => {
		const effective = resolveEffectiveReviewModels(serverModels, selection);
		// A real review needs more than the one-step default: the model does not
		// reach a terminal state within 1 step (verified against the Ember core's
		// strict reply contract - under-budget runs fail closed to neutral).
		const museOptions = {
			cwd: scratchDir,
			timeoutMs: MODEL_TIMEOUT_MS,
			maxModelSteps: 25,
		} as const;
		const primaryCompleter = (): MuseCompleter =>
			completerForReviewSelection(
				{ provider: effective.provider, model: effective.model },
				museOptions,
			);
		const fallback =
			effective.fallbackModel === undefined
				? undefined
				: {
						model: effective.fallbackModel,
						completer: (): MuseCompleter =>
							completerForReviewSelection(
								{
									provider: effective.fallbackProvider ?? "muse",
									model: effective.fallbackModel as string,
								},
								museOptions,
							),
					};
		const rescuedCompleter = (): MuseCompleter =>
			createFallbackCompleter(
				primaryCompleter(),
				fallback === undefined ? undefined : fallback.completer(),
			);
		return { effective, primaryCompleter, fallback, rescuedCompleter };
	};
	const server = createWorkerServer({
		socketPath,
		runReview: (input, selection) => {
			const transports = transportsFor(selection);
			return runReviewPipeline(input, {
				completer: transports.primaryCompleter(),
				adversaryCompleter: transports.rescuedCompleter(),
				...(transports.fallback === undefined
					? {}
					: {
							fallbackCompleter: transports.fallback.completer(),
							fallbackModel: transports.fallback.model,
						}),
				runner: createSandboxRunner(),
				model: transports.effective.model,
			});
		},
		runFix: (input, selection) =>
			runFixPipeline(input, {
				coder: createMuseCoder(transportsFor(selection).rescuedCompleter()),
				runner: createSandboxRunner({ writableWork: true }),
			}),
	});
	await server.listen();
	process.stderr.write(
		`ultrathink-review-worker listening on ${socketPath} model=${serverModels.model || "session-default"}\n`,
	);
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
