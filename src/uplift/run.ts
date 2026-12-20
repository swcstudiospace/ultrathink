// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { isAbortError } from "../shared.ts";
import type { CompletionReport } from "../completion-report.ts";
import type { UpliftResult } from "../types.ts";
import { fallbackUplift } from "./fallback.ts";
import { validateSpecGrammar } from "./grammar.ts";
import { UPLIFT_SYSTEM_PROMPT } from "./prompt.ts";
import { checkUpliftXml, escapeXmlText } from "./xml.ts";

function buildPayload(original: string, conversation?: string): string {
	const request = escapeXmlText(original);
	if (conversation?.trim()) {
		return `<conversation>\n${escapeXmlText(conversation)}\n</conversation>\n\n<user_request>\n${request}\n</user_request>`;
	}
	return `<user_request>\n${request}\n</user_request>`;
}

function fallbackResult(original: string): UpliftResult {
	const xml = fallbackUplift(original);
	return { xml, original, root: "UPLIFTED_PROMPT", source: "fallback" };
}

function fallbackWith(
	original: string,
	fallbackReason: string,
	rawReplyChars: number,
	attempts: number,
): UpliftResult {
	return { ...fallbackResult(original), fallbackReason, rawReplyChars, attempts };
}

/** `provider_error:<status>` when the provider's HTTP status is known, else `provider_error`. */
function providerReason(report: CompletionReport | undefined): string {
	return report?.httpStatus === undefined
		? "provider_error"
		: `provider_error:${report.httpStatus}`;
}

