// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * `ultrathink-grokbot answers`: the grok-bot stand-in for the plugin's AskUserQuestion PostToolUse hook
 * (hooks/answers.ts). Desk Lead asks Ming the clarifying questions in chat, then records his replies here; they are
 * folded into the session's clarifications and the saved spec XML with the plugin's own `applyAnswers` and
 * `injectClarificationsXml`, so `ctl hitl last`, `summary` and `prompts build` all see "answered: …" instead of the default.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type LockOptions, withFileLock, writeFileAtomic } from "../claude/atomic.ts";
import {
	anchorKeyForStateDir,
	sealForRecordWithKey,
	stemOfPath,
	verifyOriginSealWithKey,
} from "../claude/origin-seal.ts";
import {
	CLI_LOCK,
	type LastLockOptions,
	lastRefreshMessage,
	type SessionRecord,
	withLastLock,
} from "../claude/state.ts";
import { applyAnswers } from "../hitl/answers.ts";
import { injectClarificationsXml } from "../hitl/format.ts";
import type { Clarification } from "../hitl/types.ts";

/** `{"answers": {"q1" | "<question text>": "<answer>"}, "response"?: "<free text>"}`, or the bare answers map. */
export interface AnswersInput {
	answers?: Record<string, string>;
	response?: string;
}

export function parseAnswersInput(raw: unknown): AnswersInput {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new Error("answers input must be a JSON object");
	const rec = raw as Record<string, unknown>;
	const map =
		rec.answers && typeof rec.answers === "object" && !Array.isArray(rec.answers)
			? (rec.answers as Record<string, unknown>)
			: "answers" in rec || "response" in rec
				? {}
				: rec;
	const answers: Record<string, string> = {};
	for (const [key, value] of Object.entries(map)) {
		if (typeof value !== "string") throw new Error(`answer for ${key} must be a string`);
		answers[key] = value;
	}
	const response = typeof rec.response === "string" ? rec.response : undefined;
	if (Object.keys(answers).length === 0 && !response?.trim()) throw new Error("no answers given");
	return { answers, ...(response ? { response } : {}) };
}

/** `lock` and `lastLock` are the clock and sleep seams of the waits for the session lock and a busy last.json (tests only). */
export function recordAnswers(
	statePath: string,
	input: AnswersInput,
	now = Date.now(),
	lock?: LockOptions,
	lastLock?: LastLockOptions,
): { matched: Clarification[]; unknownIds: string[]; list: Clarification[]; warning?: string } {
	return withFileLock(
		statePath,
		() => {
			const record = JSON.parse(readFileSync(statePath, "utf8")) as SessionRecord;
			const existing: Clarification[] = Array.isArray(record.clarifications)
				? record.clarifications
				: [];
			// Ids (q1, q2…) resolve to their question text, which is what applyAnswers matches on.
			const unknownIds: string[] = [];
			const byQuestion: Record<string, string> = {};
			for (const [key, value] of Object.entries(input.answers ?? {})) {
				const item = existing.find((c) => c.id === key);
				if (item) byQuestion[item.question] = value;
				else if (/^q\d+$/.test(key)) unknownIds.push(key);
				else byQuestion[key] = value;
			}
			if (unknownIds.length > 0) return { matched: [], unknownIds, list: existing };
			const xmlPath = statePath.replace(/\.json$/, ".xml");
			const stem = stemOfPath(statePath);
			const anchorKey = anchorKeyForStateDir(dirname(dirname(statePath)));
			const verified = verifyOriginSealWithKey(anchorKey, record, stem);
			// Prune only a seal-present record that fails verification (tampered);
			// seal-absent legacy/no-key records carry unsealed, as before.
			const sealPresent = typeof record.originSeal === "string" && record.originSeal !== "";
			const prune =
				anchorKey !== null && anchorKey !== undefined && sealPresent && !verified;
			const { list, matched } = applyAnswers(
				prune ? [] : existing,
				undefined,
				{ answers: byQuestion, ...(input.response ? { response: input.response } : {}) },
				now,
			);
			// Never take the companion .xml file as currentXml: it is
			// unauthenticated and not covered by the seal, in both the
			// verified and unverified cases (parity with hooks/answers.ts).
			const currentXml = prune ? "" : record.result.xml;
			const xml = injectClarificationsXml(currentXml, list).trimEnd();
			// Pruned (tampered): rebuild minimally, never spread the tampered record.
			const next: SessionRecord = prune
				? {
						sessionId: record.sessionId,
						at: record.at,
						result: { xml, original: "", root: "", source: "fallback" },
						clarifications: list,
					}
				: { ...record, result: { ...record.result, xml }, clarifications: list };
			// Re-stamp only over a record that verified; anything else stays unverified.
			if (verified) next.originSeal = sealForRecordWithKey(anchorKey, next, stem);
			else delete next.originSeal;
			writeFileAtomic(statePath, `${JSON.stringify(next, null, 2)}\n`);
			writeFileAtomic(xmlPath, `${xml}\n`);
			const warning = mirrorLast(statePath, next, lastLock);
			return { matched, unknownIds, list, ...(warning ? { warning } : {}) };
		},
		{ ...CLI_LOCK, ...lock },
	); // a CLI writer in its own process: wait up to 30 s, never write unlocked
}

/**
 * `ctl last` and `ctl hitl last` read `last.json`, a copy of the session written when the plan was saved. Returns a
 * warning when `last.json` could not be refreshed (a busy lock, or a failed write or lock). The session file is already
 * saved by then, so the failure is reported, never thrown: a committed change must not read as failed.
 */
export function mirrorLast(
	statePath: string,
	record: SessionRecord,
	lastLock?: LastLockOptions,
): string | undefined {
	const lastPath = join(dirname(dirname(statePath)), "last.json");
	if (!existsSync(lastPath)) return undefined;
	try {
		const refreshed = withLastLock(
			lastPath,
			() => {
				let last: { sessionId?: string } | null;
				try {
					last = JSON.parse(readFileSync(lastPath, "utf8")) as { sessionId?: string } | null;
				} catch {
					// an unreadable last.json stays as it is
					return;
				}
				if (!last || last.sessionId !== record.sessionId) return;
				writeFileAtomic(lastPath, `${JSON.stringify(record, null, "\t")}\n`);
			},
			lastLock,
		);
		return refreshed ? undefined : lastRefreshMessage(lastPath);
	} catch {
		// reason: the session file is saved; a failed mirror is reported as the warning, as saveSessionFile does
		return lastRefreshMessage(lastPath);
	}
}
