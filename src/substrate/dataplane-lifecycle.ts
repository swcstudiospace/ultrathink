// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Where a plan's life reaches the data plane: what is reported when a plan is published, a node starts or finishes,
 * a commit or push happens and trackers are written, and the queries asked before a node is dispatched or closed.
 *
 * A host keeps one small file per plan under `<stateDir>/dataplane/`: the commit the plan was made at, the spec
 * digest it was handed, the fence it holds and the node it is working on.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../claude/atomic.ts";
import { redactSecrets } from "../redact.ts";
import { isRecord } from "../shared.ts";
import { defaultRun } from "../ship/run.ts";
import type { Clarification } from "../hitl/types.ts";
import type { Run } from "../ship/types.ts";
import type { RecalledLesson } from "../teach/types.ts";
import type { TrackPlan, TrackingRefs } from "../track/types.ts";
import {
	type FollowUp,
	openSaga,
	publishSpec,
	recordAssumptions,
	recordClosure,
	settleFollowUp,
} from "./dataplane-records.ts";
import { createDataplane, type Dataplane, type DataplaneOptions, factDigest } from "./dataplane.ts";

const PLAN_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
/** Substrate drops an event payload over 16,000 bytes, so path lists stop well short of it. */
const MAX_PATH_BYTES = 6000;
const MAX_HUNKS = 100;
const COMMIT = /^[0-9a-f]{7,64}$/;
/** `git`, any global options, then `subcommand`, not as a dry run: `git log --grep commit` is not a commit. */
const gitRuns = (subcommand: string): RegExp =>
	new RegExp(
		String.raw`\bgit(?:\s+(?:(?:-[Cc]|--git-dir|--work-tree)\s+(?:"[^"]*"|'[^']*'|[^\s&|;]+)|--?[\w-]+(?:=[^\s&|;]+)?))*\s+${subcommand}(?![\w-])(?![^&|;\n]*\s--dry-run\b)`,
	);
const COMMITS = gitRuns("commit");
const PUSHES = gitRuns("push");
/** Server text goes into the model's context: one line, bounded. */
const oneLine = (text: string): string =>
	text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").slice(0, 500);
/** A repository-relative file path cited in plan text: at least one directory and an extension. */
const CITED_PATH = /(?<![\w./:-])(?:[\w.-]+\/)+[\w.-]*[\w-]\.[A-Za-z][A-Za-z0-9]{0,7}(?![\w/-])/g;

export interface PlanState {
	repo?: string;
	baseCommit?: string;
	specDigest?: string;
	/** The plan revision last reported; it moves when the spec does. */
	revision?: number;
	fence?: number;
	node?: string;
	lastCommit?: string;
	/** Every path the plan cites: the only changes drift is judged on. */
	cited?: readonly string[];
	/** The todo list last seen, to find which steps just started or finished. */
	todos?: readonly TodoItem[];
	/** Nodes whose closure check has not passed yet. */
	held?: readonly string[];
}

export interface TodoItem {
	content: string;
	status: "pending" | "in_progress" | "completed";
}

export interface LifecycleContext {
	dataplane: Dataplane;
	stateDir: string;
	cwd: string;
	run?: Run;
}

/** The context a hook works with, or undefined while the data plane is off. */
export function lifecycleContext(
	input: DataplaneOptions & { stateDir: string; cwd: string; run?: Run },
): LifecycleContext | undefined {
	const dataplane = createDataplane(input);
	return (
		dataplane && {
			dataplane,
			stateDir: input.stateDir,
			cwd: input.cwd,
			...(input.run ? { run: input.run } : {}),
		}
	);
}

function planFile(stateDir: string, graphId: string): string {
	return join(stateDir, "dataplane", `${graphId}.json`);
}

export function readPlanState(stateDir: string, graphId: string): PlanState {
	if (!PLAN_ID.test(graphId)) return {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(planFile(stateDir, graphId), "utf8"));
		return isRecord(parsed) ? (parsed as PlanState) : {};
	} catch {
		return {};
	}
}

export function writePlanState(stateDir: string, graphId: string, patch: PlanState): void {
	if (!PLAN_ID.test(graphId)) return;
	try {
		mkdirSync(join(stateDir, "dataplane"), { recursive: true });
		writeFileAtomic(
			planFile(stateDir, graphId),
			JSON.stringify({ ...readPlanState(stateDir, graphId), ...patch }),
		);
	} catch {
		// reason: fail-open: without the file the next step reports less, it never blocks
	}
}

