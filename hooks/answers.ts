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
import { sealForRecord, stemOfPath, verifyOriginSeal, withOriginSeal } from "../src/claude/origin-seal.ts";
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
			const existing: Clarification[] = Array.isArray(record.clarifications)
				? record.clarifications
				: [];
			const applied = applyAnswers(existing, input.tool_input, input.tool_response, Date.now());
			matched = applied.matched;
			const currentXml = existsSync(xmlPath)
				? readFileSync(xmlPath, "utf8")
				: (record.result?.xml ?? "");
			const xml = injectClarificationsXml(currentXml, applied.list).trimEnd();
			writeFileAtomic(xmlPath, `${xml}\n`);
			const next = { ...record, result: { ...record.result, xml }, clarifications: applied.list };
			// F-7: clarifications are MAC-covered, so re-stamp over the new
			// answers only when the prior seal verifies; otherwise write unsealed.
			const stem = stemOfPath(recordPath);
			if (!verifyOriginSeal(record, stem, stateDir)) {
				// F-6: a sealable unverified prior (present seal, or stampable
				// under the current key) is tampered provenance: prune
				// ship/workRepos/plan/decisions like the other writers, so it
				// is not laundered into a seal-absent legacy record.
				const sealable =
					record.originSeal !== undefined || sealForRecord(record, stem, stateDir) !== undefined;
				if (!sealable) {
					const { originSeal: _seal, ...rest } = next;
					return rest;
				}
				const {
					originSeal: _seal,
					ship: _ship,
					workRepos: _workRepos,
					plan: _plan,
					decisions: _decisions,
					repoMismatch: _mismatch,
					...rest
				} = next;
				return rest as unknown as typeof next;
			}
			return withOriginSeal(next, stem, stateDir);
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
