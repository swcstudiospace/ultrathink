// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * How a surface (Muse, Duet) or the owner works a wave:
 *
 *   ultrathink-wave list [--surface muse|duet|owner] [--owner <org>]
 *   ultrathink-wave show    <owner/repo> <pr>
 *   ultrathink-wave claim   <owner/repo> <pr> --surface muse|duet
 *   ultrathink-wave ask     <owner/repo> <pr> --question <text>
 *   ultrathink-wave answer  <owner/repo> <pr> --text <text>
 *   ultrathink-wave release <owner/repo> <pr> --surface muse|duet --reason <text>
 *   ultrathink-wave cancel  <owner/repo> <pr> --reason <text>
 *
 * State lives on the PR: the driver's verdict comment holds the log, and each verb
 * here posts a marker comment the driver folds into it. Nothing here changes a score,
 * a finding, a check or a merge.
 */
import { isOpenForScoring, parseLedgerFromComment } from "../ship/findings.ts";
import { readVerdictCommentBody } from "../ship/muse-verdict-comment.ts";
import { defaultRun } from "../ship/run.ts";
import type { Run } from "../ship/types.ts";
import {
	assigneeName,
	createContinuum,
	isSurfaceId,
	isWaveAssignee,
	type NodeView,
	parseContinuum,
	type ReviewContinuum,
	SURFACES,
	type WaveAssignee,
} from "./log.ts";
import { waveSurfaces } from "./policy.ts";
import { oneLine, plain, renderTrace, WAVE_RULES } from "./render.ts";
import { WAVE_LABEL_PREFIX } from "./session.ts";
import {
	crossRepositoryQuery,
	forkAnswer,
	buildWaveMarker,
	foldWaveComments,
	type MarkerVerb,
	mayRelease,
	openWave,
	parseWaveMarker,
	type WaveAccess,
	waveAccess,
	type WaveComment,
} from "./waves.ts";

const USAGE = `usage: ultrathink-wave <list|show|claim|ask|answer|release|cancel> [<owner/repo> <pr>]
  list    [--surface muse|duet|owner] [--owner <org>]
  claim   <owner/repo> <pr> --surface muse|duet
  ask     <owner/repo> <pr> --question <text>
  answer  <owner/repo> <pr> --text <text>
  release <owner/repo> <pr> --surface muse|duet --reason <text>
  cancel  <owner/repo> <pr> --reason <text>`;

export interface CliDeps {
	run: Run;
	env: Record<string, string | undefined>;
	now: () => number;
	out: (line: string) => void;
}

/** A refusal the user can act on: printed without a stack, exit 1. */
class WaveError extends Error {}

interface Target {
	repo: string;
	pr: number;
}

function parseArgs(argv: readonly string[]): {
	verb: string;
	positional: string[];
	flags: Map<string, string>;
} {
	const [verb = "", ...rest] = argv;
	const positional: string[] = [];
	const flags = new Map<string, string>();
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i] as string;
		if (arg.startsWith("--")) {
			flags.set(arg.slice(2), rest[++i] ?? "");
		} else {
			positional.push(arg);
		}
	}
	return { verb, positional, flags };
}

function target(positional: readonly string[]): Target {
	const [repo = "", number = ""] = positional;
	const pr = Number(number);
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isInteger(pr) || pr <= 0) {
		throw new WaveError(USAGE);
	}
	return { repo, pr };
}

function gh(deps: CliDeps, argv: string[], stdin?: string): string {
	const done = deps.run(["gh", ...argv], stdin === undefined ? {} : { stdin });
	if (done.exitCode !== 0) {
		throw new WaveError(`gh ${argv.slice(0, 2).join(" ")} failed: ${plain(done.stderr.trim())}`);
	}
	return done.stdout;
}

function readComments(deps: CliDeps, { repo, pr }: Target): WaveComment[] {
	const lines = gh(deps, [
		"api",
		`repos/${repo}/issues/${pr}/comments`,
		"--paginate",
		"--jq",
		".[] | {id, author: .user.login, body} | @json",
	]);
	return lines
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line) as WaveComment);
}

