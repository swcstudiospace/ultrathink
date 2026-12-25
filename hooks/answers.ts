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
	UNVERIFIED_ANSWERS_NOTICE,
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
	let refused = false;
	// One locked read-apply-write, so a concurrent writer of this session record (ship, kickoff marks) is not overwritten.
	// The XML is resolved from the record path the update reads and writes, under the same lock, so the pair never splits.
	const updated = updateSession(
		stateDir,
		input.session_id,
		(record, recordPath) => {
			const xmlPath = recordPath.replace(/\.json$/, ".xml");
			const stem = stemOfPath(recordPath);
			const anchorKey = anchorKeyForStateDir(stateDir);
			const verified = verifyOriginSealWithKey(anchorKey, record, stem);
			// With a key (or a corrupt one) an unverified record is left exactly as it is: pruning would
			// destroy the spec, and folding answers in would carry unverified content forward.
			if (!verified && anchorKey !== null) {
				refused = true;
				return undefined;
			}
			const existing: Clarification[] = Array.isArray(record.clarifications)
				? record.clarifications
				: [];
			const applied = applyAnswers(existing, input.tool_input, input.tool_response, Date.now());
			matched = applied.matched;
			// F-11: the seal covers result.xml in the JSON record, not the
			// unauthenticated companion file; never carry companion content
			// into a resealed record. The companion is written back below.
			const xml = injectClarificationsXml(record.result?.xml ?? "", applied.list).trimEnd();
			writeFileAtomic(xmlPath, `${xml}\n`);
			const next = { ...record, result: { ...record.result, xml }, clarifications: applied.list };
			// F-7: clarifications are MAC-covered, so re-stamp over the new
			// answers. With no key there is nothing to stamp: written unsealed.
			if (!verified) {
				const { originSeal: _droppedSeal, ...preserved } = record;
				return { ...preserved, result: next.result, clarifications: applied.list };
			}
			const seal = sealForRecordWithKey(anchorKey, next, stem);
			return { ...next, originSeal: seal };
		},
		HOOK_LOCK,
	); // a hook entrypoint in its own process: wait up to 15 s, then the logged unlocked fallback

	const message = refused
		? `HITL · ${UNVERIFIED_ANSWERS_NOTICE}`
		: updated && matched.length > 0
			? `HITL · ${matched.length} answer(s) recorded`
			: undefined;
	if (message) await Bun.write(Bun.stdout, `${JSON.stringify({ systemMessage: message })}\n`);
}

installChildReaper({ signals: true });
main()
	.catch(() => {
		// reason: fail-open: a PostToolUse hook never fails the tool call
	})
	.finally(() => {
		process.exit(0);
	});
