// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
//
// Bun-native textual mutant runner for src/workflow guard conditions
// (Phase 126, Wave 1B — see .planning/phases/126-coverage-mutation-property/126-PLAN.md).
//
// Scope: comparison flips, boundary ±1 on numeric literals in guards,
// boolean negation, early-return deletion. Deliberately textual (regex over
// masked lines), not an AST transform: the workflow guards under test are
// single-line conditions, and this avoids any new dependency.
//
// Per mutant: the original file bytes are copied to a temp backup, the mutant
// is written in place, the mapped test file(s) run under `bun test`, and the
// original is restored in a `finally`. Killed = tests failed; survived =
// tests passed. Survived mutants that match the accept-list are reported as
// accepted-equivalent with the recorded reason.
//
// Advisory only: this script always exits 0 after a run (survivors are
// reported, never failures). It is NOT a merge gate; see
// .github/workflows/mutation.yml.

import { $ } from "bun";

/** The four operator kinds this runner generates. */
export type MutantKind = "comparison-flip" | "boundary" | "negation" | "early-return";

/** Verdict for one mutant after running the mapped tests. */
export type MutantStatus = "killed" | "survived" | "accepted-equivalent";

/** One textual mutant: splice `replacement` over `original` on `line`. */
export interface Mutant {
	readonly id: string;
	readonly file: string;
	readonly kind: MutantKind;
	/** 1-based line number in the original file. */
	readonly line: number;
	/** 0-based column of the replaced span in the original line. */
	readonly col: number;
	readonly original: string;
	readonly replacement: string;
	readonly description: string;
}

/** One accept-list entry: a survived mutant that is equivalent by review. */
export interface AcceptedEntry {
	readonly file: string;
	/** 1-based line number the mutant was generated on. */
	readonly line: number;
	readonly kind?: MutantKind;
	readonly original?: string;
	readonly reason: string;
}

/** One mutant plus its verdict. */
export interface MutantResult extends Mutant {
	readonly status: MutantStatus;
	/** Set for accepted-equivalent (accept-list reason) and timeouts. */
	readonly reason?: string;
	readonly testFiles: readonly string[];
	readonly durationMs: number;
}

/** Advisory report written to `--out` and uploaded as a CI artifact. */
export interface MutationReport {
	readonly generatedAt: string;
	readonly files: readonly string[];
	readonly config: { readonly maxMutantsPerFile: number; readonly timeoutMs: number };
	readonly mutants: readonly MutantResult[];
	readonly skipped: readonly { readonly file: string; readonly reason: string }[];
	readonly summary: {
		readonly total: number;
		readonly killed: number;
		readonly survived: number;
		readonly acceptedEquivalent: number;
	};
}

const COMPARISON_FLIPS: Readonly<Record<string, string>> = {
	"===": "!==",
	"!==": "===",
	"<": ">=",
	">": "<=",
	"<=": ">",
	">=": "<",
};

/** Lines that can carry a guard: branch/loop/return keywords or a check call. */
const GUARD_LINE_RE =
	/\b(if|else|while|for|return|case|throw|assert)\b|===|!==|<=|>=|\.includes\(|\.length\b|&&|\|\||!(?![=!])/;

/** Mask string contents and line comments so operators inside them never mutate. */
export function maskLine(line: string): string {
	const out = line.split("");
	let quote: string | null = null;
	let i = 0;
	while (i < out.length) {
		const ch = out[i];
		if (quote !== null) {
			if (ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === quote) {
				quote = null;
			} else {
				out[i] = " ";
			}
			i += 1;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			quote = ch;
			i += 1;
			continue;
		}
		if (ch === "/" && out[i + 1] === "/") {
			for (let j = i; j < out.length; j += 1) {
				out[j] = " ";
			}
			break;
		}
		i += 1;
	}
	return out.join("");
}

function shortKind(kind: MutantKind): string {
	switch (kind) {
		case "comparison-flip":
			return "cmp";
		case "boundary":
			return "bnd";
		case "negation":
			return "neg";
		case "early-return":
			return "ret";
	}
}

function baseName(path: string): string {
	const slash = path.lastIndexOf("/");
	const base = slash < 0 ? path : path.slice(slash + 1);
	return base.replace(/\.ts$/, "");
}

interface Pending {
	kind: MutantKind;
	line: number;
	col: number;
	original: string;
	replacement: string;
	description: string;
}

function comparisonMutants(masked: string, lineNo: number, into: Pending[]): void {
	const re = /===|!==|<=|>=|<|>/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(masked)) !== null) {
		const op: string | undefined = m[0];
		const flip = op === undefined ? undefined : COMPARISON_FLIPS[op];
		if (op === undefined || flip === undefined) {
			continue;
		}
		into.push({
			kind: "comparison-flip",
			line: lineNo,
			col: m.index,
			original: op,
			replacement: flip,
			description: `flip comparison ${op} to ${flip}`,
		});
	}
}

