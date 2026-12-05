// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Adversary: the Refutation gauntlet (Program VI, Phase 165). A *separate* completer
 * call — never the drafter's own reasoning — tries to refute one review finding
 * claim at a time. A refuted claim scores 0 and is shown as refuted; a surviving
 * claim carries its refutation log into the prover stage (see `prover.ts`).
 *
 * Transport is an injected seam (`AdversaryCompleter`), structurally the
 * `claude -p` completer from `src/claude/complete.ts`: production passes
 * `createDefaultAdversaryCompleter()`, tests pass a fake. Nothing here touches
 * git, the network, or a state store. The claim is untrusted input: it rides
 * inside a per-call nonce fence so it cannot forge the prompt contract.
 */
import { randomBytes } from "node:crypto";
import { createClaudeCompleter, type ClaudeCompleteOptions } from "../claude/complete.ts";

/** One refutation attempt's transport: `(system, user, signal?) => reply text`. */
export type AdversaryCompleter = (
	system: string,
	user: string,
	signal?: AbortSignal,
) => Promise<string>;

/**
 * Production transport: the Claude ship completer (`claude -p`, plan login by
 * default). Tests never call this; they inject a fake `AdversaryCompleter`.
 */
export function createDefaultAdversaryCompleter(
	opts: Omit<ClaudeCompleteOptions, "signal"> = {},
): AdversaryCompleter {
	return createClaudeCompleter(opts);
}

/** Degradation-ladder tier: backers drop speculative first, blocker never. */
export type FindingTier = "blocker" | "minor" | "advisory" | "speculative";

/** One claim put to the adversary: the finding text plus its location, when known. */
export interface AdversaryFinding {
	id: string;
	claim: string;
	tier: FindingTier;
	path?: string;
	line?: number;
	/** Original score 0..100; the adversary neither sees nor sets it. */
	score?: number;
	witnessDescription?: string;
}

/** Refuted: the claim is false, with the counterexample that proves it. Solid: the claim withstood every refutation attempt. */
export type AdversaryVerdict =
	| { verdict: "refuted"; counterexample: string }
	| { verdict: "survived"; refutationLog: string[] };

export type ParsedAdversaryReply =
	| { ok: true; verdict: AdversaryVerdict }
	| { ok: false; error: string };

/** The full transcript of one adversary call, persisted in the artifact. */
export interface AdversaryTranscript {
	system: string;
	user: string;
	reply: string;
	durationMs: number;
}

export interface AdversaryResult {
	verdict: AdversaryVerdict;
	transcript: AdversaryTranscript;
}

/** An adversary failure: empty claim, transport error, or a reply that fails the strict parser. Never silently `survived`. */
export class AdversaryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AdversaryError";
	}
}

/** Delimiter word for the claim fence; each call adds its own nonce to the BEGIN and END lines. */
const CLAIM_FENCE = "UNTRUSTED_FINDING_CLAIM";

/**
 * Refutation instruction: one claim, no access to the drafter's reasoning, three
 * refutation routes in order, and a single JSON object back — `refuted` with a
 * counterexample, or `survived` with the log of what was tried.
 */
export function buildAdversarySystemPrompt(): string {
	return [
		"You are an adversary. Your only job is to REFUTE the single review finding claim in the user message.",
		"You have no access to the drafter's reasoning, and you must not assume the claim is true.",
		"Try to refute it, in this order:",
		"1. Counterexample: a concrete input, state, or case where the claim fails.",
		"2. Type fact: a type-level fact (a signature, a nullability fact, a compiler rule) that makes the claim impossible or wrong.",
		"3. Test output: observable test behavior that contradicts the claim.",
		"If none of these refutes the claim, say so: report `survived` with a refutation log listing what you tried.",
		"Reply with ONE JSON object and nothing else (a single ```json fence is accepted):",
		'{"verdict": "refuted", "counterexample": "the concrete refutation"}',
		'{"verdict": "survived", "refutationLog": ["what you tried", "..."]}',
	].join("\n");
}

/** The claim between nonce delimiter lines; a `<<<UNTRUSTED_FINDING_CLAIM_` inside the claim is escaped so it cannot close the fence early. */
export function fenceAdversaryClaim(claim: string, nonce: string): string {
	const escaped = claim.replaceAll(`<<<${CLAIM_FENCE}_`, `< <${CLAIM_FENCE}_`);
	return [`<<<${CLAIM_FENCE}_BEGIN_${nonce}>>>`, escaped, `<<<${CLAIM_FENCE}_END_${nonce}>>>`].join(
		"\n",
	);
}

