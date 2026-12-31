// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * prompt-store.ts, completed uplift sessions recorded into the
 * Substrate TimescaleDB prompt hypertables (Ultrathink Continuum
 * Upgrade W3, ULTRATHINK-163; schema in
 * `services/ultrathink/migrations/0001_prompt_hypertables.sql`).
 *
 * The engine's sessions lived only in journal files before this
 * module: originals in `meta.json`, spec + graph in the session
 * record. This store appends one row per completed session (verdict
 * planned / invalid / skipped, a `needs-model` session is not
 * complete and is never recorded) to `ultrathink.prompt_records`,
 * append-only: the writer only INSERTs, and a replayed insert is
 * `ON CONFLICT (session_id, created_at) DO NOTHING`, so the same completion recorded twice is
 * one row. Retention is keep-indefinitely; nothing here updates or
 * deletes.
 *
 * Posture, matching the codebase's other best-effort recorders (the
 * wiki event publisher, the data plane client): recording never
 * throws and never fails a plan, a missing database, a refused
 * connection or a bad row leaves the session unrecorded and the
 * engine's answer unchanged. The kill switch is
 * `ULTRATHINK_PROMPT_DB=0`; otherwise recording is ON for the engine
 * path whenever a connection string resolves:
 *
 *   ULTRATHINK_PROMPT_PG_URL   (dedicated override)
 *   SUBSTRATE_PG_URL           (process env)
 *   SUBSTRATE_PG_URL           read from /etc/substrate/substrate.env
 *                              (direct read only, silently skipped
 *                              when unreadable, the wiki events
 *                              endpoint pattern)
 *
 * The SQL seam (`PromptStoreDb`) is injectable so tests run against a
 * fake; production uses Bun's built-in SQL client. No credential is
 * ever logged or carried in an error this module produces.
 */
import { SQL } from "bun";
import { readFileSync } from "node:fs";
import { sessionRecordPath, type SessionRecord } from "../../../src/claude/state.ts";
import { journalDir, readMeta } from "../../../src/host/grokbot.ts";

/** The terminal verdicts a completed session can carry (the journal's status union, minus needs-model). */
export type PromptVerdict = "planned" | "invalid" | "skipped";

/** One row of `ultrathink.prompt_records`, as the writer inserts it. */
export interface PromptRecordRow {
	sessionId: string;
	/** ISO timestamp of the session record (when the plan was made). */
	createdAt: string;
	originalPrompt: string;
	upliftedSpec?: string;
	graphPayload?: unknown;
	verdict: PromptVerdict;
	host?: string;
	engine?: string;
	modelResolution?: unknown;
	/** "engine" for a live recording, "backfill" for a historical session recorded after the fact. */
	source: "engine" | "backfill";
}

/** The database seam: production is Bun SQL over the substrate PG; tests inject a fake. */
export interface PromptStoreDb {
	insertPromptRecord(row: PromptRecordRow): Promise<void>;
	close(): void;
}

export interface PromptStore {
	/** Records one completed session; resolves to whether the row landed. Never throws. */
	record(row: PromptRecordRow): Promise<boolean>;
	close(): void;
}

const SUBSTRATE_ENV_PATH = "/etc/substrate/substrate.env";

function substrateEnvValue(text: string, name: string): string | undefined {
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim().replace(/^export\s+/, "");
		const match = new RegExp(`^${name}=(.+)$`).exec(line);
		const value = match?.[1];
		if (value) {
			const trimmed = value.trim();
			const quote = trimmed[0];
			if (quote && (quote === '"' || quote === "'")) {
				const end = trimmed.indexOf(quote, 1);
				return end > 0 ? trimmed.slice(1, end) : trimmed;
			}
			return trimmed.split(/\s+#/)[0] ?? trimmed;
		}
	}
	return undefined;
}

/**
 * Resolves the prompt database connection string, first hit wins (see
 * the module header). `readFile` is a test seam for the substrate env
 * file read. Returns undefined when nothing resolves, recording is
 * then off, silently, like every other unconfigured estate leg.
 */
export function resolvePromptDbUrl(
	env: Record<string, string | undefined>,
	readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): string | undefined {
	const dedicated = env.ULTRATHINK_PROMPT_PG_URL?.trim();
	if (dedicated) return dedicated;
	const fromEnv = env.SUBSTRATE_PG_URL?.trim();
	if (fromEnv) return fromEnv;
	try {
		return substrateEnvValue(readFile(SUBSTRATE_ENV_PATH), "SUBSTRATE_PG_URL");
	} catch {
		return undefined;
	}
}

/** Whether prompt recording is enabled under `env`: on unless the kill switch says "0". */
export function promptDbEnabled(env: Record<string, string | undefined>): boolean {
	return env.ULTRATHINK_PROMPT_DB !== "0";
}

