// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Actions fix entrypoint (W7): one bounded fix round for a same-repo PR, run only by the
 * manual `.github/workflows/ultrathink-fix.yml` workflow (Fix with Muse) from a trusted
 * tool checkout at github.sha, against the PR head checked out as data (--workspace is
 * never the tree this file executes from). Unlike the App lane (dispatch.ts behind a
 * socket and a store), everything runs in this one process: canonical review pipeline,
 * then the fix pipeline for gauntlet-supported findings only, then a final patch
 * re-evaluation before any file is written. This process never commits or pushes; the
 * workflow stages exactly the reported `changedFiles` and lease-pushes once, only when
 * the machine-readable result says `patched`, and the push re-triggers review.
 *
 * Budget honesty: prior bot rounds are counted persistently from the PR branch history (bot
 * author identity plus subject convention below), so the round bound survives ephemeral
 * runners. Model invocations are enforced by a guard on every completer leaf inside this
 * process only (it refuses at the cap without calling the transport); there is no cross-run
 * invocation ledger in Actions, and the per-day ceiling stays App-lane only.
 *
 * Every refusal is a typed `handoff` result with a summary and exits 0: head moved, dirty
 * workspace, unavailable git objects, invalid base config, a repo mode below fix, unknown
 * model selection, budget exhaustion, review failure, an already-qualifying 5/5, no
 * supported findings, a rejected patch, or a final patch that fails re-evaluation. A
 * handoff writes nothing to the workspace.
 */
import { spawn } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
	type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
	MUSE_API_KEY_ENV,
	createFallbackCompleter,
	type MuseCompleter,
} from "../../src/muse/complete.ts";
import { createMuseCoder, type MuseCoder } from "../../src/muse/coder.ts";
import {
	resolveReviewModels,
	UnknownReviewModelError,
	type ResolvedReviewModels,
	type ReviewProvider,
} from "../../src/muse/types.ts";
import { redactSecrets } from "../../src/redact.ts";
import { completerForReviewSelection } from "../../src/review/openrouter.ts";
import type { ProverRunner } from "../../src/review/prover.ts";
import { SAFE_DIFF_FLAGS } from "../../src/ship/git-safe-diff.ts";
import { runFixPipeline, type FixPipelineOutcome } from "./fix-pipeline.ts";
import { evaluatePatch, parsePatch } from "./patch-policy.ts";
import {
	effectiveMode,
	parseRepoConfig,
	REPO_CONFIG_PATH,
	SERVER_BUDGET_DEFAULTS,
	type RepoReviewConfig,
} from "./repo-config.ts";
import {
	runReviewPipeline,
	type ReviewPipelineDeps,
	type ReviewPipelineInput,
	type ReviewPipelineOutcome,
} from "./review-pipeline.ts";
import { createSandboxRunner } from "./sandbox.ts";

/** Bot identity the workflow commits with; prior-round counting matches on it exactly. */
export const BOT_COMMIT_NAME = "ultrathink-review";
export const BOT_COMMIT_EMAIL = "ultrathink-review@users.noreply.github.com";
/** Bot commit subject prefix; the full subject is `<prefix>#<pr> (head <sha>)`. */
const BOT_COMMIT_SUBJECT_PREFIX = "fix: ultrathink review round for #";

const MODEL_TIMEOUT_MS = 300_000;
const MAX_MODEL_STEPS = 25;

export interface ActionsFixInput {
	repo: string;
	prNumber: number;
	baseSha: string;
	expectedHeadSha: string;
	workspaceDir: string;
	/** Machine-readable result JSON path; written on every outcome. Keep outside the workspace. */
	resultPath: string;
	/** Human-readable summary markdown path; written on every outcome. */
	summaryPath: string;
}

export interface ActionsFixResult {
	status: "patched" | "handoff";
	reason?: string;
	score?: number;
	model: string;
	fallbackModel?: string;
	/** Gauntlet-supported deducting findings sent to the coder (0 when none were). */
	findings: number;
	changedFiles: string[];
	/** Completer invocations in this process; one invocation is one completer call (a fallback attempt counts separately). */
	invocations: number;
	/** Bot rounds on the PR branch after this run (prior rounds, plus one when patched). */
	roundsUsed: number;
}