function accessOf(deps: CliDeps, repo: string): (author: string) => WaveAccess | undefined {
	const cache = new Map<string, WaveAccess | undefined>();
	return (author) => {
		const key = author.trim().toLowerCase();
		if (!cache.has(key)) {
			const done = deps.run(
				[
					"gh",
					"api",
					`repos/${repo}/collaborators/${encodeURIComponent(author)}/permission`,
					"--jq",
					".permission",
				],
				{},
			);
			// A 404 is an answer (no such collaborator); any other failure is worth another try.
			const gone = done.exitCode !== 0 && /HTTP 404/.test(done.stderr);
			cache.set(key, done.exitCode === 0 ? waveAccess(done.stdout) : gone ? "none" : undefined);
		}
		return cache.get(key);
	};
}

interface Loaded {
	continuum: ReviewContinuum;
	verdict: string | undefined;
}

/** The log as the driver last stored it. */
function stored(deps: CliDeps, at: Target): Loaded {
	const verdict = readVerdictCommentBody({
		run: deps.run,
		cwd: process.cwd(),
		repo: at.repo,
		prNumber: at.pr,
	});
	const parsed = verdict ? parseContinuum(verdict) : undefined;
	const continuum =
		parsed && parsed.repo === at.repo && parsed.pr === at.pr
			? parsed
			: createContinuum(at.repo, at.pr);
	return { continuum, verdict };
}

/** Whether the PR's branch is in another repository, asked at most once. */
function forkOf(deps: CliDeps, at: Target): () => boolean | undefined {
	let fork: boolean | undefined;
	return () => {
		fork ??= forkAnswer(deps.run(["gh", ...crossRepositoryQuery(at.repo, at.pr)], {}));
		return fork;
	};
}

/** The log as the driver will see it on its next run: stored entries plus new markers. */
function load(deps: CliDeps, at: Target): Loaded {
	const loaded = stored(deps, at);
	foldWaveComments(loaded.continuum, readComments(deps, at), {
		order: waveSurfaces(deps.env),
		access: accessOf(deps, at.repo),
		head: "",
		at: new Date(deps.now()).toISOString(),
		ownerOnly: forkOf(deps, at),
	});
	return loaded;
}

interface Actor {
	login: string;
	access: WaveAccess;
}

/**
 * The signed-in account, refused before anything is posted when the driver would
 * ignore its marker: a comment that moves a label but not the wave misleads.
 */
function actor(deps: CliDeps, repo: string, need: WaveAccess): Actor {
	const login = gh(deps, ["api", "user", "--jq", ".login"]).trim();
	const access = accessOf(deps, repo)(login);
	if (!access || access === "none" || (need === "maintainer" && access !== "maintainer")) {
		const wanted = need === "maintainer" ? "admin or maintain" : "write";
		throw new WaveError(`${login} needs ${wanted} access on ${repo} to do that.`);
	}
	return { login, access };
}

function requireWave(loaded: Loaded): NodeView {
	const wave = openWave(loaded.continuum);
	if (!wave) throw new WaveError("No wave is open on this PR.");
	return wave;
}

function post(
	deps: CliDeps,
	at: Target,
	marker: { verb: MarkerVerb; wave: string; surface?: keyof typeof SURFACES; text?: string },
): void {
	gh(
		deps,
		["pr", "comment", String(at.pr), "-R", at.repo, "--body-file", "-"],
		buildWaveMarker(marker),
	);
}

function moveLabel(deps: CliDeps, at: Target, from?: WaveAssignee, to?: WaveAssignee): void {
	const labels = `repos/${at.repo}/issues/${at.pr}/labels`;
	if (to) gh(deps, ["api", "-X", "POST", labels, "-f", `labels[]=${WAVE_LABEL_PREFIX}${to}`]);
	if (from && from !== to) {
		const label = encodeURIComponent(`${WAVE_LABEL_PREFIX}${from}`);
		const done = deps.run(["gh", "api", "-X", "DELETE", `${labels}/${label}`], {});
		// Already gone is fine.
		if (done.exitCode !== 0 && !done.stderr.includes("HTTP 404")) {
			throw new WaveError(
				`could not remove ${WAVE_LABEL_PREFIX}${from}: ${plain(done.stderr.trim())}`,
			);
		}
	}
}