/** The production database seam over Bun's SQL client. */
function createBunPromptStoreDb(url: string): PromptStoreDb {
	const sql = new SQL(url);
	return {
		async insertPromptRecord(row) {
			await sql`
				INSERT INTO ultrathink.prompt_records
					(session_id, created_at, original_prompt, uplifted_spec, graph_payload,
					 verdict, host, engine, model_resolution, source)
				VALUES
					(${row.sessionId}, ${row.createdAt}, ${row.originalPrompt},
					 ${row.upliftedSpec ?? null},
					 ${row.graphPayload === undefined ? null : sql.json(row.graphPayload)},
					 ${row.verdict}, ${row.host ?? null}, ${row.engine ?? null},
					 ${row.modelResolution === undefined ? null : sql.json(row.modelResolution)},
					 ${row.source})
				ON CONFLICT (session_id, created_at) DO NOTHING
			`;
		},
		close() {
			void sql.close().catch(() => undefined);
		},
	};
}

/**
 * Builds the store for the engine path, or undefined when recording
 * is disabled or no connection string resolves. `db` is the test seam.
 */
export function createPromptStore(
	env: Record<string, string | undefined> = process.env,
	db?: PromptStoreDb,
): PromptStore | undefined {
	if (!promptDbEnabled(env)) return undefined;
	const resolved =
		db ??
		(() => {
			const url = resolvePromptDbUrl(env);
			return url === undefined ? undefined : createBunPromptStoreDb(url);
		})();
	if (resolved === undefined) return undefined;
	return {
		async record(row) {
			try {
				await resolved.insertPromptRecord(row);
				return true;
			} catch {
				return false;
			}
		},
		close() {
			resolved.close();
		},
	};
}

/**
 * Builds the row for one completed session from its journal meta and
 * session record. Returns undefined when there is no original prompt,
 * or when the record carries no trustworthy timestamp: created_at is
 * the hypertable's partition and dedupe key, so an invented "now"
 * would file the row under the wrong time and defeat replay dedupe.
 */
export function promptRecordFromSession(input: {
	sessionId: string;
	verdict: PromptVerdict;
	original?: string;
	record?: SessionRecord;
	source: "engine" | "backfill";
}): PromptRecordRow | undefined {
	const original = input.original ?? input.record?.result?.original;
	if (original === undefined || original === "") return undefined;
	const at = input.record?.at;
	if (typeof at !== "number" || !Number.isFinite(at)) return undefined;
	return {
		sessionId: input.sessionId,
		createdAt: new Date(at).toISOString(),
		originalPrompt: original,
		...(input.record?.result?.xml ? { upliftedSpec: input.record.result.xml } : {}),
		...(input.record?.graph !== undefined ? { graphPayload: input.record.graph } : {}),
		verdict: input.verdict,
		...(input.record?.host ? { host: input.record.host } : {}),
		...(input.record?.engine ? { engine: input.record.engine } : {}),
		...(input.record?.modelResolution !== undefined
			? { modelResolution: input.record.modelResolution }
			: {}),
		source: input.source,
	};
}

/**
 * Records one completed journal session from its on-disk journal +
 * session record (the engine's completion hook). Never throws and
 * never blocks the caller for long: it resolves to whether the row
 * landed, and every failure mode, no store, no record file, an
 * unreadable record, is a quiet `false`.
 */
let sharedStore: PromptStore | undefined;
let sharedStoreUrl: string | undefined;

/**
 * The process-wide store for the engine path: one Bun SQL client,
 * created on first use and reused for every completion, instead of a
 * fresh connection per recorded session. Keyed by the resolved URL,
 * so a changed connection string replaces it (closing the old one).
 */
function defaultPromptStore(env: Record<string, string | undefined>): PromptStore | undefined {
	if (!promptDbEnabled(env)) return undefined;
	const url = resolvePromptDbUrl(env);
	if (url === undefined) return undefined;
	if (sharedStore === undefined || sharedStoreUrl !== url) {
		try {
			const built = createPromptStore(env, createBunPromptStoreDb(url));
			sharedStore?.close();
			sharedStore = built;
			sharedStoreUrl = url;
		} catch {
			return undefined;
		}
	}
	return sharedStore;
}

export async function recordJournalSessionPrompt(input: {
	stateDir: string;
	sessionId: string;
	verdict: PromptVerdict;
	source?: "engine" | "backfill";
	env?: Record<string, string | undefined>;
	store?: PromptStore;
}): Promise<boolean> {
	const store = input.store ?? defaultPromptStore(input.env ?? process.env);
	if (store === undefined) return false;
	try {
		const dir = journalDir(input.stateDir, input.sessionId);
		const meta = readMeta(dir);
		let record: SessionRecord | undefined;
		try {
			record = JSON.parse(
				readFileSync(sessionRecordPath(input.stateDir, input.sessionId), "utf8"),
			) as SessionRecord;
		} catch {
			record = undefined;
		}
		const row = promptRecordFromSession({
			sessionId: input.sessionId,
			verdict: input.verdict,
			original: meta?.original,
			record,
			source: input.source ?? "engine",
		});
		if (row === undefined) return false;
		return await store.record(row);
	} catch {
		return false;
	}
}
