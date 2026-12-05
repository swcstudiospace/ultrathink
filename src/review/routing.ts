// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Risk routing, budgets, and quality metrics (Program VI, Phase 166).
 *
 * Spends review compute where the risk is: tier = max over changed files
 * (auth/secrets/CI always T3, even a 1-line diff), each tier carries hard
 * budget caps, docs-truth is verified deterministically against the repo,
 * and budget exhaustion degrades lanes visibly without ever dropping the
 * blocker adversary. Metrics are harvested truth only, repo-level shame,
 * and per-author rankings are refused by construction.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { listArtifacts, reviewsDir } from "./artifact-store.ts";
import {
	DEGRADATION_ORDER,
	DEFAULT_ROUTING_POLICY,
	TIER_RANK,
	type ReviewLane,
	type RiskTier,
	type RoutingPolicy,
	type TierBudget,
} from "./policy.ts";

// ---------------------------------------------------------------- risk tiers

function matchesAny(path: string, patterns: readonly string[]): boolean {
	const normalized = path.replace(/^\.\//, "");
	return patterns.some((p) => {
		if (normalized.includes(p)) return true;
		try {
			return new RegExp(p, "i").test(normalized);
		} catch {
			return false;
		}
	});
}

/** A docs (prose) file: markdown/rst/txt, or anything under docs/. */
function isDocsPath(path: string): boolean {
	const normalized = path.replace(/^\.\//, "");
	return (
		/\.md$/i.test(normalized) ||
		/\.rst$/i.test(normalized) ||
		/^docs\//i.test(normalized) ||
		/\.txt$/i.test(normalized)
	);
}

/** Risk of one changed file. Auth/secrets/CI match T3 first, whatever the diff size. */
export function fileRisk(path: string, policy: RoutingPolicy = DEFAULT_ROUTING_POLICY): RiskTier {
	if (matchesAny(path, policy.t3PathPatterns)) return "T3";
	if (isDocsPath(path)) return "T0";
	if (matchesAny(path, policy.t1PathPatterns)) return "T1";
	if (matchesAny(path, policy.t2PathPatterns)) return "T2";
	return "T2";
}

/** Max tier over changed files; an empty diff is T0. */
export function tierForPaths(
	paths: readonly string[],
	policy: RoutingPolicy = DEFAULT_ROUTING_POLICY,
): RiskTier {
	let tier: RiskTier = "T0";
	for (const path of paths) {
		const risk = fileRisk(path, policy);
		if (TIER_RANK[risk] > TIER_RANK[tier]) tier = risk;
	}
	return tier;
}

/** One changed file from a diff summary. */
export interface RoutingDiffFile {
	path: string;
	added?: number;
	deleted?: number;
}

export interface RoutingDecision {
	tier: RiskTier;
	budget: TierBudget;
	lanes: ReviewLane[];
	/** Per-file tier, in input order. */
	fileTiers: { path: string; tier: RiskTier }[];
	/** True when the blocker adversary lane will run (T2/T3). */
	adversary: boolean;
	/** Human-facing reason, naming the file(s) that set the tier. */
	reason: string;
}

/** Route a diff (paths or file entries) to a tier, budget, and lane set. */
export function routeDiff(
	files: readonly (string | RoutingDiffFile)[],
	policy: RoutingPolicy = DEFAULT_ROUTING_POLICY,
): RoutingDecision {
	const paths = files.map((f) => (typeof f === "string" ? f : f.path));
	const fileTiers = paths.map((path) => ({ path, tier: fileRisk(path, policy) }));
	const tier = tierForPaths(paths, policy);
	const lanes = [...policy.lanesByTier[tier]];
	const setters = fileTiers.filter((f) => f.tier === tier).map((f) => f.path);
	const budget = policy.budgets[tier];
	return {
		tier,
		budget,
		lanes,
		fileTiers,
		adversary: lanes.includes("blocker-adversary"),
		reason:
			paths.length === 0
				? "empty diff routes to T0"
				: `tier ${tier} (max over ${paths.length} file(s)); set by ${setters.join(", ")}`,
	};
}

// ---------------------------------------------------------------- degradation ladder

/** Spend accounted against a tier budget. */
export interface BudgetSpend {
	timeMs?: number;
	tokens?: number;
	llmCalls?: number;
}

export interface DegradationResult {
	active: ReviewLane[];
	dropped: ReviewLane[];
	coverage: "full" | "degraded";
	reason: string;
}

/** True when any spent dimension has reached its cap. */
export function budgetExhausted(spend: BudgetSpend, budget: TierBudget): boolean {
	if (spend.timeMs !== undefined && spend.timeMs >= budget.timeMs) return true;
	if (spend.tokens !== undefined && spend.tokens >= budget.tokens) return true;
	if (spend.llmCalls !== undefined && spend.llmCalls >= budget.llmCalls) return true;
	return false;
}

/**
 * Apply the degradation ladder for one tier's active lanes. On exhaustion
 * lanes drop in DEGRADATION_ORDER (speculative -> advisory -> minor-prover);
 * the blocker adversary is never in that order, so it never drops. Any drop
 * records coverage:"degraded".
 */
export function degradeLanes(
	active: readonly ReviewLane[],
	spend: BudgetSpend,
	budget: TierBudget,
): DegradationResult {
	if (!budgetExhausted(spend, budget)) {
		return {
			active: [...active],
			dropped: [],
			coverage: "full",
			reason: "budget not exhausted; all lanes active",
		};
	}
	const dropped = DEGRADATION_ORDER.filter((lane) => active.includes(lane));
	const rest = active.filter((lane) => !dropped.includes(lane));
	return {
		active: rest,
		dropped,
		coverage: "degraded",
		reason: `budget exhausted; dropped ${dropped.join(", ") || "none"}; blocker adversary never drops; coverage: degraded`,
	};
}

/** Route then degrade: the full decision a budget fixture exercises. */
export function routeWithBudget(
	files: readonly (string | RoutingDiffFile)[],
	spend: BudgetSpend,
	policy: RoutingPolicy = DEFAULT_ROUTING_POLICY,
): RoutingDecision & DegradationResult {
	const decision = routeDiff(files, policy);
	const degraded = degradeLanes(decision.lanes, spend, decision.budget);
	return { ...decision, ...degraded };
}

// ---------------------------------------------------------------- docs-truth

type ClaimKind = "path" | "env" | "flag" | "command";

export interface DocsClaim {
	kind: ClaimKind;
	value: string;
	docPath: string;
	line: number;
}

export interface DocsTruthFinding {
	severity: "major";
	kind: ClaimKind;
	claim: string;
	/** Doc-side citation, e.g. "docs/guide.md:3". */
	docCitation: string;
	/** Repo-side citation: what was checked and what was found there. */
	repoCitation: string;
	message: string;
}

/** Snapshot of what the repo actually contains, for deterministic verification. */
export interface RepoIndex {
	paths: Set<string>;
	envVars: Set<string>;
	flags: Set<string>;
	commands: Set<string>;
	scripts: Set<string>;
	bins: Set<string>;
}

const SKIP_DIRS = new Set([".git", "node_modules", ".ultrathink", ".planning"]);
const MAX_INDEX_BYTES = 8 * 1024 * 1024;

function readCapped(path: string): string | undefined {
	try {
		const stat = statSync(path);
		if (!stat.isFile() || stat.size > 512 * 1024) return undefined;
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

/** Walk `rootDir` (deterministic order) and index paths, env vars, flags, commands. */
export function buildRepoIndex(rootDir: string): RepoIndex {
	const paths = new Set<string>();
	const envVars = new Set<string>();
	const flags = new Set<string>();
	const commands = new Set<string>();
	const scripts = new Set<string>();
	const bins = new Set<string>();
	let bytes = 0;

	const walk = (dir: string): void => {
		let entries: string[] = [];
		try {
			entries = readdirSync(dir).sort();
		} catch {
			return;
		}
		for (const name of entries) {
			if (name.startsWith(".") && name !== ".env.example") {
				if (SKIP_DIRS.has(name)) continue;
				if (name !== ".env.example") continue;
			}
			if (SKIP_DIRS.has(name)) continue;
			const full = join(dir, name);
			let stat: ReturnType<typeof statSync>;
			try {
				stat = statSync(full);
			} catch {
				continue;
			}
			const rel = relative(rootDir, full).split(sep).join(posix.sep);
			if (stat.isDirectory()) {
				walk(full);
				continue;
			}
			paths.add(rel);
			const text = readCapped(full);
			if (text === undefined) continue;
			bytes += text.length;
			if (bytes > MAX_INDEX_BYTES) return;
			for (const m of text.matchAll(/^([A-Z][A-Z0-9_]{2,})=/gm)) envVars.add(m[1]!);
			for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]{2,})/g)) envVars.add(m[1]!);
			for (const m of text.matchAll(/(<[^>\s]+>|--[a-z][a-z0-9-]*)/g)) {
				const token = m[1]!;
				if (token.startsWith("--") && token.length > 2) flags.add(token);
			}
			if (name === "package.json") {
				try {
					const pkg = JSON.parse(text) as { scripts?: Record<string, string> };
					for (const script of Object.keys(pkg.scripts ?? {})) {
						scripts.add(script);
						commands.add(`bun run ${script}`);
						commands.add(`npm run ${script}`);
						commands.add(`bun ${script}`);
					}
				} catch {
					// Unparseable package.json: no script claims can be verified from it.
				}
			}
			if (rel.startsWith("bin/") && stat.isFile()) {
				bins.add(posix.basename(rel));
			}
		}
	};

	walk(rootDir);
	const envExample = readCapped(join(rootDir, ".env.example"));
	if (envExample !== undefined) {
		for (const m of envExample.matchAll(/^([A-Z][A-Z0-9_]{2,})=/gm)) envVars.add(m[1]!);
	}
	return { paths, envVars, flags, commands, scripts, bins };
}