function boundaryMutants(masked: string, lineNo: number, into: Pending[]): void {
	if (!GUARD_LINE_RE.test(masked)) {
		return;
	}
	const re = /\b\d+(?:\.\d+)?\b/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(masked)) !== null) {
		const raw: string | undefined = m[0];
		if (raw === undefined) {
			continue;
		}
		const num = Number(raw);
		if (!Number.isFinite(num)) {
			continue;
		}
		for (const next of [num + 1, num - 1]) {
			const text = String(next);
			into.push({
				kind: "boundary",
				line: lineNo,
				col: m.index,
				original: raw,
				replacement: text,
				description: `boundary shift ${raw} to ${text}`,
			});
		}
	}
}

function negationMutants(masked: string, original: string, lineNo: number, into: Pending[]): void {
	const cond = /\b(if|while)\s*\(/.exec(masked);
	if (cond !== null) {
		const keyword = cond[1] ?? "if";
		const open = masked.indexOf("(", cond.index);
		const close = masked.lastIndexOf(")");
		if (open >= 0 && close > open) {
			const inner = original.slice(open + 1, close);
			if (/^\s*!/.test(inner)) {
				const bang = original.indexOf("!", open);
				if (bang >= 0 && bang < close) {
					into.push({
						kind: "negation",
						line: lineNo,
						col: bang,
						original: "!",
						replacement: "",
						description: `drop negation in ${keyword} condition`,
					});
				}
			} else {
				into.push({
					kind: "negation",
					line: lineNo,
					col: open,
					original: original.slice(open, close + 1),
					replacement: `(!(${inner}))`,
					description: `negate ${keyword} condition`,
				});
			}
		}
	}
	if (GUARD_LINE_RE.test(masked)) {
		const re = /&&|\|\|/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(masked)) !== null) {
			const op = m[0] as string | undefined;
			if (op === undefined) {
				continue;
			}
			into.push({
				kind: "negation",
				line: lineNo,
				col: m.index,
				original: op,
				replacement: op === "&&" ? "||" : "&&",
				description: `flip boolean operator ${op}`,
			});
		}
	}
}

