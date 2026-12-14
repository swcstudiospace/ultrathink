// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Shared boot pipeline (Wave 3, SPE-47514): one module for all three legs;
 * per-leg differences live only at the spawn channel and the swarm prompt
 * variant. Stage order: resolve config, assemble uplift (reusing
 * buildCiUpliftPrefix), assemble swarm variant, KB, memory (Substrate),
 * Core, spawn via the leg's proven channel, emit boot manifest.
 *
 * Honesty rules from FORENSIC-W3: Substrate is unreachable from hosted
 * runners, so it runs in snapshot mode; Core dispatch is infeasible from a
 * runner, so the Core stage records off; a KB extract is never fabricated.
 * Stage failures follow the tool's config failure policy: "abort" throws,
 * "degrade-loud" records the failure in the manifest and the summary.
 */
import { createHash } from "node:crypto";
import { buildKbPack, type KbPackDeps, type KbPackResult } from "../../review/kb-context.ts";
import { buildCiUpliftPrefix } from "../ci-uplift.ts";
import {
	MAX_SNAPSHOT_BYTES,
	readContainedSnapshotFile,
	resolveBootConfig,
	resolveSnapshotPath,
	TOOL_TRANSPORTS,
	type BootConfig,
	type BootLeg,
	type BootToolConfig,
} from "./config.ts";
import { SWARM_VARIANTS } from "./variants.ts";

interface BootStageRecord {
	name: string;
	mode: string;
	status: "ok" | "degraded" | "off" | "skipped";
	detail: string;
}
export interface BootManifest {
	leg: BootLeg;
	configVersion: string;
	stages: BootStageRecord[];
	swarmVariant: string;
	kb: { mode: string; extractBytes: number; sources: string[] };
	substrate: { mode: string; snapshotAgeSeconds?: number };
	core: { mode: string };
	spawnChannel: string;
}
export interface BootPipelineInput {
	/** Raw (unvalidated) boot config JSON value; resolved fail-closed here. */
	config: unknown;
	leg: BootLeg;
	repo: string;
	prNumber: number;
	headSha: string;
	changedFiles: readonly string[];
	/** Unified diff for the KB stage; empty string yields an honest no-pack. */
	diff: string;
	goal?: string;
	/** Spawn seam: receives the assembled prompt, returns the leg's reply. Defaults to a no-spawn recorder. */
	spawn?: (prompt: string, channel: string) => Promise<string>;
	kbDeps?: KbPackDeps;
	kbPack?: (diff: string, deps?: KbPackDeps) => Promise<KbPackResult>;
	/** Snapshot reader seam; defaults to reading the configured path. */
	readSnapshot?: (path: string) => string;
	/** Allowed directory containing snapshotPath; defaults to the boot fixtures directory (F-33). */
	snapshotBaseDir?: string;
	now?: () => number;
}
export interface BootPipelineResult {
	prompt: string;
	manifest: BootManifest;
	summary: string;
	/** Spawn outcome surfaced on the result (F-20); check this, not just resolution. */
	spawnStatus: "ok" | "skipped";
	spawnOutput?: string;
	/** Additive artefact fragment: merge into an existing artefact object. */
	artefact: { bootManifest: BootManifest };
}

class BootStageError extends Error {
	readonly stages?: BootStageRecord[];
	constructor(stage: string, detail: string, stages?: BootStageRecord[]) {
		super(`boot stage ${stage} aborted: ${detail}`);
		this.name = "BootStageError";
		if (stages) this.stages = stages;
	}
}