const BACKTICK_RE = /`([^`]+)`/g;
const COMMAND_HEADS = new Set(["bun", "npm", "npx", "git", "node", "ultrathink", "gh"]);

function classifySpan(span: string): { kind: ClaimKind; values: string[] }[] {
	const value = span.trim();
	if (!value || value.startsWith("http")) return [];
	const out: { kind: ClaimKind; values: string[] }[] = [];
	// Flags inside any span.
	for (const m of value.matchAll(/--[a-z][a-z0-9-]*/g)) out.push({ kind: "flag", values: [m[0]] });
	// A span that is itself a flag is only a flag claim.
	if (/^--[a-z][a-z0-9-]*$/.test(value)) return out;
	if (/^[A-Z][A-Z0-9_]{2,}$/.test(value)) {
		out.push({ kind: "env", values: [value] });
		return out;
	}
	// Command: multi-token span starting with a known command head.
	const first = value.split(/\s+/)[0]!;
	if (value.includes(" ") && (COMMAND_HEADS.has(first) || first.startsWith("./bin/"))) {
		out.push({ kind: "command", values: [value] });
		return out;
	}
	// Bare command name that is a known binary in bin/.
	if (!value.includes(" ") && /^[a-z][a-z0-9-]*$/.test(value)) {
		// Only claim single-token commands that name a bin/ entry (checked later);
		// plain prose words never become claims.
		return out;
	}
	// Path-like single token containing a slash.
	if (!value.includes(" ") && value.includes("/") && /^[\w.\-/]+$/.test(value)) {
		out.push({ kind: "path", values: [value] });
		return out;
	}
	return out;
}

/** Extract code-behavior claims (commands, flags, env vars, paths) from doc text. */
export function extractClaims(content: string, docPath: string): DocsClaim[] {
	const claims: DocsClaim[] = [];
	const lines = content.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		for (const m of line.matchAll(BACKTICK_RE)) {
			const span = m[1]!;
			for (const classified of classifySpan(span)) {
				for (const value of classified.values) {
					claims.push({ kind: classified.kind, value, docPath, line: i + 1 });
				}
			}
		}
	}
	return claims;
}

function commandVerified(value: string, index: RepoIndex): boolean {
	const normalized = value.replace(/\s+/g, " ").trim();
	if (index.commands.has(normalized)) return true;
	const [head, ...rest] = normalized.split(" ");
	// ./bin/<name> ... form.
	if (head !== undefined && head.startsWith("./bin/")) {
		return index.bins.has(posix.basename(head));
	}
	// bun run <script> / npm run <script> / bun <script>.
	if ((head === "bun" || head === "npm") && rest[0] === "run" && rest[1] !== undefined) {
		return index.scripts.has(rest[1]);
	}
	if (head === "bun" && rest[0] !== undefined && index.scripts.has(rest[0])) return true;
	// <bin> <verb> ... : the bin must exist under bin/.
	if (head !== undefined && index.bins.has(head)) return true;
	return false;
}

function claimVerified(claim: DocsClaim, index: RepoIndex): { ok: boolean; repoCitation: string } {
	switch (claim.kind) {
		case "path": {
			const normalized = claim.value.replace(/^\.\//, "");
			const ok = index.paths.has(normalized);
			return {
				ok,
				repoCitation: ok
					? `repo: ${normalized} exists (${index.paths.size} indexed paths)`
					: `repo: ${normalized} absent from repo index (${index.paths.size} paths indexed)`,
			};
		}
		case "env":
			return {
				ok: index.envVars.has(claim.value),
				repoCitation: index.envVars.has(claim.value)
					? `repo: ${claim.value} defined in .env.example or process.env usage`
					: `repo: ${claim.value} not defined in .env.example nor used via process.env.* (${index.envVars.size} env vars indexed)`,
			};
		case "flag":
			return {
				ok: index.flags.has(claim.value),
				repoCitation: index.flags.has(claim.value)
					? `repo: ${claim.value} appears in source (${index.flags.size} flags indexed)`
					: `repo: ${claim.value} appears nowhere in source (${index.flags.size} flags indexed)`,
			};
		case "command":
			return {
				ok: commandVerified(claim.value, index),
				repoCitation: commandVerified(claim.value, index)
					? `repo: \`${claim.value}\` resolves to a bin/ entry or package.json script (${index.scripts.size} scripts indexed)`
					: `repo: \`${claim.value}\` resolves to no bin/ entry nor package.json script (${index.scripts.size} scripts, ${index.bins.size} bins indexed)`,
			};
	}
}

