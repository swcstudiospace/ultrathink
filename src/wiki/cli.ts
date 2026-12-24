// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * `bun src/wiki/cli.ts --out <dir>`: writes or refreshes the codebase wiki for
 * a checkout with the Muse CLI. Exit 0: done. Exit 1: some pages failed, and
 * the index and the other pages are written. Exit 2: bad usage. Exit 3: the
 * build stopped part way, so `--out` must not be published.
 */
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createMuseCompleter, type MuseCompleter } from "../muse/complete.ts";
import { redactSecrets } from "../redact.ts";
import { buildWiki } from "./build.ts";

const USAGE =
	"usage: openwiki --out <dir> [--repo <dir>] [--max-pages <n>] [--model <id>] [--dry-run]";
const PAGE_TIMEOUT_MS = 10 * 60_000;

interface WikiCliArgs {
	repo: string;
	out: string;
	maxPages?: number;
	model?: string;
	dryRun: boolean;
}

export function parseWikiArgs(argv: readonly string[]): WikiCliArgs | { error: string } {
	const args: WikiCliArgs = { repo: ".", out: "", dryRun: false };
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		if (flag === "--dry-run") {
			args.dryRun = true;
			continue;
		}
		const value = argv[++i];
		if (value === undefined || value.startsWith("--")) return { error: `${flag} needs a value` };
		if (flag === "--repo") args.repo = value;
		else if (flag === "--out") args.out = value;
		else if (flag === "--model") args.model = value;
		else if (flag === "--max-pages") {
			if (!/^[1-9]\d*$/.test(value)) return { error: "--max-pages needs a positive integer" };
			args.maxPages = Number(value);
		} else return { error: `unknown option ${flag}` };
	}
	return args.out === "" ? { error: "--out is required" } : args;
}

export async function runWikiCli(
	argv: readonly string[],
	print: (line: string) => void,
	completer?: MuseCompleter,
): Promise<number> {
	const args = parseWikiArgs(argv);
	if ("error" in args) {
		print(`openwiki: ${args.error}\n${USAGE}`);
		return 2;
	}
	let report: Awaited<ReturnType<typeof buildWiki>>;
	// Inside the try: anything that stops the build must exit 3, which publishes nothing.
	try {
		// A dry run calls no model, so it needs none.
		const complete: MuseCompleter = args.dryRun
			? async () => {
					throw new Error("a dry run calls no model");
				}
			: (completer ??
				createMuseCompleter({
					preset: "empty",
					// Away from the checkout: the page is written from the prompt alone, and
					// no workspace file or absolute path can leak into it.
					cwd: tmpdir(),
					timeoutMs: PAGE_TIMEOUT_MS,
					...(args.model !== undefined ? { model: args.model } : {}),
				}));
		report = await buildWiki({
			repoRoot: resolve(args.repo),
			outDir: resolve(args.out),
			complete,
			dryRun: args.dryRun,
			...(args.maxPages !== undefined ? { maxPages: args.maxPages } : {}),
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		print(`openwiki: build stopped: ${redactSecrets(message).slice(0, 500)}`);
		return 3;
	}
	const verb = args.dryRun ? "would write" : "wrote";
	print(
		`openwiki: ${verb} ${report.written.length}, refreshed ${report.refreshed.length}, unchanged ${report.unchanged.length}, removed ${report.removed.length}, deferred ${report.deferred.length}, failed ${report.failed.length}`,
	);
	for (const key of report.written) print(`  ${verb} ${key}`);
	for (const { module, error } of report.failed) print(`  failed ${module}: ${error}`);
	return report.failed.length > 0 ? 1 : 0;
}

if (import.meta.main) {
	process.exitCode = await runWikiCli(process.argv.slice(2), (line) => console.log(line));
}
