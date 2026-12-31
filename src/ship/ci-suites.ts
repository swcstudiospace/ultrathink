// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CI wiring for the five Greptile-Parity suites (panel, TREX,
 * enforcement, calibration, KB feeding) plus the CI uplift/substrate
 * seams, invoked from the Muse CI driver's reconcile step.
 *
 * Posture: every suite here is shadow/advisory. Nothing in this module
 * gates, blocks, or alters the incumbent review outcome or the merge
 * decision (`merge.ts` is untouched and reads none of this). Absent
 * inputs record a skipped/advisory stage with its reason and the run
 * proceeds exactly as before; no failure in this module may throw into
 * the driver.
 *
 * Environment read here (registered in `src/env-registry.ts` by its
 * owning lane; documented here so operators find them in one place):
 * - `MUSE_PANEL_SECRET`: panel HMAC secret, >= 16 chars; absent/short
 *   skips the panel (`secret-missing`) instead of crashing the review.
 * - `MUSE_CALIBRATION_CERTIFICATE`: calibration certificate JSON file
 *   path (or inline JSON) for the enforcement decision.
 * - `MUSE_CALIBRATION_LEDGER`: calibration ledger JSONL file path (or
 *   inline JSONL) feeding enforcement and the confidence gate.
 * - `MUSE_PILOT_EVIDENCE`: pilot evidence JSON file path (or inline
 *   JSON) bound to the certificate hash for enforcement.
 * - `MUSE_CALIBRATION_BUILD=on`: build + write a fresh certificate to
 *   `.muse-review-artifacts/certificate.json` when none is supplied
 *   (recorded only; never gates this run).
 * - `MUSE_KB_FEED=on`: build a KB pack for the diff and feed it to the
 *   panel ember lens through `runEmberReview`'s `kb` input.
 * - `REALM_SOCKET`: Realm daemon socket for TREX live reproduction
 *   (see `trex/repo-plans.ts`; echo host is never a live substitute).
 * - `ULTRATHINK_CI_UPLIFT=on`: enables the `ci-uplift` prompt prefix.
 * - `SUBSTRATE_URL`, `SUBSTRATE_TOKEN`: forwarded (token presence
 *   only, never its value) to the substrate session seam.
 * Stage toggles (`MUSE_PANEL`, `MUSE_TREX`, ...) are resolved by their
 * owning modules from the driver-supplied stages config + this env.
 *
 * Artifacts (best-effort writes under `.muse-review-artifacts/`):
 * `shadow-<round>.json`, `trex-<round>.json`, `certificate.json`.
 */
import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createMuseCompleter, type MuseCompleter } from "../muse/complete.ts";
import { redactSecrets } from "../redact.ts";
import {
	evaluateConfidenceGate,
	readLedger,
	type CalibrationRecord,
} from "../review/calibration.ts";
import { buildKbPack, type KbPackResult } from "../review/kb-context.ts";
import { runEmberReview, type EmberKbContext } from "../review/muse-ember.ts";
import { tierForPaths } from "../review/routing.ts";
import {
	buildCalibrationCertificate,
	type CalibrationCertificate,
} from "./calibration/certificate.ts";
import { runCalibration } from "./calibration/harness.ts";
import { buildCiUpliftPrefix, isCiUpliftEnabled } from "./ci-uplift.ts";
import {
	closeCiSession as closeSubstrateSession,
	registerCiSession as registerSubstrateSession,
	type RegisterCiSessionInput,
} from "./ci-substrate.ts";
import {
	decideEnforcement,
	type EnforcementDecision,
	type PilotEvidenceRecord,
} from "./enforcement.ts";
import type { RawFinding, StageRun } from "./findings.ts";
import { SAFE_DIFF_FLAGS } from "./git-safe-diff.ts";
import { MUSE_REVIEW_MODEL } from "./muse-review.ts";
import {
	adversaryAdapter,
	claudeAdapter,
	emberAdapter,
	kbAdapter,
	LENS_TOKEN_ESTIMATES,
	securityAdapter,
} from "./panel/adapters.ts";
import { PANEL_LENSES, parsePanelBrief, type PanelBrief, type PanelLens } from "./panel/brief.ts";
import { runShadow, type IncumbentRunner } from "./panel/shadow.ts";
import { parseEngagementConfig, shouldEngagePanel } from "./panel/threshold.ts";
import type { LensAdapter } from "./panel/waves.ts";
import { defaultRun } from "./run.ts";
import { stageRunForResolution, resolveStageToggle } from "./stage-toggles.ts";
import { createLadder } from "./trex/ladder.ts";
import { dryRun, prClassForTier } from "./trex/plans.ts";
import type { RealmTransport } from "./trex/realm-host.ts";
import {
	fsArtifactChecker,
	loadRepoRunPlan,
	resolveTrexHost,
	type TrexHostSeams,
} from "./trex/repo-plans.ts";
import { evidenceComments, runRepro } from "./trex/reproduce.ts";
import {
	clearTrexQuarantineMarker,
	trexQuarantineMarkerExists,
	trexFinishTreeDigestFor,
	killSurvivingTrexFixerProcesses,
	writeTrexQuarantineMarker,
	trexTreeDigest,
	trexHostSecretValues,
	readFileNoFollow,
	writeFileNoFollow,
	trexRevalidateQuarantine,
	type TrexLoopArtefact,
} from "./trex/loop/loop.ts";
import type { SandboxHost } from "./trex/host.ts";
import type { Run, ShipStageToggles } from "./types.ts";

/** Default per-PR panel token ceiling recorded on the brief. */
const DEFAULT_PANEL_TOKEN_CEILING = 100_000;

/** One recorded suite state for the verdict comment. */
interface CiSuitesStageInfo {
	status: "ran" | "skipped" | "failed";
	detail: string;
}

/** A seam status that is neither a stage run nor a score (uplift/substrate). */
interface CiSuitesNote {
	status: string;
	detail: string;
}

/** Everything the verdict comment records about this wiring, per round. */
export interface CiSuitesVerdictInfo {
	panel: CiSuitesStageInfo & {
		score?: number;
		panelComplete?: boolean;
		gateEligible?: boolean;
		stageRuns?: StageRun[];
	};
	trex: CiSuitesStageInfo & {
		reproduced?: boolean;
		/** TREX evidence comment bodies (`evidenceComments`), appended to the verdict before posting. */
		evidence?: string[];
		/** TREX full-loop outcome (Wave 3 W3a), present only when the `trexLoop` seam ran. Advisory; never gates. */
		loopOutcome?: string;
	};
	enforcement: {
		stages: { stage: string; mode: string; reasons: string[] }[];
		loadErrors?: string[];
	};
	calibration: CiSuitesNote;
	kbFed: boolean;
	kbReason?: string;
	/** Structured quarantine block: caller must not collect/push a patch for this round. */
	blocked?: boolean;
	uplift: CiSuitesNote;
	substrate: CiSuitesNote;
}

/** Context handed to the uplift/substrate lane seams. */
interface CiSessionContext {
	repo: string;
	prNumber: number;
	cwd: string;
	env: Record<string, string | undefined>;
	runId: string;
	headSha?: string;
	changedFiles?: readonly string[];
	substrateUrl?: string;
	/** Presence only; the token value itself is never recorded or forwarded in records. */
	substrateTokenPresent: boolean;
}

/** Deterministic test seams; production defaults are the real modules. */
export interface CiSuitesSeams {
	completer?: MuseCompleter;
	panelAdapters?: readonly LensAdapter[];
	sandboxHost?: SandboxHost;
	realmTransport?: RealmTransport;
	realmClientForWorkdir?: TrexHostSeams["realmClientForWorkdir"];
	verifyRunnerProvenance?: TrexHostSeams["verifyRunnerProvenance"];
	kbBuilder?: (diff: string) => Promise<KbPackResult>;
	fetchDiff?: (input: {
		headSha: string;
	}) => Promise<{ diff: string; base: string }> | { diff: string; base: string };
	buildCertificate?: () => CalibrationCertificate;
	writeArtifact?: (name: string, data: unknown) => void;
	registerCiSession?: (input: CiSessionContext) => unknown | Promise<unknown>;
	closeCiSession?: (session: unknown, input: CiSessionContext) => void | Promise<void>;
	upliftPrefix?: (input: CiSessionContext) => string | undefined | Promise<string | undefined>;
	/**
	 * TREX full loop (Wave 3 W3a, `trex/loop/`): opt-in and additive. When
	 * provided, it runs after the shadow TREX block each round and its
	 * artefact is written as `trex-loop-<round>.json`; only its outcome
	 * string joins the verdict info. Absent (the default), the shadow
	 * wiring behaves exactly as before. The loop is advisory and its
	 * result never alters the review outcome or the merge, EXCEPT a
	 * quarantine block (abandoned live loop or unrestored in-place edits):
	 * that round is returned `blocked` and must not collect/push a patch.
	 */
	trexLoop?: (input: {
		round: number;
		signal?: AbortSignal;
	}) => Promise<TrexLoopArtefact | undefined>;
}

export interface CiSuitesSessionOptions {
	cwd: string;
	repo: string;
	prNumber: number;
	env: Record<string, string | undefined>;
	/** Initial PR head at session creation (substrate registration keys on it). */
	headSha?: string;
	stages?: ShipStageToggles;
	timeoutMs: number;
	now?: () => number;
	run?: Run;
	seams?: CiSuitesSeams;
}

export interface CiSuitesRoundInput {
	round: number;
	headSha: string;
	changedFiles: readonly string[];
	/**
	 * Diff-risk route for this PR (feature 24): when present, the
	 * default panel adapters are filtered to these lenses. An
	 * injected seams.panelAdapters set still wins outright — the
	 * route routes defaults, never an operator's explicit panel.
	 */
	panelLenses?: readonly PanelLens[];
	/** Incumbent + security raws for this round, as the shadow incumbent runner returns them. */
	incumbentRaws: readonly RawFinding[];
	incumbentStageRuns: readonly StageRun[];
	confidence?: number;
}

interface CiSuitesRoundOutcome {
	verdictInfo: CiSuitesVerdictInfo;
	panelStageRun: StageRun;
	trexStageRun: StageRun;
	/** Structured quarantine block (see CiSuitesVerdictInfo.blocked). */
	blocked?: boolean;
}

export interface CiSuitesSession {
	enforcement: EnforcementDecision;
	/** Builds the uplift prompt prefix for one review/fix spawn; undefined when disabled. */
	prefixFor: (input: {
		headSha: string;
		changedFiles: readonly string[];
	}) => Promise<string | undefined>;
	uplift: CiSuitesNote;
	substrate: CiSuitesNote;
	runRound: (input: CiSuitesRoundInput) => Promise<CiSuitesRoundOutcome>;
	verdictInfo: () => CiSuitesVerdictInfo;
	close: () => Promise<void>;
}

/** F-17/F-47: deep-redact every string AND key before an artefact is
 * written/published, then a whole-serialisation pass so a secret split
 * across adjacent fields (line/signature, stdout-joined boundaries) is
 * still matched against the joined text. */
