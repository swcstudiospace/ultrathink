// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB generations status view (KB incremental-upgrade programme, Phase D).
 *
 * Renders one repo's generation chain as Markdown + JSON: the current
 * generation, the indexed head vs the repo's main head (lag in commits, via
 * `git rev-list --count` when a checkout is available, else "unknown"), the
 * last drift result, the last reconciliation (generation + trigger), and any
 * quarantined generations. Read-only: nothing here writes to the chain.
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import {
	lastReconciliationManifest,
	readDriftState,
	readQuarantineRecords,
	verifyBundle,
	type DriftState,
} from "./drift.ts";
import {
	type GenerationManifest,
	generationBundlePath,
	isLiveGenerationEntry,
	readGenerationManifest,
	readGenerationPointer,
} from "./generations.ts";

export interface StatusViewOptions {
	/** The repo main head to compare the indexed head against; resolved from `repoRoot` when omitted. */
	repoHead?: string;
	/** A checkout of the repo, used to resolve the head and count the lag. */
	repoRoot?: string;
	now?: Date;
}

interface GenerationSummary {
	generation: number;
	headSha: string;
	bundleFile: string;
	pruned: boolean;
	status: string | null;
	createdAt: string | null;
	escalatedToFullBuild: boolean;
}

export interface StatusView {
	repo: string;
	dir: string;
	currentGeneration: number;
	indexedHead: string;
	repoHead: string | null;
	lagCommits: number | null;
	updatedAt: string;
	generations: GenerationSummary[];
	lastDrift: DriftState | null;
	lastReconciliation: { generation: number; trigger: string; at: string } | null;
	quarantinedGenerations: number[];
}

function gitOut(repoRoot: string, args: string[]): string {
	return execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" }).trim();
}

function resolveRepoHead(repoRoot: string): string | null {
	try {
		const sha = gitOut(repoRoot, ["rev-parse", "HEAD"]);
		return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
	} catch {
		return null;
	}
}

const SHA_RE = /^[0-9a-f]{40}$/;

function countLag(repoRoot: string, fromSha: string, toSha: string): number | null {
	// pointer.headSha is read unchecked from JSON: never interpolate a
	// non-sha (possibly option-like) value into the git range argument.
	if (!SHA_RE.test(fromSha) || !SHA_RE.test(toSha)) return null;
	try {
		const raw = gitOut(repoRoot, ["rev-list", "--count", `${fromSha}..${toSha}`]);
		const n = Number(raw);
		return Number.isInteger(n) && n >= 0 ? n : null;
	} catch {
		return null;
	}
}

/** Builds the status view (JSON shape + rendered Markdown) for one generations dir. */
export function buildStatusView(
	dir: string,
	opts: StatusViewOptions = {},
): { view: StatusView; markdown: string } | null {
	let pointer: ReturnType<typeof readGenerationPointer>;
	try {
		pointer = readGenerationPointer(dir);
	} catch {
		// F-113/F-125: corrupt pointer degrades to null; CLI synthetic path handles it.
		return null;
	}
	if (pointer === null) return null;
	const manifests: GenerationManifest[] = [];
	const summaries: GenerationSummary[] = [];
	for (const entry of pointer.generations) {
		const manifest = readGenerationManifest(dir, entry.generation);
		if (manifest !== null) manifests.push(manifest);
		summaries.push({
			generation: entry.generation,
			headSha: entry.headSha,
			// Echo only a canonically-validated bundle name, never a raw
			// pointer-supplied path.
			bundleFile: generationBundlePath(dir, entry) !== null ? entry.bundleFile : "<unsafe>",
			pruned: entry.pruned === true,
			status: entry.status ?? null,
			createdAt: manifest?.createdAt ?? null,
			escalatedToFullBuild: manifest?.escalatedToFullBuild ?? false,
		});
	}
	// A supplied --repo-head without --repo-root still cannot count lag (no
	// checkout to rev-list against), so lag stays unknown; a non-sha value is
	// dropped rather than echoed into a git range.
	const repoHead =
		opts.repoHead !== undefined
			? SHA_RE.test(opts.repoHead)
				? opts.repoHead
				: null
			: opts.repoRoot !== undefined
				? resolveRepoHead(opts.repoRoot)
				: null;
	const lagCommits =
		repoHead !== null && opts.repoRoot !== undefined
			? countLag(opts.repoRoot, pointer.headSha, repoHead)
			: null;
	const reconciliation = lastReconciliationManifest(manifests);
	const lastReconciliation =
		reconciliation !== null && typeof reconciliation.escalationReason === "string"
			? {
					generation: reconciliation.generation,
					trigger: reconciliation.escalationReason.replace(/^reconciliation:/, ""),
					at: reconciliation.createdAt,
				}
			: reconciliation !== null && reconciliation.generation === 0
				? { generation: 0, trigger: "bootstrap (baseline)", at: reconciliation.createdAt }
				: null;
	const quarantined = readQuarantineRecords(dir).map((record) => record.generation);
	const view: StatusView = {
		repo: pointer.repo,
		dir: resolve(dir),
		currentGeneration: pointer.currentGeneration,
		indexedHead: pointer.headSha,
		repoHead,
		lagCommits,
		updatedAt: pointer.updatedAt,
		generations: summaries,
		lastDrift: readDriftState(dir),
		lastReconciliation,
		quarantinedGenerations: quarantined,
	};
	return { view, markdown: renderStatusMarkdown(view) };
}

