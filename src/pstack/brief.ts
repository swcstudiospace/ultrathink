// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Renders a bound workbook as the subagent brief (§E2): one markdown
 * document a dispatched unit reads before it runs. The brief carries the
 * frozen graph context (position, dependencies, acceptance criteria) and
 * every step in compilation order, under its id, with the instruction,
 * required tools/skills, check and evidence slot that step runs under.
 *
 * Pure and total: a malformed workbook renders a degraded brief rather
 * than throwing, so the hook path stays fail-open (see
 * `pstackRosterFor` in `../claude/hook.ts`).
 */
import type { Workbook } from "./workbook.ts";
import { workbookHandle } from "./workbook.ts";

function listOrNone(values: readonly string[] | undefined): string {
	return values && values.length > 0 ? values.join(", ") : "none";
}

/**
 * Renders one workbook as a markdown brief: a header naming the workbook
 * and its playbook, a `## Context` section with the graph position,
 * dependencies and acceptance criteria, and a `## Steps` section with
 * each step in order under its id. Deterministic: the same workbook
 * renders the same brief.
 */
export function renderBrief(workbook: Workbook): string {
	const lines: string[] = [];
	lines.push(`# Workbook brief: ${workbook.id}`);
	lines.push(
		`Playbook: ${workbook.playbook.name}@${workbook.playbook.version} (digest ${workbook.playbook.digest})`,
	);
	lines.push(`Digest: ${workbook.digest}`);
	lines.push(`Handle: ${workbookHandle(workbook.digest)}`);
	if (workbook.predecessor !== undefined) {
		lines.push(`Predecessor: ${workbook.predecessor}`);
	}
	lines.push("");
	lines.push("## Context");
	const position = workbook.context.graphPosition;
	const positionDetail = [
		`phase=${position.phase}`,
		`node=${position.nodeId}`,
		...(position.wave !== undefined ? [`wave=${position.wave}`] : []),
		...(position.index !== undefined ? [`index=${position.index}`] : []),
	].join(" ");
	lines.push(`Graph position: ${positionDetail}`);
	lines.push(
		`Node: ${workbook.node.graphId}/${workbook.node.nodeId} (phase ${workbook.node.phase})`,
	);
	lines.push(`Dependencies: ${listOrNone(workbook.context.dependencies)}`);
	lines.push("Acceptance criteria:");
	if (workbook.context.acceptanceCriteria.length > 0) {
		for (const criterion of workbook.context.acceptanceCriteria) {
			lines.push(`- ${criterion}`);
		}
	} else {
		lines.push("- none");
	}
	lines.push("");
	lines.push("## Steps");
	if (workbook.steps.length === 0) {
		lines.push("none");
	}
	workbook.steps.forEach((step, index) => {
		lines.push(`### ${index + 1}. ${step.id}`);
		lines.push(`- Instruction: ${step.instructionRef}`);
		lines.push(`- Required tools: ${listOrNone(step.requiredTools)}`);
		lines.push(`- Required skills: ${listOrNone(step.requiredSkills)}`);
		lines.push(
			step.check.kind === "command"
				? `- Check: command \`${step.check.command}\``
				: "- Check: manual",
		);
		lines.push(
			`- Evidence: ${step.evidenceSlot.artifact} (digest field: ${step.evidenceSlot.digestField})`,
		);
		lines.push(`- Exit criteria: ${step.exitCriteria}`);
	});
	return lines.join("\n");
}
