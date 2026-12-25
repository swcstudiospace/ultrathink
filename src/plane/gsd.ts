// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Turns one milestone of a GSD `.planning` folder into a Plane breakdown: every phase becomes an issue, and its plans and
 * requirements (or, when it has neither, its success criteria) become sub-issues. Ticked boxes land in the completed
 * column and the phase STATE.md names as current lands in the started one.
 *
 * Only fixed file names under `<root>/.planning` are read, and only when they resolve inside the repository: the root is
 * a tool argument, and what is read here is published to a board.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { externalId } from "./content.ts";
import type { PlaneSyncItem } from "./service.ts";
import type { PlaneGroup } from "./types.ts";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const VERSION = /\bv(\d+(?:\.\d+)*)\b/;
const VERSION_ARGUMENT = /^v?(\d+(?:\.\d+)*)$/;
const PHASE_NAME = String.raw`Phase\s+(\d+(?:\.\d+)*)\s*:\s*(.+?)`;
const PHASE_HEADING = new RegExp(String.raw`^#{3,4}\s+${PHASE_NAME}\s*$`);
const PHASE_CHECKBOX = new RegExp(
	String.raw`^\s*[-*]\s+\[([ xX])\]\s+\*\*${PHASE_NAME}\*\*\s*(?:-+\s*|:\s*)?(.*)$`,
);
const PLAN_CHECKBOX =
	/^\s*[-*]\s+\[([ xX])\]\s+(?:\*\*)?(?:Plan\s+)?(\d+(?:\.\d+)*-\d+)(?:-PLAN\.md)?(?:\*\*)?\s*(?:[:\u2013\u2014-]+\s*)?(.*)$/;
const FIELD = /^\*\*([^*:]+?)(?:\s*\([^)*]*\))?:?\*\*:?\s*(.*)$/;
const REQUIREMENT_ID = /\b[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+\b/g;
const REQUIREMENT_LINE =
	/^\s*[-*]\s+(?:\[([ xX])\]\s+)?\*\*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+)\*\*\s*(?:\([^)]*\))?\s*:?\s*(.*)$/;

/** The folder holds no milestone this parser can read; the message says what is missing. */
export class GsdFormatError extends Error {
	override readonly name = "GsdFormatError";
}

interface GsdPlan {
	id: string;
	title: string;
	done: boolean;
}

interface GsdRequirement {
	id: string;
	text: string;
	done: boolean;
}

interface GsdPhase {
	number: string;
	title: string;
	summary: string;
	goal: string;
	done: boolean;
	requirements: string[];
	criteria: string[];
	plans: GsdPlan[];
}

interface GsdMilestone {
	/** For example `v1.42`; "" when the roadmap names no version. */
	version: string;
	title: string;
	phases: GsdPhase[];
}

interface Section {
	version: string;
	title: string;
	/** The heading calls it completed or shipped. */
	closed: boolean;
	phases: Map<string, GsdPhase>;
}

function newPhase(number: string, title: string): GsdPhase {
	return {
		number,
		title: title.trim(),
		summary: "",
		goal: "",
		done: false,
		requirements: [],
		criteria: [],
		plans: [],
	};
}