function list(deps: CliDeps, flags: Map<string, string>): void {
	const surface = flags.get("surface");
	if (surface !== undefined && !isWaveAssignee(surface)) throw new WaveError(USAGE);
	const assignees: WaveAssignee[] = surface ? [surface] : ["muse", "duet", "owner"];
	const owner = flags.get("owner");
	let found = 0;
	for (const assignee of assignees) {
		const json = gh(deps, [
			"search",
			"prs",
			"--state",
			"open",
			"--label",
			`${WAVE_LABEL_PREFIX}${assignee}`,
			...(owner ? ["--owner", owner] : []),
			"--limit",
			"100",
			"--json",
			"repository,number,title",
		]);
		const prs = JSON.parse(json) as {
			repository: { nameWithOwner: string };
			number: number;
			title: string;
		}[];
		for (const pr of prs) {
			found++;
			deps.out(`${assignee}\t${pr.repository.nameWithOwner} ${pr.number}\t${oneLine(pr.title)}`);
		}
	}
	if (found === 0) deps.out("No open waves.");
}

// Read only: it shows the stored log and looks up nobody's permission.
function show(deps: CliDeps, at: Target): void {
	const loaded = stored(deps, at);
	const pending = readComments(deps, at).filter(
		(comment) => comment.id > (loaded.continuum.read ?? 0) && parseWaveMarker(comment.body),
	).length;
	const wave = openWave(loaded.continuum);
	deps.out(`${at.repo}#${at.pr}`);
	deps.out(
		wave?.assignee
			? `Open wave: ${wave.id} (${wave.state}) for ${assigneeName(wave.assignee)}`
			: "No wave is open.",
	);
	if (pending > 0) deps.out(`${pending} wave comment(s) not yet read by the driver.`);
	deps.out("");
	deps.out("Trace:");
	for (const line of renderTrace(loaded.continuum)) deps.out(`  ${line}`);
	const ledger = loaded.verdict ? parseLedgerFromComment(loaded.verdict) : undefined;
	const open = ledger?.findings.filter(isOpenForScoring) ?? [];
	deps.out("");
	deps.out(`Open findings (${open.length}), quoted from the reviewer after "|".`);
	for (const finding of open) {
		const where = finding.location
			? `${finding.location.path}${finding.location.lineStart ? `:${finding.location.lineStart}` : ""}`
			: "no location";
		deps.out(`- ${finding.id} [${finding.severity}] ${oneLine(where)}`);
		for (const line of finding.body.split("\n")) deps.out(`    | ${plain(line)}`);
	}
	deps.out("");
	deps.out("Checks:");
	// `gh pr checks` exits non-zero while anything is failing or pending. JSON keeps a
	// check name with a newline in it from passing for two checks.
	const checks = deps.run(
		["gh", "pr", "checks", String(at.pr), "-R", at.repo, "--json", "bucket,name,link"],
		{},
	);
	if (checks.stdout.trim() === "") deps.out(`  ${oneLine(checks.stderr.trim())}`);
	else {
		for (const check of JSON.parse(checks.stdout) as Record<"bucket" | "name" | "link", string>[]) {
			deps.out(`  ${oneLine(check.bucket)}\t${oneLine(check.name)}\t${oneLine(check.link)}`);
		}
	}
	deps.out("");
	deps.out("Rules:");
	for (const rule of WAVE_RULES) deps.out(`- ${rule}`);
}

function claim(deps: CliDeps, at: Target, flags: Map<string, string>): void {
	const surface = flags.get("surface");
	if (!isSurfaceId(surface)) throw new WaveError(USAGE);
	const wave = requireWave(load(deps, at));
	if (wave.assignee !== surface) {
		throw new WaveError(`${wave.id} is for ${assigneeName(wave.assignee ?? "owner")}.`);
	}
	if (wave.state !== "proposed") throw new WaveError(`${wave.id} is already ${wave.state}.`);
	actor(deps, at.repo, "writer");
	post(deps, at, { verb: "claim", wave: wave.id, surface });
	deps.out(`${SURFACES[surface].name} holds ${wave.id} on ${at.repo}#${at.pr}.`);
}

function text(flags: Map<string, string>, name: string): string {
	const value = flags.get(name)?.trim();
	if (!value) throw new WaveError(`--${name} is required`);
	return value;
}

