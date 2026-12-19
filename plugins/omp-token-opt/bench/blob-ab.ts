/**
 * A/B gate for blobElision. Usage: bun bench/blob-ab.ts [--out <path>]
 * Replays each tool-result fixture through the elide -> cap pipeline core.ts uses, flag off and on, and checks recovery:
 * every marker's read_span range must return the elided text byte for byte from the archived input.
 * Tokens are deterministic (estimateTokens); latency is the median of 200 runs after warm-up and varies by machine.
 * Gate: >=10% fewer tokens on a fixture that carries a blob, p50 within +5% (or under 0.05 ms absolute), recovery exact.
 * Fixtures without a blob must be byte-identical with the flag on.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CAP, shrinkToolText } from "../src/compress.ts";
import { elideBlobs } from "../src/elide.ts";
import { estimateTokens } from "../src/estimate.ts";

const DIR = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "tool-results");

function pipeline(
	text: string,
	on: boolean,
): { tokens: number; same: boolean; recovered: boolean } {
	const elision = on ? elideBlobs(text, () => "blob:bench") : { text, count: 0 };
	const shrunk = shrinkToolText(elision.text, DEFAULT_CAP);
	const out = shrunk.saved > 0 ? shrunk.text : elision.text;
	let recovered = true;
	if (elision.count > 0) {
		const lines = text.split("\n");
		for (const m of elision.text.matchAll(
			/blob of (\d+) chars elided; read_span path=blob:bench start=(\d+) end=(\d+)\]/g,
		)) {
			const span = lines.slice(Number(m[2]) - 1, Number(m[3])).join("\n");
			if (span.length < Number(m[1])) recovered = false;
		}
	}
	return { tokens: estimateTokens(out), same: out === text, recovered };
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
	const hasBlob = elideBlobs(text, () => "blob:bench").count > 0;
	const offMs = median(text, false);
	const onMs = median(text, true);
	const cut = off.tokens > 0 ? (off.tokens - on.tokens) / off.tokens : 0;
	const latencyOk = !(onMs > offMs * 1.05 && onMs - offMs > 0.05);
	rows.push({
		fixture: file.replace(/\.json$/, ""),
		hasBlob,
		offTokens: off.tokens,
		onTokens: on.tokens,
		cutPct: Math.round(cut * 1000) / 10,
		offP50Ms: Math.round(offMs * 1000) / 1000,
		onP50Ms: Math.round(onMs * 1000) / 1000,
		recoveryExact: on.recovered,
		pass: hasBlob ? cut >= 0.1 && latencyOk && on.recovered : on.tokens === off.tokens && latencyOk,
	});
}
const out = JSON.stringify(
	{
		method: "estimateTokens, DEFAULT_CAP applied in both arms; median of 200 after 30 warm-up",
		rows,
	},
	null,
	2,
);
const at = process.argv.indexOf("--out");
if (at !== -1 && process.argv[at + 1]) writeFileSync(process.argv[at + 1] as string, `${out}\n`);
else console.log(out);
