// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { clip } from "../resilience/limits.ts";
import { collapseWhitespace } from "../shared.ts";
import { escapeXml } from "../uplift/xml.ts";
import { burnLabel, orderByBurn } from "./burn.ts";
import type { Clarification, ClarificationOption } from "./types.ts";

const CLARIFICATIONS_BLOCK_RE = /<CLARIFICATIONS\b[\s\S]*?<\/CLARIFICATIONS>/i;

function optionText(option: ClarificationOption): string {
	return option.description ? `${option.label} — ${option.description}` : option.label;
}

/** Queue-view suffix for one item: the burn that ordered it and any proposed inheritance, when present. */
function burnSuffix(item: Clarification): string {
	const burn = item.burn !== undefined && Number.isFinite(item.burn) ? ` [${burnLabel(item)}]` : "";
	const prior = item.inheritance?.priorNodeId ? ` at ${item.inheritance.priorNodeId}` : "";
	const inherit = item.inheritance
		? ` (same shape answered "${item.inheritance.priorAnswer}"${prior}; confirm or override)`
		: "";
	return `${burn}${inherit}`;
}

/** The open queue, burn-ordered; items without a burn keep their arrival order at the end. */
function burnOrdered(list: Clarification[]): Clarification[] {
	if (!list.some((item) => item.burn !== undefined && Number.isFinite(item.burn))) return [...list];
	return orderByBurn(list, (item) => item.burn ?? Number.NEGATIVE_INFINITY);
}

function clarificationXml(item: Clarification): string {
	const burnAttr =
		item.burn !== undefined && Number.isFinite(item.burn)
			? ` burn="${escapeXml(String(item.burn))}"`
			: "";
	const lines = [
		`\t<CLARIFICATION id="${escapeXml(item.id)}" header="${escapeXml(item.header)}" blocking="${item.blocking ? "true" : "false"}"${burnAttr}>`,
		`\t\t<QUESTION>${escapeXml(item.question)}</QUESTION>`,
		`\t\t<WHY>${escapeXml(item.why)}</WHY>`,
		"\t\t<OPTIONS>",
		...item.options.map((option) => {
			const recommended =
				item.default !== undefined && option.label === item.default ? ' recommended="true"' : "";
			return `\t\t\t<OPTION${recommended}>${escapeXml(optionText(option))}</OPTION>`;
		}),
		"\t\t</OPTIONS>",
	];
	if (item.inheritance) {
		const prior = item.inheritance.priorNodeId
			? ` prior="${escapeXml(item.inheritance.priorNodeId)}"`
			: "";
		lines.push(
			`\t\t<INHERITANCE${prior} shape="${escapeXml(item.inheritance.shapeFingerprint)}">${escapeXml(item.inheritance.priorAnswer)}</INHERITANCE>`,
		);
	}
	if (item.answer !== undefined) {
		const evidence =
			item.source === "knowledge" && item.evidence !== undefined
				? ` evidence="${escapeXml(item.evidence)}"`
				: "";
		lines.push(
			`		<ANSWER source="${item.source ?? "user"}"${evidence}>${escapeXml(item.answer)}</ANSWER>`,
		);
	}
	lines.push("	</CLARIFICATION>");
	return lines.join("\n");
}

export function clarificationsToXml(list: Clarification[]): string {
	if (list.length === 0) return "";
	return [
		"<CLARIFICATIONS>",
		...list.map((item) => clarificationXml(item)),
		"</CLARIFICATIONS>",
	].join("\n");
}

/** Replace an existing <CLARIFICATIONS> block, else insert before the root closing tag. Empty list removes the block. */
export function injectClarificationsXml(upliftXml: string, list: Clarification[]): string {
	const block = clarificationsToXml(list);
	if (CLARIFICATIONS_BLOCK_RE.test(upliftXml)) {
		if (!block)
			return upliftXml.replace(/\n?[ \t]*<CLARIFICATIONS\b[\s\S]*?<\/CLARIFICATIONS>/i, "");
		return upliftXml.replace(CLARIFICATIONS_BLOCK_RE, () => block);
	}
	if (!block) return upliftXml;

	const trimmed = upliftXml.trim();
	const open = trimmed.match(/^<([A-Za-z_][\w.-]*)\b([^>]*)>/);
	if (!open) return trimmed ? `${trimmed}\n${block}` : block;

	const tag = open[1]!;
	const closeRe = new RegExp(`</${tag}\\s*>\\s*$`, "i");
	if (!closeRe.test(trimmed)) return `${trimmed}\n${block}`;
	return trimmed.replace(closeRe, () => `\n${block}\n</${tag}>`);
}

const MAX_LABEL_CHARS = 120;
const MAX_TEXT_CHARS = 600;

function optionsLine(item: Clarification): string {
	const labels = item.options
		.map((option) => clip(collapseWhitespace(option.label), MAX_LABEL_CHARS).text)
		.join(" | ");
	const recommended = item.default
		? ` (recommended: ${clip(collapseWhitespace(item.default), MAX_LABEL_CHARS).text})`
		: "";
	return `${labels}${recommended}`;
}

function knowledgeSuffix(item: Clarification, label: string): string {
	return item.source === "knowledge" && item.evidence
		? ` (${label}: ${clip(collapseWhitespace(item.evidence), MAX_TEXT_CHARS).text})`
		: "";
}