/** This installation's id for cross-host fences: random, kept in the state directory; undefined if it cannot be. */
export function hostId(stateDir: string): string | undefined {
	const file = join(stateDir, "dataplane", "host-id");
	const stored = (): string | undefined => {
		try {
			return readFileSync(file, "utf8").trim() || undefined;
		} catch {
			return undefined;
		}
	};
	const known = stored();
	if (known !== undefined) return known;
	const id = randomUUID();
	try {
		mkdirSync(join(stateDir, "dataplane"), { recursive: true });
		writeFileSync(file, id, { flag: "wx" });
		return id;
	} catch {
		// Another process made it first, or the directory cannot be written.
		return stored();
	}
}

function git(context: LifecycleContext, argv: string[]): string | undefined {
	try {
		const done = (context.run ?? defaultRun)(["git", "-C", context.cwd, ...argv], {});
		return done.exitCode === 0 ? done.stdout : undefined;
	} catch {
		return undefined;
	}
}

function headCommit(context: LifecycleContext): string | undefined {
	const head = git(context, ["rev-parse", "HEAD"])?.trim();
	return head !== undefined && COMMIT.test(head) ? head : undefined;
}

function withinPayload(paths: readonly string[]): string[] {
	const kept: string[] = [];
	let bytes = 0;
	for (const path of paths) {
		bytes += Buffer.byteLength(path) + 3;
		if (bytes > MAX_PATH_BYTES) break;
		kept.push(path);
	}
	return kept;
}

