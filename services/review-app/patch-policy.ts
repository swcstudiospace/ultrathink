// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Deterministic patch guardrails for the fix loop (Phase 172). Every model-proposed patch is judged
 * here before it is applied anywhere: PR scope only, a deny list that holds even inside scope,
 * test-weakening detection, and per-round plus cumulative churn caps. Evaluation is pure text
 * analysis over the unified diff - it runs identically in the worker (before tests) and again in
 * the control plane (before commit), so a lying or confused worker cannot widen its own scope.
 */
import { createHash } from "node:crypto";

const PATCH_CAPS = {
	perRoundFiles: 10,
	perRoundLines: 400,
	perRoundNewTestFiles: 2,
	cumulativeFiles: 25,
	cumulativeLines: 1000,
} as const;

export interface PatchFileChange {
	path: string;
	/** The pre-image path for a rename; renames are denied in v1 but still reported. */
	oldPath?: string;
	isNew: boolean;
	isDeleted: boolean;
	isRename: boolean;
	isBinary: boolean;
	isModeChange: boolean;
	addedLines: number;
	removedLines: number;
}

export interface PatchEvaluation {
	ok: boolean;
	reasons: string[];
	files: PatchFileChange[];
	changedLines: number;
	newTestFiles: number;
	patchHash: string;
}

/** Content hash of a patch for the no-progress registry; trailing whitespace per line is ignored. */
export function patchHash(patch: string): string {
	const normalized = patch
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.trim();
	return createHash("sha256").update(normalized, "utf8").digest("hex");
}

const TEST_FILE =
	/(^|\/)([^/]+\.(test|spec)\.[^/]+|[^/]+_test\.[^/]+|test_[^/]+\.py)$|(^|\/)(tests?|__tests__|fixtures?)\//;