interface ActionsFixTransports {
	/** Primary-model review leaf; the core's attributed fallback uses `fallbackCompleter`. */
	completer: MuseCompleter;
	/** Primary-model adversary leaf; the entrypoint composes it with `adversaryFallbackCompleter`. */
	adversaryCompleter: MuseCompleter;
	/** Primary-model coder leaf; the entrypoint composes it with `coderFallbackCompleter`. */
	coderCompleter: MuseCompleter;
	fallbackCompleter?: MuseCompleter;
	adversaryFallbackCompleter?: MuseCompleter;
	coderFallbackCompleter?: MuseCompleter;
}

export interface ActionsFixDeps {
	env?: Record<string, string | undefined>;
	/** Git seam; production spawns git in the workspace, tests answer from fixtures. */
	runGit?: (
		argv: readonly string[],
		opts: { cwd: string },
	) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
	reviewPipeline?: (
		input: ReviewPipelineInput,
		deps: ReviewPipelineDeps,
	) => Promise<ReviewPipelineOutcome>;
	fixPipeline?: typeof runFixPipeline;
	/** Builds the model transports for the resolved selection; default uses fresh provider-matched completers (Muse session when unpinned, OpenRouter for openrouter: selections). */
	makeTransports?: (args: {
		model: string;
		provider?: ReviewProvider;
		fallbackModel?: string;
		fallbackProvider?: ReviewProvider;
		scratchDir: string;
	}) => ActionsFixTransports;
	/** Sandbox runner seam; default binds the running Bun binary directory into bubblewrap. */
	makeRunner?: (opts: { writableWork: boolean }) => ProverRunner;
	/** Reads one checked-out file's text; undefined when it does not exist at head. */
	readFileText?: (absolutePath: string) => string | undefined;
	writeFile?: (absolutePath: string, contents: string | Uint8Array) => void;
	/** Empty scratch cwd for Muse completers; default is a fresh temp dir removed afterwards. */
	scratchDir?: string;
}

type Git = (argv: readonly string[]) => Promise<{ exitCode: number | null; stdout: string }>;

