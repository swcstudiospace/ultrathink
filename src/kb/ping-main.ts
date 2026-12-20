// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Process entry for the KB ping receiver (§2 wiring): a standalone loopback
 * server so `daemon.ts` keeps its lifecycle and the receiver restarts
 * independently under launchd/systemd. Started by `bin/ultrathink-kb-ping`.
 *
 * Phase 191, KB-42-01.
 */
import { pingReceiverConfigFromEnv, startPingReceiver } from "./ping-receiver.ts";

export function runPingMain(env: NodeJS.ProcessEnv = process.env): { stop(): void; port: number } {
	const config = pingReceiverConfigFromEnv(env);
	if (config.secret === null) {
		process.stderr.write("ultrathink-kb-ping: ULTRATHINK_KB_PING_SECRET is required\n");
		process.exitCode = 1;
		return { stop: () => undefined, port: 0 };
	}
	const handle = startPingReceiver({
		dir: config.dir,
		secret: config.secret,
		previousSecret: config.previousSecret,
		port: config.port,
	});
	process.stderr.write(
		`ultrathink-kb-ping: listening on 127.0.0.1:${handle.port} (kb dir ${config.dir})\n`,
	);
	const stopAll = (): void => {
		handle.stop();
	};
	process.on("SIGINT", stopAll);
	process.on("SIGTERM", stopAll);
	return handle;
}

if (import.meta.main) {
	runPingMain();
}