const REDACT_FAIL_CLOSED = "[redacted: artefact withheld after redaction failure]";
async function redactArtefact(value: unknown, secrets: readonly string[]): Promise<unknown> {
	// F-50: yield to the event loop during long scans so worktree-ownership
	// heartbeat timers in this process are not starved past the stale window.
	const yieldToLoop = (): Promise<void> => new Promise<void>((r) => setImmediate(r));
	const redactState = { deadline: Date.now() + 10_000 }; // F-71: shared deadline holder, declared before overlapMerged so its inner loop can check it
	const walk = (v: unknown): unknown => {
		if (typeof v === "string") return redactSecrets(v, ...secrets);
		if (Array.isArray(v)) return v.map(walk);
		if (typeof v === "object" && v !== null) {
			// F-51: redacted keys collapsing to a duplicate must fail
			// closed, never silently drop fields via Object.fromEntries.
			const out: Record<string, unknown> = {};
			for (const [k, val] of Object.entries(v)) {
				const rk = redactSecrets(k, ...secrets);
				if (Object.prototype.hasOwnProperty.call(out, rk))
					throw new Error("redacted key collision");
				out[rk] = walk(val);
			}
			return out;
		}
		return v;
	};
	// F-47: fail closed without changing the artefact's shape -- a bare
	// string breaks consumers expecting the TrexLoopArtefact object.
	const failClosed = (): unknown =>
		Array.isArray(value)
			? [REDACT_FAIL_CLOSED]
			: typeof value === "object" && value !== null
				? { redacted: true, detail: REDACT_FAIL_CLOSED }
				: REDACT_FAIL_CLOSED;
	let redacted: unknown;
	try {
		redacted = walk(value);
	} catch {
		return failClosed();
	}
	try {
		// F-47: also match the JSON-escaped form of each secret (quotes,
		// backslashes, control chars) as it appears in the serialised text,
		// so a secret containing JSON-significant characters is not missed
		// by the whole-serialisation pass when it only appears escaped.
		// F-46: never redactSecrets() the serialised JSON -- a short or
		// structural secret corrupts JSON (parse fails, honest artefacts
		// withheld). Per-string walk above already masked exact secrets;
		// here we only verify, on the parsed value, that none survive.
		const parsed = redacted;
		// F-51: fail closed if any secret survives the joined pass.
		const joined = JSON.stringify(parsed);
		// F-46: also fail closed on JSON-escaped forms in the final text --
		// re-serialisation by writeArtifact recreates escaped secrets even
		// when the raw secret is absent from `joined`.
		// F-50: a secret split across adjacent fields never appears
		// contiguously in the JSON text, so also fail closed when it
		// appears in the concatenation of all string keys/values.
		const allStrings: string[] = [];
		const valueStrings: string[] = [];
		const keyStrings: string[] = [];
		const collectStrings = (v: unknown): void => {
			if (typeof v === "string") {
				allStrings.push(v);
				valueStrings.push(v);
			} else if (Array.isArray(v)) for (const item of v) collectStrings(item);
			else if (typeof v === "object" && v !== null)
				for (const [k, val] of Object.entries(v)) {
					allStrings.push(k);
					keyStrings.push(k);
					collectStrings(val);
				}
		};
		collectStrings(parsed);
		const concatenated = allStrings.join("");
		// F-45: length-independent split check. The per-string walk masks
		// exact matches of ANY length inside one string, so a surviving
		// occurrence must cross a string boundary (adjacent fields/keys)
		// or form via overlap-merged neighbours -- check exactly those,
		// for every secret length, instead of exempting <8-char secrets.
		// Boundary-only matching avoids the F-56 false positives (short
		// secrets matching structural JSON / single strings). Only a
		// secret that is a substring of a redaction marker is exempt.
		const leakSecrets = secrets.filter(
			(s) =>
				s.trim().length > 0 &&
				!"[redacted]".includes(s.trim()) &&
				!REDACT_FAIL_CLOSED.includes(s.trim()),
		);
		// F-70: binary-search sorted bounds per occurrence with deadline+yield checks -- a 1-4 char secret in a large artefact is O(occurrences log parts), never an unbounded synchronous O(occurrences x parts) spin starving heartbeat timers.
		const crossesBoundary = async (parts: readonly string[], s: string): Promise<boolean> => {
			const bounds: number[] = [];
			let acc = 0;
			for (const p of parts) {
				acc += p.length;
				bounds.push(acc);
			}
			const text = parts.join("");
			let occurrences = 0;
			let i = text.indexOf(s);
			while (i !== -1) {
				occurrences += 1;
				if (occurrences % 256 === 0) {
					if (Date.now() > redactState.deadline) return true; // fail closed, like fragmentCoverLeak
					await yieldToLoop();
				}
				const end = i + s.length;
				let lo = 0;
				let hi = bounds.length;
				while (lo < hi) {
					const mid = (lo + hi) >> 1;
					if ((bounds[mid] as number) <= i) lo = mid + 1;
					else hi = mid;
				}
				if (lo < bounds.length && (bounds[lo] as number) < end) return true;
				i = text.indexOf(s, i + 1);
			}
			return false;
		};
		const overlapMerged = async (parts: readonly string[]): Promise<string> => {
			let acc = "";
			let partIdx = 0;
			for (const p of parts) {
				partIdx += 1;
				if (partIdx % 16 === 0) {
					if (Date.now() > redactState.deadline)
						throw new Error("redact deadline exceeded in overlapMerged"); // F-71: fail closed via outer catch, never scan synchronously past the deadline
					await yieldToLoop();
				}
				let k = Math.min(acc.length, p.length);
				let overlapIter = 0;
				while (k > 0 && !acc.endsWith(p.slice(0, k))) {
					k -= 1;
					overlapIter += 1;
					if ((overlapIter & 63) === 0) {
						if (Date.now() > redactState.deadline)
							throw new Error("redact deadline exceeded in overlapMerged");
						await yieldToLoop();
					}
				}
				acc += p.slice(k);
			}
			return acc;
		};
		// Round-2 F-49: a secret split across NON-adjacent strings (with
		// intervening strings skipped) never appears contiguously in the
		// concatenation, yet its fragments are reconstructable from the
		// written artefact. Detect a partition of the secret into
		// contiguous fragments of distinct strings in traversal order
		// (skipping strings), for long secrets only.
		// F-45 (round 3): a fragment leak requires >=2 fragments, each a
		// contiguous substring of ONE published string (sentinel-joined
		// text: a fragment contains no sentinel, so it cannot span parts)
		// and at least minFrag chars. Scattered 1-2 char substrings of a
		// long token in an honest artefact therefore cannot tile the
		// secret. Gated by first/last minFrag probes; extension uses the
		// monotonicity of substring presence + native includes binary
		// search -- honest artefacts cost a few native scans, not
		// allocate-heavy char DPs over every string per form.
		// F-49: bounded synchronous scans -- oversized artefacts skip the
		// expensive fragment/rotation tilings (exact + decoded checks
		// still run), and a deadline stops a tiling mid-DP.
		const redactDeadline = redactState.deadline; // F-71: same shared deadline overlapMerged checks
		let scanBudgetExceeded = false;
		// F-60: size alone never skips the fragment/rotation scans (a secret
		// padded over 1 MiB must still be caught); the shared deadline above
		// fails closed (scanBudgetExceeded) instead of publishing unscanned.
		const scanTooLarge = (_parts: readonly string[]): boolean => scanBudgetExceeded;
		const fragmentCoverLeak = async (
			parts: readonly string[],
			s: string,
			opts?: { allowSmallHead?: boolean },
		): Promise<boolean> => {
			// F-45: fragments may be as small as 1 char (a credential split
			// into labelled 1-3 char chunks across strings must tile), and
			// secrets shorter than 8 chars are no longer exempt. To keep
			// incidental 1-3 char substrings of long honest strings from
			// tiling, a <4-char fragment counts only from a short labelled
			// part (trimmed length <= fragment + 24 chars of label), while
			// >=4-char fragments may come from any part. Fragments must
			// come from distinct parts in traversal order (each part used
			// at most once), matching the split-across-strings semantics.
			if (s.length < 2) return false; // F-69: 4-7 char harvested values split into 2-3 char fragments across strings must tile (>=2 fragments + deadline bound false positives); only <2 cannot fragment
			void opts?.allowSmallHead; // F-71: small fragments now count from any part/head unconditionally; option retained for callers
			// F-61: long harvested values (PEM bodies, whole files) drive
			// this DP per secret until the shared deadline and fail every
			// honest artefact closed; exact/contiguous checks elsewhere
			// still cover them, so fragment tiling is capped by length.
			// F-74: no length cap; the shared deadline bounds this DP and fails closed.
			// F-60: oversized artefacts are scanned like any other (the
			// deadline fails closed); size never skips the tiling.
			if (scanTooLarge(parts)) {
				scanBudgetExceeded = true;
				return true;
			} // F-73: budget path fails closed, never returns clean
			const dp = new Array<number>(s.length + 1).fill(Number.POSITIVE_INFINITY);
			const dpLabelled = new Array<boolean>(s.length + 1).fill(false);
			dp[0] = 0;
			let partIdx = 0;
			// F-71: op counter checked inside the per-part secret-length/binary-search/inner-length loops below -- a single large part paired with a long secret was scanned synchronously far past the deadline, starving heartbeat timers.
			let scanOps = 0;
			const scanOpExceeded = async (): Promise<boolean> => {
				scanOps += 1;
				if (scanOps % 256 === 0) {
					if (Date.now() > redactDeadline) {
						scanBudgetExceeded = true;
						return true;
					}
					await yieldToLoop();
				}
				return scanBudgetExceeded;
			};
			for (const part of parts) {
				partIdx += 1;
				if (partIdx % 16 === 0) {
					if (Date.now() > redactDeadline) {
						scanBudgetExceeded = true;
						return true; // F-46: timeout fails closed, withhold.
					}
					await yieldToLoop();
				}
				if (part.length === 0) continue;
				// F-46: no per-part snapshot -- many fragments from ONE
				// string (e.g. a single summary) must tile, not just one.
				// F-50: long secrets split into short fragments with arbitrary
				// filler per fragment must still tile -- a fixed label allowance
				// is bypassable by padding, so for long secrets small fragments
				// count from any part (exact tiling of a long credential from
				// honest text remains implausible).
				// F-58: long secrets split into <4-char fragments padded
				// into arbitrarily long filler strings must still tile.
				// F-64: short secrets (<8) split into 2-3 char fragments in long filler must tile too; small fragments count from any part for every length (deadline + >=2-fragment rule bound false positives).
				// F-57: per-part snapshot (one part advances dp at most one fragment) and small fragments only from short labelled parts.
				const dpPrev = [...dp]; // F-70: per-part snapshot -- a part advances the DP by at most one fragment, so fragments come from distinct parts in traversal order
				const dpLabPrev = [...dpLabelled];
				// F-61: 1-3 char fragments count only from a pure fragment
				// part (<=3 chars) or a short labelled part ("token=ab");
				// arbitrary <=28-char strings/keys ("main", "true") must
				// not tile benign short values char-by-char.
				const labelled =
					part.trim().length <= 3 || /^[^:=\s]{1,24}\s*[:=]\s*\S{1,3}$/.test(part.trim());
				for (let i = 0; i < s.length; i += 1) {
					if (await scanOpExceeded()) return true; // F-71: deadline/yield inside the secret-length loop, fail closed
					if (!Number.isFinite(dpPrev[i])) continue;
					// Longest prefix of s[i..] contained in this one part.
					let lo = 1;
					let hi = s.length - i;
					let best = 0;
					while (lo <= hi) {
						if (await scanOpExceeded()) return true; // F-71: deadline/yield inside the binary-search loop
						const mid = (lo + hi) >> 1;
						if (part.includes(s.slice(i, i + mid))) {
							best = mid;
							lo = mid + 1;
						} else hi = mid - 1;
					}
					for (let len = 1; len <= best; len += 1) {
						if (await scanOpExceeded()) return true; // F-71: deadline/yield inside the inner-length loop
						// F-70: 1-char fragments count only from a labelled/short part (or after a labelled
						// fragment); for <8-char secrets <4-char fragments likewise require labelled context,
						// so scattered single characters in honest long strings cannot tile a short secret.
						void labelled;
						void dpLabPrev; // F-70: 1-char and (<4-char for <8-char secrets) fragments count from ANY part, labelled or not -- a secret split into single chars mid-line in long unlabelled filler must tile
						dp[i + len] = Math.min(
							dp[i + len] ?? Number.POSITIVE_INFINITY,
							(dpPrev[i] as number) + 1,
						);
						if (labelled || dpLabPrev[i]) dpLabelled[i + len] = true;
					}
				}
			}
			if (!Number.isFinite(dp[s.length]) || (dp[s.length] as number) < 2) return false;
			void dpLabelled; // F-70: no labelled-fragment requirement for short secrets either -- unlabelled small fragments tiling is a leak
			// F-70: short-secret tilings must involve a labelled fragment, per dpLabelled above -- otherwise scattered substrings of ordinary strings fail honest artefacts closed.
			// F-70 (round 3): no labelled-fragment requirement for <8-char secrets -- unlabelled 1-char fragments tile too.
			// F-62: for long secrets require >=2 distinct parts (fragment count == parts used under per-part snapshot) AND a labelled-part fragment -- >=4-char fragments scattered across ordinary unlabelled strings alone must not tile-fail an honest artefact.
			// F-73: >=8-char secrets tiled by >=4-char (or small, per above) unlabelled fragments are leaks; no labelled-part requirement.
			return true;
		};
		const splitAcrossStrings = async (parts: readonly string[], s: string): Promise<boolean> =>
			fragmentCoverLeak(parts, s);
		const mergedAll = await overlapMerged(allStrings);
		const mergedValue = await overlapMerged(valueStrings);
		const isSplitLeak = async (s: string): Promise<boolean> =>
			(await crossesBoundary(allStrings, s)) ||
			(await crossesBoundary(valueStrings, s)) ||
			(await crossesBoundary(keyStrings, s)) ||
			mergedAll.includes(s) ||
			mergedValue.includes(s) ||
			(await splitAcrossStrings(allStrings, s)) ||
			// F-50: joined-text check is likewise length-independent.
			joined.includes(s) ||
			concatenated.includes(s);
		// F-48: escaped-form check is no longer gated to >=8 chars when the
		// secret actually needs JSON escaping; plain short forms stay gated
		// (structural JSON would always match), split DP above covers them.
		const leakEscaped = leakSecrets
			.map((s) => JSON.stringify(s).slice(1, -1))
			.filter((e) => e.length > 0);
		// F-47: fail closed on encoded/reversed publications too.
		const fullwidthOf = (s: string): string =>
			[...s]
				.map((ch) => {
					const c = ch.codePointAt(0) as number;
					if (c === 32) return "\u3000";
					if (c >= 33 && c <= 126) return String.fromCodePoint(c + 0xfee0);
					return ch;
				})
				.join("");
		const transformedForms = (s: string): string[] => {
			if (s.length < 2) return []; // F-71: no >=4 threshold -- independently-encoded 2-3 char fragments must still transform/decode
			const rev = [...s].reverse().join("");
			const b64 = Buffer.from(s, "utf8").toString("base64");
			const hex = Buffer.from(s, "utf8").toString("hex");
			// F-48: HTML-entity, percent-encoded, and case-flipped forms
			// (markdown renders entities back to the secret characters).
			const htmlDec = [...s].map((ch) => `&#${ch.codePointAt(0)};`).join("");
			const htmlHex = [...s]
				.map((ch) => `&#x${(ch.codePointAt(0) as number).toString(16)};`)
				.join("");
			// F-45: &#X..; (uppercase X) is valid HTML5 and hex digits may be
			// upper-case; generate those forms too, not only lowercase &#x..;.
			const htmlHexUpperX = [...s]
				.map((ch) => `&#X${(ch.codePointAt(0) as number).toString(16)};`)
				.join("");
			const htmlHexUpperDigits = [...s]
				.map((ch) => `&#x${(ch.codePointAt(0) as number).toString(16).toUpperCase()};`)
				.join("");
			const htmlHexUpperBoth = [...s]
				.map((ch) => `&#X${(ch.codePointAt(0) as number).toString(16).toUpperCase()};`)
				.join("");
			const pctOf = (upper: boolean): string =>
				[...Buffer.from(s, "utf8")]
					.map(
						(b) => `%${b.toString(16).padStart(2, "0")[upper ? "toUpperCase" : "toLowerCase"]()}`,
					)
					.join("");
			const rot13Of = (x: string): string =>
				x.replace(/[a-zA-Z]/g, (c) =>
					String.fromCharCode(
						(c <= "Z" ? 65 : 97) + ((c.charCodeAt(0) - (c <= "Z" ? 65 : 97) + 13) % 26),
					),
				);
			let b32Form = "";
			try {
				b32Form = Buffer.from(s, "utf8").toString("base32" as BufferEncoding);
			} catch {
				b32Form = "";
			} // F-72 (round 3): guard base32 like loop.ts -- an unsupported-encoding throw must omit only this form, never fail-close the whole redaction (blockedThisRound)
			const rot13S = rot13Of(s);
			const revRot13 = rot13Of(rev);
			return [
				...new Set([
					rot13S,
					Buffer.from(rot13S, "utf8").toString("hex"),
					Buffer.from(rot13S, "utf8").toString("base64"),
					rot13Of(hex),
					rot13Of(b64),
					Buffer.from(revRot13, "utf8").toString("hex"),
					Buffer.from(revRot13, "utf8").toString("base64"),
					rot13Of(Buffer.from(rev, "utf8").toString("hex")),
					rot13Of(Buffer.from(rev, "utf8").toString("base64")),
					Buffer.from(rev, "utf8").toString("hex"),
					revRot13,
					rot13Of(rev),
					rev,
					b64,
					b64.replace(/=+$/, ""),
					b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
					Buffer.from(rev, "utf8").toString("base64"),
					hex,
					hex.toUpperCase(),
					fullwidthOf(s),
					s.toUpperCase(),
					s.toLowerCase(),
					htmlDec,
					htmlHex,
					htmlHexUpperX,
					htmlHexUpperDigits,
					htmlHexUpperBoth,
					pctOf(true),
					pctOf(false),
					b32Form, // F-73/F-72 (round 3): whole-secret base32 form (guarded; "" filtered by length below)
				]),
			].filter((f) => f.length >= 2 && f !== s); // F-71: keep short forms (reversed/encoded 2-3 char fragments)
		};
		// F-47: fragments of the secret published in reversed order (suffix fragment first) across strings.
		const reversedFragmentLeak = async (parts: readonly string[], s: string): Promise<boolean> =>
			fragmentCoverLeak(parts, [...s].reverse().join(""));
		// F-46: rotated publications (secret.slice(k)+secret.slice(0,k),
		// incl. labelled part-2-before-part-1) match neither the in-order
		// nor char-reversed DPs: test every rotation directly, with the
		// split DP only when the rotation head is present (labelled case).
		const rotatedFragmentLeak = async (parts: readonly string[], s: string): Promise<boolean> => {
			// F-46: scanTooLarge fail-closed BEFORE any length gate, and no
			// upper length bound: a long credential (PEM/long token) rotated
			// contiguously or in labelled fragments must still be detected.
			// F-60: oversized artefacts are scanned like any other (the
			// deadline fails closed); size never skips rotation tilings.
			if (scanTooLarge(parts)) {
				scanBudgetExceeded = true;
				return true;
			} // F-73: fail closed
			if (s.length < 2) return false;
			const joinedParts = parts.join("");
			// F-72: long harvested secrets (PEM ~1-2k) -- per-rotation fragment DP is unbounded and exceeds the deadline on honest artefacts (exact checks elsewhere cover in-order fragments).
			// F-69: the doubled-joined check tested the ORIGINAL secret, but a rotated publication contains the ROTATION contiguously/fragmented (suffix before prefix, split across strings) -- neither in-order DP, char-reversed DP, nor that check matches it. One doubled-secret DP covers every rotation at fragmentCoverLeak cost: states are positions in s+s (start k in 1..n-1, fragment bucket, labelled flag) keeping the smallest start per state (dominance: any exact landing for a larger start is enumerated as a shorter length for the smallest start at the same position); per-part snapshot, longest-prefix binary search, 1-char fragments only from labelled parts, deadline/yield fail-closed like fragmentCoverLeak.
			if (s.length > 128) {
				if ((joinedParts + joinedParts).includes(s)) return true;
				const dbl = s + s;
				const n = s.length;
				type RotState = { pos: number; bucket: number; lab: boolean; start: number };
				const states = new Map<string, RotState>();
				for (let start = 1; start < n; start += 1)
					states.set(`${start}:0:0`, { pos: start, bucket: 0, lab: false, start });
				let rotOps = 0;
				const rotExceeded = async (): Promise<boolean> => {
					rotOps += 1;
					if (rotOps % 256 === 0) {
						if (Date.now() > redactDeadline) {
							scanBudgetExceeded = true;
							return true;
						}
						await yieldToLoop();
					}
					return scanBudgetExceeded;
				};
				let rotPartIdx = 0;
				for (const part of parts) {
					rotPartIdx += 1;
					if (rotPartIdx % 16 === 0) {
						if (Date.now() > redactDeadline) {
							scanBudgetExceeded = true;
							return true;
						}
						await yieldToLoop();
					}
					if (part.length === 0) continue;
					const labelled =
						part.trim().length <= 3 || /^[^:=\s]{1,24}\s*[:=]\s*\S{1,3}$/.test(part.trim());
					const snap = new Map(states);
					for (const st of snap.values()) {
						if (await rotExceeded()) return true;
						let lo = 1;
						let hi = Math.min(dbl.length - st.pos, st.start + n - st.pos);
						let best = 0;
						while (lo <= hi) {
							if (await rotExceeded()) return true;
							const mid = (lo + hi) >> 1;
							if (part.includes(dbl.slice(st.pos, st.pos + mid))) {
								best = mid;
								lo = mid + 1;
							} else hi = mid - 1;
						}
						for (let len = 1; len <= best; len += 1) {
							if (await rotExceeded()) return true;
							if (len === 1 && !(labelled || st.lab)) continue;
							const npos = st.pos + len;
							if (npos === st.start + n) return true; // exact rotation tiling (one fragment = contiguous rotation in this part; >=2 fragments = fragmented rotation, suffix before prefix)
							const nbucket = Math.min(2, st.bucket + 1);
							const nlab = labelled || st.lab;
							const key = `${npos}:${nbucket}:${nlab ? 1 : 0}`;
							const cur = states.get(key);
							if (!cur || st.start < cur.start)
								states.set(key, { pos: npos, bucket: nbucket, lab: nlab, start: st.start });
						}
					}
				}
				return false;
			}
			for (let k = 1; k < s.length; k += 1) {
				if (k % 16 === 0 && Date.now() > redactDeadline) {
					scanBudgetExceeded = true;
					return true; // F-46: timeout fails closed, withhold.
				}
				if (k % 16 === 0) await yieldToLoop(); // F-50: heartbeat-friendly yield.
				const rot = s.slice(k) + s.slice(0, k);
				if (joinedParts.includes(rot) || parts.some((p) => p.includes(rot))) return true;
				// F-50: probe with a 3-char head so a rotation split into
				// <=3-char fragments (no 4-char contiguous head) still gates in.
				// F-58: no contiguous-head gate -- a 1-2 char first fragment never contains rot.slice(0,3) contiguously.
				if (await fragmentCoverLeak(parts, rot, { allowSmallHead: true }))
					// F-71: no length bound -- deadline fails closed instead
					return true;
			}
			return false;
		};
		const transformedLeak = async (s: string): Promise<boolean> => {
			for (const f of transformedForms(s)) {
				if (
					joined.includes(f) ||
					concatenated.includes(f) ||
					(await splitAcrossStrings(allStrings, f)) ||
					(await reversedFragmentLeak(allStrings, f))
				)
					return true;
			}
			return (
				(await reversedFragmentLeak(allStrings, s)) || (await rotatedFragmentLeak(allStrings, s))
			);
		};
		// F-48: decode HTML entities / percent-encoding (incl. partial
		// encodings and fragments across adjacent strings), then match
		// case-insensitively so upper-cased publications also fail closed.
		const decodeHtml = (t: string): string => {
			// F-45: &#X..; is valid HTML5 -- match x/X in any case. Decode
			// per entity: one out-of-range entity is left as-is instead of
			// poisoning decoding of the whole string via a thrown error.
			const fromCp = (match: string, cp: number): string =>
				Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
			return t
				.replace(/&#(\d+);/g, (m, n) => fromCp(m, Number(n)))
				.replace(/&#x([0-9a-fA-F]+);/gi, (m, n) => fromCp(m, Number.parseInt(n, 16)));
		};
		const decodePct = (t: string): string => {
			if (!t.includes("%")) return t;
			const out: number[] = [];
			for (let i = 0; i < t.length; i += 1) {
				const hex2 = t.slice(i + 1, i + 3);
				if (t[i] === "%" && /^[0-9a-fA-F]{2}$/.test(hex2)) {
					out.push(Number.parseInt(hex2, 16));
					i += 2;
				} else for (const b of Buffer.from(t[i] as string, "utf8")) out.push(b);
			}
			return Buffer.from(out).toString("utf8");
		};
		const decodeFullwidth = (t: string): string =>
			t.replace(/[\uFF01-\uFF5E\u3000]/g, (ch) =>
				ch === "\u3000" ? " " : String.fromCodePoint((ch.codePointAt(0) as number) - 0xfee0),
			);
		// F-69: decode short runs too (2-char secret fragments independently hex/base64-encoded to 4-char padded chunks); canonical re-encode + printable gates bound false positives, then fragment tiling reconstructs the secret.
		const decodeHexRuns = (t: string): string =>
			t.replace(/[0-9a-fA-F]{2,}/g, (m) => {
				if (m.length % 2 !== 0) return m;
				const dec = Buffer.from(m, "hex").toString("utf8");
				return dec.length >= 1 &&
					/^[\x20-\x7e]*$/.test(dec) &&
					Buffer.from(dec, "utf8").toString("hex") === m.toLowerCase()
					? dec
					: m;
			});
		const decodeB64Runs = (t: string): string =>
			t.replace(/[A-Za-z0-9+/_-]{2,}={0,2}/g, (m) => {
				// F-71: decode 2-char-source padded b64 runs too (canonical gate below bounds false positives)
				try {
					const norm = m.replace(/-/g, "+").replace(/_/g, "/");
					const dec = Buffer.from(norm, "base64").toString("utf8");
					const canon = Buffer.from(dec, "utf8").toString("base64");
					const padded = norm.padEnd(Math.ceil(norm.length / 4) * 4, "=");
					return dec.length >= 1 && /^[\x20-\x7e]*$/.test(dec) && canon === padded ? dec : m;
				} catch {
					return m;
				}
			});
		// F-73: decode per-fragment base32 runs of any length (canonical re-encode + printable gate).
		const decodeB32Runs = (t: string): string =>
			t.replace(/[A-Za-z2-7]{2,}={0,6}/g, (m) => {
				try {
					const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
					const clean = m.replace(/=+$/, "").toUpperCase();
					if (![0, 2, 4, 5, 7].includes(clean.length % 8)) return m;
					let bits = "";
					for (const ch of clean) bits += alpha.indexOf(ch).toString(2).padStart(5, "0");
					let out = "";
					for (let i = 0; i + 8 <= bits.length; i += 8)
						out += String.fromCharCode(Number.parseInt(bits.slice(i, i + 8), 2));
					if (out.length < 1 || !/^[\x20-\x7e]*$/.test(out)) return m;
					let rb = "";
					for (const b of Buffer.from(out, "utf8")) rb += b.toString(2).padStart(8, "0");
					let re = "";
					for (let i = 0; i < rb.length; i += 5)
						re += alpha[Number.parseInt(rb.slice(i, i + 5).padEnd(5, "0"), 2)];
					return re === clean ? out : m;
				} catch {
					return m;
				}
			});
		const decodeOnce = (t: string): string => {
			// F-74: iterate to a fixpoint so double-encoded fragments decode too.
			// F-73: also hex/base64-decode runs, so compositions like hex(pct(s)) and b64(html(s)) decode here.
			let cur = t;
			for (let i = 0; i < 5; i += 1) {
				const next = decodeB32Runs(
					decodeB64Runs(decodeHexRuns(decodePct(decodeHtml(decodeFullwidth(cur))))),
				); // F-73
				if (next === cur) break;
				cur = next;
			}
			return cur;
		};
		const decodedParts = allStrings.map(decodeOnce);
		// F-69: independently-encoded 2-char fragments (4-char hex / padded b64 chunks amid filler) do not tile whole-secret transformed forms and can be swallowed into a longer filler run by whole-run decode. Decode every 4/6/8/12/16-char window of every hex/b64-ish run (canonical, printable) into one synthetic part the fragment tiling below reconstructs the secret from.
		const fragWindowDecoded = (parts: readonly string[]): string => {
			const out: string[] = [];
			for (const t of parts) {
				for (const run of t.match(/[0-9A-Za-z+/=_-]{4,}/g) ?? []) {
					for (let off = 0; off + 4 <= run.length; off += 1) {
						for (const wlen of [2, 4, 5, 6, 7, 8, 12, 16]) {
							// F-73: base32 fragment windows
							if (off + wlen > run.length) continue;
							const w = run.slice(off, off + wlen);
							if (/^[0-9a-fA-F]+$/.test(w) && w.length % 2 === 0) {
								const dec = Buffer.from(w, "hex").toString("utf8");
								if (
									dec.length >= 1 &&
									/^[\x20-\x7e]*$/.test(dec) &&
									Buffer.from(dec, "utf8").toString("hex") === w.toLowerCase()
								)
									out.push(dec);
							}
							if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(w)) {
								try {
									const norm = w.replace(/-/g, "+").replace(/_/g, "/");
									const dec = Buffer.from(norm, "base64").toString("utf8");
									const padded = norm.padEnd(Math.ceil(norm.length / 4) * 4, "=");
									if (
										dec.length >= 1 &&
										/^[\x20-\x7e]*$/.test(dec) &&
										Buffer.from(dec, "utf8").toString("base64") === padded
									)
										out.push(dec);
								} catch {
									/* not b64 */
								}
							}
							if (
								/^[A-Za-z2-7]+={0,6}$/.test(w) &&
								[0, 2, 4, 5, 7].includes(w.replace(/=+$/, "").length % 8)
							) {
								// F-73
								try {
									const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
									const clean = w.replace(/=+$/, "").toUpperCase();
									let bits = "";
									for (const ch of clean) bits += alpha.indexOf(ch).toString(2).padStart(5, "0");
									let dec = "";
									for (let i = 0; i + 8 <= bits.length; i += 8)
										dec += String.fromCharCode(Number.parseInt(bits.slice(i, i + 8), 2));
									if (dec.length >= 1 && /^[\x20-\x7e]*$/.test(dec)) {
										let rb = "";
										for (const b of Buffer.from(dec, "utf8")) rb += b.toString(2).padStart(8, "0");
										let re = "";
										for (let i = 0; i < rb.length; i += 5)
											re += alpha[Number.parseInt(rb.slice(i, i + 5).padEnd(5, "0"), 2)];
										if (re === clean) out.push(dec);
									}
								} catch {
									/* not b32 */
								}
							}
						}
					}
				}
			}
			return out.join(" ");
		};
		const windowParts = [
			...decodedParts,
			fragWindowDecoded(allStrings),
			fragWindowDecoded(decodedParts),
		];
		const encodedLeak = async (s: string): Promise<boolean> => {
			if (s.length < 2) return false; // F-71: short/independently-encoded fragments are audited too
			const low = s.toLowerCase();
			const cands = [...windowParts, decodeOnce(concatenated), decodeOnce(joined)];
			if (cands.some((c) => c.toLowerCase().includes(low))) return true;
			// F-70: hex(rot13(reverse(secret))) decodes to rot13(reverse(secret)) pieces; reversing+rot13-ing each decoded part recovers forward fragments.
			const rot13Of = (x: string): string =>
				x.replace(/[a-zA-Z]/g, (c) =>
					String.fromCharCode(
						(c <= "Z" ? 65 : 97) + ((c.charCodeAt(0) - (c <= "Z" ? 65 : 97) + 13) % 26),
					),
				);
			const revRotParts = windowParts.map((p) => rot13Of([...p].reverse().join("")));
			const revParts = windowParts.map((p) => [...p].reverse().join(""));
			if (
				revRotParts.some((c) => c.toLowerCase().includes(low)) ||
				revParts.some((c) => c.toLowerCase().includes(low))
			)
				return true;
			return (
				(await fragmentCoverLeak(windowParts, s)) ||
				(await fragmentCoverLeak(
					windowParts.map((p) => p.toLowerCase()),
					low,
				)) ||
				(await fragmentCoverLeak(revRotParts, s)) ||
				(await fragmentCoverLeak(revParts, s))
			);
		};
		let leakFound = leakEscaped.some((s) => joined.includes(s) || concatenated.includes(s));
		for (const s of leakSecrets) {
			if (leakFound) break;
			if ((await isSplitLeak(s)) || (await transformedLeak(s)) || (await encodedLeak(s)))
				leakFound = true;
		}
		// F-46: a budget-exceeded scan withheld even if no leak was confirmed.
		if (leakFound || scanBudgetExceeded) return failClosed();
		return parsed;
	} catch {
		// F-51: never publish the first-pass value on parse failure.
		return failClosed();
	}
}

/** One line of a failure message, at most 200 chars, secrets masked. */
function shortDetail(error: unknown, secrets: readonly string[]): string {
	const message = error instanceof Error ? error.message : String(error);
	return (
		redactSecrets(message, ...secrets)
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 200) || "unknown error"
	);
}

