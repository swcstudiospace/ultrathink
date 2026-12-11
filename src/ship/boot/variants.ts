// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm boot variants (Wave 3, SPE-47514), one per leg, each named and
 * versioned and honestly labelled per FORENSIC-W3 section 3: the phrase
 * "workflowz ultrathink orchestrate" is NOT a trigger. The Swarm Omp hook
 * only appends steering text asking the model to call Omp's native `task`
 * tool once with a01-orchestrator; Muse and Qwen have no such classifier,
 * so their variants instruct each host's own native mechanism.
 */
import type { BootLeg } from "./config.ts";

export interface SwarmVariant {
	name: string;
	version: string;
	/** Honest manifest label for what this variant actually is. */
	mode: string;
	limitation?: string;
	build(): string;
}

export const SWARM_VARIANTS: Record<BootLeg, SwarmVariant> = {
	openrouter: {
		name: "omp-soft-steering",
		version: "1.0.0",
		mode: "soft-steering-equivalent",
		build: () =>
			[
				"<boot_swarm variant=\"omp-soft-steering@1.0.0\" mode=\"soft-steering-equivalent\">",
				"Route this work through decomposition before reviewing: call the native `task` tool exactly once, in a single batch, with one task whose agent is \"a01-orchestrator\".",
				"The orchestrator then dispatches the named sub-agents by slug in parallel waves with bounded concurrency. Do not call `task` more than once at this level.",
				"This is soft steering equivalent to the Swarm Omp before_agent_start hook: it asks the model to dispatch; it is not a workpool connection and no spawn happens in the prompt itself.",
				"</boot_swarm>",
			].join("\n"),
	},
	muse: {
		name: "claude-native-subagent",
		version: "1.0.0",
		mode: "native-subagent-instruction",
		build: () =>
			[
				"<boot_swarm variant=\"claude-native-subagent@1.0.0\" mode=\"native-subagent-instruction\">",
				"Before reviewing, use Muse's native subagent / Task mechanism to decompose this review into named sub-tasks, one Task per sub-task:",
				"- sub-task \"diff-survey\": enumerate the changed files and their risk surface.",
				"- sub-task \"finding-hunt\": examine the diff for correctness and security findings.",
				"- sub-task \"verdict-synthesis\": combine the sub-task results into the single review verdict.",
				"Run independent sub-tasks in parallel where the Task mechanism allows it, then synthesise their results yourself.",
				"</boot_swarm>",
			].join("\n"),
	},
	qwen: {
		name: "qwen-prompt-decomposition",
		version: "1.0.0",
		mode: "prompt-decomposition-equivalent",
		limitation:
			"Qwen Code in plan approval mode has no subagent/task dispatch surface the driver can invoke; this variant is prompt structuring only, executed sequentially by the one model.",
		build: () =>
			[
				"<boot_swarm variant=\"qwen-prompt-decomposition@1.0.0\" mode=\"prompt-decomposition-equivalent\">",
				"Plan-mode decomposition: work through the following sub-tasks sequentially, in order, completing each before starting the next, then produce the single review verdict.",
				"Sub-task 1: diff-survey - enumerate the changed files and their risk surface.",
				"Sub-task 2: finding-hunt - examine the diff for correctness and security findings.",
				"Sub-task 3: verdict-synthesis - combine the earlier sub-task results into the verdict.",
				"Limitation: this is a prompt-decomposition equivalent only; no subagent is spawned.",
				"</boot_swarm>",
			].join("\n"),
	},
};
