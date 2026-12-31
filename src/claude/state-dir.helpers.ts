// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { existsSync, readdirSync } from "node:fs";
import { basename } from "node:path";
import { planningRunsDir } from "./resumable-planning.ts";

/**
 * What a state directory holds besides the answers of unfinished plans. A flight that delivered nothing leaves none of
 * it: no session record, spec, carrier or checkpoint.
 */
export function savedState(stateDir: string): string[] {
	const runs = basename(planningRunsDir(stateDir));
	return existsSync(stateDir) ? readdirSync(stateDir).filter((name) => name !== runs) : [];
}