function isOn(value: string | undefined): boolean {
	return value?.trim().toLowerCase() === "on";
}

interface EnforcementInputs {
	certificate?: CalibrationCertificate;
	ledger?: CalibrationRecord[];
	pilot?: PilotEvidenceRecord;
	errors: string[];
}

function readEnvProducerValue(
	label: string,
	value: string | undefined,
	cwd: string,
	secrets: readonly string[],
	errors: string[],
): string | undefined {
	if (value === undefined || value.trim() === "") return undefined;
	const trimmed = value.trim();
	// Inline JSON / JSONL: a value opening with "{" or spanning lines is
	// content, not a path. Anything else is a path under the checkout.
	if (trimmed.startsWith("{") || trimmed.includes("\n")) return trimmed;
	const path = trimmed.startsWith("/") ? trimmed : join(cwd, trimmed);
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		errors.push(`${label}: ${shortDetail(error, secrets)}`);
		return undefined;
	}
}

/** Loads the optional enforcement inputs; every failure records a reason and yields undefined. */
function loadEnforcementInputs(
	cwd: string,
	env: Record<string, string | undefined>,
	secrets: readonly string[],
): EnforcementInputs {
	const errors: string[] = [];
	let certificate: CalibrationCertificate | undefined;
	const certText = readEnvProducerValue(
		"MUSE_CALIBRATION_CERTIFICATE",
		env.MUSE_CALIBRATION_CERTIFICATE,
		cwd,
		secrets,
		errors,
	);
	if (certText !== undefined) {
		try {
			certificate = JSON.parse(certText) as CalibrationCertificate;
		} catch (error) {
			errors.push(`MUSE_CALIBRATION_CERTIFICATE: ${shortDetail(error, secrets)}`);
		}
	}
	let ledger: CalibrationRecord[] | undefined;
	const ledgerText = readEnvProducerValue(
		"MUSE_CALIBRATION_LEDGER",
		env.MUSE_CALIBRATION_LEDGER,
		cwd,
		secrets,
		errors,
	);
	if (ledgerText !== undefined) {
		try {
			ledger = readLedger(ledgerText);
		} catch (error) {
			errors.push(`MUSE_CALIBRATION_LEDGER: ${shortDetail(error, secrets)}`);
		}
	}
	let pilot: PilotEvidenceRecord | undefined;
	const pilotText = readEnvProducerValue(
		"MUSE_PILOT_EVIDENCE",
		env.MUSE_PILOT_EVIDENCE,
		cwd,
		secrets,
		errors,
	);
	if (pilotText !== undefined) {
		try {
			pilot = JSON.parse(pilotText) as PilotEvidenceRecord;
		} catch (error) {
			errors.push(`MUSE_PILOT_EVIDENCE: ${shortDetail(error, secrets)}`);
		}
	}
	return {
		...(certificate !== undefined ? { certificate } : {}),
		...(ledger !== undefined ? { ledger } : {}),
		...(pilot !== undefined ? { pilot } : {}),
		errors,
	};
}

