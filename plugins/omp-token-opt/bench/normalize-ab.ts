/**
 * A/B gate for normalizeOutput. Usage: bun bench/normalize-ab.ts [--out <path>]
 * Replays each tool-result fixture through the same normalize -> cap pipeline core.ts uses, flag off and on.
 * Tokens are deterministic (estimateTokens); latency is the median of 200 runs after warm-up and varies by machine.
 * Gate: >=10% fewer tokens on the fixture and p50 within +5% (or under 0.05 ms absolute).
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CAP, headTailWithin } from "../src/compress.ts";
import { estimateTokens } from "../src/estimate.ts";
import { normalizeOutput } from "../src/normalize.ts";

const DIR = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "tool-results");

function pipeline(text: string, on: boolean): number {
	// F-4: the arms must differ. Flag-off: the raw text as the host would emit it without normalizeOutput, capped cap-inclusively by headTailWithin (escapes retained and counted). Flag-on: normalizeOutput(text) then the same cap. (Core's flag-off sanitize of dirty text normalizes too, which is exactly why that path cannot serve as the off arm: it makes offTokens === onTokens by construction and the gate unmeasurable.)
	const input = on ? normalizeOutput(text) : text;
	// F-8: cap both arms cap-inclusively with headTailWithin — shrinkToolText returns its input unchanged oversize when saved<=0 (and with capInclusive=false emits cap+marker), so either fallback made off/on tokens incomparable whenever normalized text crossed the cap differently.
	return estimateTokens(headTailWithin(input, DEFAULT_CAP));
}

function median(text: string, on: boolean): number {
	// F-7: time the full flag-off pipeline each arm replaces (raw + headTailWithin) vs flag-on (normalizeOutput + headTailWithin); timing normalize against an identity off-step made the +5% bound effectively against zero, failing any fixture over 0.05 ms.
	const step = (): string => headTailWithin(on ? normalizeOutput(text) : text, DEFAULT_CAP);
	for (let i = 0; i < 30; i += 1) step();
	const samples: number[] = [];
	for (let i = 0; i < 200; i += 1) {
		const t0 = performance.now();
		step();
		samples.push(performance.now() - t0);
	}
	samples.sort((a, b) => a - b);
	return ((samples[99] ?? 0) + (samples[100] ?? 0)) / 2;
}

const rows = [];
// F-8: pin the gate to the established tool-results fixture set. The generated test-run-ansi copy (whose golden lives under fixtures/flags-off for the parity bench) must not silently enter this gate by directory scan; regenerate results to stdout/--out outside the repo instead of committing them.
const GATE_FIXTURES = new Set(["bash-long-log.json", "bash-long-log-b.json", "empty-grep.json", "read-src-index.json", "repeat-first.json", "repeat-second.json"]);
const gateFiles = readdirSync(DIR)
	.filter((f) => f.endsWith(".json") && GATE_FIXTURES.has(f))
	.sort();
const missingGateFixtures = [...GATE_FIXTURES].filter((f) => !gateFiles.includes(f)).sort();
if (missingGateFixtures.length > 0)
	throw new Error(`normalize-ab: missing gate fixtures: ${missingGateFixtures.join(", ")}`);
for (const file of gateFiles) {
	const raw = JSON.parse(readFileSync(join(DIR, file), "utf8")) as { content: { text?: string }[] };
	const text = raw.content.map((b) => b.text ?? "").join("\n");
	const off = pipeline(text, false);
	const on = pipeline(text, true);
	// Every fixture is reported, including on === off: a no-op or latency-only regression must stay visible (and fails the gate below).
	const offMs = median(text, false);
	const onMs = median(text, true);
	const cut = off > 0 ? (off - on) / off : 0;
	rows.push({
		fixture: file.replace(/\.json$/, ""),
		offTokens: off,
		onTokens: on,
		cutPct: Math.round(cut * 1000) / 10,
		offP50Ms: Math.round(offMs * 1000) / 1000,
		onP50Ms: Math.round(onMs * 1000) / 1000,
		pass: cut >= 0.1 && !(onMs > offMs * 1.05 && onMs - offMs > 0.05),
	});
}
const out = JSON.stringify(
	{
		method: "estimateTokens, DEFAULT_CAP in both arms (off: raw text capped cap-inclusively by headTailWithin, escapes retained; on: normalizeOutput then same cap); p50 times the full pipeline in each arm (off: raw+headTailWithin, on: normalizeOutput+headTailWithin), median of 200 after 30 warm-up; gate cut>=10% and onP50 not above offP50 by both >5% and >0.05ms",
		rows,
	},
	null,
	2,
);
const at = process.argv.indexOf("--out");
if (at !== -1 && process.argv[at + 1]) writeFileSync(process.argv[at + 1] as string, `${out}\n`);
else console.log(out);