/** Every milestone section of a ROADMAP.md that lists phases, in file order. */
function parseRoadmap(markdown: string): { milestone: GsdMilestone; closed: boolean }[] {
	const sections: Section[] = [];
	let section: Section = { version: "", title: "", closed: false, phases: new Map() };
	sections.push(section);
	let phase: GsdPhase | undefined;
	let field = "";
	const phaseOf = (number: string, title: string): GsdPhase => {
		const known = section.phases.get(number);
		if (known) return known;
		const made = newPhase(number, title);
		section.phases.set(number, made);
		return made;
	};
	for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
		const heading = PHASE_HEADING.exec(line);
		if (heading) {
			phase = phaseOf(heading[1] as string, heading[2] as string);
			field = "";
			continue;
		}
		if (/^#{1,4}\s/.test(line)) {
			phase = undefined;
			field = "";
			const text = line.replace(/^#+\s+/, "");
			const version = VERSION.exec(text);
			// `## Current Milestone: v1.2 Name` and `### v1.2 Name (In Progress)` open a milestone; `### Phases` does not.
			if (version && /^#{1,3}\s/.test(line)) {
				section = {
					version: `v${version[1]}`,
					title: text
						.slice(version.index + version[0].length)
						.replace(/^[\s:-]+/, "")
						.replace(/\s*\([^)]*\)\s*$/, "")
						.trim(),
					closed: /\b(?:completed|shipped|archived)\b/i.test(text),
					phases: new Map(),
				};
				sections.push(section);
			}
			continue;
		}
		const listed = PHASE_CHECKBOX.exec(line);
		if (listed) {
			const entry = phaseOf(listed[2] as string, listed[3] as string);
			entry.done = listed[1] !== " ";
			entry.summary = (listed[4] ?? "").trim();
			continue;
		}
		if (!phase) continue;
		const plan = PLAN_CHECKBOX.exec(line);
		if (plan) {
			const id = plan[2] as string;
			phase.plans.push({
				id,
				title: (plan[3] ?? "").trim() || `Plan ${id}`,
				done: plan[1] !== " ",
			});
			continue;
		}
		const named = FIELD.exec(line.trim());
		if (named) {
			field = (named[1] as string).trim().toLowerCase();
			const value = (named[2] ?? "").trim();
			if (field === "goal") phase.goal = value;
			else if (field === "requirements") phase.requirements = value.match(REQUIREMENT_ID) ?? [];
			continue;
		}
		if (field.startsWith("success criteria")) {
			const criterion = /^\s*\d+[.)]\s+(.+)$/.exec(line)?.[1];
			if (criterion) phase.criteria.push(criterion.trim());
			else if (line.trim() !== "" && phase.criteria.length > 0)
				phase.criteria[phase.criteria.length - 1] += ` ${line.trim()}`;
		} else if (field === "goal" && line.trim() !== "") phase.goal += ` ${line.trim()}`;
	}
	return sections
		.filter((entry) => entry.phases.size > 0)
		.map((entry) => ({
			milestone: {
				version: entry.version,
				title: entry.title,
				phases: [...entry.phases.values()],
			},
			closed: entry.closed,
		}));
}

/** Requirement id to its text and tick, from a REQUIREMENTS.md. */
function parseRequirements(markdown: string): Map<string, GsdRequirement> {
	const found = new Map<string, GsdRequirement>();
	for (const line of markdown.split(/\r?\n/)) {
		const match = REQUIREMENT_LINE.exec(line);
		if (!match || found.has(match[2] as string)) continue;
		found.set(match[2] as string, {
			id: match[2] as string,
			text: (match[3] ?? "").trim(),
			done: match[1] !== undefined && match[1] !== " ",
		});
	}
	return found;
}

/** The front matter fields of STATE.md this module uses. */
function parseState(markdown: string): { milestone?: string; phase?: string } {
	const front = /^---\n([\s\S]*?)\n---/.exec(markdown.replace(/\r\n?/g, "\n"))?.[1] ?? "";
	const read = (name: string): string | undefined =>
		new RegExp(`^${name}:\\s*["']?([^"'\\n]+?)["']?\\s*$`, "m").exec(front)?.[1];
	const version = VERSION.exec(read("milestone") ?? "")?.[1];
	const phase = /^\d+(?:\.\d+)*/.exec(read("current_phase") ?? "")?.[0];
	return {
		...(version ? { milestone: `v${version}` } : {}),
		...(phase ? { phase } : {}),
	};
}

function readPlanning(root: string, name: string): string | undefined {
	let path: string;
	try {
		// Neither the folder nor the file may lead elsewhere through a link: only what is under .planning is published.
		const folder = join(realpathSync(root), ".planning");
		if (realpathSync(folder) !== folder) return undefined;
		path = realpathSync(join(folder, name));
		if (!path.startsWith(`${folder}${sep}`)) return undefined;
		const info = statSync(path);
		if (!info.isFile() || info.size > MAX_FILE_BYTES) return undefined;
	} catch {
		// reason: an absent file is a normal state of a planning folder; the caller names the one it cannot do without
		return undefined;
	}
	return readFileSync(path, "utf8");
}

export interface GsdBreakdown {
	milestone: GsdMilestone;
	requirements: Map<string, GsdRequirement>;
	currentPhase?: string;
}

