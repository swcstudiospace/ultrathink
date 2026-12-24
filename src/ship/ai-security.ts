// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * AI chained-exploit pass (Phase 4, SPE-46295): a second, security-focused
 * model pass over the diff PLUS the deterministic stages' findings,
 * hunting exploitable chains no single finding shows.
 *
 * The ceiling is the design's hard constraint (owner's recorded HITL
 * default): an AI finding may reach MAJOR only with corroboration the
 * DRIVER can verify - it names a deterministic finding from this round
 * (a D-ref in the prompt), or the KB context pack is on record for the
 * PR. BLOCKER is never available to this stage: corroborated blocker
 * claims land at major, everything uncorroborated lands at minor with
 * its reasoning preserved. A free-text "second signal" claim is
 * recorded in the finding's evidence as claimed-but-unverifiable and
 * does not lift the ceiling. Enforcement is a pure function
 * (enforceAiCeiling) so the calibration harness proves the ceiling
 * holds; the pass only ADDS findings - deterministic findings are
 * never read back, rewritten, or re-scored here.
 *
 * The pass runs the same five-bot hierarchy as the review via
 * completeWithHierarchy: Muse uses headless `muse exec` with a prompt
 * file, then Claude API, Qwen CLI, DeepSeek API, and OpenRouter replace it
 * on any failure. Each leg's reply must parse as the JSON reply (validate
 * per leg, so a malformed reply falls through to the next leg). The
 * winning leg's signalSource and model stamp the stage detail (`via
 * claude-api claude-haiku-5-5`). Every leg failing or skipping records
 * the stage failed naming each leg; a stage failure still never fails
 * the round. Muse runs the incumbent reviewer's shape: headless muse
 * exec, empty preset, all tools off, the same model route and step cap,
 * OAuth only (fail-closed when no token resolves).
 *
 * Egress is opt-in: by default this pass runs on Muse only, so the diff
 * and D-ref findings never reach the non-Muse providers.
 * MUSE_SECURITY_AI_HIERARCHY=on opts the pass into the hierarchy (still
 * pinned to Muse when ULTRATHINK_REVIEW_HIERARCHY=off). `timeoutMs` bounds the whole chain:
 * legs share one deadline, so the stage never exceeds the configured
 * bound however many legs fail.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildMuseChildEnv,
	MUSE_OAUTH_TOKEN_ENV,
	parseMuseJsonl,
	resolveMuseOAuthToken,
	type MuseCompleter,
} from "../muse/complete.ts";
import { DEFAULT_MUSE_CONFIG } from "../muse/types.ts";
import { fenceDiff, MAX_DIFF_BYTES } from "./claude-review.ts";
import type { FindingKind, FindingSeverity, RawFinding, StageRun } from "./findings.ts";
import { normaliseSeverity } from "./findings.ts";
import { MUSE_REVIEW_MAX_MODEL_STEPS, MUSE_REVIEW_MODEL } from "./muse-review.ts";
import {
	completeWithHierarchy,
	extractJsonObjectReply,
	type HierarchyProviderSeams,
	type HierarchySession,
} from "./review-hierarchy.ts";
import { defaultRun } from "./run.ts";
import type { PrDiff } from "./security.ts";
import type { Run } from "./types.ts";

export const AI_SECURITY_STAGE = "ai-security";

/** System prompt shared by every hierarchy leg; the pass contract rides in the user prompt. */
const AI_SECURITY_SYSTEM =
	"Reply with ONLY a single JSON object and nothing else: no markdown code fences, no commentary before or after it.";

/** Per-repo egress opt-in for this pass only: "on" enables the hierarchy, anything else pins Muse. */
const AI_SECURITY_HIERARCHY_ENV = "MUSE_SECURITY_AI_HIERARCHY";

/** One finding as the AI pass claimed it, before ceiling enforcement. */
export interface AiClaimedFinding {
	body: string;
	path?: string;
	line?: number;
	claimedSeverity: FindingSeverity;
	chain?: string;
	/** The raw corroboration claim: a D-ref, "kb-pack", or free text. */
	corroboratedBy?: string;
}

/** A deterministic finding as presented to the AI pass, numbered D1..Dn. */
export interface DeterministicRef {
	ref: string;
	provenance: string;
	severity: FindingSeverity;
	path?: string;
	body: string;
}

export function deterministicRefs(raws: readonly RawFinding[]): DeterministicRef[] {
	return raws.map((raw, i) => ({
		ref: `D${i + 1}`,
		provenance: raw.provenance ?? "unknown",
		severity: raw.severity,
		...(raw.path !== undefined ? { path: raw.path } : {}),
		body: raw.body,
	}));
}

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
	blocker: 4,
	major: 3,
	minor: 2,
	nit: 1,
};

export interface CeilingOutcome {
	raws: RawFinding[];
	/** Blocker claims capped to major by corroboration. */
	capped: number;
	/** Claims demoted to minor for lack of verifiable corroboration. */
	demoted: number;
}

/**
 * Apply the AI ceiling to claimed findings. Pure and total: every claim
 * yields exactly one raw finding; the severity never exceeds what the
 * corroboration state allows, and every adjustment is written into the
 * finding's evidence so the demotion is auditable, not silent.
 */
export function enforceAiCeiling(
	claims: readonly AiClaimedFinding[],
	corroboration: { deterministicRefs: ReadonlySet<string>; kbPackPresent: boolean },
): CeilingOutcome {
	const raws: RawFinding[] = [];
	let capped = 0;
	let demoted = 0;
	for (const claim of claims) {
		const ref = claim.corroboratedBy?.trim();
		let verified: string | undefined;
		if (ref && corroboration.deterministicRefs.has(ref))
			verified = `corroborated by deterministic finding ${ref}`;
		else if (ref === "kb-pack" && corroboration.kbPackPresent)
			verified = "corroborated by the KB context pack on record for this PR";
		const notes: string[] = [
			"AI-derived finding; severity set by the driver's ceiling enforcement",
		];
		let severity = claim.claimedSeverity;
		if (SEVERITY_ORDER[severity] > SEVERITY_ORDER.major) {
			if (verified) {
				severity = "major";
				capped += 1;
				notes.push(
					`claimed ${claim.claimedSeverity}; capped at major - blocker is reserved for deterministic findings`,
				);
			} else {
				severity = "minor";
				demoted += 1;
				notes.push(
					`claimed ${claim.claimedSeverity}; demoted to minor - no driver-verifiable corroboration`,
				);
			}
		} else if (severity === "major" && !verified) {
			severity = "minor";
			demoted += 1;
			notes.push("claimed major; demoted to minor - no driver-verifiable corroboration");
		}
		if (ref && !verified)
			notes.push(
				`claimed corroboration "${ref}" is not driver-verifiable and does not lift the ceiling`,
			);
		if (verified) notes.push(verified);
		const body = claim.chain ? `${claim.body}\n\nChain: ${claim.chain}` : claim.body;
		raws.push({
			body,
			...(claim.path !== undefined ? { path: claim.path } : {}),
			...(claim.line !== undefined ? { line: claim.line } : {}),
			severity,
			kind: "security" as FindingKind,
			provenance: AI_SECURITY_STAGE,
			evidence: notes.join("; "),
		});
	}
	return { raws, capped, demoted };
}

export function parseAiReply(
	text: string,
): { ok: true; findings: AiClaimedFinding[] } | { ok: false; error: string } {
	const trimmed = text.trim();
	const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
	const jsonText = fenced?.[1] ?? trimmed;
	let parsed: unknown;
	try {
		parsed = JSON.parse(jsonText);
	} catch {
		return { ok: false, error: "the AI security pass did not return JSON" };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return { ok: false, error: "the AI security reply is not a JSON object" };
	const rawFindings = (parsed as { findings?: unknown }).findings;
	if (!Array.isArray(rawFindings))
		return { ok: false, error: "the AI security reply has no findings array" };
	const findings: AiClaimedFinding[] = [];
	for (const entry of rawFindings) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry))
			return { ok: false, error: "a claimed finding is not an object" };
		const rec = entry as Record<string, unknown>;
		if (typeof rec.body !== "string" || !rec.body.trim())
			return { ok: false, error: "a claimed finding has no body" };
		if (rec.severity !== undefined && typeof rec.severity !== "string")
			return { ok: false, error: "a claimed finding's severity is not a string" };
		findings.push({
			body: rec.body.trim(),
			...(typeof rec.path === "string" && rec.path ? { path: rec.path } : {}),
			...(typeof rec.line === "number" && Number.isInteger(rec.line) && rec.line > 0
				? { line: rec.line }
				: {}),
			claimedSeverity: normaliseSeverity(
				typeof rec.severity === "string" ? rec.severity : undefined,
			),
			...(typeof rec.chain === "string" && rec.chain.trim() ? { chain: rec.chain.trim() } : {}),
			...(typeof rec.corroborated_by === "string" && rec.corroborated_by.trim()
				? { corroboratedBy: rec.corroborated_by.trim() }
				: {}),
		});
	}
	return { ok: true, findings };
}

export function aiSecurityPrompt(input: {
	nonce: string;
	diff: string;
	deterministic: readonly DeterministicRef[];
	kbPackPresent: boolean;
}): string {
	const det =
		input.deterministic.length > 0
			? input.deterministic
					.map(
						(d) =>
							`${d.ref} [${d.provenance}, ${d.severity}${d.path ? `, ${d.path}` : ""}] ${d.body}`,
					)
					.join("\n")
			: "(none this round)";
	return [
		"You are the AI chained-exploit pass of an automated security review.",
		"You are shown a pull request's diff and the findings of two deterministic security tools (dependency audit and pattern scan). Your one job: find EXPLOITABLE CHAINS - ways the changes, alone or combined with the deterministic findings, let an attacker reach an impact no single finding shows. You are not a general reviewer; ignore style, naming and non-security concerns.",
		"",
		"Deterministic findings from this round (facts - do not restate or contradict them):",
		det,
		"",
		input.kbPackPresent
			? "A knowledge-base context pack is on record for this PR; you may cite it as corroboration with the literal value kb-pack."
			: "No knowledge-base context pack is on record for this PR.",
		"",
		"Severity ceiling, enforced by the driver after you reply: blocker is never available to you. A finding lands at major ONLY when corroborated_by names a deterministic finding above (its D-ref) or the literal kb-pack when a pack is on record. Anything else lands at minor, however severe you believe it is. Claim honestly; the driver records every demotion.",
		"",
		"Reply with exactly one JSON object and nothing else:",
		'{"findings": [{"body": string, "path": string (optional), "line": number (optional), "severity": "blocker"|"major"|"minor"|"nit", "chain": string (the exploit chain, step by step), "corroborated_by": string (a D-ref, "kb-pack", or a description of a second independent signal)}]}',
		"An empty findings array is a valid, respected answer when no chain exists.",
		"",
		fenceDiff(input.diff, input.nonce),
	].join("\n");
}

export interface AiSecurityStageResult {
	run: StageRun;
	raws: RawFinding[];
}

function createMuseSecurityCompleter(input: {
	run: Run;
	timeoutMs: number;
	env: Record<string, string | undefined>;
}): MuseCompleter {
	return async (system, user) => {
		const token = resolveMuseOAuthToken(input.env);
		if (!token)
			throw new Error(
				`muse auth missing: set ${MUSE_OAUTH_TOKEN_ENV} with the subscription OAuth token for headless \`muse exec\``,
			);
		let dir: string;
		try {
			dir = mkdtempSync(join(tmpdir(), "ultrathink-ai-security-"));
		} catch (error) {
			throw new Error(
				`muse prompt file failed (${error instanceof Error ? error.message : String(error)})`,
			);
		}
		const promptFile = join(dir, "prompt.txt");
		try {
			writeFileSync(promptFile, `${system}\n\n${user}`, {
				encoding: "utf8",
				mode: 0o600,
			});
		} catch (error) {
			rmSync(dir, { recursive: true, force: true });
			throw new Error(
				`muse prompt file failed (${error instanceof Error ? error.message : String(error)})`,
			);
		}
		let reply: { exitCode: number; stdout: string; stderr: string };
		try {
			reply = input.run(
				[
					"muse",
					"exec",
					"--json",
					"--preset",
					"empty",
					"--disable-shell",
					"--disable-write",
					"--disable-web-tools",
					"--max-model-steps",
					String(MUSE_REVIEW_MAX_MODEL_STEPS),
					"--model",
					MUSE_REVIEW_MODEL,
					"--reasoning-effort",
					DEFAULT_MUSE_CONFIG.reasoningEffort,
					"--prompt-file",
					promptFile,
				],
				{
					// The scratch dir, so the PR tree's project config never loads with the token.
					cwd: dir,
					timeoutMs: input.timeoutMs,
					// Allowlisted: a reviewer of an untrusted diff gets none of this process's secrets.
					env: { ...buildMuseChildEnv(process.env), [MUSE_OAUTH_TOKEN_ENV]: token },
					exactEnv: true,
				},
			);
		} catch (error) {
			throw new Error(
				`muse exec failed (${error instanceof Error ? error.message : String(error)})`,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		if (reply.exitCode !== 0)
			throw new Error(`muse exec exited ${reply.exitCode}: ${reply.stderr.slice(0, 200)}`);
		try {
			return parseMuseJsonl(reply.stdout, reply.stderr, reply.exitCode, token);
		} catch (error) {
			throw new Error(error instanceof Error ? error.message : String(error));
		}
	};
}

