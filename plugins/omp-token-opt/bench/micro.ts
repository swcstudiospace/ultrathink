/**
 * Micro-benchmarks for the runtime hot paths. Run: `bun bench/micro.ts`.
 * Prints JSON `{ name, medianMs, p95Ms, n }[]`; median of N timed runs after a discarded warm-up.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLedger, type SavingsPoint } from "../src/ledger.ts";
import { clearSkimArchive, readSkimSpan, rememberSkim, skimSource } from "../src/skim.ts";

const RUNS = 15;

function point(at: number): SavingsPoint {
	return { at, source: "compress", baseline: 10, current: 4, saved: 6 };
}

function stats(
	name: string,
	samples: number[],
): { name: string; medianMs: number; p95Ms: number; n: number } {
	const sorted = [...samples].sort((a, b) => a - b);
	const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
	const round = (v: number) => Math.round(v * 1000) / 1000;
	return { name, medianMs: round(at(0.5)), p95Ms: round(at(0.95)), n: sorted.length };
}

async function time(name: string, fn: () => void | Promise<void>, setup?: () => void) {
	setup?.();
	await fn();
	const samples: number[] = [];
	for (let i = 0; i < RUNS; i += 1) {
		setup?.();
		const t0 = performance.now();
		await fn();
		samples.push(performance.now() - t0);
	}
	return stats(name, samples);
}

function syntheticSource(bytes: number): string {
	const lines: string[] = [];
	let size = 0;
	for (let i = 0; size < bytes; i += 1) {
		const line =
			i % 7 === 0
				? `export function f${i}(a: number): number { return a + ${i}; }`
				: `\tconst v${i} = ${i} * 2; // filler line ${i}`;
		lines.push(line);
		size += line.length + 1;
	}
	return lines.join("\n");
}

const results = [];
const dir = mkdtempSync(join(tmpdir(), "token-opt-micro-"));
const asyncLedgers: ReturnType<typeof createLedger>[] = [];
try {
	let n = 0;
	results.push(
		await time("ledger.record x300 (sync writes)", () => {
			const ledger = createLedger({ dir: join(dir, `sync-${n++}`), now: () => 1 });
			ledger.load("s");
			for (let i = 0; i < 300; i += 1) ledger.record(point(i));
		}),
	);
	results.push(
		await time("ledger.record x300 (async writes)", async () => {
			const ledger = createLedger({
				dir: join(dir, `async-${n++}`),
				now: () => 1,
				asyncWrites: true,
			});
			asyncLedgers.push(ledger);
			ledger.load("s");
			for (let i = 0; i < 300; i += 1) ledger.record(point(i));
			await ledger.flush();
		}),
	);
	const source = syntheticSource(1_000_000);
	results.push(await time("skimSource 1MB", () => void skimSource(source, "src/big.ts")));
	clearSkimArchive();
	rememberSkim("src/big.ts", source);
	results.push(
		await time("readSkimSpan(1,200) x200 on 1MB", () => {
			for (let i = 0; i < 200; i += 1) readSkimSpan("src/big.ts", 1, 200);
		}),
	);
	results.push(
		await time("readSkimSpan(near end) x200 on 1MB", () => {
			for (let i = 0; i < 200; i += 1) readSkimSpan("src/big.ts", 20000, 20199);
		}),
	);
	console.log(JSON.stringify(results, null, 2));
} finally {
	await Promise.all(asyncLedgers.map((ledger) => ledger.flush()));
	rmSync(dir, { recursive: true, force: true });
}