const TEST_WEAKENING =
	/\b(?:it|test|describe)\.(?:skip|todo)\b|\bx(?:it|test|describe)\(|\.(?:only)\(|\bpytest\.mark\.(?:skip|xfail)\b|@pytest\.mark\.skip|\bt\.Skip\(/;

function isTestFile(path: string): boolean {
	return TEST_FILE.test(path);
}

/** The source path a test file belongs to, for scope expansion from the PR's own files. */
function sourceOfTestFile(path: string): string | undefined {
	const stripped = path
		.replace(/\.(test|spec)(?=\.[^/.]+$)/, "")
		.replace(/_test(?=\.[^/.]+$)/, "")
		.replace(/(^|\/)test_(?=[^/]+\.py$)/, "$1");
	return stripped !== path ? stripped : undefined;
}

function isDeniedPath(path: string): string | undefined {
	const base = path.split("/").at(-1) ?? path;
	if (path === ".github" || path.startsWith(".github/")) return "ci/workflow paths are denied";
	if (base === "CODEOWNERS") return "CODEOWNERS is denied";
	if (path === ".ultrathink/review.json" || path === ".github/security-policy.json") {
		return "review config is denied";
	}
	if (base === "package.json") return "package.json is denied";
	if (["bun.lock", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"].includes(base)) {
		return "lockfiles are denied";
	}
	if (path.startsWith("migrations/") || path.includes("/migrations/"))
		return "migrations are denied";
	if (base.startsWith(".env")) return "env files are denied";
	return undefined;
}

/** Parses one unified diff into per-file changes. Unparseable input yields no files (policy rejects it). */
export function parsePatch(patch: string): PatchFileChange[] {
	const files: PatchFileChange[] = [];
	let current: PatchFileChange | undefined;
	const flush = (): void => {
		if (current) files.push(current);
	};
	for (const line of patch.split("\n")) {
		const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
		if (header) {
			flush();
			current = {
				path: header[2] as string,
				oldPath: header[1] as string,
				isNew: false,
				isDeleted: false,
				isRename: (header[1] as string) !== (header[2] as string),
				isBinary: false,
				isModeChange: false,
				addedLines: 0,
				removedLines: 0,
			};
			continue;
		}
		if (!current) continue;
		if (line.startsWith("new file mode")) {
			current.isNew = true;
			if (line.includes("120000")) current.isModeChange = true;
		} else if (line.startsWith("deleted file mode")) current.isDeleted = true;
		else if (line.startsWith("rename from") || line.startsWith("rename to"))
			current.isRename = true;
		else if (line.startsWith("old mode") || line.startsWith("new mode"))
			current.isModeChange = true;
		else if (line.startsWith("Binary files") || line.startsWith("GIT binary patch"))
			current.isBinary = true;
		else if (line.startsWith("+++") || line.startsWith("---")) continue;
		else if (line.startsWith("+")) current.addedLines += 1;
		else if (line.startsWith("-")) current.removedLines += 1;
	}
	flush();
	return files;
}

/** Lines a patch adds or removes in one file, for test-weakening checks. */
function changedLinesFor(patch: string, path: string): { added: string[]; removed: string[] } {
	const added: string[] = [];
	const removed: string[] = [];
	let currentPath: string | undefined;
	for (const line of patch.split("\n")) {
		const header = /^diff --git a\/.+ b\/(.+)$/.exec(line);
		if (header) {
			currentPath = header[1];
			continue;
		}
		if (currentPath !== path) continue;
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) added.push(line.slice(1));
		else if (line.startsWith("-")) removed.push(line.slice(1));
	}
	return { added, removed };
}

/**
 * Judges one patch against scope, denylist, test-weakening, and caps. `prFiles` is the original
 * PR's changed-file set; test files of those files are in scope, nothing else is.
 */
export function evaluatePatch(input: {
	patch: string;
	prFiles: readonly string[];
	cumulativeFiles?: readonly string[];
	cumulativeLines?: number;
}): PatchEvaluation {
	const reasons: string[] = [];
	const files = parsePatch(input.patch);
	const prFileSet: Record<string, true> = {};
	for (const file of input.prFiles) prFileSet[file] = true;
	if (input.patch.trim() !== "" && files.length === 0)
		reasons.push("patch does not parse as a unified diff");

	let changedLines = 0;
	let newTestFiles = 0;
	for (const file of files) {
		changedLines += file.addedLines + file.removedLines;
		const denied = isDeniedPath(file.path);
		if (denied) reasons.push(`${file.path}: ${denied}`);
		const inScope =
			prFileSet[file.path] === true ||
			(isTestFile(file.path) &&
				(sourceOfTestFile(file.path) !== undefined
					? prFileSet[sourceOfTestFile(file.path) as string] === true
					: false));
		if (!inScope) reasons.push(`${file.path}: outside the PR scope`);
		if (file.isDeleted) reasons.push(`${file.path}: deletions are denied in v1`);
		if (file.isRename) reasons.push(`${file.path}: renames are denied in v1`);
		if (file.isBinary) reasons.push(`${file.path}: binary changes are denied`);
		if (file.isModeChange) reasons.push(`${file.path}: mode changes and symlinks are denied`);
		if (file.isNew) {
			if (isTestFile(file.path)) newTestFiles += 1;
			else reasons.push(`${file.path}: new non-test files are denied in v1`);
		}
		if (isTestFile(file.path)) {
			const { added, removed } = changedLinesFor(input.patch, file.path);
			if (removed.length > 0) reasons.push(`${file.path}: removes test lines (test weakening)`);
			if (added.some((line) => TEST_WEAKENING.test(line))) {
				reasons.push(`${file.path}: adds a skip/todo/only marker (test weakening)`);
			}
		}
	}

	if (files.length > PATCH_CAPS.perRoundFiles) {
		reasons.push(
			`patch touches ${files.length} files, over the per-round cap ${PATCH_CAPS.perRoundFiles}`,
		);
	}
	if (changedLines > PATCH_CAPS.perRoundLines) {
		reasons.push(
			`patch changes ${changedLines} lines, over the per-round cap ${PATCH_CAPS.perRoundLines}`,
		);
	}
	if (newTestFiles > PATCH_CAPS.perRoundNewTestFiles) {
		reasons.push(
			`patch adds ${newTestFiles} test files, over the per-round cap ${PATCH_CAPS.perRoundNewTestFiles}`,
		);
	}
	const cumulativeFileSet: Record<string, true> = {};
	for (const file of input.cumulativeFiles ?? []) cumulativeFileSet[file] = true;
	for (const file of files) cumulativeFileSet[file.path] = true;
	if (Object.keys(cumulativeFileSet).length > PATCH_CAPS.cumulativeFiles) {
		reasons.push(`cumulative files over the cap ${PATCH_CAPS.cumulativeFiles}`);
	}
	if ((input.cumulativeLines ?? 0) + changedLines > PATCH_CAPS.cumulativeLines) {
		reasons.push(`cumulative lines over the cap ${PATCH_CAPS.cumulativeLines}`);
	}

	return {
		ok: reasons.length === 0,
		reasons,
		files,
		changedLines,
		newTestFiles,
		patchHash: patchHash(input.patch),
	};
}
