/**
 * A/B gate for blobElision. Usage: bun bench/blob-ab.ts [--out <path>]
 * Replays each tool-result fixture through the elide -> cap pipeline core.ts uses, flag off and on, and checks recovery:
 * every marker's read_span range must fit one read_span call (200 lines, DEFAULT_CAP chars), and substituting each
 * marker with the text its range recovers from the archived input must rebuild that input byte for byte.
 * Tokens are deterministic (estimateTokens); latency is the median of 200 interleaved off/on runs after warm-up and
 * varies by machine.
 * Gate: >=10% fewer tokens on a fixture that carries a blob, p50 within +5% (or under 0.05 ms absolute), recovery exact.
 * Fixtures without a blob must be byte-identical with the flag on.
 * This gate reads only fixtures/tool-results. Each of those fixtures also has a golden in fixtures/flags-off (the
 * recorded flags-off hook output and savings events), which src/flags-off-parity.test.ts pins one to one.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CAP, shrinkToolText } from "../src/compress.ts";
import { elideBlobs } from "../src/elide.ts";
import { estimateTokens } from "../src/estimate.ts";

const DIR = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "tool-results");
const MARKER =
	/\[token-opt: blob of (\d+) chars elided; read_span path=blob:bench start=(\d+) end=(\d+)\]/g;

function pipeline(text: string, on: boolean): { out: string; elided: string; count: number } {
	const elision = on ? elideBlobs(text, () => "blob:bench") : { text, count: 0 };
	const shrunk = shrinkToolText(elision.text, DEFAULT_CAP);
	return {
		out: shrunk.saved > 0 ? shrunk.text : elision.text,
		elided: elision.text,
		count: elision.count,
	};
}

/**
 * Rebuilds `text` from the elided output and the archive (`text` itself): a marker spanning several lines stands for
 * those whole lines; a one-line marker stands for `chars` characters of its line, starting where the text rebuilt on
 * that line so far ends. True only when every span fits one read_span call and the rebuild equals `text`.
 */
function recoversExactly(text: string, elided: string): boolean {
	const lines = text.split("\n");
	let rebuilt = "";
	let last = 0;
	for (const m of elided.matchAll(MARKER)) {
		const chars = Number(m[1]);
		const start = Number(m[2]);
		const end = Number(m[3]);
		const span = lines.slice(start - 1, end).join("\n");
		if (end - start > 199 || span.length > DEFAULT_CAP) return false;
		rebuilt += elided.slice(last, m.index);
		last = (m.index ?? 0) + m[0].length;
		if (end > start) {
			if (span.length - (end - start) !== chars) return false;
			rebuilt += span;
		} else {
			const offset = rebuilt.length - (rebuilt.lastIndexOf("\n") + 1);
			const run = span.slice(offset, offset + chars);
			if (run.length !== chars) return false;
			rebuilt += run;
		}
	}
	return `${rebuilt}${elided.slice(last)}` === text;
}

/** Medians of off and on, sampled alternately so machine drift and GC land on both arms alike. */
function medians(text: string): { offMs: number; onMs: number } {
	for (let i = 0; i < 30; i += 1) {
		pipeline(text, false);
		pipeline(text, true);
	}
	const off: number[] = [];
	const on: number[] = [];
	for (let i = 0; i < 200; i += 1) {
		for (const arm of i % 2 === 0 ? [false, true] : [true, false]) {
			const t0 = performance.now();
			pipeline(text, arm);
			(arm ? on : off).push(performance.now() - t0);
		}
	}
	const mid = (s: number[]): number => {
		s.sort((a, b) => a - b);
		return ((s[99] ?? 0) + (s[100] ?? 0)) / 2;
	};
	return { offMs: mid(off), onMs: mid(on) };
}

const rows = [];
for (const file of readdirSync(DIR)
	.filter((f) => f.endsWith(".json"))
	.sort()) {
	const raw = JSON.parse(readFileSync(join(DIR, file), "utf8")) as { content: { text?: string }[] };
	const text = raw.content.map((b) => b.text ?? "").join("\n");
	const off = pipeline(text, false);
	const on = pipeline(text, true);
	const offTokens = estimateTokens(off.out);
	const onTokens = estimateTokens(on.out);
	const hasBlob = on.count > 0;
	const recovered = recoversExactly(text, on.elided);
	const { offMs, onMs } = medians(text);
	const cut = offTokens > 0 ? (offTokens - onTokens) / offTokens : 0;
	const latencyOk = !(onMs > offMs * 1.05 && onMs - offMs > 0.05);
	rows.push({
		fixture: file.replace(/\.json$/, ""),
		hasBlob,
		offTokens,
		onTokens,
		cutPct: Math.round(cut * 1000) / 10,
		offP50Ms: Math.round(offMs * 1000) / 1000,
		onP50Ms: Math.round(onMs * 1000) / 1000,
		recoveryExact: recovered,
		pass: hasBlob ? cut >= 0.1 && latencyOk && recovered : on.out === off.out && latencyOk,
	});
}
const out = JSON.stringify(
	{
		method:
			"estimateTokens, DEFAULT_CAP applied in both arms; median of 200 interleaved off/on runs after 30 warm-up; recovery rebuilds the input from markers and archived spans",
		rows,
	},
	null,
	2,
);
const at = process.argv.indexOf("--out");
if (at !== -1 && process.argv[at + 1]) writeFileSync(process.argv[at + 1] as string, `${out}\n`);
else console.log(out);