/**
 * Verify docs claims against the repo. Any wrong claim is a major finding
 * carrying both the doc-side citation and the repo-side citation.
 */
export function verifyDocsTruth(
	docs: readonly { path: string; content: string }[],
	rootDir: string,
	index?: RepoIndex,
): DocsTruthFinding[] {
	const idx = index ?? buildRepoIndex(rootDir);
	const findings: DocsTruthFinding[] = [];
	for (const doc of docs) {
		for (const claim of extractClaims(doc.content, doc.path)) {
			const { ok, repoCitation } = claimVerified(claim, idx);
			if (!ok) {
				const docCitation = `${doc.path}:${claim.line}`;
				findings.push({
					severity: "major",
					kind: claim.kind,
					claim: claim.value,
					docCitation,
					repoCitation,
					message: `docs claim \`${claim.value}\` (${claim.kind}) at ${docCitation} is wrong: ${repoCitation}`,
				});
			}
		}
	}
	return findings;
}

// ---------------------------------------------------------------- metrics

/** One harvested-truth sample: a reviewed PR plus its later outcome. */
export interface MetricSample {
	headSha: string;
	at: string;
	/** Blocker category for survival/refutation rates. */
	category?: string;
	/** Human outcome; accepted/patched survived, rejected was refuted. */
	outcome?: "accepted" | "rejected" | "patched";
	/** Repo-level shame score, if harvested. */
	shame?: number;
	costUsd?: number;
	latencyMs?: number;
	/** True when a post-merge defect was linked back to a missed finding. */
	escaped?: boolean;
	/** Major findings on this PR. */
	majors?: number;
	/** Of those majors, how many a human overrode. */
	majorOverrides?: number;
}

