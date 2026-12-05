// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * `bin/ultrathink review show <sha> | list [--json] | metrics [--weekly] [--json]`:
 * read-only access to the review artifact store (src/review/artifact-store.ts)
 * and harvested quality metrics (src/review/routing.ts). `show` prints one
 * artifact as pretty JSON; `list` shows recent reviews with score, confidence
 * and verdict, newest first; `metrics` prints repo-level harvested-truth
 * metrics (the trailing 7-day window with `--weekly`) and refuses per-author
 * rankings. Reads only; never writes.
 */
import { listArtifacts, readArtifact, reviewsDir } from "./artifact-store.ts";
import { runMetricsCommand } from "./routing.ts";

export interface ReviewCommandDeps {
	cwd: string;
}

const USAGE =
	"Usage: ultrathink review show <sha> | ultrathink review list [--json] | ultrathink review metrics [--weekly] [--json]";
const SHA_RE = /^[0-9a-f]{7,64}$/i;

function show(argv: readonly string[], cwd: string): { code: number; text: string } {
	const sha = argv[0];
	if (sha === undefined || argv.length !== 1 || !SHA_RE.test(sha)) return { code: 2, text: USAGE };
	try {
		const artifact = readArtifact(reviewsDir(cwd), sha);
		return { code: 0, text: JSON.stringify(artifact, null, 2) };
	} catch (error) {
		return { code: 1, text: error instanceof Error ? error.message : String(error) };
	}
}

function list(argv: readonly string[], cwd: string): { code: number; text: string } {
	const json = argv.includes("--json");
	const unknown = argv.filter((a) => a !== "--json");
	if (unknown.length > 0) return { code: 2, text: USAGE };
	const rows = listArtifacts(reviewsDir(cwd));
	if (json) return { code: 0, text: JSON.stringify(rows, null, 2) };
	if (rows.length === 0) return { code: 0, text: "no review artifacts" };
	const lines = rows.map(
		(r) =>
			`${r.headSha.slice(0, 8)}  score ${r.score}  confidence ${r.confidence}  ${r.verdict}  ${r.at}`,
	);
	return { code: 0, text: lines.join("\n") };
}

/** `bin/ultrathink review <argv…>`. Never rejects. code 0 ok, 1 failure, 2 usage. text has no trailing newline. */
export async function runReviewCommand(
	argv: readonly string[],
	deps: ReviewCommandDeps,
): Promise<{ code: number; text: string }> {
	const [verb, ...rest] = argv;
	if (verb === "show") return show(rest, deps.cwd);
	if (verb === "list") return list(rest, deps.cwd);
	if (verb === "metrics") return runMetricsCommand(rest, { cwd: deps.cwd });
	return { code: 2, text: USAGE };
}
