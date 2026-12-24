#!/usr/bin/env bun
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Claude Code PostToolUse hook (matcher: AskUserQuestion): fold the user's
 * answers back into this session's clarifications and the saved spec XML.
 * Silent and fail-open.
 */
import { writeFileAtomic } from "../src/claude/atomic.ts";
import { isChildInvocation } from "../src/claude/complete.ts";
import { installChildReaper } from "../src/resilience/child.ts";
import { defaultStateDir, HOOK_LOCK, updateSession } from "../src/claude/state.ts";
import {
	anchorKeyForStateDir,
	sealForRecordWithKey,
	stemOfPath,
	verifyOriginSealWithKey,
} from "../src/claude/origin-seal.ts";
import { parseEnvelope } from "../src/host/envelope.ts";
import {
	applyAnswers,
	type AskUserQuestionInput,
	type AskUserQuestionResponse,
} from "../src/hitl/answers.ts";
import { injectClarificationsXml } from "../src/hitl/format.ts";
import type { Clarification } from "../src/hitl/types.ts";

interface HookInput {
	session_id?: string;
	tool_name?: string;
	tool_input?: AskUserQuestionInput;
	tool_response?: AskUserQuestionResponse | string;
	cwd?: string;
}

async function main(): Promise<void> {
	if (isChildInvocation()) return;
	let input: HookInput = {};
	try {
		input = parseEnvelope(await new Response(Bun.stdin.stream()).text()) as HookInput;
	} catch {
		return;
	}
	if (input.tool_name !== "AskUserQuestion" || !input.session_id) return;

	const stateDir = defaultStateDir();
	let matched: Clarification[] = [];
	// One locked read-apply-write, so a concurrent writer of this session record (ship, kickoff marks) is not overwritten.
	// The XML is resolved from the record path the update reads and writes, under the same lock, so the pair never splits.
	const updated = updateSession(
		stateDir,
		input.session_id,
		(record, recordPath) => {
			const xmlPath = recordPath.replace(/\.json$/, ".xml");
			const stem = stemOfPath(recordPath);
			const anchorKey = anchorKeyForStateDir(stateDir);
			const existing: Clarification[] = Array.isArray(record.clarifications)
				? record.clarifications
				: [];
			const verified = verifyOriginSealWithKey(anchorKey, record, stem);
			// Prune only a seal-present record that fails verification (tampered):
			// prior clarifications and result.xml drop. A seal-absent legacy record
			// (written before seals, or before an anchor key existed) and no-key
			// records carry unsealed, as before, so upgrading a dir after creating
			// a key does not wipe saved plans/answers.
			const sealPresent = typeof record.originSeal === "string" && record.originSeal !== "";
			const prune =
				anchorKey !== null && anchorKey !== undefined && sealPresent && !verified;
			const applied = applyAnswers(
				prune ? [] : existing,
				input.tool_input,
				input.tool_response,
				Date.now(),
			);
			matched = applied.matched;
			// F-11: the seal covers result.xml in the JSON record, not the
			// unauthenticated companion file; never carry companion content
			// into a resealed record. The companion is written back below.
			const xml = injectClarificationsXml(
				prune ? "" : (record.result?.xml ?? ""),
				applied.list,
			).trimEnd();
			writeFileAtomic(xmlPath, `${xml}\n`);
			if (prune) {
				// Rebuild minimally: no spread of the tampered record, so planted
				// top-level fields and result.original/root/source cannot survive.
				return {
					sessionId:
						typeof record.sessionId === "string" && record.sessionId
							? record.sessionId
							: input.session_id,
					at: typeof record.at === "number" ? record.at : Date.now(),
					result: { xml, original: "", root: "", source: "fallback" as const },
					clarifications: applied.list,
				};
			}
			const next = { ...record, result: { ...record.result, xml }, clarifications: applied.list };
			// Re-stamp only over a verified record; anything else stays unsealed.
			if (!verified) {
				const { originSeal: _droppedSeal, ...preserved } = record;
				return { ...preserved, result: next.result, clarifications: applied.list };
			}
			const seal = sealForRecordWithKey(anchorKey, next, stem);
			return { ...next, originSeal: seal };
		},
		HOOK_LOCK,
	); // a hook entrypoint in its own process: wait up to 15 s, then the logged unlocked fallback
	if (!updated) return;

	if (matched.length > 0) {
		await Bun.write(
			Bun.stdout,
			`${JSON.stringify({ systemMessage: `HITL · ${matched.length} answer(s) recorded` })}\n`,
		);
	}
}

installChildReaper({ signals: true });
main()
	.catch(() => {
		// reason: fail-open: a PostToolUse hook never fails the tool call
	})
	.finally(() => {
		process.exit(0);
	});
