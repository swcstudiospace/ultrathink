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
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
import { MUSE_REVIEW_MODEL } from "./muse-review.ts";
import {
	adversaryAdapter,
	claudeAdapter,
	emberAdapter,
	kbAdapter,
	LENS_TOKEN_ESTIMATES,
	securityAdapter,
} from "./panel/adapters.ts";
import { PANEL_LENSES, parsePanelBrief, type PanelBrief } from "./panel/brief.ts";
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
	trexQuarantineMarkerIsValid,
	writeTrexQuarantineMarker,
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
	 * result never alters the review outcome or the merge.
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
	/** Incumbent + security raws for this round, as the shadow incumbent runner returns them. */
	incumbentRaws: readonly RawFinding[];
	incumbentStageRuns: readonly StageRun[];
	confidence?: number;
}

interface CiSuitesRoundOutcome {
	verdictInfo: CiSuitesVerdictInfo;
	panelStageRun: StageRun;
	trexStageRun: StageRun;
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
		const crossesBoundary = (parts: readonly string[], s: string): boolean => {
			const bounds = new Set<number>();
			let acc = 0;
			for (const p of parts) {
				acc += p.length;
				bounds.add(acc);
			}
			const text = parts.join("");
			let i = text.indexOf(s);
			while (i !== -1) {
				const end = i + s.length;
				for (const b of bounds) if (i < b && end > b) return true;
				i = text.indexOf(s, i + 1);
			}
			return false;
		};
		const overlapMerged = async (parts: readonly string[]): Promise<string> => {
			let acc = "";
			let partIdx = 0;
			for (const p of parts) {
				partIdx += 1;
				if (partIdx % 16 === 0) await yieldToLoop();
				let k = Math.min(acc.length, p.length);
				while (k > 0 && !acc.endsWith(p.slice(0, k))) k -= 1;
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
		const redactDeadline = Date.now() + 10_000;
		let scanBudgetExceeded = false;
		const scanTooLarge = (parts: readonly string[]): boolean =>
			scanBudgetExceeded || parts.reduce((n, p) => n + p.length, 0) > 1_048_576;
		const fragmentSentinelCache = new Map<readonly string[], Map<string, string>>();
		const fragmentCoverLeak = async (parts: readonly string[], s: string): Promise<boolean> => {
			const minFrag = Math.max(4, Math.min(8, Math.floor(s.length / 4)));
			if (s.length < 4 || s.length < 2 * minFrag) return false;
			const sentinel = ["\0", "\uFFFE", "\uFFFF", "\uFFFD"].find((c) => !s.includes(c)) ?? "\0";
			let bySentinel = fragmentSentinelCache.get(parts);
			if (!bySentinel) fragmentSentinelCache.set(parts, (bySentinel = new Map()));
			let text = bySentinel.get(sentinel);
			if (text === undefined) bySentinel.set(sentinel, (text = parts.join(sentinel)));
			if (!text.includes(s.slice(0, minFrag)) || !text.includes(s.slice(s.length - minFrag)))
				return false;
			// F-47: both fragment probes are present but the scan is over the
			// size bound (or a prior call burned the deadline) -- fail closed
			// (treat as a leak, withhold the artefact) instead of publishing.
			if (scanTooLarge(parts)) return true;
			const dp = new Array<number>(s.length + 1).fill(Number.POSITIVE_INFINITY);
			dp[0] = 0;
			for (let i = 0; i < s.length; i += 1) {
				if (Date.now() > redactDeadline) {
					scanBudgetExceeded = true;
					return true; // F-47: probes passed -- fail closed, never publish.
				}
				if (i % 16 === 0) await yieldToLoop(); // F-50: heartbeat-friendly yield.
				if (!Number.isFinite(dp[i]) || i + minFrag > s.length) continue;
				let lo = minFrag;
				let hi = s.length - i;
				let best = 0;
				while (lo <= hi) {
					const mid = (lo + hi) >> 1;
					if (text.includes(s.slice(i, i + mid))) {
						best = mid;
						lo = mid + 1;
					} else hi = mid - 1;
				}
				for (let len = minFrag; len <= best; len += 1)
					dp[i + len] = Math.min(dp[i + len], dp[i] + 1);
			}
			return Number.isFinite(dp[s.length]) && dp[s.length] >= 2;
		};
		const splitAcrossStrings = async (parts: readonly string[], s: string): Promise<boolean> => {
			return fragmentCoverLeak(parts, s);
			// F-48: char-level DP over the string stream: a secret is leaked
			// if it partitions into >=2 fragments (each >=2 chars, >=1 for
			// <4-char secrets), in traversal order, with filler skipped
			// between fragments -- incl. multiple fragments from one string
			// and non-adjacent strings. State: matched|run(0..2 capped)|doneFrag(<=2).
			const minFrag = 1;
			const endFrag = (key: string): string | null => {
				const [m, r, f] = key.split("|").map(Number);
				if (r === 0) return key;
				if ((r as number) < minFrag) return null;
				return `${m}|0|${Math.min(2, (f as number) + 1)}`;
			};
			let states = new Set<string>(["0|0|0"]);
			for (const p of parts) {
				states = new Set([...states].map(endFrag).filter((x): x is string => x !== null));
				for (const ch of p) {
					const next = new Set<string>();
					for (const key of states) {
						const skipped = endFrag(key);
						if (skipped) next.add(skipped);
						const [m, r, f] = key.split("|").map(Number);
						if ((m as number) < s.length && ch === s[m as number])
							next.add(`${(m as number) + 1}|${Math.min(2, (r as number) + 1)}|${f}`);
					}
					states = next;
					if (states.size === 0) return false;
				}
			}
			for (const key of states) {
				const [m, r, f] = key.split("|").map(Number);
				if ((m as number) !== s.length) continue;
				const total = (f as number) + ((r as number) >= minFrag ? 1 : 0);
				if (total >= 2) return true;
			}
			return false;
		};
		// F-48 (round 3): a secret partitioned with filler inside ONE
		// string (multiple fragments from that single string, fragments
		// possibly 1 char) must fail closed -- the multi-string DP can
		// strand such states at string boundaries. Per-string DP with
		// 1-char fragments, gated to >=8-char secrets to bound false
		// positives on honest artefacts.
		const singleStringSplitLeak = async (parts: readonly string[], s: string): Promise<boolean> => {
			return fragmentCoverLeak(parts, s);
			if (s.length < 2) return false;
			for (const p of parts) {
				let states = new Set<string>(["0|0|0"]);
				for (const ch of p) {
					const next = new Set<string>();
					for (const key of states) {
						const [m, r, f] = key.split("|").map(Number);
						if ((r as number) > 0) next.add(`${m}|0|${Math.min(3, (f as number) + 1)}`);
						if ((m as number) < s.length && ch === s[m as number])
							next.add(`${(m as number) + 1}|${Math.min(2, (r as number) + 1)}|${f}`);
					}
					states = next;
					if (states.size === 0) break;
				}
				for (const key of states) {
					const [m, r, f] = key.split("|").map(Number);
					if ((m as number) === s.length && (f as number) + ((r as number) > 0 ? 1 : 0) >= 2)
						return true;
				}
			}
			return false;
		};
		const mergedAll = await overlapMerged(allStrings);
		const mergedValue = await overlapMerged(valueStrings);
		const isSplitLeak = async (s: string): Promise<boolean> =>
			crossesBoundary(allStrings, s) ||
			crossesBoundary(valueStrings, s) ||
			crossesBoundary(keyStrings, s) ||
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
			if (s.length < 4) return [];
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
					.map((b) => `%${b.toString(16).padStart(2, "0")[upper ? "toUpperCase" : "toLowerCase"]()}`)
					.join("");
			return [
				...new Set([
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
				]),
			].filter((f) => f.length >= 4 && f !== s);
		};
		// F-47: fragments of the secret published in reversed order (suffix fragment first) across strings.
		const reversedFragmentLeak = async (parts: readonly string[], s: string): Promise<boolean> => {
			return fragmentCoverLeak(parts, [...s].reverse().join(""));
			if (s.length < 4) return false;
			const minFrag = 1;
			const endFrag = (key: string): string | null => {
				const [p, r, f] = key.split("|").map(Number);
				if (r === 0) return key;
				if ((r as number) < minFrag) return null;
				return `${p}|0|${Math.min(2, (f as number) + 1)}`;
			};
			let states = new Set<string>([`${s.length}|0|0`]);
			for (const part of parts) {
				states = new Set([...states].map(endFrag).filter((x): x is string => x !== null));
				for (const ch of part) {
					const next = new Set<string>();
					for (const key of states) {
						const skipped = endFrag(key);
						if (skipped) next.add(skipped);
						const [p, r, f] = key.split("|").map(Number);
						if ((p as number) > 0 && ch === s[(p as number) - 1])
							next.add(`${(p as number) - 1}|${Math.min(2, (r as number) + 1)}|${f}`);
					}
					states = next;
					if (states.size === 0) return false;
				}
			}
			for (const key of states) {
				const [p, r, f] = key.split("|").map(Number);
				if ((p as number) !== 0) continue;
				if ((f as number) + ((r as number) >= minFrag ? 1 : 0) >= 2) return true;
			}
			return false;
		};
		// F-46: labelled fragments published in an arbitrary permutation
		// (part 3, then part 1, then part 2) reassemble by label yet match
		// neither the in-order nor the reverse DP. Tile the secret with
		// >=2 fragments (>=3 chars, scaled with secret length) sourced
		// from any strings in any order; a whole-secret single fragment
		// (dp==1) is already covered by the exact-match walk above.
		const permutedFragmentLeak = async (parts: readonly string[], s: string): Promise<boolean> => {
			return fragmentCoverLeak(parts, s);
			if (s.length < 4) return false;
			const minFrag = s.length < 8 ? 1 : 2;
			const fragEnds: Set<number>[] = Array.from({ length: s.length }, () => new Set<number>());
			for (const p of parts) {
				for (let a = 0; a < p.length; a++) {
					for (let i = 0; i < s.length; i++) {
						if (p[a] !== s[i]) continue;
						let k = 1;
						while (a + k < p.length && i + k < s.length && p[a + k] === s[i + k]) k += 1;
						for (let len = minFrag; len <= k; len += 1) fragEnds[i].add(i + len);
					}
				}
			}
			const dp = new Array<number>(s.length + 1).fill(Number.POSITIVE_INFINITY);
			dp[0] = 0;
			for (let i = 0; i < s.length; i++) {
				if (!Number.isFinite(dp[i])) continue;
				for (const j of fragEnds[i]) dp[j] = Math.min(dp[j], dp[i] + 1);
			}
			return Number.isFinite(dp[s.length]) && dp[s.length] >= 2;
		};
		// F-46: rotated publications (secret.slice(k)+secret.slice(0,k),
		// incl. labelled part-2-before-part-1) match neither the in-order
		// nor char-reversed DPs: test every rotation directly, with the
		// split DP only when the rotation head is present (labelled case).
		const rotatedFragmentLeak = async (parts: readonly string[], s: string): Promise<boolean> => {
			if (s.length < 4 || s.length > 512) return false;
			const joinedParts = parts.join("");
			// F-47: over the size bound / past deadline fail closed when any
			// rotation head is present, instead of publishing unchecked.
			if (scanTooLarge(parts)) {
				for (let k2 = 1; k2 < s.length; k2 += 1)
					if (joinedParts.includes((s.slice(k2) + s.slice(0, k2)).slice(0, 4))) return true;
				return false;
			}
			for (let k = 1; k < s.length; k += 1) {
				if (k % 16 === 0 && Date.now() > redactDeadline) {
					scanBudgetExceeded = true;
					return true; // F-47: fail closed, never publish unchecked.
				}
				if (k % 16 === 0) await yieldToLoop(); // F-50: heartbeat-friendly yield.
				const rot = s.slice(k) + s.slice(0, k);
				if (joinedParts.includes(rot) || parts.some((p) => p.includes(rot))) return true;
				if (
					joinedParts.includes(rot.slice(0, 4)) &&
					(await fragmentCoverLeak(parts, rot))
				)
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
				(await reversedFragmentLeak(allStrings, s)) ||
				(await rotatedFragmentLeak(allStrings, s))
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
				.replace(/&#x([0-9a-fA-F]+);/gi, (m, n) =>
					fromCp(m, Number.parseInt(n, 16)),
				);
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
		const decodeOnce = (t: string): string => decodePct(decodeHtml(t));
		const decodedParts = allStrings.map(decodeOnce);
		const encodedLeak = async (s: string): Promise<boolean> => {
			if (s.length < 4) return false;
			const low = s.toLowerCase();
			const cands = [...decodedParts, decodeOnce(concatenated), decodeOnce(joined)];
			if (cands.some((c) => c.toLowerCase().includes(low))) return true;
			return (
				(await fragmentCoverLeak(decodedParts, s)) ||
				(await fragmentCoverLeak(
					decodedParts.map((p) => p.toLowerCase()),
					low,
				))
			);
		};
		let leakFound = leakEscaped.some((s) => joined.includes(s) || concatenated.includes(s));
		for (const s of leakSecrets) {
			if (leakFound) break;
			if ((await isSplitLeak(s)) || (await transformedLeak(s)) || (await encodedLeak(s)))
				leakFound = true;
		}
		if (leakFound) return failClosed();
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
		const diffRun = input.run(["git", "diff", `origin/${base}...${input.headSha}`], {
			cwd: input.cwd,
			timeoutMs: input.timeoutMs,
		});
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
				writeFileSync(join(dir, name), `${JSON.stringify(data, null, 2)}\n`);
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
	let trexLoopQuarantined =
		abandonedTrexLoopsByCwd.has(cwd) ||
		unrestoredTrexCwds.has(cwd) ||
		// F-50/F-49: persistent tmpdir marker from an earlier process also
		// quarantines; an in-tree marker is never honoured.
		// F-46: only an authenticated, unexpired marker counts -- mere
		// existence at the predictable path is plantable by any fixer.
		trexQuarantineMarkerIsValid(cwd);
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
				// F-45: never clear quarantine on settlement alone -- an
				// UNRESTORED artefact (or the on-disk marker it wrote)
				// keeps later rounds out of the shared cwd.
				if (artefactHasUnrestored(settledArtefact)) quarantineCwdForUnrestored(cwd);
				trexLoopQuarantined =
					unrestoredTrexCwds.has(cwd) || trexQuarantineMarkerIsValid(cwd);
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
				uplift,
				substrate,
			};
			lastInfo = verdictInfo;
			return {
				verdictInfo,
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
							const adapters: readonly LensAdapter[] = seams.panelAdapters ?? [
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
		if (seams.trexLoop && trexLoopQuarantined) {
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
					}
					if (graceOutcome !== "settled") {
						abandoned = true;
						trexLoopQuarantined = true;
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
					const redactedArtefact = await redactArtefact(loopArtefact, secrets);
					// F-46: an artefact reporting UNRESTORED paths left in the
					// shared cwd quarantines later rounds from re-invoking the loop.
					if (artefactHasUnrestored(loopArtefact)) {
						unrestoredTrexCwds.add(cwd);
						trexLoopQuarantined = true;
						// F-50/F-47: persist quarantine for later processes via
						// the authenticated O_NOFOLLOW writer (never plain
						// writeFileSync through a planted symlink).
						writeTrexQuarantineMarker(cwd);
					}
					writeArtifact(`trex-loop-${input.round}.json`, redactedArtefact);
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
		if (abandonedLoopPromise) {
			const quarantinedInfo: CiSuitesVerdictInfo = {
				panel,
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
				panelStageRun: { stage: "panel", status: panel.status, detail: panel.detail },
				trexStageRun: {
					stage: "trex",
					status: "skipped",
					detail: quarantinedInfo.trex.detail,
				},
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