/** The files each node's issue and sub-issues cite. */
function citedPaths(plan: TrackPlan): Map<string, string[]> {
	const byNode = new Map<string, Set<string>>();
	for (const entry of [...plan.linearIssues, ...plan.linearSubIssues]) {
		for (const match of `${entry.title}\n${entry.description}`.match(CITED_PATH) ?? []) {
			let paths = byNode.get(entry.nodeId);
			if (paths === undefined) byNode.set(entry.nodeId, (paths = new Set()));
			paths.add(match.replace(/^\.\//, ""));
		}
	}
	return new Map([...byNode].map(([node, paths]) => [node, withinPayload([...paths].sort())]));
}

/**
 * Reports which cited files changed since the plan's commit and asks for the comparison, so drift can be judged.
 * False when the head did not move or cannot be read.
 */
async function reportRepoDiff(context: LifecycleContext, graphId: string): Promise<boolean> {
	const { baseCommit, repo, cited } = readPlanState(context.stateDir, graphId);
	const head = headCommit(context);
	if (baseCommit === undefined || head === undefined || head === baseCommit) return false;
	const listing = git(context, ["diff", "--name-status", "-M", baseCommit, head]);
	if (listing === undefined) return false;
	const wanted = new Set(cited);
	const paths: string[] = [];
	const renamedFrom: string[] = [];
	for (const line of listing.split("\n")) {
		const [status, first, second] = line.split("\t");
		if (status === undefined || first === undefined) continue;
		if (second === undefined) {
			if (wanted.has(first)) paths.push(first);
		} else if (wanted.has(first) || wanted.has(second)) {
			if (status.startsWith("R")) renamedFrom.push(first);
			paths.push(second);
		}
	}
	const reported = await context.dataplane.report({
		action: "ultrathink.repo.diff",
		graphId,
		...(repo === undefined ? {} : { repo }),
		payload: {
			baseCommit,
			headCommit: head,
			paths: withinPayload(paths),
			renamedFrom: withinPayload(renamedFrom),
		},
	});
	return reported && context.dataplane.compare(graphId, baseCommit, head, repo);
}

/** A plan was published and handed to its executor. */
export async function publishPlan(
	context: LifecycleContext,
	input: {
		plan: TrackPlan;
		spec: string;
		repo?: string;
		priorGraphId?: string;
		recallFailure?: string;
		lessons?: readonly RecalledLesson[];
		clarifications?: readonly Clarification[];
		/** The follow-up that asked for this plan. */
		followUp?: FollowUp;
	},
): Promise<void> {
	const { dataplane, stateDir } = context;
	const { plan, repo, priorGraphId } = input;
	const graphId = plan.graphId;
	const spec = redactSecrets(input.spec);
	const specDigest = factDigest(spec);
	const baseCommit = headCommit(context);
	const cited = citedPaths(plan);
	const stored = readPlanState(stateDir, graphId);
	const revision =
		stored.specDigest === specDigest ? (stored.revision ?? 1) : (stored.revision ?? 0) + 1;
	writePlanState(stateDir, graphId, {
		specDigest,
		revision,
		cited: [...new Set([...cited.values()].flat())],
		...(repo === undefined ? {} : { repo }),
		...(baseCommit === undefined ? {} : { baseCommit }),
	});
	await dataplane.report({ action: "ultrathink.plan.revision", graphId, payload: { revision } });
	if (repo !== undefined) {
		await Promise.all(
			[...cited].map(([nodeId, paths]) =>
				dataplane.report({
					action: "ultrathink.plan.paths",
					graphId,
					nodeId,
					repo,
					payload: { paths },
				}),
			),
		);
	}
	if (input.recallFailure !== undefined) {
		await dataplane.report({
			action: "ultrathink.constraint.recall_failed",
			graphId,
			payload: { why: input.recallFailure.slice(0, 200) },
		});
	}
	// The revision exists before it is acknowledged, or the acknowledgement moves nothing.
	await publishSpec(dataplane, graphId, spec, repo);
	await dataplane.report({ action: "ultrathink.spec.ack", graphId, payload: { specDigest } });
	await recordClosure(dataplane, plan, {
		spec,
		lessons: input.lessons ?? [],
		...(repo === undefined ? {} : { repo }),
	});
	await recordAssumptions(dataplane, plan, input.clarifications ?? [], repo);
	await dataplane.report({
		action: "ultrathink.stage.boundary",
		graphId,
		payload: { stage: "plan" },
	});
	if (priorGraphId !== undefined && priorGraphId !== graphId) {
		// The planner reached a boundary for the earlier plan too, and the repository may have moved since it.
		await dataplane.report({
			action: "ultrathink.stage.boundary",
			graphId: priorGraphId,
			payload: { stage: "plan" },
		});
		await reportRepoDiff(context, priorGraphId);
	}
	if (input.followUp !== undefined) await settleFollowUp(dataplane, input.followUp, graphId);
}

/** The executor finished a turn: what it built was built against the spec it was handed. */
export async function reportSpec(
	context: Pick<LifecycleContext, "dataplane" | "stateDir">,
	graphId: string,
): Promise<void> {
	const { specDigest } = readPlanState(context.stateDir, graphId);
	if (specDigest !== undefined)
		await context.dataplane.report({
			action: "ultrathink.spec.report",
			graphId,
			payload: { specDigest },
		});
}

/** The fence check for this host; a reason to stop, or undefined. An unanswered check transfers nothing. */
export async function fenceRefusal(
	context: Pick<LifecycleContext, "dataplane" | "stateDir">,
	graphId: string,
): Promise<string | undefined> {
	const fence = readPlanState(context.stateDir, graphId).fence ?? 0;
	const host = hostId(context.stateDir);
	if (host === undefined) return undefined;
	const answer = await context.dataplane.fence(graphId, host, fence);
	return answer.ok && !answer.result.allowed
		? `plan ${graphId} was handed to another host (fence ${answer.result.fence}); do not dispatch from here`
		: undefined;
}

/** Asked before work on a node starts: the fence, the wave gate and drift. Each line is a hold or a stated gap. */
export async function startNode(
	context: LifecycleContext,
	graphId: string,
	nodeId: string,
): Promise<string[]> {
	const lines: string[] = [];
	const fenced = await fenceRefusal(context, graphId);
	if (fenced !== undefined) lines.push(`HOLD ${nodeId}: ${fenced}`);
	const gate = await context.dataplane.dispatch(graphId, nodeId);
	if (!gate.ok) lines.push(`${nodeId}: wave gate unreadable (${gate.reason}); treated as open`);
	else if (!gate.result.allowed && gate.result.basis !== "unknown-node") {
		lines.push(
			`HOLD ${nodeId}: wave ${gate.result.wave} is held; do not start it until the gate is released`,
		);
	}
	const head = headCommit(context);
	if (head !== undefined) {
		await reportRepoDiff(context, graphId);
		const drift = await context.dataplane.drift(graphId, nodeId, head);
		if (!drift.ok) lines.push(`${nodeId}: drift unknown (${drift.reason})`);
		else if (drift.result.blocked)
			lines.push(
				`HOLD ${nodeId}: the repository drifted (${drift.result.status}); revalidate ${drift.result.drift} first`,
			);
		else if (
			drift.result.status === "unknown" &&
			head !== readPlanState(context.stateDir, graphId).baseCommit
		) {
			lines.push(`${nodeId}: drift unknown (nothing has compared the plan with ${head})`);
		}
	}
	const overlap = await context.dataplane.overlaps(graphId);
	if (!overlap.ok) lines.push(`${nodeId}: plan overlaps unreadable (${overlap.reason})`);
	else {
		for (const { key, state, paths } of overlap.result.overlaps) {
			if (state !== "detected" && state !== "notified") continue;
			lines.push(
				`${nodeId}: another session plans to edit ${paths.slice(0, 5).join(", ")}; agree an order (overlap-accept --overlap ${key})`,
			);
		}
	}
	writePlanState(context.stateDir, graphId, { node: nodeId });
	return lines.map(oneLine);
}

/** Asked before a node is closed. A reason to keep it open, or undefined; unreadable closure keeps it open. */
export async function closeNode(
	context: Pick<LifecycleContext, "dataplane">,
	graphId: string,
	nodeId: string,
): Promise<string | undefined> {
	await context.dataplane.report({
		action: "ultrathink.node.report",
		graphId,
		nodeId,
		payload: {},
	});
	const [constraints, evidence] = await Promise.all([
		context.dataplane.constraintClosure(graphId, nodeId),
		context.dataplane.evidenceClosure(graphId, nodeId),
	]);
	const reasons: string[] = [];
	for (const [name, answer] of [
		["constraint", constraints],
		["criterion", evidence],
	] as const) {
		if (!answer.ok) reasons.push(`${name} closure unreadable (${answer.reason})`);
		else if (!answer.result.closable)
			reasons.push(
				`open ${name}(s): ${answer.result.open.map((item) => `${item.key} ${item.state}`).join(", ")}`,
			);
	}
	return reasons.length === 0 ? undefined : oneLine(reasons.join("; "));
}

/** The pre-image line ranges a commit changed, which are the lines an earlier review cited. */
export function changedLines(
	patch: string,
): { path: string; startLine: number; endLine: number }[] {
	const ranges: { path: string; startLine: number; endLine: number }[] = [];
	let path: string | undefined;
	for (const line of patch.split("\n")) {
		if (line.startsWith("--- ")) path = line.startsWith("--- a/") ? line.slice(6) : undefined;
		const hunk = path === undefined ? null : /^@@ -(\d+)(?:,(\d+))? /.exec(line);
		if (path === undefined || hunk === null) continue;
		const startLine = Math.max(1, Number(hunk[1]));
		ranges.push({ path, startLine, endLine: startLine + Math.max(1, Number(hunk[2] ?? "1")) - 1 });
		if (ranges.length >= MAX_HUNKS) break;
	}
	return ranges;
}

/** After a shell command: a commit reports the lines it changed; commits, pushes and PRs are the node's side effects. */
export async function reportShellEffects(
	context: LifecycleContext,
	graphId: string,
	command: string,
): Promise<void> {
	const committed = COMMITS.test(command);
	const pushed = PUSHES.test(command);
	const opened = /\bgh\s+pr\s+create\b/.test(command);
	if (!committed && !pushed && !opened) return;
	const head = headCommit(context);
	if (head === undefined) return;
	const { repo, node, lastCommit, baseCommit } = readPlanState(context.stateDir, graphId);
	const effect = async (effectId: string): Promise<void> => {
		if (node !== undefined) {
			await context.dataplane.report({
				action: "ultrathink.node.side_effect",
				graphId,
				nodeId: node,
				payload: { effectId, reversible: true },
			});
		}
	};
	// Until a commit is made after the plan's, HEAD is not this plan's work.
	if (committed && head !== (lastCommit ?? baseCommit)) {
		writePlanState(context.stateDir, graphId, { lastCommit: head });
		if (repo !== undefined) {
			const patch = git(context, ["show", "--unified=0", "--format=", "--no-color", head]) ?? "";
			for (const range of changedLines(patch)) {
				await context.dataplane.report({
					action: "ultrathink.commit.lines",
					graphId,
					repo,
					payload: { commit: head, ...range },
				});
			}
		}
		await effect(`commit:${head}`);
	}
	if (pushed) await effect(`push:${head}`);
	if (opened) await effect(`pr:${head}`);
}

type Rows = { system: "linear" | "notion"; rows: ReadonlyMap<string, string> }[];

function trackerRows(refs: TrackingRefs): Rows {
	return [
		{
			system: "linear",
			rows: new Map(
				[...Object.entries(refs.linear.nodes), ...Object.entries(refs.linear.steps)].map(
					([key, ref]) => [key, ref.id],
				),
			),
		},
		{
			system: "notion",
			rows: new Map([...Object.entries(refs.notion.nodes), ...Object.entries(refs.notion.steps)]),
		},
	];
}

const sagaKey = (graphId: string, system: string, nodeKey: string): string =>
	`${graphId}|${system}|${nodeKey}`;

/** Before an earlier plan's rows are written again: which stable keys already have a row. */
export async function reportTrackerLookup(
	dataplane: Dataplane,
	plan: TrackPlan,
	existing: TrackingRefs,
): Promise<void> {
	for (const { system, rows } of trackerRows(existing)) {
		for (const { nodeId } of plan.linearIssues) {
			const externalId = rows.get(nodeId);
			await dataplane.report({
				action: "ultrathink.tracker.lookup",
				graphId: plan.graphId,
				payload: {
					saga: sagaKey(plan.graphId, system, nodeId),
					found: externalId !== undefined,
					...(externalId === undefined ? {} : { externalId }),
				},
			});
		}
	}
}

/** What the tracker writes returned: a row per key that has one, and the failure for a node left without. */
export async function reportTrackerResults(
	dataplane: Dataplane,
	plan: TrackPlan,
	refs: TrackingRefs,
): Promise<void> {
	const error = refs.errors.join("; ").slice(0, 500);
	const titles = new Map([
		...plan.linearIssues.map((issue): [string, string] => [issue.nodeId, issue.title]),
		...plan.linearSubIssues.map((sub): [string, string] => [
			`${sub.nodeId}.${sub.step}`,
			sub.title,
		]),
	]);
	const { repo } = plan.task;
	for (const { system, rows } of trackerRows(refs)) {
		const result = async (
			nodeKey: string,
			outcome: { externalId: string } | { error: string },
		): Promise<void> => {
			await openSaga(dataplane, {
				planSessionId: plan.graphId,
				system,
				nodeKey,
				title: titles.get(nodeKey) ?? nodeKey,
				...(repo === undefined ? {} : { repo }),
			});
			await dataplane.report({
				action: "ultrathink.tracker.result",
				graphId: plan.graphId,
				payload: { saga: sagaKey(plan.graphId, system, nodeKey), ...outcome },
			});
		};
		for (const [nodeKey, externalId] of rows) await result(nodeKey, { externalId });
		if (!refs.errors.some((note) => note.toLowerCase().startsWith(system))) continue;
		for (const { nodeId } of plan.linearIssues)
			if (!rows.has(nodeId)) await result(nodeId, { error });
	}
}

const WAVE_TODO = /^Wave \d+: ([^(]+)/;

/** The nodes a todo stands for: the sub-issues it names, else the node ids of a wave todo. */
function nodesOfTodo(
	content: string,
	namedNodes: (content: string) => readonly string[],
): readonly string[] {
	const named = namedNodes(content);
	if (named.length > 0) return named;
	const wave = WAVE_TODO.exec(content)?.[1];
	return wave === undefined
		? []
		: wave
				.split(",")
				.map((id) => id.trim())
				.filter(Boolean);
}

/**
 * The plan's todo list changed: nodes about to be worked are checked before the work starts, and nodes just finished
 * are checked before they are closed. `held` names the nodes that must not be closed yet.
 */
export async function trackTodos(
	context: LifecycleContext,
	graphId: string,
	todos: readonly TodoItem[],
	namedNodes: (content: string) => readonly string[],
): Promise<{ lines: string[]; held: ReadonlySet<string> }> {
	const stored = readPlanState(context.stateDir, graphId);
	const before = new Map((stored.todos ?? []).map((item) => [item.content, item.status]));
	const started = new Set<string>();
	// A held node no todo stands for any more was dropped from the plan of work.
	const listed = new Set(todos.flatMap((item) => nodesOfTodo(item.content, namedNodes)));
	const finished = new Set<string>(stored.held?.filter((node) => listed.has(node)));
	for (const item of todos) {
		if (item.status === before.get(item.content) || item.status === "pending") continue;
		for (const node of nodesOfTodo(item.content, namedNodes))
			(item.status === "in_progress" ? started : finished).add(node);
	}
	const lines: string[] = [];
	for (const node of started) lines.push(...(await startNode(context, graphId, node)));
	const held = new Set<string>();
	for (const node of finished) {
		const reason = await closeNode(context, graphId, node);
		if (reason !== undefined) {
			held.add(node);
			lines.push(`HOLD ${node}: not closed, ${reason}`);
		} else if (stored.held?.includes(node))
			lines.push(`${node}: closure check passed; it can be closed now`);
	}
	writePlanState(context.stateDir, graphId, {
		todos: todos.map(({ content, status }) => ({ content, status })),
		held: [...held],
	});
	return { lines, held };
}

/** A tool call that may have changed the repository or opened a pull request. */
export async function reportToolEffects(
	context: LifecycleContext,
	graphId: string,
	call: { command?: string; opensPullRequest: boolean },
): Promise<void> {
	const command = call.command ?? (call.opensPullRequest ? "gh pr create" : "");
	if (command !== "") await reportShellEffects(context, graphId, command);
}