function escapeXmlAttr(v: string): string {
	return (
		v
			.replace(/&/g, "&amp;")
			.replace(/"/g, "&quot;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			// F-23: collapse every C0/C1 control and line-separator other than
			// tab/CR/LF (encoded below), not only CR/LF.
			.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
			.replace(/\t/g, "&#9;")
			.replace(/\r/g, "&#13;")
			.replace(/\n/g, "&#10;")
	);
}
function escapeXmlText(v: string): string {
	return (
		v
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			// F-23: same single-line sanitization as F-25 - all C0/C1 controls
			// and U+2028/U+2029 collapse, not only CR/LF.
			.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
	);
}
/** Collapses control/newline characters so a value cannot inject summary lines (F-25/F-26). */
function singleLine(v: string): string {
	return v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");
}
/** SHA-256 hex of a value's JSON form; lets the prompt reference snapshot data without quoting it (F-27). */
function hashJson(v: unknown): string {
	return createHash("sha256").update(JSON.stringify(v)).digest("hex");
}

/** Collapses/escapes/truncates manifest detail so file content cannot leak into it (F-18). */
function sanitizeDetail(v: string): string {
	const escaped = v
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
	if (escaped.length <= 300) return escaped;
	// F-36: never split an HTML entity at the cut; backtrack past a dangling '&'.
	// F-24: never split a surrogate pair at the cut; drop a dangling high surrogate.
	let cut = escaped.slice(0, 300);
	const lastAmp = cut.lastIndexOf("&");
	if (lastAmp !== -1 && cut.indexOf(";", lastAmp) === -1) cut = cut.slice(0, lastAmp);
	const lastCode = cut.charCodeAt(cut.length - 1);
	if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
	return cut;
}
function stageFailureOrdered(
	tool: BootToolConfig,
	stage: string,
	detail: string,
	stages: BootStageRecord[],
	mode: string,
	orderOf?: (name: string) => number,
): void {
	const safe = sanitizeDetail(detail);
	if (tool.failure === "abort") {
		// F-35: sort stages into configured order before the abort throw escapes,
		// so a caller catching BootStageError never sees code order.
		if (orderOf) {
			const [first, ...rest] = stages;
			stages.length = 0;
			if (first) stages.push(first);
			stages.push(...rest.sort((a, b) => orderOf(a.name) - orderOf(b.name)));
		}
		throw new BootStageError(stage, safe, [...stages]);
	}
	stages.push({ name: stage, mode, status: "degraded", detail: safe });
}

/** Renders the manifest into job-summary text; every interpolated value is single-lined/escaped (F-25/F-26). */
function renderBootSummary(manifest: BootManifest): string {
	const lines = [
		`Boot manifest (${singleLine(manifest.leg)}, config ${sanitizeDetail(manifest.configVersion)}):`,
		`swarm.mode=${singleLine(manifest.swarmVariant)}`,
		`kb.mode=${singleLine(manifest.kb.mode)} kb.extractBytes=${manifest.kb.extractBytes} kb.sources=${manifest.kb.sources.map((s) => escapeXmlText(s)).join(",") || "(none)"}`,
		`substrate.mode=${singleLine(manifest.substrate.mode)}${manifest.substrate.snapshotAgeSeconds !== undefined ? ` substrate.snapshotAgeSeconds=${manifest.substrate.snapshotAgeSeconds}` : ""}`,
		`core.mode=${singleLine(manifest.core.mode)}`,
		`spawnChannel=${singleLine(manifest.spawnChannel)}`,
		...manifest.stages.map(
			(s) =>
				`stage ${singleLine(s.name)}: ${singleLine(s.status)} (${singleLine(s.mode)}) - ${singleLine(s.detail)}`,
		),
	];
	return lines.join("\n");
}

/** Additively attaches a boot manifest to an existing artefact/selection object; existing keys are preserved. */
export function attachBootManifest<T extends Record<string, unknown>>(
	artefact: T,
	manifest: BootManifest,
): T & { bootManifest: BootManifest } {
	return { ...artefact, bootManifest: manifest };
}

interface SnapshotShape {
	repo?: unknown;
	generatedAt?: unknown;
	decisions?: unknown;
	conventions?: unknown;
	priorReviewOutcomes?: unknown;
}

export async function runBootPipeline(input: BootPipelineInput): Promise<BootPipelineResult> {
	const now = input.now ?? Date.now;
	const stages: BootStageRecord[] = [];

	// Stage 1: resolve config (fail-closed; resolveBootConfig throws naming the key).
	const config: BootConfig = resolveBootConfig(input.config, {
		snapshotBaseDir: input.snapshotBaseDir,
	});
	// Defence in depth (F-19): config already rejects these, but never treat
	// an unsupported tool transport as live if a config somehow reaches here.
	for (const name of Object.keys(TOOL_TRANSPORTS) as (keyof typeof TOOL_TRANSPORTS)[]) {
		const t = config.tools[name].transport;
		if (!TOOL_TRANSPORTS[name].includes(t))
			throw new BootStageError(
				"resolve-config",
				`tool ${name} transport ${t} is unsupported (fail-closed)`,
				[...stages],
			);
	}
	// F-25: an untrusted/JS caller may pass a leg absent from config; fail
	// closed naming it instead of dereferencing config.legs[input.leg].
	if (!config.legs[input.leg])
		throw new BootStageError(
			"resolve-config",
			`leg ${sanitizeDetail(String(input.leg))} is not a configured leg (fail-closed)`,
			[...stages],
		);
	stages.push({
		name: "resolve-config",
		mode: "fail-closed",
		status: "ok",
		detail: `configVersion ${sanitizeDetail(config.configVersion)} legOrder ${config.legs[input.leg].order}`,
	});
	// F-35: configured tool order is applied to `stages` before any abort throw can escape.
	const toolOrderOf = (name: string): number =>
		(config.tools as Record<string, { order: number }>)[name]?.order ?? Number.MAX_SAFE_INTEGER;
	const sortToolStages = (): void => {
		const [first, ...rest] = stages;
		stages.length = 0;
		if (first) stages.push(first);
		stages.push(...rest.sort((a, b) => toolOrderOf(a.name) - toolOrderOf(b.name)));
	};
	const stageFailure = (
		tool: BootToolConfig,
		stage: string,
		detail: string,
		stageList: BootStageRecord[],
		mode: string,
	): void => stageFailureOrdered(tool, stage, detail, stageList, mode, toolOrderOf);
	const legConfig = config.legs[input.leg];
	if (!legConfig.enabled)
		throw new BootStageError("resolve-config", `leg ${input.leg} is disabled in boot config`, [
			...stages,
		]);
	if (legConfig.transport === "off")
		throw new BootStageError("resolve-config", `leg ${input.leg} transport is off in boot config`, [
			...stages,
		]);
	if (legConfig.transport === "snapshot")
		throw new BootStageError(
			"resolve-config",
			`leg ${input.leg} transport snapshot is unsupported for a leg (fail-closed)`,
			[...stages],
		);

	// F-28: non-swarm tool promptVariants name the only supported implementation per tool; fail closed otherwise.
	const TOOL_PROMPT_VARIANTS: Record<string, string> = {
		uplift: "ci-uplift-v1",
		kb: "kb-pack-v1",
		substrate: "snapshot-v1",
		core: "gsd-poteto-prefix-v1",
	};
	// F-34: validate every tool's promptVariant unconditionally (enabled or not,
	// off or not), matching swarm below - a disabled-but-misnamed variant fails closed.
	for (const [toolName, expected] of Object.entries(TOOL_PROMPT_VARIANTS)) {
		const t = (config.tools as Record<string, BootToolConfig>)[toolName]!;
		if (t.promptVariant !== expected)
			throw new BootStageError(
				"resolve-config",
				`tool ${toolName} promptVariant ${sanitizeDetail(t.promptVariant)} is unsupported (expected ${expected}; fail-closed)`,
				[...stages],
			);
	}
	// F-28: prompt sections are tagged with their tool's configured order and sorted before joining.
	const sectionEntries: { order: number; seq: number; text: string }[] = [];
	let sectionSeq = 0;
	const pushSection = (tool: string, text: string): void => {
		sectionEntries.push({
			order: (config.tools as Record<string, { order: number }>)[tool]!.order,
			seq: sectionSeq++,
			text,
		});
	};

	// Stage 2: uplift.
	const upliftTool = config.tools.uplift;
	if (!upliftTool.enabled || upliftTool.transport === "off") {
		stages.push({
			name: "uplift",
			mode: "off",
			status: "off",
			detail: "uplift disabled/off in boot config",
		});
	} else {
		// F-5: buildCiUpliftPrefix escapes every PR-derived field (repo/headSha/goal/files), so this section is safe verbatim at any configured order.
		const prefix = buildCiUpliftPrefix({
			repo: input.repo,
			prNumber: input.prNumber,
			headSha: input.headSha,
			changedFiles: input.changedFiles,
			...(input.goal ? { goal: input.goal } : {}),
		});
		pushSection("uplift", prefix);
		stages.push({
			name: "uplift",
			mode: "live",
			status: "ok",
			detail: "buildCiUpliftPrefix assembled",
		});
	}

	// Stage 3: swarm variant.
	const swarmTool = config.tools.swarm;
	// Per-leg pin: the swarm variant is fixed to this leg's own variant. A
	// configured swarm promptVariant may only repeat that variant (or
	// "per-leg"), and the leg's own promptVariant must name it too - a
	// cross-leg variant (e.g. the sequential qwen variant on the muse leg)
	// is rejected rather than silently downgrading independent scrutiny.
	const variant = SWARM_VARIANTS[input.leg];
	const isOwnVariant = (v: string): boolean =>
		v === variant.name || v === `${variant.name}@${variant.version}`;
	const wantedVariant =
		swarmTool.promptVariant === "per-leg" ? legConfig.promptVariant : swarmTool.promptVariant;
	if (swarmTool.promptVariant !== "per-leg" && !isOwnVariant(wantedVariant)) {
		sortToolStages();
		throw new BootStageError(
			"resolve-config",
			`tools.swarm.promptVariant ${sanitizeDetail(wantedVariant)} does not name this leg's own swarm variant ${variant.name}@${variant.version} (per-leg pin; fail-closed)`,
			[...stages],
		);
	}
	if (!isOwnVariant(legConfig.promptVariant)) {
		sortToolStages();
		throw new BootStageError(
			"resolve-config",
			`legs.${input.leg}.promptVariant ${sanitizeDetail(legConfig.promptVariant)} does not name this leg's own swarm variant ${variant.name}@${variant.version} (per-leg pin; fail-closed)`,
			[...stages],
		);
	}
	const swarmLabel = variant.mode;
	let swarmVariant = "off";
	if (!swarmTool.enabled || swarmTool.transport === "off") {
		stages.push({
			name: "swarm",
			mode: "off",
			status: "off",
			detail: "swarm disabled/off in boot config",
		});
	} else {
		swarmVariant = swarmLabel;
		pushSection("swarm", variant.build());
		stages.push({
			name: "swarm",
			mode: swarmLabel,
			status: "ok",
			detail: `variant ${variant.name}@${variant.version}${variant.limitation ? `; limitation: ${variant.limitation}` : ""}`,
		});
	}

	// Stage 4: KB. Attempt load via existing buildKbPack machinery; never fabricate.
	const kbTool = config.tools.kb;
	let kb: BootManifest["kb"] = { mode: "index-unavailable", extractBytes: 0, sources: [] };
	if (!kbTool.enabled || kbTool.transport === "off") {
		kb = { mode: "off", extractBytes: 0, sources: [] };
		stages.push({
			name: "kb",
			mode: "off",
			status: "off",
			detail: "kb disabled/off in boot config",
		});
	} else {
		try {
			const result = await (input.kbPack ?? buildKbPack)(input.diff, input.kbDeps ?? {});
			if (result.pack) {
				// F-22: storage is data - single-line only, no HTML-escaping (a&b.ts stays a&b.ts);
				// escaping happens at render (prompt extract above, summary in renderBootSummary).
				const sources = result.pack.chunks.map((c) => singleLine(String(c.path)));
				const extract = [
					`<boot_kb buildSha="${escapeXmlAttr(String(result.pack.buildSha))}">`,
					...result.pack.chunks.map(
						(c) =>
							`- ${escapeXmlText(String(c.path))} (score ${Number.isFinite(c.score) ? c.score : 0})`,
					),
					"</boot_kb>",
				].join("\n");
				pushSection("kb", extract);
				kb = { mode: "index-loaded", extractBytes: Buffer.byteLength(extract), sources };
				stages.push({
					name: "kb",
					mode: kb.mode,
					status: "ok",
					detail: `cited ${sources.length} source(s) from the unified index`,
				});
			} else {
				const reason = result.cause
					? `${result.cause.code}: ${result.cause.detail}`
					: "no pack returned";
				kb = { mode: "index-unavailable", extractBytes: 0, sources: [] };
				stageFailure(kbTool, "kb", `kb.mode=index-unavailable: ${reason}`, stages, kb.mode);
			}
		} catch (error) {
			// stageFailure above already threw (abort policy); do not re-wrap it.
			if (error instanceof BootStageError) throw error;
			const reason = error instanceof Error ? error.message : String(error);
			kb = { mode: "index-unavailable", extractBytes: 0, sources: [] };
			stageFailure(kbTool, "kb", `kb.mode=index-unavailable: ${reason}`, stages, kb.mode);
		}
	}

	// Stage 5: memory (Substrate).
	const subTool = config.tools.substrate;
	let substrate: BootManifest["substrate"] = { mode: "off" };
	if (!subTool.enabled || subTool.transport === "off") {
		substrate = { mode: "off" };
		stages.push({
			name: "substrate",
			mode: "off",
			status: "off",
			detail: "substrate disabled/off in boot config",
		});
	} else if (subTool.transport === "live") {
		// Hosted runners cannot reach Substrate (FORENSIC-W3 section 5); record honestly.
		substrate = { mode: "live-unreachable" };
		stageFailure(
			subTool,
			"substrate",
			"substrate.mode=live-unreachable: no Substrate route from a hosted runner (no Tailscale, secret not visible)",
			stages,
			substrate.mode,
		);
	} else {
		// snapshot mode
		try {
			// F-18: containment re-checked at read time; F-16: snapshot is
			// untrusted data - schema-validated, size-limited, escaped, and
			// framed below as data, never as instructions.
			const path = resolveSnapshotPath(subTool.snapshotPath as string, input.snapshotBaseDir);
			// Default read re-resolves and reads via an O_NOFOLLOW fd verified
			// inside the base, so a symlink swapped in after resolve is not followed.
			const text = input.readSnapshot
				? input.readSnapshot(path)
				: readContainedSnapshotFile(path, input.snapshotBaseDir);
			if (Buffer.byteLength(text) > MAX_SNAPSHOT_BYTES)
				throw new Error("snapshot exceeds size limit");
			const snapshot = JSON.parse(text) as SnapshotShape;
			if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot))
				throw new Error("snapshot must be a JSON object");
			for (const k of Object.keys(snapshot))
				if (!["repo", "generatedAt", "decisions", "conventions", "priorReviewOutcomes"].includes(k))
					throw new Error("snapshot has unknown keys");
			if (snapshot.repo !== input.repo)
				throw new Error("snapshot repo does not match reviewed repo");
			if (
				typeof snapshot.generatedAt !== "string" ||
				!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(snapshot.generatedAt)
			)
				throw new Error("snapshot generatedAt is missing or not ISO-8601 UTC");
			const generatedAt = Date.parse(snapshot.generatedAt);
			if (Number.isNaN(generatedAt))
				throw new Error("snapshot generatedAt is missing or unparseable");
			const ageMs = now() - generatedAt;
			if (ageMs < 0)
				throw new Error("snapshot generatedAt is in the future (clock skew or forged timestamp)");
			const ageSeconds = Math.floor(ageMs / 1000);
			if (ageSeconds > subTool.maxAgeSeconds)
				throw new Error(
					`snapshot is stale: age ${ageSeconds}s exceeds maxAgeSeconds ${subTool.maxAgeSeconds}`,
				);
			const stringArray = (v: unknown, name: string): string[] => {
				if (v === undefined) return [];
				if (
					!Array.isArray(v) ||
					v.length > 100 ||
					!v.every((x) => typeof x === "string" && x.length <= 500)
				)
					throw new Error(
						`snapshot ${name} must be an array of at most 100 strings of at most 500 chars`,
					);
				// Validated only; snapshot string text is never inserted into the prompt (F-27).
				return v as string[];
			};
			const decisions = stringArray(snapshot.decisions, "decisions");
			const conventions = stringArray(snapshot.conventions, "conventions");
			const rawPrior = snapshot.priorReviewOutcomes ?? [];
			if (!Array.isArray(rawPrior) || rawPrior.length > 50)
				throw new Error("snapshot priorReviewOutcomes must be an array of at most 50 objects");
			// Prior outcomes are schema-validated but never serialised into the
			// prompt: a snapshot is self-asserted (no signature), so its
			// numeric scores must not anchor the reviewer.
			for (const x of rawPrior) {
				if (typeof x !== "object" || x === null || Array.isArray(x))
					throw new Error("snapshot priorReviewOutcomes entries must be objects");
				const o = x as Record<string, unknown>;
				for (const k of Object.keys(o))
					if (!["pr", "score", "note"].includes(k))
						throw new Error("snapshot priorReviewOutcomes has unknown keys");
				if (o.pr !== undefined && (typeof o.pr !== "number" || !Number.isInteger(o.pr) || o.pr < 1))
					throw new Error("snapshot priorReviewOutcomes pr must be a positive integer");
				if (
					o.score !== undefined &&
					(typeof o.score !== "number" || !Number.isFinite(o.score) || o.score < 0 || o.score > 5)
				)
					throw new Error("snapshot priorReviewOutcomes score must be within 0..5");
				if (o.note !== undefined && (typeof o.note !== "string" || o.note.length > 200))
					throw new Error(
						"snapshot priorReviewOutcomes note must be a string of at most 200 chars",
					);
			}
			// F-27: snapshot string content and prior outcomes are omitted entirely - only counts and hashes reach the prompt, so no embedded instruction text or forged scores can be followed.
			const extract = `<boot_substrate_snapshot repo="${escapeXmlAttr(input.repo)}" generatedAt="${escapeXmlAttr(String(snapshot.generatedAt))}" ageSeconds="${ageSeconds}" decisionsCount="${decisions.length}" conventionsCount="${conventions.length}" decisionsSha256="${hashJson(decisions)}" conventionsSha256="${hashJson(conventions)}">\nSnapshot string content and priorReviewOutcomes are omitted from this prompt by design (untrusted, unsigned data); only the counts and hashes above are shown.\n</boot_substrate_snapshot>`;
			pushSection("substrate", extract);
			substrate = { mode: "snapshot", snapshotAgeSeconds: ageSeconds };
			stages.push({
				name: "substrate",
				mode: "snapshot",
				status: "ok",
				detail: `substrate.mode=snapshot generatedAt ${String(snapshot.generatedAt)} age ${ageSeconds}s`,
			});
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			substrate = { mode: "snapshot-unavailable" };
			stageFailure(
				subTool,
				"substrate",
				`substrate.mode=snapshot-unavailable: ${reason}`,
				stages,
				substrate.mode,
			);
		}
	}

	// Stage 6: Core. Infeasible from a runner (FORENSIC-W3 section 7).
	const coreTool = config.tools.core;
	let core: BootManifest["core"] = { mode: "off" };
	if (!coreTool.enabled || coreTool.transport === "off") {
		core = { mode: "off" };
		stages.push({
			name: "core",
			mode: "off",
			status: "off",
			detail:
				"core.mode=off: prefix-infeasible-from-runner (Core dispatch needs Tailscale SSH to the VPS; the uplift prefix /gsd-poteto instruction text is retained as-is)",
		});
	} else {
		core = { mode: "live-unreachable" };
		stageFailure(
			coreTool,
			"core",
			"core.mode=live-unreachable: prefix-infeasible-from-runner",
			stages,
			core.mode,
		);
	}

	// F-28/F-35: emit tool stages in configured tool order (resolve-config first, spawn last).
	sortToolStages();
	const prompt = sectionEntries
		.sort((a, b) => a.order - b.order || a.seq - b.seq)
		.map((e) => e.text)
		.join("\n\n");

	// Stage 7: spawn via the leg's proven channel (channel named in config; delivery itself stays in qwen.ts / omp-openrouter.ts / muse-review.ts).
	let spawnOutput: string | undefined;
	let spawnStatus: BootPipelineResult["spawnStatus"] = "skipped";
	if (input.spawn) {
		try {
			spawnOutput = await input.spawn(prompt, legConfig.spawnChannel);
			spawnStatus = "ok";
			stages.push({
				name: "spawn",
				mode: legConfig.spawnChannel,
				status: "ok",
				detail: `spawned via ${legConfig.spawnChannel}`,
			});
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			// Minimum-scrutiny floor: a failed spawn always aborts, even under
			// a leg's degrade-loud policy - resolving with no reviewer output
			// must never look like a completed review.
			stageFailure(
				{ ...legConfig, failure: "abort" },
				"spawn",
				`spawn failed via ${legConfig.spawnChannel}: ${reason}`,
				stages,
				legConfig.spawnChannel,
			);
		}
	} else {
		stages.push({
			name: "spawn",
			mode: legConfig.spawnChannel,
			status: "skipped",
			detail: `no spawn seam supplied; channel would be ${legConfig.spawnChannel}`,
		});
	}

	const manifest: BootManifest = {
		leg: input.leg,
		configVersion: config.configVersion,
		stages,
		swarmVariant,
		kb,
		substrate,
		core,
		spawnChannel: legConfig.spawnChannel,
	};
	return {
		prompt,
		manifest,
		summary: renderBootSummary(manifest),
		spawnStatus,
		...(spawnOutput !== undefined ? { spawnOutput } : {}),
		artefact: { bootManifest: manifest },
	};
}