function earlyReturnMutants(
	maskedLines: readonly string[],
	originalLines: readonly string[],
	index: number,
	lineNo: number,
	into: Pending[],
): void {
	const masked = maskedLines[index];
	if (masked === undefined) {
		return;
	}
	const original = originalLines[index] ?? "";
	// Single-line `if (cond) return ...;` — delete the return, keep the guard.
	const single = /\bif\s*\(.*\)\s*return\b[^;]*;/.exec(masked);
	if (single !== null) {
		const retAt = masked.indexOf("return", single.index);
		if (retAt >= 0) {
			into.push({
				kind: "early-return",
				line: lineNo,
				col: retAt,
				original: (original.slice(retAt, single.index + single[0].length) ?? "").trim(),
				replacement: ";",
				description: "delete single-line early return",
			});
		}
		return;
	}
	// Two-line guard: a bare `return ...;` statement right under an `if (...)`.
	const prev = index > 0 ? (maskedLines[index - 1] ?? "") : "";
	if (/\bif\s*\(/.test(prev) && /^\s*return\b[^;]*;\s*$/.test(masked)) {
		into.push({
			kind: "early-return",
			line: lineNo,
			col: 0,
			original,
			replacement: "",
			description: "delete guarded early return",
		});
	}
}

/**
 * Generate textual mutants for one file's source, in deterministic line order.
 * Capped at `maxMutantsPerFile` (default 25).
 */
export function generateMutants(
	file: string,
	source: string,
	opts?: { readonly maxMutantsPerFile?: number },
): Mutant[] {
	const max = opts?.maxMutantsPerFile ?? 25;
	const originalLines = source.split("\n");
	const maskedLines = originalLines.map(maskLine);
	const pending: Pending[] = [];
	for (let i = 0; i < originalLines.length; i += 1) {
		const masked = maskedLines[i];
		const original = originalLines[i];
		if (masked === undefined || original === undefined) {
			continue;
		}
		comparisonMutants(masked, i + 1, pending);
		boundaryMutants(masked, i + 1, pending);
		negationMutants(masked, original, i + 1, pending);
		earlyReturnMutants(maskedLines, originalLines, i, i + 1, pending);
	}
	const counts = new Map<string, number>();
	return pending.slice(0, Math.max(0, max)).map((p) => {
		const key = `${p.line}-${shortKind(p.kind)}`;
		const n = (counts.get(key) ?? 0) + 1;
		counts.set(key, n);
		return {
			id: `${baseName(file)}-${key}-${n}`,
			file,
			kind: p.kind,
			line: p.line,
			col: p.col,
			original: p.original,
			replacement: p.replacement,
			description: p.description,
		};
	});
}

/** Apply one mutant to the full source text (single-line splice). */
export function applyMutant(source: string, mutant: Mutant): string {
	const lines = source.split("\n");
	const line = lines[mutant.line - 1];
	if (line === undefined) {
		return source;
	}
	lines[mutant.line - 1] =
		line.slice(0, mutant.col) +
		mutant.replacement +
		line.slice(mutant.col + mutant.original.length);
	return lines.join("\n");
}

/** Match a survived mutant against the accept-list (file suffix + line + kind). */
export function matchAccepted(
	mutant: Mutant,
	accepted: readonly AcceptedEntry[],
): AcceptedEntry | undefined {
	const tail = mutant.file.replace(/^\.\//, "");
	return accepted.find((entry) => {
		const entryTail = entry.file.replace(/^\.\//, "");
		if (tail !== entryTail && !tail.endsWith(`/${entryTail}`) && !entryTail.endsWith(`/${tail}`)) {
			return false;
		}
		if (entry.line !== mutant.line) {
			return false;
		}
		if (entry.kind !== undefined && entry.kind !== mutant.kind) {
			return false;
		}
		if (entry.original !== undefined && entry.original !== mutant.original) {
			return false;
		}
		return true;
	});
}

export interface TestRun {
	readonly passed: boolean;
	readonly output: string;
}

/** Default `bun test` invocation for the mapped test files of one mutant. */
export async function runBunTests(
	testFiles: readonly string[],
	timeoutMs: number,
): Promise<TestRun> {
	try {
		const proc = Bun.spawn(["bun", "test", ...testFiles], {
			stderr: "pipe",
			stdout: "pipe",
			timeout: timeoutMs,
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout as ReadableStream).text(),
			new Response(proc.stderr as ReadableStream).text(),
			proc.exited,
		]);
		const output = `${stdout}${stderr}`;
		return { output, passed: exitCode === 0 };
	} catch (error) {
		return { output: `test run failed: ${String(error)}`, passed: false };
	}
}

export interface RunMutationOptions {
	readonly files: readonly string[];
	readonly maxMutantsPerFile?: number;
	readonly timeoutMs?: number;
	readonly accepted?: readonly AcceptedEntry[];
	readonly readSource?: (file: string) => Promise<string>;
	readonly testFilesFor?: (file: string) => Promise<readonly string[]>;
	readonly runTests?: (testFiles: readonly string[], timeoutMs: number) => Promise<TestRun>;
}

/** Map `src/workflow/<name>.ts` to its co-located `<name>.test.ts`, if present. */
export async function defaultTestFilesFor(file: string): Promise<readonly string[]> {
	const candidate = file.replace(/\.ts$/, ".test.ts");
	if (candidate !== file && (await Bun.file(candidate).exists())) {
		return [candidate];
	}
	return [];
}

function fileSuffix(path: string): string {
	const slash = path.lastIndexOf("/");
	return slash < 0 ? path : path.slice(slash + 1);
}

/** Run the mutant loop over `files` and return the advisory report. */
export async function runMutation(opts: RunMutationOptions): Promise<MutationReport> {
	const maxMutantsPerFile = opts.maxMutantsPerFile ?? 25;
	const timeoutMs = opts.timeoutMs ?? 60_000;
	const accepted = opts.accepted ?? [];
	const readSource = opts.readSource ?? ((file: string) => Bun.file(file).text());
	const testFilesFor = opts.testFilesFor ?? defaultTestFilesFor;
	const runTests = opts.runTests ?? runBunTests;

	const mutants: MutantResult[] = [];
	const skipped: { file: string; reason: string }[] = [];
	for (const file of opts.files) {
		const testFiles = await testFilesFor(file);
		if (testFiles.length === 0) {
			skipped.push({ file, reason: "no mapped test file" });
			continue;
		}
		const source = await readSource(file);
		const backupPath = `${Bun.env.TMPDIR ?? "/tmp"}/mutate-backup-${process.pid}-${fileSuffix(file)}.bak`;
		await Bun.write(backupPath, source);
		try {
			for (const mutant of generateMutants(file, source, { maxMutantsPerFile })) {
				const started = Date.now();
				await Bun.write(file, applyMutant(source, mutant));
				let run: TestRun;
				try {
					run = await runTests(testFiles, timeoutMs);
				} finally {
					await Bun.write(file, source);
				}
				let status: MutantStatus = run.passed ? "survived" : "killed";
				let reason: string | undefined;
				if (status === "survived") {
					const entry = matchAccepted(mutant, accepted);
					if (entry !== undefined) {
						status = "accepted-equivalent";
						reason = entry.reason;
					}
				}
				if (status === "killed" && /test run failed:/i.test(run.output)) {
					reason = "test runner error (counts as killed)";
				}
				mutants.push({ ...mutant, status, reason, testFiles, durationMs: Date.now() - started });
			}
		} finally {
			await Bun.write(file, source);
			await Bun.file(backupPath)
				.exists()
				.then(async (present) => {
					if (present) {
						await $`rm -f ${backupPath}`.nothrow().quiet();
					}
				});
		}
	}
	const killed = mutants.filter((m) => m.status === "killed").length;
	const survived = mutants.filter((m) => m.status === "survived").length;
	const acceptedEquivalent = mutants.filter((m) => m.status === "accepted-equivalent").length;
	return {
		generatedAt: new Date().toISOString(),
		files: [...opts.files],
		config: { maxMutantsPerFile, timeoutMs },
		mutants,
		skipped,
		summary: { total: mutants.length, killed, survived, acceptedEquivalent },
	};
}

function parseArgs(argv: readonly string[]): {
	files: string[];
	maxMutantsPerFile: number;
	timeoutMs: number;
	acceptedPath: string | null;
	outPath: string;
} {
	const files: string[] = [];
	let maxMutantsPerFile = 25;
	let timeoutMs = 60_000;
	let acceptedPath: string | null = "scripts/mutate-accepted.json";
	let outPath = "mutation-report.json";
	let i = 0;
	while (i < argv.length) {
		const arg = argv[i];
		if (arg === "--files") {
			i += 1;
			while (i < argv.length && !(argv[i]?.startsWith("--") ?? false)) {
				const f = argv[i];
				if (f !== undefined) {
					files.push(f);
				}
				i += 1;
			}
			continue;
		}
		if (arg === "--max-mutants" && i + 1 < argv.length) {
			maxMutantsPerFile = Number(argv[i + 1]);
			i += 2;
			continue;
		}
		if (arg === "--timeout-ms" && i + 1 < argv.length) {
			timeoutMs = Number(argv[i + 1]);
			i += 2;
			continue;
		}
		if (arg === "--accepted" && i + 1 < argv.length) {
			acceptedPath = argv[i + 1] ?? null;
			i += 2;
			continue;
		}
		if (arg === "--no-accepted") {
			acceptedPath = null;
			i += 1;
			continue;
		}
		if (arg === "--out" && i + 1 < argv.length) {
			outPath = argv[i + 1] ?? outPath;
			i += 2;
			continue;
		}
		if (arg === "--help" || arg === "-h") {
			console.log(
				"Usage: bun scripts/mutate-workflow.ts [--files <paths...>] [--max-mutants N] [--timeout-ms MS] [--accepted PATH | --no-accepted] [--out PATH]",
			);
			process.exit(0);
		}
		i += 1;
	}
	return { files, maxMutantsPerFile, timeoutMs, acceptedPath, outPath };
}

async function defaultFiles(): Promise<string[]> {
	const glob = new Bun.Glob("src/workflow/*.ts");
	const found: string[] = [];
	for await (const path of glob.scan(".")) {
		if (!path.endsWith(".test.ts") && !path.endsWith(".race-worker.ts")) {
			found.push(path);
		}
	}
	return found.sort();
}

async function loadAccepted(acceptedPath: string | null): Promise<AcceptedEntry[]> {
	if (acceptedPath === null) {
		return [];
	}
	const f = Bun.file(acceptedPath);
	if (!(await f.exists())) {
		return [];
	}
	const parsed: unknown = await f.json();
	if (!Array.isArray(parsed)) {
		throw new Error(`accept-list at ${acceptedPath} must be a JSON array`);
	}
	return parsed as AcceptedEntry[];
}

if (import.meta.main) {
	const args = parseArgs(process.argv.slice(2));
	const files = args.files.length > 0 ? args.files : await defaultFiles();
	if (!Number.isFinite(args.maxMutantsPerFile) || !Number.isFinite(args.timeoutMs)) {
		console.error("--max-mutants and --timeout-ms must be numbers");
		process.exit(2);
	}
	const report = await runMutation({
		files,
		maxMutantsPerFile: args.maxMutantsPerFile,
		timeoutMs: args.timeoutMs,
		accepted: await loadAccepted(args.acceptedPath),
	});
	await Bun.write(args.outPath, `${JSON.stringify(report, null, 2)}\n`);
	const { total, killed, survived, acceptedEquivalent } = report.summary;
	console.log(
		`mutation: ${killed}/${total} killed, ${survived} survived, ${acceptedEquivalent} accepted-equivalent (${report.skipped.length} files skipped) -> ${args.outPath}`,
	);
	for (const m of report.mutants) {
		if (m.status !== "killed") {
			console.log(`  ${m.status}: ${m.id} (${m.description})`);
		}
	}
	// Advisory: survivors are reported, never failures.
	process.exit(0);
}