export async function runUplift(input: {
	original: string;
	conversation?: string;
	complete: (system: string, user: string, signal?: AbortSignal) => Promise<string>;
	signal?: AbortSignal;
	/** The completer's report for its most recent call; absent when the route reports nothing. */
	report?: () => CompletionReport | undefined;
	/**
	 * Grammar gate. Default (omitted) is "enforce": every non-staged grammar
	 * failure (parse, dangling-FSM, depth, duplicate, orphan, structural,
	 * doublet, root_spawn) falls back. Explicit "advisory" is the opt-out,
	 * tolerating grammar failures and returning the sanitised reply (the seam
	 * checks missing_child/root_spawn still apply in both modes). Only the
	 * staged trio's missing_child is tolerated by enforce.
	 */
	grammarGate?: "advisory" | "enforce";
}): Promise<UpliftResult> {
	const original = input.original;

	// The report seam is the completer's own bookkeeping: a throwing one reads as absent and never escapes.
	const readReport = (): CompletionReport | undefined => {
		try {
			return input.report?.();
		} catch {
			// reason: fail-open: a broken report seam must not turn an uplift into a failed flight
			return undefined;
		}
	};

	let raw: unknown;
	try {
		raw = await input.complete(
			UPLIFT_SYSTEM_PROMPT,
			buildPayload(original, input.conversation),
			input.signal,
		);
	} catch (error) {
		if (isAbortError(error)) throw error;
		const report = readReport();
		return fallbackWith(original, providerReason(report), 0, report?.attempts ?? 1);
	}

	const report = readReport();
	const attempts = report?.attempts ?? 1;
	if (raw !== undefined && raw !== null && typeof raw !== "string") {
		return fallbackWith(original, "engine_error", 0, attempts);
	}
	const reply = raw ?? "";
	try {
		if (!reply.trim()) return fallbackWith(original, "empty_reply", reply.length, attempts);
		// F-5: the legacy seam now rejects root spawns itself; only an explicit
		// advisory grammar gate opts out here (validateSpecGrammar still reports
		// root_spawn below, advisory merely declines to enforce it).
		// F-10: root spawns are never opted out by the advisory gate - the
		// seam rejects them in every mode; advisory tolerates only grammar
		// findings below, never a root MERGE_GATE/SECRETS/SECURITY_REVIEW.
		const seamOpts = { allowRootSpawn: false };
		// F-7: no legacy-presence retry in any mode: wrapper/inert/foreign-
		// namespace children must not satisfy the live gate. Direct callers
		// migrating off the old contract may pass presence:"legacy" to
		// checkUpliftXml themselves (F-9 shim).
		const checked = checkUpliftXml(reply, original, undefined, seamOpts);
		if (!checked.ok) {
			// A root opened and never closed is a cut-off reply; a closed root short of
			// direct children (tightened gate, F-7/F-8) surfaces its missing names
			// instead of collapsing into unparseable_reply; everything else is not an uplift.
			// Mapping below: unclosed_root -> truncated_reply; root_spawn /
			// second_root -> grammar_invalid:<reason>; oversize ->
			// oversize_reply (distinct, NOT the pre-existing
			// unparseable_reply); missing_child / no_root -> unparseable_reply.
			// Detail stays on the typed UpliftCheck for in-repo callers.
			// F-6: exhaustive over UpliftCheck reasons: every reason is named
			// explicitly (no fallthrough): oversize/root_spawn/second_root keep
			// their distinct reasons, no_root/missing_child stay unparseable_reply.
			const reason =
				checked.reason === "unclosed_root"
					? "truncated_reply"
					: checked.reason === "root_spawn"
						? "grammar_invalid:root_spawn"
						: checked.reason === "second_root"
							? "grammar_invalid:second_root"
							: checked.reason === "oversize"
								? "oversize_reply"
								: checked.reason === "no_root" || checked.reason === "missing_child"
									? "unparseable_reply"
									: "unparseable_reply";
			return fallbackWith(original, reason, reply.length, attempts);
		}
		const xml = checked.xml;
		// F-5: the grammar gate is enforced by default on the sanitised
		// document. Only the staged skeleton trio
		// (OUT_OF_SCOPE/ASSUMPTIONS/AMBIGUITIES, not yet live-required) is
		// tolerated; every parse/nesting/duplicate failure (malformed,
		// dangling FSM, depth, duplicates, orphan spawns, DOCTYPE entities)
		// and any root-level MERGE_GATE/SECRETS/SECURITY_REVIEW section falls
		// back instead of returning source=llm unexamined. Explicit
		// "advisory" opts out of this pass only; the seam checks above still
		// applied in both modes.
		// F-7/F-8: no parse defect is tolerated in enforce - not entity
		// references, DOCTYPE/declaration placement, or size_exceeded. The
		// former seamTolerated detail-substring filter dropped exactly those
		// failures, and because validateSpecGrammar short-circuits on parse
		// failures it left blocking empty, so a tolerated defect smuggled
		// unchecked dangling-FSM/depth/duplicate/orphan violations past the
		// gate; matching substrings of model-controlled detail text also let
		// unrelated malformed names (e.g. <a:b:DOCTYPE>, an unbound
		// <declaration:FOO>) masquerade as tolerated sites. Fixed-site
		// tolerance cannot rescue the short-circuit (the later checks never
		// ran on a malformed tree), so enforce tolerates only the staged
		// trio's missing_child, keyed on the failure's fixed check/code/tag.
		// Prolog comment/PI bytes the seam slice already dropped never reach
		// this validator, so they remain llm; anything still present in the
		// sanitised document blocks. "advisory" remains the sole opt-out.
		const grammar = validateSpecGrammar(xml);
		const staged = new Set(["OUT_OF_SCOPE", "ASSUMPTIONS", "AMBIGUITIES"]);
		const blocking = grammar.failures.filter(
			(f) => !(f.check === "skeleton" && f.code === "missing_child" && staged.has(f.tag)),
		);
		if (input.grammarGate !== "advisory" && blocking.length > 0) {
			// Prefer a parse failure for the reason: the retained list is capped
			// and critical entries replace later slots, so blocking[0] need not
			// be the earliest failure in document order.
			const reason = (blocking.find((f) => f.check === "parse") ?? blocking[0]!).code;
			return fallbackWith(original, `grammar_invalid:${reason}`, reply.length, attempts);
		}
		// No separate root-spawn scan: validateSpecGrammar already emits
		// root_spawn (any case/namespace) into failures, so it is in blocking
		// above; duplicating it here would be dead code masking divergence.
		return {
			xml,
			original,
			root: xml.trim().match(/^<([A-Za-z_][\w.-]*)\b/)?.[1] ?? "UPLIFTED_PROMPT",
			source: "llm",
			...(report ? { attempts } : {}),
		};
	} catch {
		// reason: fail-open: an engine bug while post-processing a reply falls back instead of failing the flight
		return fallbackWith(original, "engine_error", reply.length, attempts);
	}
}