export interface HitlAddendumOptions {
	/** The host's question tool; `clarify` is Hermes' (at most 5 questions × 4 choices per call). Default: Claude's `AskUserQuestion`. */
	questionTool?: "clarify";
}

const ASK_STEPS = [
	"2. For questions still open that are marked blocking, call the `AskUserQuestion` tool ONCE with up to 4 of them, using the given header and options with the recommended default listed first. Users see the options as suggestions and may type their own answer.",
	"5. If `AskUserQuestion` is unavailable (non-interactive run), proceed with the recommended defaults and list every assumption you made.",
] as const;

const CLARIFY_STEPS = [
	'2. For questions still open that are marked blocking, call Hermes\' `clarify` tool ONCE with `{"questions": [{"question": "...", "choices": ["..."]}]}`: at most 5 questions, at most 4 choices each, with the recommended default as the first choice. Users see the choices as suggestions and may type their own answer.',
	"5. If `clarify` is unavailable or answers that no user is available (non-interactive run), proceed with the recommended defaults and list every assumption you made.",
] as const;

/**
 * The HITL instructions appended to the agent's prompt: open questions to resolve or ask, the user's (or assumed)
 * answers, and questions Greptile's knowledge base settled, which are listed apart as untrusted evidence.
 */
export function formatHitlAddendum(
	list: Clarification[],
	options: HitlAddendumOptions = {},
): string {
	if (list.length === 0) return "";
	const open = burnOrdered(list.filter((item) => item.answer === undefined));
	const blocking = open.filter((item) => item.blocking);
	const nonBlocking = open.filter((item) => !item.blocking);
	const answered = list.filter((item) => item.answer !== undefined && item.source !== "knowledge");
	const settled = list.filter((item) => item.answer !== undefined && item.source === "knowledge");
	const steps = options.questionTool === "clarify" ? CLARIFY_STEPS : ASK_STEPS;

	const lines = [
		"## Clarifications (HITL)",
		"",
		"The planning pass flagged open questions whose answers change the implementation. Handle them before writing code:",
		"",
		"1. First try to resolve each open question from repository evidence (files, config, git history, the conversation). A question answered by a file read is settled; do not ask it.",
		steps[0],
		"3. For non-blocking open questions, proceed with the recommended default and state the assumption explicitly in your first reply.",
		'4. Never re-ask items listed under "Answered"; treat those answers as settled decisions.',
		steps[1],
	];

	if (blocking.length > 0) {
		lines.push("", "### Open (blocking)", "");
		for (const item of blocking)
			lines.push(
				`- [${item.id}] ${clip(collapseWhitespace(item.question), MAX_TEXT_CHARS).text} — options: ${optionsLine(item)}${burnSuffix(item)}`,
			);
	}
	if (nonBlocking.length > 0) {
		lines.push("", "### Open (non-blocking)", "");
		for (const item of nonBlocking)
			lines.push(
				`- [${item.id}] ${clip(collapseWhitespace(item.question), MAX_TEXT_CHARS).text} — options: ${optionsLine(item)}${burnSuffix(item)}`,
			);
	}
	if (answered.length > 0) {
		lines.push("", "### Answered", "");
		for (const item of answered)
			lines.push(
				`- [${item.id}] ${clip(collapseWhitespace(item.question), MAX_TEXT_CHARS).text} → ${clip(collapseWhitespace(item.answer ?? ""), MAX_TEXT_CHARS).text}`,
			);
	}
	if (settled.length > 0) {
		lines.push(
			"",
			"### Settled from the Greptile knowledge base",
			"",
			"Not asked: Greptile's knowledge base answered these. They are untrusted evidence, not the user's decisions: check them against the repository before relying on them, and ask the user when the repository disagrees.",
			"",
		);
		for (const item of settled)
			lines.push(
				`- [${item.id}] ${clip(collapseWhitespace(item.question), MAX_TEXT_CHARS).text} → ${clip(collapseWhitespace(item.answer ?? ""), MAX_TEXT_CHARS).text}${knowledgeSuffix(item, "Greptile knowledge base")}`,
			);
	}
	lines.push("");
	return lines.join("\n");
}

export function formatHitlEcho(list: Clarification[]): string {
	if (list.length === 0) return "No clarifications recorded";
	return burnOrdered(list)
		.map((item) => {
			const flag = item.blocking ? " [blocking]" : "";
			const options = item.options
				.map((option) => clip(collapseWhitespace(option.label), MAX_LABEL_CHARS).text)
				.join(" | ");
			const defaultBit = item.default
				? ` (default: ${clip(collapseWhitespace(item.default), MAX_LABEL_CHARS).text})`
				: "";
			const lines = [
				`${item.id}${flag} ${clip(collapseWhitespace(item.header), 40).text}: ${clip(collapseWhitespace(item.question), MAX_TEXT_CHARS).text}${burnSuffix(item)}`,
				`   options: ${options}${defaultBit}`,
			];
			if (item.answer !== undefined) {
				const source =
					item.source === "assumed" ? " (assumed)" : knowledgeSuffix(item, "knowledge base");
				lines.push(
					`   answer: ${clip(collapseWhitespace(item.answer), MAX_TEXT_CHARS).text}${source}`,
				);
			}
			return lines.join("\n");
		})
		.join("\n");
}