const defaultRunGit: NonNullable<ActionsFixDeps["runGit"]> = (argv, opts) => {
	const { promise, resolve: done } = Promise.withResolvers<{
		exitCode: number | null;
		stdout: string;
		stderr: string;
	}>();
	const child = spawn("git", [...argv], { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.toString("utf8");
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	child.on("error", (error) =>
		done({ exitCode: null, stdout, stderr: `${stderr}${error.message}` }),
	);
	child.on("close", (code) => done({ exitCode: code, stdout, stderr }));
	return promise;
};

function failureDetail(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return redactSecrets(text).replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
}

/** Mirrors `parseBudgetEnv` in dispatch.ts: unset or blank means the default; else positive int. */
function parseBudgetEnv(
	env: Record<string, string | undefined>,
	name: string,
	fallback: number,
): number {
	const raw = env[name]?.trim();
	if (raw === undefined || raw === "") return fallback;
	const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new Error(`${name} must be a positive integer`);
	}
	return value;
}

/**
 * Counts prior bot fix rounds in one `git log` output (`%H%x00%an%x00%ae%x00%s` per line).
 * A round is a commit whose author name and email match the bot identity exactly and whose
 * subject carries this PR's round prefix; a forged round can only exhaust its own PR's
 * budget, which fails closed. Exported for tests.
 */
export function botRoundShas(logText: string, prNumber: number): string[] {
	const shas: string[] = [];
	for (const line of logText.split("\n")) {
		if (line === "") continue;
		const [sha, name, email, subject] = line.split("\0");
		if (
			sha !== undefined &&
			name === BOT_COMMIT_NAME &&
			email === BOT_COMMIT_EMAIL &&
			subject !== undefined &&
			subject.startsWith(BOT_COMMIT_SUBJECT_PREFIX)
		) {
			// The PR number is parsed, not prefix-matched: a round pushed by
			// a zero-padded dispatch carries "#007" in its subject, and it
			// must still count against PR 7's budget.
			const digits = /^(\d+) /.exec(subject.slice(BOT_COMMIT_SUBJECT_PREFIX.length));
			if (digits && Number(digits[1]) === prNumber) shas.push(sha);
		}
	}
	return shas;
}

/** Cumulative bot-round churn from `git show --numstat` output: touched paths and changed lines. */
function numstatTotals(text: string): { files: string[]; lines: number } {
	const files = new Set<string>();
	let lines = 0;
	for (const line of text.split("\n")) {
		const [added, removed, path] = line.split("\t");
		if (path === undefined || path === "") continue;
		files.add(path.includes(" => ") ? (path.split(" => ").pop() as string) : path);
		lines +=
			(added === "-" ? 0 : Number(added) || 0) + (removed === "-" ? 0 : Number(removed) || 0);
	}
	return { files: [...files], lines };
}

/** The checked-out text lines a finding cites; mirrors `snippetOf` in dispatch.ts. */
function snippetOf(text: string | undefined, lines: [number, number]): string {
	if (text === undefined) return "";
	return text
		.split(/\r?\n/)
		.slice(lines[0] - 1, lines[1])
		.join("\n");
}

/**
 * The absolute write target for `path` inside the workspace, or undefined when the path is
 * absolute, contains a `..` step, or escapes the workspace root. Every component from the
 * root through the target's parent (and the target itself) is probed with lstat directly:
 * a symlink (broken or not, lstat still answers for it) or a non-directory ancestor is
 * refused, and only an ENOENT ends the walk at the deepest verified ancestor, so a
 * symlinked grandparent cannot smuggle a write outside through a not-yet-existing
 * intermediate directory. Any other probe error fails closed. When the workspace root
 * itself does not exist (injected-fs test seams), only the lexical containment checks
 * can hold and the walk is skipped.
 */
function workspaceTarget(workspaceDir: string, path: string): string | undefined {
	if (path.trim() === "" || isAbsolute(path) || /^[a-zA-Z]:[\\/]/.test(path)) return undefined;
	const segments = path.split(/[\\/]+/).filter((segment) => segment !== "" && segment !== ".");
	if (segments.length === 0 || segments.includes("..")) return undefined;
	const root = resolve(workspaceDir);
	const target = resolve(join(root, ...segments));
	if (target === root || !target.startsWith(`${root}${sep}`)) return undefined;
	if (!existsSync(root)) return target;
	if (!lstatSync(root).isDirectory()) return undefined;
	let current = root;
	let ancestor = root;
	for (let i = 0; i < segments.length; i += 1) {
		current = join(current, segments[i] as string);
		let stat: Stats;
		try {
			stat = lstatSync(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
			return undefined;
		}
		if (stat.isSymbolicLink()) return undefined;
		if (i < segments.length - 1 && !stat.isDirectory()) return undefined;
		ancestor = current;
	}
	const realRoot = realpathSync(root);
	const realAncestor = realpathSync(ancestor);
	if (realAncestor !== realRoot && !realAncestor.startsWith(`${realRoot}${sep}`)) return undefined;
	return target;
}

/** Thrown by the invocation guard at the cap; the wrapped transport is never called. */
class InvocationBudgetError extends Error {
	constructor(used: number, max: number) {
		super(`invocation budget exhausted (${used}/${max})`);
		this.name = "InvocationBudgetError";
	}
}

/** Env var the Actions workflow uses to expose the caller's BYO API key. */
const BYO_API_KEY_ENV = "BYO_API_KEY";

/**
 * The env handed to the model completers: the run env with the BYO API-key lane
 * materialized. The workflow's presence check treats BYO_API_KEY as a usable
 * credential, but the Muse completer only consumes an API key as META_API_KEY
 * through its explicit credential channel, so without this mapping an
 * API-key-only configuration checked as present while every model call ran
 * unauthenticated and the round handed off instead of patching. An explicit
 * META_API_KEY already in the env wins. Exported for tests.
 */
export function completerEnvFor(
	env: Record<string, string | undefined>,
): Record<string, string | undefined> {
	const out = { ...env };
	if (!out[MUSE_API_KEY_ENV]?.trim() && out[BYO_API_KEY_ENV]?.trim()) {
		out[MUSE_API_KEY_ENV] = out[BYO_API_KEY_ENV];
	}
	return out;
}

export async function runActionsFix(
	input: ActionsFixInput,
	deps: ActionsFixDeps = {},
): Promise<ActionsFixResult> {
	const env = deps.env ?? process.env;
	const writeFile =
		deps.writeFile ??
		((absolutePath: string, contents: string | Uint8Array) => {
			mkdirSync(dirname(absolutePath), { recursive: true });
			writeFileSync(absolutePath, contents);
		});
	let invocations = 0;
	let roundsUsed = 0;
	let score: number | undefined;
	let findingsCount = 0;
	// Best-effort env selection for early handoff reporting only; the layered
	// resolution after the base config loads is authoritative (see below).
	let model = "unresolved";
	let fallbackModel: string | undefined;
	try {
		const envOnly = resolveReviewModels(env);
		model = envOnly.model;
		fallbackModel = envOnly.fallbackModel;
	} catch (error) {
		if (error instanceof UnknownReviewModelError) model = error.value;
	}

	const finish = (
		result: Omit<ActionsFixResult, "invocations" | "roundsUsed">,
		detail: string,
	): ActionsFixResult => {
		// An unpinned selection (model "") ran on the Muse session; label it honestly.
		const full: ActionsFixResult = {
			...result,
			model: result.model || "session-default",
			invocations,
			roundsUsed,
		};
		writeFile(input.resultPath, `${JSON.stringify(full, null, 2)}\n`);
		const lines = [
			full.status === "patched"
				? "## Fix round: PATCHED"
				: `## Fix round: HANDOFF (${full.reason ?? "unknown"})`,
			"",
			`- ${detail}`,
			...(full.score !== undefined ? [`- Canonical review score: ${full.score.toFixed(2)}/5`] : []),
			`- Model: ${full.model}${full.fallbackModel ? ` (fallback ${full.fallbackModel})` : ""}`,
			`- Supported findings sent to the coder: ${full.findings}`,
			`- Files written: ${full.changedFiles.length > 0 ? full.changedFiles.join(", ") : "none"}`,
			`- Model invocations this run: ${full.invocations}; bot rounds on this PR: ${full.roundsUsed}`,
			"",
		];
		writeFile(input.summaryPath, lines.join("\n"));
		return full;
	};
	const handoff = (reason: string, detail: string): ActionsFixResult =>
		finish(
			{
				status: "handoff",
				reason,
				...(score !== undefined ? { score } : {}),
				model,
				...(fallbackModel !== undefined ? { fallbackModel } : {}),
				findings: findingsCount,
				changedFiles: [],
			},
			detail,
		);

	let scratchDir = deps.scratchDir;
	let removeScratch = false;
	try {
		const runGit = deps.runGit ?? defaultRunGit;
		const git: Git = (argv) => runGit(argv, { cwd: input.workspaceDir });

		const head = await git(["rev-parse", "HEAD"]);
		if (head.exitCode !== 0 || head.stdout.trim() !== input.expectedHeadSha) {
			return handoff(
				"head_moved",
				`Workspace HEAD (${head.stdout.trim() || "unavailable"}) is not the expected head ${input.expectedHeadSha}; nothing was written.`,
			);
		}
		const status = await git(["status", "--porcelain"]);
		if (status.exitCode !== 0 || status.stdout.trim() !== "") {
			return handoff(
				"dirty_workspace",
				"Workspace is not clean at the start of the fix round; nothing was written.",
			);
		}
		for (const sha of [input.baseSha, input.expectedHeadSha]) {
			const verify = await git(["rev-parse", "--verify", `${sha}^{commit}`]);
			if (verify.exitCode !== 0) {
				return handoff(
					"git_objects_unavailable",
					`Commit ${sha} is not available in the workspace checkout; nothing was written.`,
				);
			}
		}
		const mergeBaseResult = await git(["merge-base", input.baseSha, input.expectedHeadSha]);
		const mergeBase = mergeBaseResult.stdout.trim();
		if (mergeBaseResult.exitCode !== 0 || mergeBase === "") {
			return handoff(
				"git_objects_unavailable",
				"No merge base between the base and head commits; nothing was written.",
			);
		}

		// Budget ceilings from env first; the base repo config may only tighten below them.
		let ceilings: { maxRounds: number; maxInvocationsPerPr: number; maxInvocationsPerDay: number };
		try {
			ceilings = {
				maxRounds: parseBudgetEnv(
					env,
					"ULTRATHINK_REVIEW_MAX_ROUNDS",
					SERVER_BUDGET_DEFAULTS.maxRounds,
				),
				maxInvocationsPerPr: parseBudgetEnv(
					env,
					"ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_PR",
					SERVER_BUDGET_DEFAULTS.maxInvocationsPerPr,
				),
				// Ceiling input for config parsing only; the per-day budget is never enforced in Actions.
				maxInvocationsPerDay: parseBudgetEnv(
					env,
					"ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_DAY",
					SERVER_BUDGET_DEFAULTS.maxInvocationsPerDay,
				),
			};
		} catch (error) {
			return handoff("invalid_config", failureDetail(error));
		}

		// Base-branch-only repo config, read as a git object so PR-head text can never supply it.
		let repoConfig: RepoReviewConfig;
		try {
			const probe = await git(["cat-file", "-t", `${input.baseSha}:${REPO_CONFIG_PATH}`]);
			let text: string | null = null;
			if (probe.exitCode === 0 && probe.stdout.trim() === "blob") {
				const shown = await git(["show", `${input.baseSha}:${REPO_CONFIG_PATH}`]);
				if (shown.exitCode !== 0) {
					return handoff(
						"git_objects_unavailable",
						`Could not read ${REPO_CONFIG_PATH} at the base commit; nothing was written.`,
					);
				}
				text = shown.stdout;
			}
			repoConfig = parseRepoConfig(text, ceilings);
		} catch (error) {
			return handoff("invalid_config", failureDetail(error));
		}

		// The label alone is not consent: a base config that disables review or
		// caps the mode below fix (the App lane ladder) opts this repository out
		// of fix pushes entirely, so refuse before any model resolution or spend.
		const effective = effectiveMode("fix", repoConfig);
		if (effective !== "fix") {
			return handoff(
				"mode_below_fix",
				`Base repo config caps this repository at ${effective} mode; this lane requires fix mode, so no model call was made.`,
			);
		}

		// Layered model selection: repo fields (already allowlist-checked by
		// parseRepoConfig) override the env keys, then one resolver pass holds.
		let selection: ResolvedReviewModels;
		try {
			const layered = { ...env };
			if (repoConfig.model) layered.ULTRATHINK_REVIEW_MODEL = repoConfig.model;
			if (repoConfig.fallbackModel) {
				layered.ULTRATHINK_REVIEW_FALLBACK_MODEL = repoConfig.fallbackModel;
			}
			selection = resolveReviewModels(layered);
		} catch (error) {
			if (error instanceof UnknownReviewModelError) model = error.value;
			return handoff("unknown_model", failureDetail(error));
		}
		model = selection.model;
		fallbackModel = selection.fallbackModel;

		// Prior bot rounds persist in the branch history, so the round bound is the
		// one budget an ephemeral runner can enforce across runs.
		const log = await git([
			"log",
			"--format=%H%x00%an%x00%ae%x00%s",
			`${mergeBase}..${input.expectedHeadSha}`,
		]);
		if (log.exitCode !== 0) {
			return handoff(
				"git_objects_unavailable",
				"Could not read the PR branch history; nothing was written.",
			);
		}
		const botShas = botRoundShas(log.stdout, input.prNumber);
		roundsUsed = botShas.length;
		const maxRounds = Math.min(ceilings.maxRounds, repoConfig.maxRounds);
		const maxInvocations = Math.min(ceilings.maxInvocationsPerPr, repoConfig.maxInvocationsPerPr);
		if (roundsUsed >= maxRounds) {
			return handoff(
				"round_budget_exhausted",
				`Round budget exhausted (${roundsUsed}/${maxRounds}); no model call was made.`,
			);
		}
		let botFiles: string[] = [];
		let botLines = 0;
		if (botShas.length > 0) {
			const numstat = await git(["show", ...SAFE_DIFF_FLAGS, "--format=", "--numstat", ...botShas]);
			if (numstat.exitCode !== 0) {
				return handoff(
					"git_objects_unavailable",
					"Could not measure prior bot round churn; nothing was written.",
				);
			}
			({ files: botFiles, lines: botLines } = numstatTotals(numstat.stdout));
		}

		const diffResult = await git([
			"diff",
			...SAFE_DIFF_FLAGS,
			"--no-color",
			mergeBase,
			input.expectedHeadSha,
		]);
		if (diffResult.exitCode !== 0) {
			return handoff(
				"git_objects_unavailable",
				"Could not compute the PR diff from the workspace; nothing was written.",
			);
		}
		const diff = diffResult.stdout;
		if (diff.trim() === "") {
			return handoff("empty_diff", "The PR diff is empty; nothing to review or fix.");
		}
		const files = parsePatch(diff).map((file) => file.path);
		const readFileText =
			deps.readFileText ??
			((absolutePath: string) => {
				try {
					return readFileSync(absolutePath, "utf8");
				} catch {
					return undefined;
				}
			});
		const fileTexts: Record<string, string> = {};
		for (const path of files) {
			const target = workspaceTarget(input.workspaceDir, path);
			if (target === undefined) continue;
			const text = readFileText(target);
			if (text !== undefined) fileTexts[path] = text;
		}

		if (scratchDir === undefined) {
			scratchDir = mkdtempSync(join(tmpdir(), "ultrathink-actions-fix-"));
			removeScratch = true;
		}
		const transports = (
			deps.makeTransports ??
			((args: {
				model: string;
				provider?: ReviewProvider;
				fallbackModel?: string;
				fallbackProvider?: ReviewProvider;
				scratchDir: string;
			}): ActionsFixTransports => {
				// Built by resolved provider (Phase 168): an unpinned Muse selection
				// (model "") runs on the Muse session with no --model pin; an
				// openrouter: selection runs on OpenRouter, never the muse CLI.
				const museOptions = {
					cwd: args.scratchDir,
					env: completerEnvFor(env),
					timeoutMs: MODEL_TIMEOUT_MS,
					maxModelSteps: MAX_MODEL_STEPS,
				} as const;
				const primary = (): MuseCompleter =>
					completerForReviewSelection(
						{ provider: args.provider ?? "muse", model: args.model },
						museOptions,
					);
				const fallback = (): MuseCompleter =>
					completerForReviewSelection(
						{
							provider: args.fallbackProvider ?? "muse",
							model: args.fallbackModel as string,
						},
						museOptions,
					);
				return {
					completer: primary(),
					adversaryCompleter: primary(),
					coderCompleter: primary(),
					...(args.fallbackModel === undefined
						? {}
						: {
								fallbackCompleter: fallback(),
								adversaryFallbackCompleter: fallback(),
								coderFallbackCompleter: fallback(),
							}),
				};
			})
		)({
			model,
			provider: selection.provider,
			...(fallbackModel !== undefined
				? { fallbackModel, fallbackProvider: selection.fallbackProvider ?? "muse" }
				: {}),
			scratchDir,
		});
		// One invocation is one completer call at this seam. The transport retries
		// inside a single museComplete call stay inside that one invocation (the
		// existing transport semantics), while each core-level retry and each
		// fallback attempt is a further completer call and counts separately. The
		// guard wraps every leaf transport before any fallback composition, and
		// at the cap it refuses without calling the transport, so the budget
		// enforces during review and gauntlet, not only after them.
		const guarded =
			(inner: MuseCompleter): MuseCompleter =>
			async (system, user, signal) => {
				if (invocations >= maxInvocations) {
					throw new InvocationBudgetError(invocations, maxInvocations);
				}
				invocations += 1;
				return inner(system, user, signal);
			};
		// The review completer keeps the core's attributed fallback. The adversary
		// and the coder record no model label, so they ride the composite rescue,
		// composed only after each leaf is guarded (see review-worker.ts).
		const adversaryCompleter = createFallbackCompleter(
			guarded(transports.adversaryCompleter),
			transports.adversaryFallbackCompleter
				? guarded(transports.adversaryFallbackCompleter)
				: undefined,
		);
		const coder: MuseCoder = createMuseCoder(
			createFallbackCompleter(
				guarded(transports.coderCompleter),
				transports.coderFallbackCompleter ? guarded(transports.coderFallbackCompleter) : undefined,
			),
		);
		const makeRunner =
			deps.makeRunner ??
			((opts: { writableWork: boolean }) =>
				createSandboxRunner({
					writableWork: opts.writableWork,
					bunDir: dirname(process.execPath),
				}));

		const review = (deps.reviewPipeline ?? runReviewPipeline)(
			{
				diff,
				headSha: input.expectedHeadSha,
				baseSha: input.baseSha,
				repo: input.repo,
				base: input.baseSha,
				files,
				fileTexts,
				checkoutDir: input.workspaceDir,
				// This lane observes no deterministic gate results, so the canonical
				// predicate cannot certify a 5/5 here (empty gates fail that clause);
				// the loop still ends on no supported findings and the round cap.
				deterministicGates: [],
				ledger: [],
			},
			{
				completer: guarded(transports.completer),
				adversaryCompleter,
				...(transports.fallbackCompleter
					? { fallbackCompleter: guarded(transports.fallbackCompleter) }
					: {}),
				runner: makeRunner({ writableWork: false }),
				model,
				...(fallbackModel !== undefined ? { fallbackModel } : {}),
			},
		);
		const outcome = await review;
		if (outcome.status === "failed") {
			if (outcome.error.includes("invocation budget exhausted")) {
				return handoff(
					"invocation_budget_exhausted",
					`Invocation budget exhausted during review (${invocations}/${maxInvocations}); the guard refused further model calls.`,
				);
			}
			return handoff(
				"review_failed",
				`Canonical review failed (${outcome.failureClass}): ${failureDetail(outcome.error)}`,
			);
		}
		score = outcome.result.score;
		if (outcome.result.isFive) {
			return handoff(
				"already_five",
				"The canonical review already certifies 5/5; no fix round is needed.",
			);
		}
		// Mirrors dispatch.ts: an unproven blocker or major is never guessed at, even
		// when smaller supported findings could be fixed in the same round.
		const unprovenBlocker = outcome.result.deducting.some(
			(finding) =>
				(finding.severity === "blocker" || finding.severity === "major") &&
				finding.proof === "unproven",
		);
		if (unprovenBlocker) {
			return handoff(
				"unproven_blocker",
				"A blocker finding could not be proven; the fix round never guesses at those.",
			);
		}
		const supported = outcome.result.deducting.filter((finding) => finding.proof === "supported");
		findingsCount = supported.length;
		if (supported.length === 0) {
			return handoff(
				"no_supported_findings",
				"No gauntlet-supported deducting findings exist for the coder to fix.",
			);
		}
		if (invocations >= maxInvocations) {
			return handoff(
				"invocation_budget_exhausted",
				`Invocation budget exhausted (${invocations}/${maxInvocations}) before the coder ran.`,
			);
		}

		let fix: FixPipelineOutcome;
		try {
			fix = await (deps.fixPipeline ?? runFixPipeline)(
				{
					findings: supported.map((finding) => ({
						id: finding.id,
						claim: finding.claim,
						file: finding.file,
						lines: finding.lines,
						snippet: snippetOf(fileTexts[finding.file], finding.lines),
					})),
					diff,
					files: fileTexts,
					prFiles: files,
					checkoutDir: input.workspaceDir,
					...(repoConfig.testCommand ? { testCommand: repoConfig.testCommand } : {}),
					cumulativeFiles: botFiles,
					cumulativeLines: botLines,
					budgets: {
						roundsUsed,
						maxRounds,
						invocationsUsed: invocations,
						maxInvocations,
					},
				},
				{ coder, runner: makeRunner({ writableWork: true }) },
			);
		} catch (error) {
			return handoff(
				error instanceof InvocationBudgetError ? "invocation_budget_exhausted" : "fix_failed",
				failureDetail(error),
			);
		}
		if (fix.status === "failed") {
			return handoff(
				fix.error.includes("invocation budget exhausted")
					? "invocation_budget_exhausted"
					: "fix_failed",
				fix.error,
			);
		}
		if (fix.status === "rejected") {
			return handoff(
				fix.reason.startsWith("budget_exhausted")
					? "invocation_budget_exhausted"
					: "patch_rejected",
				`The fix pipeline rejected the round: ${fix.reason}`,
			);
		}

		// Re-judge the returned patch here, before any write: the pipeline ran in
		// this same process, but the write gate repeats the check so only the
		// evaluated file set can ever reach the workspace.
		const evaluation = evaluatePatch({
			patch: fix.patch,
			prFiles: files,
			cumulativeFiles: botFiles,
			cumulativeLines: botLines,
		});
		if (!evaluation.ok) {
			return handoff(
				"final_patch_rejected",
				`Final patch re-evaluation failed: ${evaluation.reasons.join("; ")}`,
			);
		}
		const evaluatedPaths = new Set(evaluation.files.map((file) => file.path));
		const writes: { path: string; target: string; contents: Uint8Array }[] = [];
		for (const file of fix.files) {
			const target = workspaceTarget(input.workspaceDir, file.path);
			if (target === undefined || !evaluatedPaths.has(file.path)) {
				return handoff(
					"final_patch_rejected",
					`Refused to write ${file.path}: outside the evaluated patch file set or the workspace.`,
				);
			}
			writes.push({
				path: file.path,
				target,
				contents: Buffer.from(file.contentsBase64, "base64"),
			});
		}
		if (writes.length === 0) {
			return handoff("final_patch_rejected", "The patched outcome carried no files to write.");
		}
		for (const write of writes) writeFile(write.target, write.contents);
		roundsUsed += 1;
		return finish(
			{
				status: "patched",
				...(score !== undefined ? { score } : {}),
				model,
				...(fallbackModel !== undefined ? { fallbackModel } : {}),
				findings: findingsCount,
				changedFiles: writes.map((write) => write.path),
			},
			`One fix round patched ${writes.length} file(s); the workflow commits and pushes once, and the push re-triggers review.`,
		);
	} catch (error) {
		return handoff("internal_error", failureDetail(error));
	} finally {
		if (removeScratch && scratchDir !== undefined) {
			rmSync(scratchDir, { recursive: true, force: true });
		}
	}
}

const USAGE =
	"usage: actions-fix --repo <owner/repo> --pr <n> --base-sha <sha> --head-sha <sha> --workspace <dir> --result <path> --summary <path>";

/** Parses the entrypoint flags; every input is explicit, unknown flags are usage errors. */
export function parseActionsFixArgs(
	argv: readonly string[],
): { ok: true; input: ActionsFixInput } | { ok: false; error: string } {
	const values: Record<string, string> = {};
	const flags = [
		"--repo",
		"--pr",
		"--base-sha",
		"--head-sha",
		"--workspace",
		"--result",
		"--summary",
	];
	for (let i = 0; i < argv.length; i += 2) {
		const flag = argv[i] as string;
		const value = argv[i + 1];
		if (!flags.includes(flag) || value === undefined || value.trim() === "") {
			return { ok: false, error: `bad argument: ${flag}` };
		}
		values[flag] = value.trim();
	}
	for (const flag of flags) {
		if (values[flag] === undefined) return { ok: false, error: `missing ${flag}` };
	}
	const prNumber = Number(values["--pr"]);
	if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
		return { ok: false, error: "--pr must be a positive integer" };
	}
	return {
		ok: true,
		input: {
			repo: values["--repo"] as string,
			prNumber,
			baseSha: values["--base-sha"] as string,
			expectedHeadSha: values["--head-sha"] as string,
			workspaceDir: values["--workspace"] as string,
			resultPath: values["--result"] as string,
			summaryPath: values["--summary"] as string,
		},
	};
}

if (import.meta.main) {
	const parsed = parseActionsFixArgs(process.argv.slice(2));
	if (!parsed.ok) {
		process.stderr.write(`${parsed.error}\n${USAGE}\n`);
		process.exit(2);
	}
	try {
		await runActionsFix(parsed.input);
	} catch (error) {
		// Only a failure to write the result itself reaches here; every review or
		// fix outcome is a handoff result with exit 0.
		process.stderr.write(`actions-fix: ${failureDetail(error)}\n`);
		process.exit(1);
	}
}