export async function runAiSecurityStage(input: {
	run?: Run;
	cwd: string;
	diff: PrDiff;
	deterministic: readonly RawFinding[];
	kbPackPresent: boolean;
	env?: Record<string, string | undefined>;
	timeoutMs: number;
	providers?: HierarchyProviderSeams;
	session?: HierarchySession;
	openrouterModel?: string;
}): Promise<AiSecurityStageResult> {
	const run = input.run ?? defaultRun;
	const fail = (detail: string): AiSecurityStageResult => ({
		run: { stage: AI_SECURITY_STAGE, status: "failed", detail },
		raws: [],
	});
	const env = input.env ?? process.env;
	if (Buffer.byteLength(input.diff.diff, "utf8") > MAX_DIFF_BYTES)
		return fail(`diff exceeds the ${MAX_DIFF_BYTES}-byte review cap; the pass did not run`);
	const refs = deterministicRefs(input.deterministic);
	const nonce = randomBytes(16).toString("hex");
	const prompt = aiSecurityPrompt({
		nonce,
		diff: input.diff.diff,
		deterministic: refs,
		kbPackPresent: input.kbPackPresent,
	});
	const completion = await completeWithHierarchy({
		muse: (timeoutMs) =>
			createMuseSecurityCompleter({
				run,
				timeoutMs,
				env,
			}),
		system: AI_SECURITY_SYSTEM,
		user: prompt,
		cwd: input.cwd,
		timeoutMs: input.timeoutMs,
		env,
		run,
		museOnly: env[AI_SECURITY_HIERARCHY_ENV]?.trim().toLowerCase() !== "on",
		...(input.session ? { session: input.session } : {}),
		...(input.openrouterModel ? { openrouterModel: input.openrouterModel } : {}),
		...(input.providers ? { providers: input.providers } : {}),
		validate: (text) => {
			const parsed = parseAiReply(extractJsonObjectReply(text));
			return parsed.ok ? undefined : parsed.error;
		},
	});
	if (!completion.ok || completion.text === undefined)
		return fail(completion.error ?? "all hierarchy legs failed");
	const parsed = parseAiReply(extractJsonObjectReply(completion.text));
	if (!parsed.ok) return fail(parsed.error);
	const outcome = enforceAiCeiling(parsed.findings, {
		deterministicRefs: new Set(refs.map((r) => r.ref)),
		kbPackPresent: input.kbPackPresent,
	});
	const adjustments =
		outcome.capped + outcome.demoted > 0
			? ` (${outcome.capped} capped to major, ${outcome.demoted} demoted to minor by the ceiling)`
			: "";
	const via = [completion.signalSource, completion.model].filter(Boolean).join(" ");
	const viaSuffix = via ? ` via ${via}` : "";
	return {
		run: {
			stage: AI_SECURITY_STAGE,
			status: "ran",
			detail: `${outcome.raws.length} AI finding(s) after ceiling enforcement${adjustments}${viaSuffix}`,
		},
		raws: outcome.raws,
	};
}