interface CategoryRates {
	category: string;
	total: number;
	survived: number;
	refuted: number;
	survivalRate: number;
	refutationRate: number;
}

export interface QualityMetrics {
	sampleCount: number;
	shameTrend: {
		count: number;
		meanOlder: number | undefined;
		meanRecent: number | undefined;
		delta: number | undefined;
		detail: string;
	};
	blockerByCategory: CategoryRates[];
	costPerPrUsd: number | undefined;
	p95LatencyMs: number | undefined;
	escapeRate: number | undefined;
	escapeDetail: string;
	majorOverrideRate: number | undefined;
	majorOverrideDetail: string;
}

function percentile(sorted: number[], p: number): number | undefined {
	if (sorted.length === 0) return undefined;
	const rank = (p / 100) * (sorted.length - 1);
	const low = Math.floor(rank);
	const high = Math.ceil(rank);
	if (low === high) return sorted[low];
	const weight = rank - low;
	return sorted[low]! + weight * (sorted[high]! - sorted[low]!);
}

/** Compute the five real metrics (shame trend folded in) from harvested samples only. */
export function computeMetrics(samples: readonly MetricSample[]): QualityMetrics {
	const sorted = [...samples].sort((a, b) => a.at.localeCompare(b.at));
	const byCategory = new Map<string, CategoryRates>();
	for (const sample of sorted) {
		if (sample.outcome === undefined) continue;
		const category = sample.category ?? "uncategorized";
		let row = byCategory.get(category);
		if (!row) {
			row = { category, total: 0, survived: 0, refuted: 0, survivalRate: 0, refutationRate: 0 };
			byCategory.set(category, row);
		}
		row.total += 1;
		if (sample.outcome === "rejected") row.refuted += 1;
		else row.survived += 1;
	}
	for (const row of byCategory.values()) {
		row.survivalRate = row.total > 0 ? row.survived / row.total : 0;
		row.refutationRate = row.total > 0 ? row.refuted / row.total : 0;
	}

	const shameSamples = sorted.filter((s) => s.shame !== undefined);
	const mid = Math.floor(shameSamples.length / 2);
	const older = shameSamples.slice(0, mid).map((s) => s.shame!);
	const recent = shameSamples.slice(mid).map((s) => s.shame!);
	const mean = (xs: number[]) =>
		xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined;
	const meanOlder = mean(older);
	const meanRecent = mean(recent);
	const delta =
		meanOlder !== undefined && meanRecent !== undefined ? meanRecent - meanOlder : undefined;
	const shameTrend: QualityMetrics["shameTrend"] = {
		count: shameSamples.length,
		meanOlder,
		meanRecent,
		delta,
		detail:
			delta === undefined
				? "n/a (need shame samples in both halves of the window; repo-level only, never per-author)"
				: `repo-level mean ${meanOlder!.toFixed(2)} -> ${meanRecent!.toFixed(2)} (delta ${delta >= 0 ? "+" : ""}${delta.toFixed(2)})`,
	};

	const costs = sorted.filter((s) => s.costUsd !== undefined).map((s) => s.costUsd!);
	const costPerPrUsd = mean(costs);
	const latencies = sorted
		.filter((s) => s.latencyMs !== undefined)
		.map((s) => s.latencyMs!)
		.sort((a, b) => a - b);
	const p95LatencyMs = percentile(latencies, 95);

	const escaped = sorted.filter((s) => s.escaped === true).length;
	const escapeRate = sorted.length > 0 ? escaped / sorted.length : undefined;
	const escapeDetail =
		escapeRate === undefined
			? "n/a (no harvested samples)"
			: `${escaped} escaped / ${sorted.length} reviewed PRs`;

	const majors = sorted.reduce((a, s) => a + (s.majors ?? 0), 0);
	const overrides = sorted.reduce((a, s) => a + (s.majorOverrides ?? 0), 0);
	const majorOverrideRate = majors > 0 ? overrides / majors : undefined;
	const majorOverrideDetail =
		majorOverrideRate === undefined
			? "n/a (no majors harvested)"
			: `${overrides} overridden / ${majors} majors`;

	return {
		sampleCount: sorted.length,
		shameTrend,
		blockerByCategory: [...byCategory.values()].sort((a, b) =>
			a.category.localeCompare(b.category),
		),
		costPerPrUsd,
		p95LatencyMs,
		escapeRate,
		escapeDetail,
		majorOverrideRate,
		majorOverrideDetail,
	};
}