/**
 * Reads one milestone from `<root>/.planning`. Without `wanted` it is the milestone STATE.md names, else the first one the
 * roadmap does not call completed.
 */
export function readGsdMilestone(root: string, wanted?: string): GsdBreakdown {
	const asked = wanted === undefined ? undefined : VERSION_ARGUMENT.exec(wanted.trim())?.[1];
	if (wanted !== undefined && asked === undefined)
		throw new GsdFormatError("milestone must be a version such as v1.2");
	const state = parseState(readPlanning(root, "STATE.md") ?? "");
	const version = asked === undefined ? state.milestone : `v${asked}`;
	const archived = version ? readPlanning(root, `milestones/${version}-ROADMAP.md`) : undefined;
	const roadmap = readPlanning(root, "ROADMAP.md");
	if (roadmap === undefined && archived === undefined)
		throw new GsdFormatError("no readable .planning/ROADMAP.md under this root");
	const candidates = [roadmap, archived].flatMap((file) => (file ? parseRoadmap(file) : []));
	const chosen =
		candidates.find((entry) => version !== undefined && entry.milestone.version === version) ??
		(asked === undefined
			? (candidates.find((entry) => !entry.closed) ?? candidates[0])
			: undefined);
	if (!chosen)
		throw new GsdFormatError(
			`no phases found${asked === undefined ? "" : ` for milestone v${asked}`} in .planning/ROADMAP.md`,
		);
	const { milestone } = chosen;
	const requirements = parseRequirements(
		[
			milestone.version && readPlanning(root, `milestones/${milestone.version}-REQUIREMENTS.md`),
			readPlanning(root, "REQUIREMENTS.md"),
		]
			.filter(Boolean)
			.join("\n"),
	);
	return {
		milestone,
		requirements,
		...(state.phase && state.milestone === milestone.version ? { currentPhase: state.phase } : {}),
	};
}

/** The breakdown as Plane rows. Keys start with `gsd/<repo>/<milestone>`, so a repeat finds the same rows. */
export function gsdToSyncItems(repo: string, breakdown: GsdBreakdown): PlaneSyncItem[] {
	const { milestone, requirements, currentPhase } = breakdown;
	const label = milestone.version || "roadmap";
	return milestone.phases.map((phase) => {
		const current = phase.number === currentPhase;
		const column: PlaneGroup = phase.done ? "completed" : current ? "started" : "unstarted";
		const columnOf = (done: boolean): PlaneGroup =>
			done || phase.done ? "completed" : "unstarted";
		const key = (...parts: string[]): string =>
			externalId("gsd", repo, label, `phase-${phase.number}`, ...parts);
		const footer = `GSD ${label} phase ${phase.number}`;
		const subIssues: PlaneSyncItem["subIssues"] = [
			...[...new Map(phase.plans.map((plan) => [plan.id, plan])).values()].map((plan) => ({
				key: key("plan", plan.id),
				title: `Plan ${plan.id}: ${plan.title.replace(/^Plan \S+$/, phase.title)}`,
				description: plan.title,
				footer,
				column: columnOf(plan.done),
			})),
			...[...new Set(phase.requirements)].map((id) => {
				const requirement = requirements.get(id);
				return {
					key: key("requirement", id),
					title: requirement?.text ? `${id}: ${requirement.text}` : id,
					description: requirement?.text || `Requirement ${id} of phase ${phase.number}.`,
					footer,
					column: columnOf(requirement?.done === true),
				};
			}),
		];
		if (subIssues.length === 0)
			subIssues.push(
				...phase.criteria.map((criterion, index) => ({
					key: key("criterion", String(index + 1)),
					title: `Criterion ${index + 1}: ${criterion}`,
					description: criterion,
					footer,
					column: columnOf(false),
				})),
			);
		return {
			key: key(),
			title: `${label} Phase ${phase.number}: ${phase.title}`,
			description: [
				phase.goal || phase.summary,
				phase.criteria.length > 0
					? `### Success criteria\n${phase.criteria.map((criterion) => `- ${criterion}`).join("\n")}`
					: "",
			]
				.filter(Boolean)
				.join("\n\n"),
			footer: milestone.title ? `${footer} (${milestone.title})` : footer,
			column,
			subIssues,
		};
	});
}
