#!/usr/bin/env bun
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Claude Code PostToolUse hook (matcher: AskUserQuestion): fold the user's
 * answers back into this session's clarifications and the saved spec XML.
 * Silent and fail-open.
 */
import { existsSync, readFileSync } from "node:fs";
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
			const stem0 = stemOfPath(recordPath);
			const anchorKey0 = anchorKeyForStateDir(stateDir);
			// F-5/F-8: uniform strip-detection - unverified in a key-present dir
			// (or present-invalid seal) prunes: prior clarifications/XML are not
			// carried into a fresh seal; only answers to live questions are.
			// F-7: only a present-but-invalid seal prunes. A seal-absent
			// record is a legitimate legacy pre-seal record (in a key-less
			// or key-present dir): its clarifications/result carry and it
			// migrates to a fresh seal below instead of being destroyed.
			// F-7: seal-absent in a key-present/corrupt-key dir prunes too.
			const prunePrior =
				!verifyOriginSealWithKey(anchorKey0, record, stem0) &&
				anchorKey0 !== null &&
				record.originSeal !== undefined;
			const existing: Clarification[] = prunePrior
				? []
				: Array.isArray(record.clarifications)
					? record.clarifications
					: [];
			const applied = applyAnswers(existing, input.tool_input, input.tool_response, Date.now());
			matched = applied.matched;
			// F-11: the seal covers result.xml in the JSON record, not the
			// unauthenticated companion file; never carry companion content
			// into a resealed record. The companion is written back below.
			const currentXml = prunePrior ? "" : (record.result?.xml ?? "");
			const xml = injectClarificationsXml(currentXml, applied.list).trimEnd();
			writeFileAtomic(xmlPath, `${xml}\n`);
			const next = { ...record, result: { ...record.result, xml }, clarifications: applied.list };
			// F-7: clarifications are MAC-covered, so re-stamp over the new
			// answers only when the prior seal verifies; otherwise write unsealed.
			const stem = stemOfPath(recordPath);
			// F-7/F-8: reuse the single key captured for prunePrior above, so a
			// key appearing between the prune check and the stamp cannot turn a
			// seal-absent+key-present tampered prior into a legacy stamp.
			const anchorKey = anchorKey0;
			if (!verifyOriginSealWithKey(anchorKey, record, stem)) {
				// F-4/F-7: only a present-but-invalid seal is tampered; a
				// seal-absent legacy record carries and is stamped with the
				// captured key (honestly unsealed when no key exists).
				// F-8: key-present stripped = tampered (prunePrior above), not legacy.
				const tampered = prunePrior;
				if (!tampered) {
					// Seal-absent legacy record: migrate to a fresh seal under
					// the captured key (honestly unsealed only when no key).
					const migratedSeal =
						anchorKey === null ? sealForRecordWithKey(anchorKey, next, stem) : undefined;
					if (migratedSeal === undefined) {
						const { originSeal: _seal, ...rest } = next;
						return rest;
					}
					return { ...next, originSeal: migratedSeal };
				}
				// F-8: rebuild from a trusted template, never spread the
				// tampered record: attacker-planted top-level fields
				// beside the known stripped ones must not survive.
				// F-7: stamp the rebuilt template (built only from the
				// trusted live answers and dropped tampered fields) when a
				// key is present, exactly like the fresh-record path above;
				// left unsealed it would satisfy prunePrior again next time
				// (unverified && keyPresent) and discard this answer's
				// clarifications/XML on every subsequent answer.
				// F-8: identity/timestamp come from the live hook input and
				// clock, never the tampered record; never stamp an
				// unverified prior - write honestly unsealed like omp/state.
				// F-9: preserve the unverified original fields (with only
				// the live answers folded in) stripped of any seal, instead
				// of pruning to a minimal template and stamping a fresh
				// verifying seal over it - that silently destroyed
				// plan/ship/result provenance with no tamper evidence.
				const { originSeal: _droppedSeal, ...preserved } = record as typeof next;
				return {
					...preserved,
					result: { ...(record.result ?? {}), xml },
					clarifications: applied.list,
				} as unknown as typeof next;
			}
			const seal = verifyOriginSealWithKey(anchorKey, record, stem)
				? sealForRecordWithKey(anchorKey, next, stem)
				: undefined;
			if (seal === undefined) {
				const { originSeal: _seal, ...rest } = next;
				return rest;
			}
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