const PER_AUTHOR_RE =
	/--by-author|--author|by-author|per-author|leaderboard|author-ranking|author_ranking/i;

/** Text rendering of the metrics; always names what is refused, never shows it. */
export function formatMetrics(metrics: QualityMetrics, json = false): string {
	if (json) return JSON.stringify(metrics, null, 2);
	const pct = (v: number | undefined) => (v === undefined ? "n/a" : `${(v * 100).toFixed(1)}%`);
	const lines = [
		`review metrics (${metrics.sampleCount} harvested sample(s))`,
		`shame trend: ${metrics.shameTrend.detail}`,
		"blocker survival/refutation by category:",
	];
	if (metrics.blockerByCategory.length === 0) {
		lines.push("  n/a (no labelled blocker outcomes harvested)");
	} else {
		for (const row of metrics.blockerByCategory) {
			lines.push(
				`  ${row.category}: n=${row.total} survival ${pct(row.survivalRate)} refutation ${pct(row.refutationRate)}`,
			);
		}
	}
	lines.push(
		`cost per PR: ${metrics.costPerPrUsd === undefined ? "n/a" : `$${metrics.costPerPrUsd.toFixed(4)}`}`,
		`p95 latency: ${metrics.p95LatencyMs === undefined ? "n/a" : `${metrics.p95LatencyMs.toFixed(0)} ms`}`,
		`escape rate: ${pct(metrics.escapeRate)} (${metrics.escapeDetail})`,
		`human override rate on majors: ${pct(metrics.majorOverrideRate)} (${metrics.majorOverrideDetail})`,
		"per-author rankings: REFUSED (never computed, never shown; shame trend is repo-level only)",
		"vanity metrics (findings per PR): REJECTED (never printed)",
	);
	return lines.join("\n");
}

