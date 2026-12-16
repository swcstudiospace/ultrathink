/**
 * A/B gate for the output-shaping flags. Usage: bun bench/shape-ab.ts [--out <path>]
 * Replays every tool-result fixture through the shaping pipeline with all flags off and with each flag alone.
 * Tokens are deterministic (estimateTokens). Latency is the median/p95 of 200 runs after warm-up and varies by machine.
 * A flag passes when it cuts >=10% of the tokens on a fixture it targets and p50 stays within +5% (or under 0.05 ms absolute).
 */
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CAP } from "../src/compress.ts";
import { estimateTokens } from "../src/estimate.ts";
import { shapeAndShrink } from "../src/shape.ts";
import { clearSkimArchive, skimSource } from "../src/skim.ts";

const DIR = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "tool-results");
const OFF = {
	normalizeOutput: false,
	blobElision: false,
	toolProfiles: false,
};
type Config = typeof OFF;
const CONFIGS: Record<string, Config> = {
	off: OFF,
	normalizeOutput: { ...OFF, normalizeOutput: true },
	blobElision: { ...OFF, blobElision: true },
};

interface Fixture {
	name: string;
	toolName: string;
	path: string | null;
	text: string;
}

function load(): Fixture[] {
	return readdirSync(DIR)
		.filter((f) => f.endsWith(".json"))
		.sort()
		.map((file) => {
			const raw = JSON.parse(readFileSync(join(DIR, file), "utf8")) as {
				toolName: string;
				input?: { path?: unknown };
				content: { text?: string }[];
			};
			const text = raw.content.map((b) => b.text ?? "").join("\n");
			const path = typeof raw.input?.path === "string" ? raw.input.path : null;
			return { name: file.replace(/\.json$/, ""), toolName: raw.toolName, path, text };
		});
}

/** Mirrors the tool_result path in core.ts: reads skim first, everything else goes through shapeAndShrink. */
function run(fx: Fixture, cfg: Config): number {
	// Isolate every run: no skim-archive (or other module-global) state may
	// leak between fixtures, configs, or latency repetitions.
	clearSkimArchive();
	if (fx.toolName === "read" && fx.path !== null) {
		const skimmed = skimSource(fx.text, fx.path);
		const current = estimateTokens(skimmed);
		const baseline = estimateTokens(fx.text);
		if (baseline > current) return current;
	}
	const r = shapeAndShrink(
		fx.text,
		cfg,
		DEFAULT_CAP,
		`result:bench:${fx.name}:${randomBytes(16).toString("hex")}`,
	);
	return Math.min(r.current, r.baseline);
}

function latency(fx: Fixture, cfg: Config): { p50: number; p95: number } {
	for (let i = 0; i < 30; i += 1) run(fx, cfg);
	const samples: number[] = [];
	for (let i = 0; i < 200; i += 1) {
		const t0 = performance.now();
		run(fx, cfg);
		samples.push(performance.now() - t0);
	}
	samples.sort((a, b) => a - b);
	return { p50: samples[100] ?? 0, p95: samples[190] ?? 0 };
}

const rows = [];
for (const fx of load()) {
	clearSkimArchive();
	const base = { tokens: run(fx, OFF), ...latency(fx, OFF) };
	for (const [name, cfg] of Object.entries(CONFIGS)) {
		if (name === "off") continue;
		const tokens = run(fx, cfg);
		if (tokens === base.tokens) continue;
		const lat = latency(fx, cfg);
		const cut = (base.tokens - tokens) / base.tokens;
		const slow = lat.p50 > base.p50 * 1.05 && lat.p50 - base.p50 > 0.05;
		rows.push({
			flag: name,
			fixture: fx.name,
			offTokens: base.tokens,
			onTokens: tokens,
			cutPct: Math.round(cut * 1000) / 10,
			offP50Ms: Math.round(base.p50 * 1000) / 1000,
			onP50Ms: Math.round(lat.p50 * 1000) / 1000,
			pass: cut >= 0.1 && !slow,
		});
	}
}
// F-32: shape-ab-results.json's "rejected" list is this array verbatim;
// keep the committed results file byte-identical to the script output.
const REJECTED = [
	"toolProfiles (tail-weighted cap): 0 token change.",
	"skimExtended (md/yaml/json skim): 82-92% cuts, but review rounds kept finding lossy-skim edge cases (fences, YAML block scalars, JSON pins); removed pending a design with a real parser.",
];
const out = JSON.stringify(
	{ method: "estimateTokens; median of 200 after 30 warm-up", rows, rejected: REJECTED },
	null,
	2,
);
const at = process.argv.indexOf("--out");
if (at !== -1 && process.argv[at + 1]) writeFileSync(process.argv[at + 1] as string, `${out}\n`);
else console.log(out);