/**
 * Adversary finding cap that keeps the default adapters' summed token
 * estimates inside the brief ceiling: the pre-flight degrades to
 * ember-only when the estimate exceeds it, so the cap is derived from
 * the remaining budget instead of silently degrading every run.
 */
function adversaryFindingsCap(perPrTokenCeiling: number): number {
	const others =
		LENS_TOKEN_ESTIMATES.ember +
		LENS_TOKEN_ESTIMATES.claude +
		LENS_TOKEN_ESTIMATES.security +
		LENS_TOKEN_ESTIMATES["kb-context"];
	const remaining = Math.max(0, perPrTokenCeiling - others);
	return Math.max(1, Math.floor(remaining / LENS_TOKEN_ESTIMATES.adversary));
}

/**
 * Ember lens adapter that feeds a built KB pack through
 * `runEmberReview`'s `kb` input - the same call path as the stock
 * `emberAdapter`, with the pack attached.
 */
function emberAdapterWithKb(
	completer: MuseCompleter,
	kb: EmberKbContext,
	estimatedTokens = LENS_TOKEN_ESTIMATES.ember,
): LensAdapter {
	return {
		lens: "ember",
		estimatedTokens,
		async run(ctx) {
			const output = await runEmberReview({
				diff: ctx.diff,
				headSha: ctx.headSha,
				repo: ctx.brief.repo,
				base: ctx.brief.base,
				completer,
				kb,
			});
			return {
				stageRuns: [
					{
						stage: "ember",
						status: "ran",
						detail: `score ${output.score} confidence ${output.confidence} (kb-fed)`,
					},
				],
				raws: output.comments,
			};
		},
	};
}

