/**
 * A/B gate for normalizeOutput. Usage: bun bench/normalize-ab.ts [--out <path>]
 * Replays each tool-result fixture through the same normalize -> cap pipeline core.ts uses, flag off and on.
 * Tokens are deterministic (estimateTokens); latency is the median of 200 runs after warm-up and varies by machine.
 * Gate: >=10% fewer tokens on the fixture and p50 within +5% (or under 0.05 ms absolute).
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CAP, shrinkToolText } from "../src/compress.ts";
import { estimateTokens } from "../src/estimate.ts";
import { normalizeCheckedOutput, normalizeOutput } from "../src/normalize.ts";

const DIR = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "tool-results");

function pipeline(text: string, on: boolean): number {
	// F-4: replay core's actual paths. Flag-on: normalize then cap. Flag-off: clean text caps raw, but control-bearing text routes through sanitizeFlagOff (full normalizeCheckedOutput via rewrite()), so mirror that instead of shrinking raw text with escapes retained.
	const checked = on ? null : normalizeCheckedOutput(text);
	const input = on ? normalizeOutput(text) : checked?.sanitized ? checked.text : text;
	const shrunk = shrinkToolText(input, DEFAULT_CAP, true);
	return estimateTokens(shrunk.saved > 0 ? shrunk.text : input);
}

function median(text: string, on: boolean): number {
	for (let i = 0; i < 30; i += 1) pipeline(text, on);
	const samples: number[] = [];
	for (let i = 0; i < 200; i += 1) {
		const t0 = performance.now();
		pipeline(text, on);
		samples.push(performance.now() - t0);
	}
	samples.sort((a, b) => a - b);
	return ((samples[99] ?? 0) + (samples[100] ?? 0)) / 2;
}

const rows = [];
for (const file of readdirSync(DIR)
	.filter((f) => f.endsWith(".json"))
	.sort()) {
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
		method: "estimateTokens, DEFAULT_CAP in both arms (off mirrors core flag-off: control-bearing text via normalizeCheckedOutput/sanitizeFlagOff, clean text raw); median of 200 after 30 warm-up",
		rows,
	},
	null,
	2,
);
const at = process.argv.indexOf("--out");
if (at !== -1 && process.argv[at + 1]) writeFileSync(process.argv[at + 1] as string, `${out}\n`);
else console.log(out);