function release(deps: CliDeps, at: Target, flags: Map<string, string>): void {
	const reason = text(flags, "reason");
	// Naming the holder makes a repeat harmless: once released, the wave is someone else's.
	const holder = flags.get("surface");
	if (holder === "owner") throw new WaveError("The owner's wave ends with cancel, not release.");
	if (!isSurfaceId(holder)) throw new WaveError(USAGE);
	const loaded = load(deps, at);
	const wave = requireWave(loaded);
	if (wave.assignee !== holder) {
		throw new WaveError(`${wave.id} is for ${assigneeName(wave.assignee ?? "owner")}.`);
	}
	const self = actor(deps, at.repo, "writer");
	if (!mayRelease(wave, holder, self.login, self.access)) {
		throw new WaveError(
			`${wave.id} was claimed by another account: it or a maintainer releases it.`,
		);
	}
	const marker = { verb: "release", wave: wave.id, surface: holder, text: reason } as const;
	post(deps, at, marker);
	// Fold our own release to learn where the PR goes next.
	foldWaveComments(
		loaded.continuum,
		[
			{
				id: Number.MAX_SAFE_INTEGER,
				author: self.login,
				body: buildWaveMarker(marker),
			},
		],
		{
			order: waveSurfaces(deps.env),
			access: () => self.access,
			head: "",
			at: new Date(deps.now()).toISOString(),
			ownerOnly: forkOf(deps, at),
		},
	);
	const after = openWave(loaded.continuum);
	if (after?.id === wave.id) {
		deps.out(`Released ${wave.id}. The driver moves it on its next run.`);
		return;
	}
	const next = after?.assignee;
	// The marker is already posted: a label failure must not report failure,
	// or a retry would release the next wave. Best effort, warned only.
	try {
		moveLabel(deps, at, wave.assignee, next);
	} catch (error) {
		deps.out(
			`Released ${wave.id}, but the wave label could not be updated (${error instanceof Error ? error.message : String(error)}). Do not re-run release for ${wave.id}.`,
		);
		return;
	}
	deps.out(`Released ${wave.id}. Next: ${next ? assigneeName(next) : "no one"}.`);
}

/** Runs one verb; returns the process exit code. */
export function runWaveCli(argv: readonly string[], deps: CliDeps): number {
	try {
		const { verb, positional, flags } = parseArgs(argv);
		switch (verb) {
			case "list":
				list(deps, flags);
				return 0;
			case "show":
				show(deps, target(positional));
				return 0;
			case "claim":
				claim(deps, target(positional), flags);
				return 0;
			case "ask":
			case "answer": {
				const at = target(positional);
				const body = text(flags, verb === "ask" ? "question" : "text");
				const wave = requireWave(load(deps, at));
				// The driver drops a marker the wave's state refuses, so say so here.
				if (verb === "ask" && wave.state !== "active") {
					throw new WaveError(
						wave.state === "gated"
							? `${wave.id} already waits on an answer.`
							: `Claim ${wave.id} before asking on it.`,
					);
				}
				if (verb === "answer" && wave.state !== "gated") {
					throw new WaveError(`${wave.id} has no question to answer.`);
				}
				actor(deps, at.repo, verb === "answer" ? "maintainer" : "writer");
				post(deps, at, { verb, wave: wave.id, text: body });
				deps.out(`Posted on ${at.repo}#${at.pr} (${wave.id}).`);
				return 0;
			}
			case "release":
				release(deps, target(positional), flags);
				return 0;
			case "cancel": {
				const at = target(positional);
				const reason = text(flags, "reason");
				const wave = requireWave(load(deps, at));
				actor(deps, at.repo, "maintainer");
				post(deps, at, { verb: "cancel", wave: wave.id, text: reason });
				// Marker already posted: label sync is best effort (see release).
				try {
					moveLabel(deps, at, wave.assignee);
				} catch (error) {
					deps.out(
						`Cancelled ${wave.id}, but the wave label could not be removed (${error instanceof Error ? error.message : String(error)}).`,
					);
					return 0;
				}
				deps.out(`Cancelled ${wave.id}. The CI fixer resumes on the next run.`);
				return 0;
			}
			default:
				deps.out(USAGE);
				return 2;
		}
	} catch (error) {
		if (!(error instanceof WaveError)) throw error;
		deps.out(error.message);
		return 1;
	}
}

if (import.meta.main) {
	process.exit(
		runWaveCli(process.argv.slice(2), {
			run: defaultRun,
			env: process.env,
			now: Date.now,
			out: (line) => console.log(line),
		}),
	);
}