/** Default PR diff + base fetch, mirroring the incumbent review's git reads. Fail-open to an empty diff. */
function fetchPrDiff(input: {
	run: Run;
	cwd: string;
	prNumber: number;
	headSha: string;
	timeoutMs: number;
}): { diff: string; base: string } {
	let base = "main";
	try {
		const view = input.run(
			["gh", "pr", "view", String(input.prNumber), "--json", "baseRefName", "--jq", ".baseRefName"],
			{ cwd: input.cwd, timeoutMs: input.timeoutMs },
		);
		if (view.exitCode === 0 && view.stdout.trim()) base = view.stdout.trim();
	} catch {
		// Base stays "main"; the diff read below fails open the same way.
	}
	try {
		input.run(["git", "fetch", "origin", base], { cwd: input.cwd, timeoutMs: input.timeoutMs });
	} catch {
		// A failed fetch surfaces as an empty/failed diff below.
	}
	try {
		const diffRun = input.run(
			["git", "diff", ...SAFE_DIFF_FLAGS, `origin/${base}...${input.headSha}`],
			{
				cwd: input.cwd,
				timeoutMs: input.timeoutMs,
			},
		);
		return { diff: diffRun.exitCode === 0 ? diffRun.stdout : "", base };
	} catch {
		return { diff: "", base };
	}
}

/**
 * Creates the per-run five-suite session: loads enforcement inputs,
 * decides enforcement once, optionally builds a calibration
 * certificate, resolves the CI uplift prefix, and registers the CI
 * substrate session. Every step fails open into a recorded note; this
 * factory never throws.
 */
/** F-49: cwd-scoped registry of abandoned-but-live trexLoop promises.
 * Module-level so a fresh CiSuitesSession for the same cwd inherits the
 * quarantine (a session-local flag reset with the session); entries are
 * removed only when the abandoned promise actually settles. */
const abandonedTrexLoopsByCwd = new Map<string, Promise<unknown>>();
/** F-46: cwds where a trexLoop left UNRESTORED paths in the shared tree;
 * later rounds must not re-invoke the loop (it would re-baseline pollution). */
const unrestoredTrexCwds = new Set<string>();
/** F-48: only the loop's structured flag counts -- transition detail text interpolates fixer-controlled summary/error text, so a substring search there lets a fixer forge quarantine (DoS/suppression). */
function artefactHasUnrestored(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	return (value as { hasUnrestoredPaths?: unknown }).hasUnrestoredPaths === true;
}
/** F-45: quarantine a cwd (in-memory + persistent marker) for UNRESTORED paths. */
function quarantineCwdForUnrestored(cwd: string): void {
	unrestoredTrexCwds.add(cwd);
	// F-46/F-47: authenticated, expiring marker via loop.ts's O_NOFOLLOW
	// writer -- never a plain writeFileSync through a planted symlink at
	// the predictable tmpdir path, and never existence-only trust.
	writeTrexQuarantineMarker(cwd);
}
/** F-48: a timeout quarantine is written early (crash safety); a loop that
 * settles cleanly within grace must have it cleared, not poison the cwd. */
function clearQuarantineCwd(cwd: string): void {
	unrestoredTrexCwds.delete(cwd);
	clearTrexQuarantineMarker(cwd);
}

