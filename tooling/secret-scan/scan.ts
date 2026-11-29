// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Credential scan. Scans the given files and directories for credential-shaped strings.
 * Directories are walked recursively; `.git/` and `node_modules/` inside them are skipped.
 * Matched values are never printed; only the pattern name, file and line appear.
 *
 * Run: bun tooling/secret-scan/scan.ts <path> [path...]
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import { SECRET_PATTERNS, type SecretPattern } from "./patterns.ts";

export interface SecretFinding {
	readonly file: string;
	readonly line: number;
	readonly pattern: string;
}

export interface ScanFailure {
	readonly file: string;
	readonly message: string;
}

export interface ScanReport {
	readonly filesScanned: number;
	readonly findings: readonly SecretFinding[];
	readonly failures: readonly ScanFailure[];
}

const MAX_SCAN_BYTES = 1024 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;
const SKIPPED_DIRS: readonly string[] = [".git", "node_modules"];
/**
 * Fixture allowlist for the private-key gate: tracked test fixtures that plant
 * dummy key headers to exercise the redactor (never real key material), as
 * repo-relative paths. A file outside this list carrying a private-key header
 * or a .key/.pem path fails the scan. Add generated dummy-key fixtures here.
 */
const PRIVATE_KEY_FIXTURE_ALLOWLIST: readonly string[] = [
	"src/claude/hook.test.ts",
	"src/host/omp-insights.test.ts",
	"src/pstack/outcome.test.ts",
	"src/redact.test.ts",
	"src/teach/redact.test.ts",
];

function isPrivateKeyFixture(file: string): boolean {
	return PRIVATE_KEY_FIXTURE_ALLOWLIST.some(
		(entry) => file === entry || file.endsWith(`/${entry}`),
	);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function scanText(
	file: string,
	text: string,
	patterns: readonly SecretPattern[] = SECRET_PATTERNS,
): SecretFinding[] {
	const findings: SecretFinding[] = [];
	const lines = text.split(/\r?\n/);
	lines.forEach((line, index) => {
		for (const { name, pattern, valueGroup, isPlaceholder, appliesTo } of patterns) {
			if (appliesTo !== undefined && !appliesTo(file)) continue;
			const match = pattern.exec(line);
			if (match === null) continue;
			const value = match[valueGroup];
			if (value === undefined) {
				throw new Error(`pattern ${name} has no capture group ${valueGroup}`);
			}
			if (isPlaceholder?.(value)) continue;
			findings.push({
				file,
				line: index + 1,
				pattern: name,
			});
		}
	});
	return findings;
}

export async function collectFiles(target: string): Promise<string[]> {
	const info = await stat(target);
	if (!info.isDirectory()) return [target];

	const files: string[] = [];
	for await (const rel of new Bun.Glob("**/*").scan({ cwd: target, onlyFiles: true, dot: true })) {
		const segments = rel.split(path.sep);
		if (segments.some((segment) => SKIPPED_DIRS.includes(segment))) continue;
		files.push(path.join(target, rel));
	}
	return files.sort();
}

export async function scanPaths(targets: readonly string[]): Promise<ScanReport> {
	const findings: SecretFinding[] = [];
	const failures: ScanFailure[] = [];
	let filesScanned = 0;

	for (const target of targets) {
		let files: string[];
		try {
			files = await collectFiles(target);
		} catch (error) {
			failures.push({ file: target, message: `cannot read path: ${errorMessage(error)}` });
			continue;
		}
		for (const file of files) {
			// Private-key path gate: .key/.pem files fail unless explicitly allowlisted
			// as dummy-key fixtures. Runs before the content scan so binary or
			// oversize key files still fail on path.
			if (/\.(?:key|pem)$/i.test(file) && !isPrivateKeyFixture(file)) {
				findings.push({ file, line: 1, pattern: "private-key-path" });
			}
			let text: string;
			try {
				const { size } = await stat(file);
				if (size > MAX_SCAN_BYTES) {
					failures.push({ file, message: `skipped: larger than ${MAX_SCAN_BYTES} bytes` });
					continue;
				}
				const probe = Bun.file(file).slice(0, BINARY_PROBE_BYTES);
				if (new Uint8Array(await probe.arrayBuffer()).includes(0)) continue;
				text = await Bun.file(file).text();
			} catch (error) {
				failures.push({ file, message: `unreadable: ${errorMessage(error)}` });
				continue;
			}
			filesScanned++;
			// Fixture files plant dummy headers to exercise the redactor; their
			// private-key-header findings are exempt, other patterns still apply.
			const fileFindings = scanText(file, text);
			findings.push(
				...(isPrivateKeyFixture(file)
					? fileFindings.filter((finding) => finding.pattern !== "private-key-header")
					: fileFindings),
			);
		}
	}

	return { filesScanned, findings, failures };
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
	if (argv.length === 0) {
		console.error("usage: bun tooling/secret-scan/scan.ts <path> [path...]");
		return 1;
	}

	const report = await scanPaths(argv);
	for (const failure of report.failures) {
		console.error(`${failure.file}: ${failure.message}`);
	}
	for (const finding of report.findings) {
		console.error(`${finding.file}:${finding.line}: ${finding.pattern} matched`);
	}
	if (report.findings.length > 0 || report.failures.length > 0) {
		console.error(
			`secret scan: ${report.findings.length} finding(s), ${report.failures.length} failure(s) in ${report.filesScanned} file(s)`,
		);
		return 1;
	}
	console.log(`secret scan: ${report.filesScanned} file(s) clean`);
	return 0;
}

if (import.meta.main) {
	process.exit(await main());
}