/** The same harvested-truth metrics over the trailing 7-day window ending at `nowMs`. */
export function weeklyMetrics(samples: readonly MetricSample[], nowMs: number): QualityMetrics {
	const windowStart = nowMs - 7 * 24 * 60 * 60 * 1000;
	return computeMetrics(
		samples.filter((sample) => {
			const at = Date.parse(sample.at);
			return Number.isFinite(at) && at >= windowStart && at <= nowMs;
		}),
	);
}

/** Parse harvested metric samples from JSONL text. Blank lines are ignored; malformed lines throw. */
export function parseMetricSamples(text: string): MetricSample[] {
	const samples: MetricSample[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!.trim();
		if (!line) continue;
		try {
			samples.push(JSON.parse(line) as MetricSample);
		} catch {
			throw new Error(`review metrics line ${i + 1} is not valid JSON`);
		}
	}
	return samples;
}

/** Path of the harvested-metrics JSONL beside the artifact store. */
function metricsPath(cwd: string): string {
	return join(cwd, ".ultrathink", "review-metrics.jsonl");
}

/** Read harvested metric samples from the metrics JSONL; [] when absent. Throws on malformed lines. */
function readMetricSamples(cwd: string, path?: string): MetricSample[] {
	const file = path ?? metricsPath(cwd);
	if (!existsSync(file)) return [];
	return parseMetricSamples(readFileSync(file, "utf8"));
}

export interface MetricsCommandDeps {
	cwd: string;
	metricsFile?: string;
}

const METRICS_USAGE =
	"Usage: ultrathink review metrics [--weekly] [--json]  (per-author rankings are refused)";

/**
 * `ultrathink review metrics [--json]`: prints the harvested-truth metrics.
 * Any per-author/leaderboard request is refused (code 2), never computed.
 */
export async function runMetricsCommand(
	argv: readonly string[],
	deps: MetricsCommandDeps,
): Promise<{ code: number; text: string }> {
	const joined = argv.join(" ");
	if (PER_AUTHOR_RE.test(joined)) {
		return {
			code: 2,
			text: "refused: per-author rankings/leaderboards are not computed (shame trend is repo-level only)\nvanity metrics (findings per PR): rejected",
		};
	}
	const json = argv.includes("--json");
	const weekly = argv.includes("--weekly");
	const unknown = argv.filter((a) => a !== "--json" && a !== "--weekly");
	if (unknown.length > 0) return { code: 2, text: METRICS_USAGE };
	try {
		const samples = readMetricSamples(deps.cwd, deps.metricsFile);
		// Keep the artifact store in the loop: an empty metrics ledger beside a
		// populated store still reports zero harvested samples, never invented ones.
		void listArtifacts(reviewsDir(deps.cwd));
		const metrics = weekly ? weeklyMetrics(samples, Date.now()) : computeMetrics(samples);
		return { code: 0, text: formatMetrics(metrics, json) };
	} catch (error) {
		return { code: 1, text: error instanceof Error ? error.message : String(error) };
	}
}