/** A fresh nonce for one call's claim fence. */
export function adversaryNonce(): string {
	return randomBytes(16).toString("hex");
}

/** User message for one call: the finding's identity, then the nonce-fenced untrusted claim. */
export function buildAdversaryUserPrompt(finding: AdversaryFinding, nonce: string): string {
	const location =
		finding.path === undefined
			? ""
			: ` at ${finding.path}${finding.line === undefined ? "" : `:${finding.line}`}`;
	const witness =
		finding.witnessDescription === undefined
			? ""
			: `\nWitness (the drafters cited evidence, also untrusted): ${finding.witnessDescription}`;
	return [
		`Finding ${finding.id} [${finding.tier}]${location}: refute this claim or report that it survived.`,
		fenceAdversaryClaim(finding.claim, nonce) + witness,
	].join("\n");
}

/** Full single-text prompt (system then user), for tests and stdin-style transports. */
export function buildAdversaryPrompt(finding: AdversaryFinding, nonce: string): string {
	return [buildAdversarySystemPrompt(), buildAdversaryUserPrompt(finding, nonce)].join("\n\n");
}

const FENCE_RE = /^```(?:json)?\s*\n([\s\S]*?)\n```$/;

/**
 * Strict parser for the adversary reply: one JSON object, optionally inside a
 * single code fence. `refuted` requires a non-empty `counterexample`; `survived`
 * requires a non-empty `refutationLog` of strings. Never invents or rescues a
 * verdict — anything else is rejected and the caller must fail, not survive.
 */
export function parseAdversaryReply(raw: string): ParsedAdversaryReply {
	const text = raw.trim();
	const fenced = FENCE_RE.exec(text);
	const body = fenced?.[1] ?? text;
	if (!body) return { ok: false, error: "empty reply" };
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch {
		return { ok: false, error: "reply is not valid JSON" };
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return { ok: false, error: "reply is not a JSON object" };
	}
	const record = value as Record<string, unknown>;
	if (record.verdict === "refuted") {
		if (typeof record.counterexample !== "string" || record.counterexample.trim().length === 0) {
			return { ok: false, error: "refuted requires a non-empty counterexample" };
		}
		return {
			ok: true,
			verdict: { verdict: "refuted", counterexample: record.counterexample.trim() },
		};
	}
	if (record.verdict === "survived") {
		if (!Array.isArray(record.refutationLog)) {
			return { ok: false, error: "survived requires a refutationLog array" };
		}
		const log = record.refutationLog
			.filter((entry): entry is string => typeof entry === "string")
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0);
		if (log.length === 0) {
			return { ok: false, error: "survived requires a non-empty refutationLog" };
		}
		return { ok: true, verdict: { verdict: "survived", refutationLog: log } };
	}
	return { ok: false, error: 'verdict must be "refuted" or "survived"' };
}

/**
 * Runs one adversary attempt against one finding: fences the claim, calls the
 * completer, parses strictly. Throws `AdversaryError` on an empty claim,
 * transport failure, or a rejected reply — a transport or parse failure is
 * never reported as `survived`. Returns the verdict with its full transcript.
 */
export async function runAdversary(
	input: AdversaryFinding & {
		completer: AdversaryCompleter;
		nonce?: string;
		signal?: AbortSignal;
	},
): Promise<AdversaryResult> {
	if (!input.claim.trim()) throw new AdversaryError("adversary: claim is empty");
	const nonce = input.nonce ?? adversaryNonce();
	const system = buildAdversarySystemPrompt();
	const user = buildAdversaryUserPrompt(input, nonce);
	const startedAt = Date.now();
	let reply: string;
	try {
		reply = await input.completer(system, user, input.signal);
	} catch (error) {
		throw new AdversaryError(
			`adversary transport failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const durationMs = Date.now() - startedAt;
	const parsed = parseAdversaryReply(reply);
	if (!parsed.ok) throw new AdversaryError(`adversary: ${parsed.error}`);
	return { verdict: parsed.verdict, transcript: { system, user, reply, durationMs } };
}
