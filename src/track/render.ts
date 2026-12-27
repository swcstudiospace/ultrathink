// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Embeds created tracker rows (Linear issues, Notion pages) into the uplifted spec
 * and renders the TODO checklist the agent copies into its task list.
 */
import { clip, FIELD_CAPS } from "../resilience/limits.ts";
import { stepKey } from "./create.ts";
import { primaryRefs } from "./provider.ts";
import type { IssueRef, SubIssueRow, TrackingRefs, TrackPlan } from "./types.ts";
import { escapeXml } from "../uplift/xml.ts";

const NODE_TAG_RE = /<NODE\b([^>]*?)(\s*\/?)>/g;
const ID_ATTR_RE = /\sid="([^"]*)"/;
const TRACK_ATTR_RE = /\s(?:issue|issueUrl|notionUrl|planeUrl)="[^"]*"/g;
const ISSUES_BLOCK_RE = /\n?[ \t]*<ISSUES graphId="[^"]*"[\s\S]*?<\/ISSUES>/g;
const GRAPH_CLOSE = "</GRAPH_OF_THOUGHT>";

/** "[n1] Step 3: …" -> "Step 3: …"; leaves other items untouched. */
function stripNodePrefix(item: string, nodeId: string): string {
	const prefix = `[${nodeId}] `;
	return item.startsWith(prefix) ? item.slice(prefix.length) : item;
}

function attr(name: string, value: string | undefined): string {
	return value ? ` ${name}="${escapeXml(value)}"` : "";
}

function linkAttrs(
	ref: IssueRef | undefined,
	notionUrl: string | undefined,
	planeUrl: string | undefined,
): string {
	const pending = !ref && !notionUrl ? ' status="pending"' : "";
	return `${pending}${attr("identifier", ref?.identifier)}${attr("url", ref?.url)}${attr("notionUrl", notionUrl)}${attr("planeUrl", planeUrl)}`;
}

/** The Plane link of a row that is already shown by its Linear issue; undefined when Plane's is the one shown. */
function planeUrlBeside(
	tracking: TrackingRefs,
	part: "nodes" | "steps",
	key: string,
): string | undefined {
	return tracking.linear[part][key] ? tracking.plane?.[part][key]?.url : undefined;
}

function stepsOf(plan: TrackPlan, nodeId: string): SubIssueRow[] {
	return plan.subIssues.filter((s) => s.nodeId === nodeId).sort((a, b) => a.step - b.step);
}

function issuesBlock(plan: TrackPlan, tracking: TrackingRefs): string {
	const lines = [
		`<ISSUES graphId="${escapeXml(tracking.graphId)}" status="${escapeXml(tracking.status)}"${attr("notionTaskUrl", tracking.notion.taskUrl)}${attr("planeProjectUrl", tracking.plane?.project?.url)}>`,
	];
	const primary = primaryRefs(tracking);
	for (const issue of plan.issues) {
		const ref = primary.nodes[issue.nodeId];
		lines.push(
			`\t<ISSUE node="${escapeXml(issue.nodeId)}"${linkAttrs(ref, tracking.notion.nodes[issue.nodeId], planeUrlBeside(tracking, "nodes", issue.nodeId))}>${escapeXml(issue.item)}`,
		);
		for (const sub of stepsOf(plan, issue.nodeId)) {
			const key = stepKey(sub.nodeId, sub.step);
			lines.push(
				`\t\t<SUBISSUE step="${sub.step}"${linkAttrs(primary.steps[key], tracking.notion.steps[key], planeUrlBeside(tracking, "steps", key))}>${escapeXml(stripNodePrefix(sub.item, sub.nodeId))}</SUBISSUE>`,
			);
		}
		lines.push("\t</ISSUE>");
	}
	lines.push("</ISSUES>");
	return lines.join("\n");
}

/**
 * Idempotently links the spec to its tracker rows: NODE tags gain issue/issueUrl/notionUrl
 * attributes and one ISSUES block sits after the graph (or before the root's closing tag).
 */
