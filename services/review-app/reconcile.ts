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
	if (config.mode === "off") {
		process.stdout.write("ultrathink-review reconcile: mode off, nothing to do\n");
		process.exit(0);
	}
	const broker = loadTokenBroker(config);
	if (!broker) {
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
		process.stdout.write(
			`ultrathink-review reconcile: installations=${summary.installations} repositories=${summary.repositories} enqueued=${summary.enqueued}\n`,
		);
	} finally {
		store.close();
	}
}
