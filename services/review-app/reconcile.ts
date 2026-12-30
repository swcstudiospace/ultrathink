// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Reconciler oneshot (Phase 169), run by `ultrathink-review-reconcile.timer` every five minutes.
 * GitHub does not durably retry webhook deliveries, so this lists open PRs per installed repository
 * and enqueues any head the queue has never seen. Mode `off` is a clean no-op; a live mode without
 * registered credentials exits 1 so the journal names the operator action that is missing.
 */
import { loadTokenBroker } from "./app-auth.ts";
import { ReviewConfigError, loadReviewConfig, type ReviewAppConfig } from "./config.ts";
import { createGitHubClient } from "./github-client.ts";
import { createIngestionService } from "./jobs.ts";
import { openReviewStore } from "./store.ts";
import { recordReconcilerRun } from "./watchdog.ts";

if (import.meta.main) {
	let config: ReviewAppConfig;
	try {
		config = loadReviewConfig();
	} catch (error) {
		if (error instanceof ReviewConfigError) {
			process.stderr.write(`${error.message}\n`);
			process.exit(1);
		}
		throw error;
	}
	// W4 (ULTRATHINK-63): a reconciler run that cannot act records that
	// fact as its own run evidence in the store, instead of exiting
	// silently. Best-effort: evidence never changes the exit contract.
	const recordRun = (outcome: "ran" | "off" | "unregistered", detail: string): void => {
		try {
			const store = openReviewStore(config.dbPath);
			try {
				recordReconcilerRun(store, { at: new Date(), outcome, detail });
			} finally {
				store.close();
			}
		} catch {
			// The run record is evidence, not the mission: a store that
			// cannot be opened must not change what the oneshot reports.
		}
	};
	if (config.mode === "off") {
		recordRun("off", "mode off");
		process.stdout.write("ultrathink-review reconcile: mode off, nothing to do\n");
		process.exit(0);
	}
	const broker = loadTokenBroker(config);
	if (!broker) {
		recordRun("unregistered", "GitHub App is not registered");
		process.stderr.write(
			"ultrathink-review reconcile: GitHub App is not registered; complete the manifest flow and restart\n",
		);
		process.exit(1);
	}
	const store = openReviewStore(config.dbPath);
	try {
		const service = createIngestionService({
			config,
			store,
			broker,
			github: createGitHubClient(),
			owner: "reconciler",
		});
		const summary = await service.reconcileOnce();
		try {
			recordReconcilerRun(store, {
				at: new Date(),
				outcome: "ran",
				detail: `installations=${summary.installations} repositories=${summary.repositories} enqueued=${summary.enqueued}`,
			});
		} catch {
			// Run evidence is best-effort, as above.
		}
		process.stdout.write(
			`ultrathink-review reconcile: installations=${summary.installations} repositories=${summary.repositories} enqueued=${summary.enqueued}\n`,
		);
	} finally {
		store.close();
	}
}
