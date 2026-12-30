// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Test worker for phase-loop-log.test.ts: `bun phase-loop-log.worker.ts <dir> <runtime id> <from> [count]` opens
 * questions `<from>`, `<from>+1` and so on, as fast as it can, and prints each one after its transition was
 * accepted. Without a count it goes on until it is killed.
 */
import { writeSync } from "node:fs";
import { open } from "./phase-loop.ts";
import { fileStore } from "./phase-loop-store.ts";

const [dir = "", runtimeId = "", from = "0", count] = process.argv.slice(2);
const store = fileStore(dir);
const end = count === undefined ? Number.POSITIVE_INFINITY : Number(from) + Number(count);
for (let n = Number(from); n < end; ) {
	const at = new Date(Date.UTC(2026, 11, 30) + n * 1_000).toISOString();
	try {
		if (open(runtimeId, { id: `q${n}`, owner: "owner" }, store, {}, { at }).accepted) {
			writeSync(1, `${n}\n`);
			n++;
		}
	} catch (error) {
		// Another worker won the record three times in a row. Nothing was written, so ask again.
		if (!(error instanceof Error && error.message.includes("could not be persisted"))) throw error;
	}
}