/**
 * Collapses pointer/manifest strings to one safe Markdown line: no raw
 * newlines (crafted metadata must not inject headings/lists), no unescaped
 * table pipes, no backticks closing inline code.
 */
function mdInline(value: unknown): string {
	if (typeof value !== "string") return "";
	return (
		value
			.replace(/\r\n|\r|\n+/g, " ")
			// Strip C0/C1 controls (ESC/BEL/BS/DEL, OSC introducers) and Unicode
			// bidi/zero-width controls: crafted metadata must not inject terminal
			// escapes or visually spoof neighbouring text (F-114).
			.replace(
				/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
				"",
			)
			// F-126: single pass so an escaped output backslash is never
			// reprocessed (the old \ -> \\ then \[ order reopened links).
			.replace(/[\\&<>|[\]*_~`]/g, (c) =>
				c === "\\"
					? "\\\\"
					: c === "&"
						? "&amp;"
						: c === "<"
							? "&lt;"
							: c === ">"
								? "&gt;"
								: c === "`"
									? "'"
									: `\\${c}`,
			)
			.trim()
	);
}

/** Renders the status view as Markdown. */
function renderStatusMarkdown(view: StatusView): string {
	const lines: string[] = [
		`# KB generations - ${mdInline(view.repo)}`,
		"",
		`- Current generation: ${view.currentGeneration}`,
		`- Indexed head: ${mdInline(view.indexedHead)}`,
		`- Repo main head: ${mdInline(view.repoHead ?? "unknown")}`,
		`- Lag: ${view.lagCommits === null ? "unknown" : `${view.lagCommits} commit(s) behind`}`,
		`- Pointer updated: ${mdInline(view.updatedAt)}`,
		`- Last drift check: ${
			view.lastDrift === null
				? "never run"
				: `${view.lastDrift.ok ? "ok" : `${Array.isArray(view.lastDrift.signals) ? view.lastDrift.signals.length : 0} signal(s)`} ` +
					`(gen ${view.lastDrift.generation}, ${mdInline(view.lastDrift.at)})`
		}`,
		`- Last reconciliation: ${
			view.lastReconciliation === null
				? "none recorded"
				: `gen ${view.lastReconciliation.generation} - ${mdInline(view.lastReconciliation.trigger)} (${mdInline(view.lastReconciliation.at)})`
		}`,
		`- Quarantined generations: ${
			view.quarantinedGenerations.length === 0 ? "none" : view.quarantinedGenerations.join(", ")
		}`,
		"",
		"| Generation | Head | Status | Created | Full build |",
		"| --- | --- | --- | --- | --- |",
		...view.generations.map(
			(gen) =>
				`| ${gen.generation}${gen.generation === view.currentGeneration ? " (current)" : ""} | ${mdInline(gen.headSha.slice(0, 12))} | ${mdInline(
					gen.status ?? (gen.pruned ? "pruned" : "ok"),
				)} | ${mdInline(gen.createdAt ?? "?")} | ${gen.escalatedToFullBuild ? "yes" : "no"} |`,
		),
		"",
	];
	if (
		view.lastDrift !== null &&
		Array.isArray(view.lastDrift.signals) &&
		view.lastDrift.signals.length > 0
	) {
		lines.push("## Drift signals", "");
		for (const signal of view.lastDrift.signals)
			lines.push(
				`- gen ${signal.generation} \`${mdInline(signal.kind)}\`: ${mdInline(signal.detail)}`,
			);
		lines.push("");
	}
	return lines.join("\n");
}

/**
 * The current bundle's canonical path for verification only, regardless of
 * `verifyBundle().ok` (hash/meta/manifest mismatch, quarantined/pruned):
 * `gen verify` must run the four-layer harness and report MISMATCH on a
 * drifted bundle, not mistake it for "no generations". Consumers that need a
 * trusted bundle must use `currentBundlePath` instead. Null only when no
 * pointer/entry or a non-canonical bundleFile.
 */
export function currentBundlePathForVerify(dir: string): string | null {
	let pointer: ReturnType<typeof readGenerationPointer>;
	try {
		pointer = readGenerationPointer(dir);
	} catch {
		return null;
	}
	if (pointer === null) return null;
	const entry = pointer.generations.find((e) => e.generation === pointer.currentGeneration);
	if (entry === undefined) return null;
	return generationBundlePath(dir, entry);
}

/** The current bundle path for a generations dir, or null when no chain exists. */
export function currentBundlePath(dir: string): string | null {
	let pointer: ReturnType<typeof readGenerationPointer>;
	try {
		pointer = readGenerationPointer(dir);
	} catch {
		return null;
	}
	if (pointer === null) return null;
	const entry = pointer.generations.find((e) => e.generation === pointer.currentGeneration);
	if (entry === undefined || !isLiveGenerationEntry(entry)) return null;
	// Consumers must not receive a bundle that fails full internal-integrity
	// enforcement (pointer+manifest+hash+provenance+gen-0 anchor).
	if (!verifyBundle(dir, entry.generation).ok) return null;
	return generationBundlePath(dir, entry);
}