export function injectTrackingXml(xml: string, plan: TrackPlan, tracking: TrackingRefs): string {
	const stripped = xml.replace(ISSUES_BLOCK_RE, "");
	const block = issuesBlock(plan, tracking);
	const primary = primaryRefs(tracking);
	const graphEnd = stripped.lastIndexOf(GRAPH_CLOSE);
	if (graphEnd >= 0) {
		// Only the real graph (the last one) is rewritten; user text copied into ORIGINAL stays verbatim.
		const openAt = stripped.lastIndexOf("<GRAPH_OF_THOUGHT", graphEnd);
		const start = openAt >= 0 ? openAt : graphEnd;
		const at = graphEnd + GRAPH_CLOSE.length;
		const graph = stripped
			.slice(start, at)
			.replace(NODE_TAG_RE, (whole, attrs: string, close: string) => {
				const id = ID_ATTR_RE.exec(attrs)?.[1];
				if (id === undefined) return whole;
				const ref = primary.nodes[id];
				const notionUrl = tracking.notion.nodes[id];
				const extra = `${attr("issue", ref?.identifier)}${attr("issueUrl", ref?.url)}${attr("notionUrl", notionUrl)}${attr("planeUrl", planeUrlBeside(tracking, "nodes", id))}`;
				return `<NODE${attrs.replace(TRACK_ATTR_RE, "")}${extra}${close}>`;
			});
		return `${stripped.slice(0, start)}${graph}\n${block}${stripped.slice(at)}`;
	}
	const rootClose = stripped.lastIndexOf("</");
	if (rootClose < 0) return `${stripped}\n${block}`;
	const before = stripped.slice(0, rootClose).replace(/\n*$/, "");
	return `${before}\n${block}\n${stripped.slice(rootClose)}`;
}

/**
 * Inverse of `injectTrackingXml`: drops the `<ISSUES>` block (and the newline before it) and the issue/issueUrl/notionUrl
 * attributes the last graph's NODE tags gained, leaving the spec as planned.
 */
export function stripTrackingXml(xml: string): string {
	const stripped = xml.replace(ISSUES_BLOCK_RE, "");
	const graphEnd = stripped.lastIndexOf(GRAPH_CLOSE);
	if (graphEnd < 0) return stripped;
	const openAt = stripped.lastIndexOf("<GRAPH_OF_THOUGHT", graphEnd);
	const start = openAt >= 0 ? openAt : graphEnd;
	const at = graphEnd + GRAPH_CLOSE.length;
	const graph = stripped
		.slice(start, at)
		.replace(NODE_TAG_RE, (whole, attrs: string, close: string) =>
			ID_ATTR_RE.test(attrs) ? `<NODE${attrs.replace(TRACK_ATTR_RE, "")}${close}>` : whole,
		);
	return `${stripped.slice(0, start)}${graph}${stripped.slice(at)}`;
}

function todoLine(
	indent: string,
	id: string,
	ref: IssueRef | undefined,
	title: string,
	notionUrl: string | undefined,
	planeUrl: string | undefined,
	max: number,
): string {
	// Model-controlled text on one line, capped: a newline in it would open a heading or a fake checklist item.
	const line = clip(title.replace(/\s+/g, " ").trim(), max).text;
	const notion = notionUrl ? ` · notion: ${notionUrl}` : "";
	// Tracker values are untrusted text: escape the link text, and percent-encode the destination so they cannot close the link early.
	const link = ref
		? `[${ref.identifier.replace(/[\\[\]]/g, "\\$&")}](${ref.url.replace(/[\s()\\<>]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`)})`
		: "(pending)";
	const plane = planeUrl ? ` · plane: ${planeUrl}` : "";
	return `${indent}- [ ] ${id} · ${link} · ${line}${notion}${plane}`;
}

/** Markdown checklist, one line per node then its indented steps, each carrying its tracker links. */
export function formatTrackingTodos(plan: TrackPlan, tracking: TrackingRefs): string {
	const lines: string[] = [];
	const primary = primaryRefs(tracking);
	for (const issue of plan.issues) {
		lines.push(
			todoLine(
				"",
				issue.nodeId,
				primary.nodes[issue.nodeId],
				stripNodePrefix(issue.item, issue.nodeId),
				tracking.notion.nodes[issue.nodeId],
				planeUrlBeside(tracking, "nodes", issue.nodeId),
				FIELD_CAPS.title,
			),
		);
		for (const sub of stepsOf(plan, issue.nodeId)) {
			const key = stepKey(sub.nodeId, sub.step);
			lines.push(
				todoLine(
					"  ",
					key,
					primary.steps[key],
					stripNodePrefix(sub.item, sub.nodeId),
					tracking.notion.steps[key],
					planeUrlBeside(tracking, "steps", key),
					FIELD_CAPS.step,
				),
			);
		}
	}
	return lines.join("\n");
}