export async function createCiSuitesSession(
	options: CiSuitesSessionOptions,
): Promise<CiSuitesSession> {
	const { cwd, env } = options;
	const now = options.now ?? Date.now;
	const run = options.run ?? defaultRun;
	const seams = options.seams ?? {};
	const secrets = [
		...(env.MUSE_PANEL_SECRET ? [env.MUSE_PANEL_SECRET] : []),
		...(env.SUBSTRATE_TOKEN ? [env.SUBSTRATE_TOKEN] : []),
		...(env.MUSE_OAUTH_TOKEN ? [env.MUSE_OAUTH_TOKEN] : []),
	];
	const runId = `ci-${options.repo}-${options.prNumber}`;
	const context: CiSessionContext = {
		repo: options.repo,
		prNumber: options.prNumber,
		cwd,
		env,
		runId,
		substrateTokenPresent: Boolean(env.SUBSTRATE_TOKEN?.trim()),
		...(env.SUBSTRATE_URL?.trim() ? { substrateUrl: env.SUBSTRATE_URL.trim() } : {}),
	};

	const writeArtifact =
		seams.writeArtifact ??
		((name: string, data: unknown): void => {
			try {
				const dir = join(cwd, ".muse-review-artifacts");
				mkdirSync(dir, { recursive: true });
				// F-71: never write through a planted symlink (dir or file) -- O_NOFOLLOW via writeFileNoFollow.
				const dst = lstatSync(dir);
				if (dst.isSymbolicLink() || !dst.isDirectory()) return;
				try {
					const fst = lstatSync(join(dir, name));
					if (fst.isSymbolicLink() || !fst.isFile()) return;
				} catch {
					/* absent: writeFileNoFollow creates O_EXCL-style nofollow */
				}
				writeFileNoFollow(
					join(dir, name),
					Buffer.from(`${JSON.stringify(data, null, 2)}\n`, "utf8"),
				);
			} catch {
				// Artifacts are evidence, never a reason to fail the review.
			}
		});

	const loaded = loadEnforcementInputs(cwd, env, secrets);
	const enforcement = decideEnforcement({
		...(loaded.certificate !== undefined ? { certificate: loaded.certificate } : {}),
		...(loaded.ledger !== undefined ? { ledger: loaded.ledger } : {}),
		...(loaded.pilot !== undefined ? { pilot: loaded.pilot } : {}),
		now: now(),
	});

	// Calibration build (opt-in): recorded only, deliberately after the
	// enforcement decision so a certificate built this run cannot gate it.
	let certificateBuildDetail: string | undefined;
	if (isOn(env.MUSE_CALIBRATION_BUILD) && loaded.certificate === undefined) {
		try {
			const certificate = (
				seams.buildCertificate ??
				(() => buildCalibrationCertificate(runCalibration(), loaded.ledger ?? []))
			)();
			writeArtifact("certificate.json", certificate);
			certificateBuildDetail = "certificate built to .muse-review-artifacts/certificate.json";
		} catch (error) {
			certificateBuildDetail = `certificate build failed: ${shortDetail(error, secrets)}`;
		}
	}

	// CI uplift prefix: built per review/fix spawn from the head and
	// changed files of that spawn (`buildCiUpliftPrefix` is pure).
	// The seam override exists for tests; production uses the lane module.
	let uplift: CiSuitesNote = isCiUpliftEnabled(env)
		? { status: "ready", detail: "ci-uplift enabled; prefix built per spawn" }
		: { status: "off", detail: "ULTRATHINK_CI_UPLIFT off" };
	const prefixFor = async (input: {
		headSha: string;
		changedFiles: readonly string[];
	}): Promise<string | undefined> => {
		if (!isCiUpliftEnabled(env)) return undefined;
		try {
			const prefix: unknown = seams.upliftPrefix
				? await seams.upliftPrefix({
						...context,
						headSha: input.headSha,
						changedFiles: input.changedFiles,
					})
				: buildCiUpliftPrefix({
						repo: options.repo,
						prNumber: options.prNumber,
						headSha: input.headSha,
						changedFiles: input.changedFiles,
					});
			if (typeof prefix === "string" && prefix.trim()) {
				uplift = { status: "ready", detail: "prefix from ci-uplift" };
				return prefix;
			}
			uplift = { status: "unavailable", detail: "ci-uplift returned no prefix" };
			return undefined;
		} catch (error) {
			uplift = { status: "unavailable", detail: shortDetail(error, secrets) };
			return undefined;
		}
	};

	// Substrate CI session: register at run start, close at finish.
	// The lane module is fail-open itself (no SUBSTRATE_URL configured
	// resolves `{ registered: false }`, contacting nothing).
	const substrateInput: RegisterCiSessionInput = {
		repo: options.repo,
		prNumber: options.prNumber,
		headSha: options.headSha ?? "",
		runId,
		env,
		now: now(),
	};
	let substrate: CiSuitesNote = {
		status: "unavailable",
		detail: "ci-substrate session not registered",
	};
	let substrateSession: unknown;
	try {
		if (seams.registerCiSession) {
			substrateSession = await seams.registerCiSession(context);
			substrate =
				substrateSession === undefined
					? { status: "unavailable", detail: "ci-substrate registered no session" }
					: { status: "registered", detail: "ci session registered with substrate" };
		} else {
			const result = await registerSubstrateSession(substrateInput);
			substrate = result.registered
				? { status: "registered", detail: "ci session registered with substrate" }
				: {
						status: "unavailable",
						detail: result.reason ?? "ci-substrate did not register",
					};
		}
	} catch (error) {
		substrate = { status: "unavailable", detail: shortDetail(error, secrets) };
	}

	let closed = false;
	const close = async (): Promise<void> => {
		if (closed) return;
		closed = true;
		try {
			if (seams.closeCiSession) {
				await seams.closeCiSession(substrateSession, context);
			} else {
				await closeSubstrateSession(substrateInput);
			}
		} catch {
			// Closing a session must never fail the review outcome.
		}
	};

	const enforcementInfo: CiSuitesVerdictInfo["enforcement"] = {
		stages: enforcement.stages.map((stage) => ({
			stage: stage.stage,
			mode: stage.mode,
			reasons: stage.reasons.map((reason) => reason.code),
		})),
		...(loaded.errors.length > 0 ? { loadErrors: loaded.errors } : {}),
	};

	const calibrationFor = (confidence: number | undefined): CiSuitesNote => {
		if (loaded.ledger === undefined) {
			return {
				status: "skipped",
				detail:
					certificateBuildDetail ??
					"no calibration ledger (MUSE_CALIBRATION_LEDGER unset); confidence stays advisory",
			};
		}
		if (typeof confidence !== "number" || !Number.isFinite(confidence)) {
			return {
				status: "advisory",
				detail: "reviewer reported no confidence; calibration gate not applicable",
			};
		}
		try {
			const gate = evaluateConfidenceGate(loaded.ledger, confidence);
			return {
				status: gate.blocks ? "blocking-recorded" : "advisory",
				detail: `${redactSecrets(gate.advisory, ...secrets)
					.replace(/\s+/g, " ")
					.trim()
					.slice(0, 200)} (recorded only; does not block in shadow wiring)`,
			};
		} catch (error) {
			return { status: "advisory", detail: shortDetail(error, secrets) };
		}
	};

	let lastInfo: CiSuitesVerdictInfo | undefined;
	// F-46/F-49: once a trexLoop is abandoned while still live in the shared
	// cwd, every later round is quarantined from it -- including rounds of a
	// fresh session for the same cwd (seeded from the module-level registry).
	// F-70: a durable marker from an earlier process whose loop later settled clean clears by tree re-check at seed time, unless an abandoned loop is still live in this process.
	if (
		!abandonedTrexLoopsByCwd.has(cwd) &&
		(unrestoredTrexCwds.has(cwd) || trexQuarantineMarkerExists(cwd))
	) {
		// F-71: a successful revalidation clears only loop.ts's set/marker; also clear this module's own set or trexLoopQuarantined below stays true for the process lifetime.
		try {
			if (await trexRevalidateQuarantine(cwd)) unrestoredTrexCwds.delete(cwd);
		} catch {
			/* fail closed: marker still quarantines */
		}
	}
	let trexLoopQuarantined =
		abandonedTrexLoopsByCwd.has(cwd) ||
		unrestoredTrexCwds.has(cwd) ||
		// F-50/F-49: persistent tmpdir marker from an earlier process also
		// quarantines; an in-tree marker is never honoured.
		// F-46/F-47: fail-closed existence (any surviving anchor) counts --
		// deleting the secret must not clear quarantine at session seed.
		trexQuarantineMarkerExists(cwd);
	// F-46: an abandoned (signal-ignoring) loop promise, awaited at the
	// entry of every later round before any stage touches the shared cwd.
	let abandonedLoopPromise: Promise<unknown> | undefined = abandonedTrexLoopsByCwd.get(cwd);

	const runRound = async (input: CiSuitesRoundInput): Promise<CiSuitesRoundOutcome> => {
		let abandonedStillLive = false;
		// F-46: never let a later round proceed while an abandoned loop
		// may still mutate the shared cwd -- await its full settlement.
		if (abandonedLoopPromise) {
			const pending = abandonedLoopPromise;
			abandonedLoopPromise = undefined;
			// F-49: bound this entry wait (same 30s grace as abandonment) --
			// a signal-ignoring loop must not deadlock every later round.
			// On timeout stay quarantined and retain the pending promise
			// for the next round's bounded retry.
			let waitTimer: ReturnType<typeof setTimeout> | undefined;
			// F-45: capture the settled artefact -- discarding it lost the
			// UNRESTORED quarantine when the abandoned loop settled here.
			let settledArtefact: unknown;
			const settled = await Promise.race([
				pending.then(
					(v) => {
						settledArtefact = v;
						return true;
					},
					() => true,
				),
				new Promise<boolean>((resolve) => {
					waitTimer = setTimeout(() => resolve(false), 30_000);
				}),
			]);
			if (waitTimer !== undefined) clearTimeout(waitTimer);
			if (!settled) {
				// F-49: still live -- retain the promise AND the cwd registry
				// entry so later rounds (incl. fresh sessions seeded from the
				// registry) stay quarantined and retry the bounded wait,
				// instead of proceeding in a cwd the zombie may still mutate.
				abandonedLoopPromise = pending;
				abandonedStillLive = true;
				trexLoopQuarantined = true;
			} else {
				// F-52: an explicit clean artefact (hasUnrestoredPaths=false)
				// clears the early timeout quarantine, like the grace path.
				const explicitlyClean =
					typeof settledArtefact === "object" &&
					settledArtefact !== null &&
					(settledArtefact as { hasUnrestoredPaths?: unknown }).hasUnrestoredPaths === false;
				if (explicitlyClean && !artefactHasUnrestored(settledArtefact)) {
					clearQuarantineCwd(cwd);
					trexLoopQuarantined = false;
				} else {
					if (artefactHasUnrestored(settledArtefact)) quarantineCwdForUnrestored(cwd);
					trexLoopQuarantined = unrestoredTrexCwds.has(cwd) || trexQuarantineMarkerExists(cwd);
				}
				if (abandonedTrexLoopsByCwd.get(cwd) === pending) abandonedTrexLoopsByCwd.delete(cwd);
			}
		}
		const tier = tierForPaths([...input.changedFiles]);
		const calibration = calibrationFor(input.confidence);
		// F-47: an abandoned loop still live in the shared cwd must stop
		// this round entirely -- no panel/review or patch-adjacent work
		// may run against a tree the zombie loop is still mutating.
		if (abandonedStillLive) {
			const verdictInfo: CiSuitesVerdictInfo = {
				panel: {
					status: "skipped",
					detail:
						"quarantined: prior trexLoop abandoned while live in shared cwd; round aborted before panel",
				},
				trex: {
					status: "skipped",
					detail:
						"quarantined: prior trexLoop abandoned while live in shared cwd; shadow TREX skipped",
					loopOutcome:
						"quarantined: prior trexLoop abandoned while live in shared cwd; loop blocked for later rounds",
				},
				enforcement: enforcementInfo,
				calibration,
				kbFed: false,
				kbReason: "quarantined: abandoned trexLoop still live in shared cwd",
				blocked: true,
				uplift,
				substrate,
			};
			lastInfo = verdictInfo;
			return {
				verdictInfo,
				blocked: true,
				panelStageRun: { stage: "panel", status: "skipped", detail: verdictInfo.panel.detail },
				trexStageRun: { stage: "trex", status: "skipped", detail: verdictInfo.trex.detail },
			};
		}

		// ---- Panel (shadow) ----
		let panel: CiSuitesVerdictInfo["panel"] = {
			status: "skipped",
			detail: "secret-missing: MUSE_PANEL_SECRET absent or shorter than 16 chars",
		};
		let kbFed = false;
		let kbReason: string | undefined;
		const secret = env.MUSE_PANEL_SECRET ?? "";
		if (secret.length >= 16) {
			try {
				if (!shouldEngagePanel({ tier }, parseEngagementConfig({ mode: "always" }))) {
					panel = { status: "skipped", detail: "not-engaged by panel threshold" };
					kbReason = "panel not engaged";
				} else {
					const fetched = seams.fetchDiff
						? await seams.fetchDiff({ headSha: input.headSha })
						: fetchPrDiff({
								run,
								cwd,
								prNumber: options.prNumber,
								headSha: input.headSha,
								timeoutMs: options.timeoutMs,
							});
					if (!fetched.diff) {
						panel = { status: "skipped", detail: "diff-unavailable" };
						kbReason = "no diff to build a KB pack from";
					} else {
						let brief: PanelBrief | undefined;
						try {
							brief = parsePanelBrief({
								repo: options.repo,
								pr: options.prNumber,
								headSha: input.headSha,
								base: fetched.base,
								tier,
								lenses: [...PANEL_LENSES],
								perPrTokenCeiling: DEFAULT_PANEL_TOKEN_CEILING,
								runId: `ci-${options.repo}-${options.prNumber}-${input.headSha.slice(0, 12)}`,
							});
						} catch (error) {
							panel = {
								status: "skipped",
								detail: `brief-invalid: ${shortDetail(error, secrets)}`,
							};
							kbReason = "panel brief invalid";
						}
						if (brief) {
							// KB feeding (opt-in): build the pack for this diff and
							// attach it to the default ember lens only. Injected
							// adapters own their prompts, so feeding is reported
							// honestly as not fed on that path.
							let kbContext: EmberKbContext | undefined;
							if (!isOn(env.MUSE_KB_FEED)) {
								kbReason = "MUSE_KB_FEED off";
							} else if (seams.panelAdapters) {
								kbReason = "panel adapters injected; KB feed applies to the default ember adapter";
							} else {
								try {
									const built = await (
										seams.kbBuilder ?? ((diff: string) => buildKbPack(diff, { cwd, env }))
									)(fetched.diff);
									if (built.pack) {
										kbContext = built.pack;
										kbFed = true;
									} else {
										kbReason = built.cause
											? redactSecrets(built.cause.detail, ...secrets)
													.replace(/\s+/g, " ")
													.trim()
													.slice(0, 200)
											: "KB pack unavailable";
									}
								} catch (error) {
									kbReason = shortDetail(error, secrets);
								}
							}

							const completer: MuseCompleter =
								seams.completer ??
								createMuseCompleter({
									model: MUSE_REVIEW_MODEL,
									reasoningEffort: "max",
									cwd,
									timeoutMs: options.timeoutMs,
									env,
								});
							const defaultAdapters: readonly LensAdapter[] = [
								kbContext ? emberAdapterWithKb(completer, kbContext) : emberAdapter(completer),
								claudeAdapter({ run }),
								securityAdapter({ run, env, stages: options.stages }),
								kbAdapter(),
								adversaryAdapter(
									completer,
									LENS_TOKEN_ESTIMATES.adversary,
									adversaryFindingsCap(DEFAULT_PANEL_TOKEN_CEILING),
								),
							];
							const adapters: readonly LensAdapter[] =
								seams.panelAdapters ??
								(input.panelLenses
									? defaultAdapters.filter((adapter) => input.panelLenses?.includes(adapter.lens))
									: defaultAdapters);
							const incumbent: IncumbentRunner = async () => ({
								stageRuns: [...input.incumbentStageRuns],
								raws: [...input.incumbentRaws],
							});
							const report = await runShadow(
								brief,
								adapters,
								incumbent,
								fetched.diff,
								[...input.changedFiles],
								{
									secret,
									round: input.round,
									enforcement,
									cwd,
									timeoutMs: options.timeoutMs,
									env,
									stages: options.stages,
									now: now(),
								},
							);
							// F-57: a quarantined live trexLoop may still race this cwd.
							if (!trexLoopQuarantined) writeArtifact(`shadow-${input.round}.json`, report);
							const toggledOff =
								report.verdict.stageRuns.length === 1 &&
								report.verdict.stageRuns[0]?.stage === "panel" &&
								report.verdict.stageRuns[0]?.status !== "ran";
							if (toggledOff) {
								const stageRun = report.verdict.stageRuns[0];
								panel = {
									status: "skipped",
									detail: stageRun?.detail ?? "panel toggle off",
									stageRuns: report.verdict.stageRuns,
								};
							} else {
								panel = {
									status: "ran",
									detail: `shadow complete=${report.verdict.panelComplete} gate-eligible=${report.verdict.gateEligible}`,
									score: report.verdict.score.score,
									panelComplete: report.verdict.panelComplete,
									gateEligible: report.verdict.gateEligible,
									stageRuns: report.verdict.stageRuns,
								};
							}
						}
					}
				}
			} catch (error) {
				panel = { status: "failed", detail: shortDetail(error, secrets) };
			}
		} else {
			kbReason = "panel skipped (secret-missing)";
		}

		// ---- TREX (shadow) ----
		let trex: CiSuitesVerdictInfo["trex"] = { status: "skipped", detail: "no plan" };
		// Amendment 2 (2026-12-18): set when the runner rung fired and
		// the post-stage driver-tree re-verification fails. Surfaced
		// after the trex block as a blocked round - no verdict is
		// published from a tampered driver tree.
		let trexProvenanceViolation: string | undefined;
		// F-57: a quarantined (abandoned-but-live) trexLoop may still race
		// this shared cwd, so later rounds skip the shadow TREX block too.
		if (trexLoopQuarantined) {
			trex = {
				status: "skipped",
				detail:
					"quarantined: prior trexLoop abandoned while live in shared cwd; shadow TREX skipped for later rounds",
			};
		} else
			try {
				const loadedPlan = loadRepoRunPlan(cwd);
				if (!loadedPlan.plan) {
					trex = { status: "skipped", detail: loadedPlan.reason };
				} else {
					const plan = loadedPlan.plan;
					const cls = prClassForTier(tier);
					const resolution = resolveStageToggle("trex", { stages: options.stages, env });
					if (!resolution.enabled) {
						const stageRun = stageRunForResolution(resolution);
						trex = {
							status: "skipped",
							detail: stageRun?.detail ?? "trex toggle off",
						};
					} else if (plan.rehearsalRequired && dryRun(plan, cls).steps.length === 0) {
						trex = { status: "skipped", detail: "rehearsal-failed: plan lists no steps" };
					} else {
						const hostResolution = await resolveTrexHost(env, {
							...(seams.sandboxHost ? { sandboxHost: seams.sandboxHost } : {}),
							...(seams.realmTransport ? { realmTransport: seams.realmTransport } : {}),
							...(seams.realmClientForWorkdir
								? { realmClientForWorkdir: seams.realmClientForWorkdir }
								: {}),
							...(seams.verifyRunnerProvenance
								? { verifyRunnerProvenance: seams.verifyRunnerProvenance }
								: {}),
						});
						if (!hostResolution.host) {
							trex = { status: "skipped", detail: hostResolution.reason };
						} else {
							let ladderLevel: string | undefined;
							try {
								const ladder = createLadder({
									host: hostResolution.host,
									runId: `ci-${options.repo}-${options.prNumber}-trex-r${input.round}`,
								});
								ladderLevel = ladder.level();
							} catch (error) {
								trex = {
									status: "failed",
									detail: `ladder-error: ${shortDetail(error, secrets)}`,
								};
							}
							if (ladderLevel === undefined && trex.status === "failed") {
								// Ladder refused the host shape; TREX stays skipped, never fatal.
							} else if (ladderLevel === "static-only") {
								trex = { status: "skipped", detail: "ladder-static-only" };
							} else {
								try {
									const report = await runRepro(plan, hostResolution.host, cwd, {
										cls,
										stages: options.stages,
										env,
										timeoutMs: options.timeoutMs,
										artifactChecker: fsArtifactChecker,
									});
									const evidence = evidenceComments(report);
									if (!trexLoopQuarantined)
										writeArtifact(`trex-${input.round}.json`, { report, evidence });
									try {
										await hostResolution.drain?.();
									} catch {
										// Teardown drain is best-effort evidence hygiene.
									}
									if (report.stageRun) {
										trex = {
											status: report.stageRun.status === "ran" ? "ran" : report.stageRun.status,
											detail: report.stageRun.detail ?? "trex stage did not run",
											reproduced: report.reproduced,
											evidence: evidence.map((entry) => entry.body),
										};
									} else {
										trex = {
											status: "ran",
											detail: `${report.steps.length} step(s) reproduced=${report.reproduced} ladder=${ladderLevel ?? "full"}`,
											reproduced: report.reproduced,
											evidence: evidence.map((entry) => entry.body),
										};
									}
								} finally {
									// Amendment 2 re-verification runs on every exit from
									// the stage - success, failure or throw - so a tree
									// dirtied during a failing stage still fails the round
									// closed (review F-1).
									if (hostResolution.postRunCheck) {
										try {
											trexProvenanceViolation = await hostResolution.postRunCheck();
										} catch (error) {
											// A re-verification that cannot run is itself a
											// provenance failure (review F-13): without the
											// catch, the rejection would escape the finally and
											// the violation would never reach the blocked
											// return below.
											trexProvenanceViolation = `post-stage provenance re-verification failed: ${shortDetail(error, secrets)}`;
										}
									}
								}
							}
						}
					}
				}
			} catch (error) {
				trex = { status: "failed", detail: shortDetail(error, secrets) };
			}

		// ---- TREX full loop (Wave 3 W3a, additive + opt-in) ----
		// Runs only when the host injects the seam; fail-open like every
		// shadow suite here - a loop failure is recorded, never fatal,
		// and the loop's advisory outcome never touches the gate.
		// F-45: prior-round quarantine blocks patch collection this round too.
		let blockedThisRound = false;
		if (seams.trexLoop && trexLoopQuarantined) {
			blockedThisRound = true;
			trex = {
				...(trex as CiSuitesVerdictInfo["trex"]),
				loopOutcome:
					"quarantined: prior trexLoop abandoned while live in shared cwd; loop blocked for later rounds",
			};
		} else if (seams.trexLoop) {
			// `trex` is always initialised above (shadow block default);
			// snapshot it explicitly so status/detail can never be lost.
			const trexBeforeLoop: CiSuitesVerdictInfo["trex"] = (trex as
				| CiSuitesVerdictInfo["trex"]
				| undefined) ?? {
				status: "skipped",
				detail: "no plan",
			};
			// F-34: clear the timer on every settle path and abort the seam
			// on timeout so a winning-late loop does not keep mutating the
			// checkout (or the event loop) after the verdict proceeds.
			// F-48: quarantine arising THIS round (timely/grace unrestored or abandoned) blocks patch collection now.
			const controller = new AbortController();
			let timer: ReturnType<typeof setTimeout> | undefined;
			let timedOut = false;
			try {
				// F-45: convert a synchronous seam throw into a rejected
				// promise so the .catch below is always attached (the outer
				// catch would also record it, but via the rejection path).
				let loopPromise: Promise<TrexLoopArtefact | undefined>;
				try {
					loopPromise = seams.trexLoop({
						round: input.round,
						signal: controller.signal,
					});
				} catch (error) {
					loopPromise = Promise.reject(error);
				}
				loopPromise.catch(() => undefined);
				// F-46: track settlement so an abandoned (signal-ignoring)
				// seam is surfaced in the verdict, not claimed as stopped.
				let abandoned = false;
				const loopArtefact = await Promise.race([
					loopPromise,
					new Promise<undefined>((resolve) => {
						timer = setTimeout(
							() => {
								timedOut = true;
								// F-51: durable quarantine synchronously at abort time -- a crash/exit during the 30s grace must not lose it.
								quarantineCwdForUnrestored(cwd);
								// F-51: register the still-live loop NOW, not only after
								// the grace expires -- a fresh session/round entering
								// during the grace must await it instead of racing it.
								abandonedTrexLoopsByCwd.set(cwd, loopPromise);
								// F-70: a clean late settlement (explicit hasUnrestoredPaths=false) clears the durable abort-time marker even outside a live round-entry wait; unrestored/rejected settlements keep it.
								const settleLate = (v?: unknown): void => {
									if (abandonedTrexLoopsByCwd.get(cwd) === loopPromise)
										abandonedTrexLoopsByCwd.delete(cwd);
									if (
										typeof v === "object" &&
										v !== null &&
										(v as { hasUnrestoredPaths?: unknown }).hasUnrestoredPaths === false &&
										!artefactHasUnrestored(v)
									) {
										clearQuarantineCwd(cwd);
									} else if (artefactHasUnrestored(v)) {
										quarantineCwdForUnrestored(cwd);
									}
								};
								loopPromise.then(settleLate, () => settleLate(undefined));
								trexLoopQuarantined = true;
								controller.abort();
								resolve(undefined);
							},
							// F-51: Math.max(1, undefined) is NaN (immediate
							// timeout); fall back to a finite default.
							Number.isFinite(options.timeoutMs) ? Math.max(1, options.timeoutMs) : 60_000,
						);
					}),
				]);
				// F-46: never abandon a timed-out loop still mutating the shared
				// cwd -- abort it and await its FULL settlement before this
				// round (and any next round in the same cwd) proceeds, so no
				// zombie loop races the next round's snapshots/restores. The
				// seam contract requires honouring AbortSignal. A late
				// artefact is discarded; the timeout verdict below stands.
				if (timedOut) {
					quarantineCwdForUnrestored(cwd);
					trexLoopQuarantined = true;
					// F-45: bound the post-abort wait -- a seam that ignores
					// AbortSignal must be abandoned after a short grace, not
					// awaited indefinitely (blocks this and later rounds).
					let grace: ReturnType<typeof setTimeout> | undefined;
					// F-49: derive abandonment from this race's own outcome,
					// not the separately-attached loopSettled flag whose
					// .then may not have run yet when checked synchronously.
					// F-45: capture a grace-settled artefact -- discarding it
					// lost quarantine (the UNRESTORED check below only ran
					// for a timely loopArtefact, which stays undefined here).
					let graceArtefact: TrexLoopArtefact | undefined;
					const graceOutcome = await Promise.race([
						loopPromise.then(
							(v) => {
								graceArtefact = v;
								return "settled" as const;
							},
							() => "settled" as const,
						),
						new Promise<"timeout">((resolve) => {
							// F-57: grace covers a full snapshot cycle
							// (SNAPSHOT_DEADLINE_MS=30s per snapshot in the loop),
							// not a fixed 250ms slice of synchronous snapshot work.
							grace = setTimeout(() => resolve("timeout"), 30_000);
						}),
					]);
					if (grace !== undefined) clearTimeout(grace);
					if (graceOutcome === "settled" && artefactHasUnrestored(graceArtefact)) {
						quarantineCwdForUnrestored(cwd);
						trexLoopQuarantined = true;
						blockedThisRound = true;
					} else if (
						graceOutcome === "settled" &&
						graceArtefact !== undefined &&
						(graceArtefact as { hasUnrestoredPaths?: unknown }).hasUnrestoredPaths === false &&
						!artefactHasUnrestored(graceArtefact)
					) {
						// F-48: clean grace settlement -- undo the early timeout quarantine.
						clearQuarantineCwd(cwd);
						trexLoopQuarantined = false;
					} else if (graceOutcome === "settled") {
						// F-51 (round 6): rejected/no-artefact settlement after abort
						// proves nothing about tree state (possibly mid-restore) --
						// keep durable quarantine and block this round.
						quarantineCwdForUnrestored(cwd);
						trexLoopQuarantined = true;
						blockedThisRound = true;
					}
					if (graceOutcome !== "settled") {
						abandoned = true;
						blockedThisRound = true;
						trexLoopQuarantined = true;
						// F-45: durable marker now, unconditionally -- a clean
						// late settlement (or process exit) must not clear it.
						quarantineCwdForUnrestored(cwd);
						// F-46/F-49: retain the live promise in the cwd-scoped
						// registry; the next runRound entry (this or a fresh
						// session for the same cwd) awaits it before any stage
						// runs in this cwd, and this round publishes no
						// trex-loop artefact (loopArtefact stays undefined).
						abandonedLoopPromise = loopPromise;
						abandonedTrexLoopsByCwd.set(cwd, loopPromise);
						// F-45: recheck the settled artefact before forgetting --
						// an abandoned loop settling with UNRESTORED paths
						// must quarantine later rounds, not clear them.
						const forget = (v?: unknown): void => {
							if (artefactHasUnrestored(v)) {
								quarantineCwdForUnrestored(cwd);
								trexLoopQuarantined = true;
							} else if (
								typeof v === "object" &&
								v !== null &&
								(v as { hasUnrestoredPaths?: unknown }).hasUnrestoredPaths === false
							) {
								// F-70: clean late settlement clears the durable marker even when no later round-entry wait observes it.
								clearQuarantineCwd(cwd);
								trexLoopQuarantined = false;
							}
							if (abandonedTrexLoopsByCwd.get(cwd) === loopPromise)
								abandonedTrexLoopsByCwd.delete(cwd);
						};
						loopPromise.then(forget, () => forget(undefined));
						// F-45: do NOT await loopPromise here -- the grace race
						// already timed out and a signal-ignoring seam would
						// hang this round forever. Quarantine protects later
						// rounds, whose entry await bounds them on settlement.
					}
				}
				if (loopArtefact) {
					// F-46: baseline tree digest before the redact await -- any
					// file a surviving helper writes during the redact/write
					// gap (even if then killed) changes the digest and blocks.
					let treeDigestBeforeRedact: string | undefined;
					// F-49 (round 6): prefer the digest captured inside finish()
					// before it returned -- a helper writing between finish()
					// and a post-loop digest must differ from baseline, not
					// become it. Fallback: kill survivors first, then digest.
					try {
						treeDigestBeforeRedact = trexFinishTreeDigestFor(cwd);
					} catch {
						treeDigestBeforeRedact = undefined;
					}
					// F-46/F-48: an unavailable baseline fails closed (blocks) --
					// never re-baseline from a post-finish digest: two equal
					// digests taken only after finish() would absorb a
					// helper plant written between finish() and the digest
					// as the baseline, and later comparisons would pass.
					const treeDigestUnavailable = !treeDigestBeforeRedact;
					// F-46: also redact loop-harvested host file/env secrets.
					const artefactSecrets = [...secrets];
					try {
						for (const v of trexHostSecretValues(cwd))
							if (v && !artefactSecrets.includes(v)) artefactSecrets.push(v);
					} catch {
						/* session secrets still apply */
					}
					const redactedArtefact = await redactArtefact(loopArtefact, artefactSecrets);
					// F-51: a fail-closed redaction (encoded/fragmented leak suspected) blocks this round and quarantines the cwd -- patch collection must never proceed on a withheld-leak artefact.
					if (
						redactedArtefact === REDACT_FAIL_CLOSED ||
						(typeof redactedArtefact === "object" &&
							redactedArtefact !== null &&
							(redactedArtefact as { redacted?: unknown }).redacted === true)
					) {
						trexLoopQuarantined = true; // F-74: redact-fail blocks this session only; no durable marker a PR can trigger to DoS later sessions
						blockedThisRound = true;
					}
					// F-51: post-redact stability audit -- during the redact
					// await a surviving fixer helper could re-apply a restored
					// edit or strip quarantine anchors. Re-sweep recorded
					// fixer-owned processes now (after the await, before artefact
					// write / outer patch collection); survivors or a present
					// quarantine marker block this round and quarantine the cwd.
					let postRedactSurvivors = false;
					try {
						postRedactSurvivors = killSurvivingTrexFixerProcesses();
					} catch {
						postRedactSurvivors = true;
					}
					let treeChangedDuringRedact = treeDigestUnavailable;
					if (treeDigestBeforeRedact !== undefined && !treeDigestUnavailable) {
						try {
							treeChangedDuringRedact = (await trexTreeDigest(cwd)) !== treeDigestBeforeRedact;
						} catch {
							treeChangedDuringRedact = true;
						}
					}
					if (postRedactSurvivors || treeChangedDuringRedact || trexQuarantineMarkerExists(cwd)) {
						trexLoopQuarantined = true; // F-74: session-scoped block only (durable marker reserved for unrestored paths below)
						blockedThisRound = true;
					}
					// F-46: an artefact reporting UNRESTORED paths left in the
					// shared cwd quarantines later rounds from re-invoking the loop.
					if (artefactHasUnrestored(loopArtefact)) {
						unrestoredTrexCwds.add(cwd);
						trexLoopQuarantined = true;
						blockedThisRound = true;
						// F-50/F-47: persist quarantine for later processes via
						// the authenticated O_NOFOLLOW writer (never plain
						// writeFileSync through a planted symlink).
						writeTrexQuarantineMarker(cwd);
					}
					// F-71: never re-baseline after writeArtifact -- that absorbs helper writes landing during the synchronous write into the baseline and defeats the late audit. Capture the driver's own artefact prior state instead; the late check below restores it around its digest (so only the driver's own write is excluded) and rewrites it afterwards.
					const trexArtifactPath = join(
						cwd,
						".muse-review-artifacts",
						`trex-loop-${input.round}.json`,
					);
					let priorTrexArtifact: Buffer | undefined;
					let trexArtifactUnsafe = false;
					try {
						const dst = lstatSync(join(cwd, ".muse-review-artifacts"));
						if (dst.isSymbolicLink() || !dst.isDirectory()) trexArtifactUnsafe = true;
					} catch {
						/* absent dir: default writer creates it; seam writers handle */
					}
					try {
						const st = lstatSync(trexArtifactPath);
						if (st.isSymbolicLink() || !st.isFile()) trexArtifactUnsafe = true;
						else priorTrexArtifact = readFileNoFollow(trexArtifactPath);
					} catch {
						priorTrexArtifact = undefined;
					}
					if (trexArtifactUnsafe || blockedThisRound) {
						if (trexArtifactUnsafe) {
							trexLoopQuarantined = true;
							blockedThisRound = true;
						}
					} // F-71: never write through a planted symlink/dir, and never write at all once this round is blocked
					else writeArtifact(`trex-loop-${input.round}.json`, redactedArtefact);
					// F-49 (round 6): writes during writeArtifact/verdict return
					// are audited too -- final kill sweep + digest vs baseline.
					{
						let lateSurvivors = false;
						try {
							lateSurvivors = killSurvivingTrexFixerProcesses();
						} catch {
							lateSurvivors = true;
						}
						let lateChanged = treeDigestUnavailable;
						if (treeDigestBeforeRedact !== undefined && !treeDigestUnavailable) {
							try {
								// F-71: digest against the ORIGINAL pre-write baseline with only the driver's own artefact restored to its prior state -- any helper write during writeArtifact (to any other path) still changes the digest and is caught.
								try {
									if (priorTrexArtifact !== undefined) {
										try {
											const st = lstatSync(trexArtifactPath);
											if (!st.isSymbolicLink() && st.isFile())
												writeFileNoFollow(trexArtifactPath, priorTrexArtifact);
										} catch {
											/* symlink/absent: never write through */
										}
									} else {
										try {
											const st = lstatSync(trexArtifactPath);
											if (st.isFile() && !st.isSymbolicLink())
												rmSync(trexArtifactPath, { force: true });
											else if (st.isSymbolicLink()) rmSync(trexArtifactPath, { force: true });
										} catch {
											/* absent */
										}
									} // F-71: unlink a planted symlink itself (never its target) so the digest reflects removal
								} catch {
									/* restore best-effort; digest below still compares */
								}
								lateChanged = (await trexTreeDigest(cwd)) !== treeDigestBeforeRedact;
								if (!trexArtifactUnsafe && !blockedThisRound) {
									try {
										const dst2 = lstatSync(join(cwd, ".muse-review-artifacts"));
										const fst2 = lstatSync(trexArtifactPath);
										if (!dst2.isSymbolicLink() && dst2.isDirectory() && !fst2.isSymbolicLink())
											writeArtifact(`trex-loop-${input.round}.json`, redactedArtefact);
									} catch {
										try {
											writeArtifact(`trex-loop-${input.round}.json`, redactedArtefact);
										} catch {
											/* absent: seam/default writer guards nofollow */
										}
									}
								} // F-71: no rewrite when blocked/unsafe; re-check symlink/dir before rewriting
							} catch {
								lateChanged = true;
							}
						}
						if (lateSurvivors || lateChanged) {
							trexLoopQuarantined = true; // F-74: session-scoped block only
							blockedThisRound = true;
						}
					}
					// F-47/F-48: publish only the redacted artefact's outcome
					// (host-supplied free-form outcome text is PR/host-controlled).
					const redactedOutcome =
						typeof redactedArtefact === "object" &&
						redactedArtefact !== null &&
						"outcome" in redactedArtefact &&
						typeof (redactedArtefact as { outcome: unknown }).outcome === "string"
							? (redactedArtefact as { outcome: string }).outcome
							: undefined;
					trex = {
						...trexBeforeLoop,
						// F-45: artefact withheld (fail-closed) => never fall back
						// to the unredacted outcome; publish the withheld marker.
						loopOutcome: redactedOutcome ?? REDACT_FAIL_CLOSED,
					};
				} else if (timedOut) {
					// F-28: never silently abandon -- record the timeout; the
					// loop's signal checks stop its mutating phases promptly.
					trex = {
						...trexBeforeLoop,
						loopOutcome: abandoned
							? "timeout: aborted, late loop result discarded; seam abandoned after grace, later rounds await its settlement before touching shared cwd"
							: "timeout: aborted, late loop result discarded",
					};
				}
			} catch (error) {
				trex = { ...trexBeforeLoop, loopOutcome: `failed: ${shortDetail(error, secrets)}` };
			} finally {
				if (timer !== undefined) clearTimeout(timer);
				if (timedOut) controller.abort();
			}
		}

		// F-46: a loop abandoned this round is STILL LIVE in the shared cwd --
		// return a quarantined verdict now, before patch collection/push can
		// race the zombie loop (later rounds await its settlement at entry).
		if (abandonedLoopPromise || blockedThisRound || trexLoopQuarantined) {
			const quarantinedInfo: CiSuitesVerdictInfo = {
				panel: {
					status: "skipped",
					detail:
						"quarantined: trexLoop abandoned live or left unrestored paths in shared cwd; panel superseded, round blocked before patch collection",
				},
				blocked: true,
				trex: {
					status: "skipped",
					detail:
						"quarantined: prior trexLoop abandoned while live in shared cwd; round aborted before patch collection",
					loopOutcome:
						"quarantined: prior trexLoop abandoned while live in shared cwd; loop blocked pending settlement",
				},
				enforcement: enforcementInfo,
				calibration,
				kbFed,
				...(kbReason ? { kbReason } : {}),
				uplift,
				substrate,
			};
			lastInfo = quarantinedInfo;
			return {
				verdictInfo: quarantinedInfo,
				blocked: true,
				panelStageRun: { stage: "panel", status: "skipped", detail: quarantinedInfo.panel.detail },
				trexStageRun: {
					stage: "trex",
					status: "skipped",
					detail: quarantinedInfo.trex.detail,
				},
			};
		}
		if (trexProvenanceViolation) {
			// Amendment 2, on the blocked channel (review F-2): the December
			// shape threw here, but the caller (muse-ci) catches round errors
			// as advisory and would publish over the prior round's info - a
			// throw records nothing. A blocked verdict is what the caller
			// honours, so the violation travels on it, like the F-46
			// quarantine return above.
			const detail = `TREX runner-host provenance lost during the stage: ${trexProvenanceViolation}`;
			const provenanceInfo: CiSuitesVerdictInfo = {
				panel: {
					status: "skipped",
					detail:
						"provenance-blocked: runner-host provenance lost during the TREX stage; round blocked, no verdict published from a tampered driver tree",
				},
				blocked: true,
				trex: { status: "failed", detail },
				enforcement: enforcementInfo,
				calibration,
				kbFed,
				...(kbReason ? { kbReason } : {}),
				uplift,
				substrate,
			};
			lastInfo = provenanceInfo;
			return {
				verdictInfo: provenanceInfo,
				blocked: true,
				panelStageRun: { stage: "panel", status: "skipped", detail: provenanceInfo.panel.detail },
				trexStageRun: { stage: "trex", status: "failed", detail },
			};
		}

		const verdictInfo: CiSuitesVerdictInfo = {
			panel,
			trex,
			enforcement: enforcementInfo,
			calibration,
			kbFed,
			...(kbReason ? { kbReason } : {}),
			uplift,
			substrate,
		};
		lastInfo = verdictInfo;
		return {
			verdictInfo,
			panelStageRun: {
				stage: "panel",
				status: panel.status,
				detail: panel.detail,
			},
			trexStageRun: {
				stage: "trex",
				status: trex.status,
				detail: trex.detail,
			},
		};
	};

	return {
		enforcement,
		prefixFor,
		uplift,
		substrate,
		runRound,
		verdictInfo: (): CiSuitesVerdictInfo =>
			lastInfo ?? {
				panel: { status: "skipped", detail: "no completed round" },
				trex: { status: "skipped", detail: "no completed round" },
				enforcement: enforcementInfo,
				calibration: calibrationFor(undefined),
				kbFed: false,
				kbReason: "no completed round",
				uplift,
				substrate,
			},
		close,
	};
}
