// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The run records behind `bin/ultrathink-duet`. Every run owns one directory, `<root>/<runId>/`:
 *
 *   run.json      status, project, host, commits and the worker that holds the run
 *   request.txt   the request as planned, with secrets masked
 *   events.jsonl  every status change and model call, append-only
 *   answers/      model answers (duet-journal.ts)
 *   decisions/    Jev responses (grokbot.ts)
 *   state/        the planner's own session record and spec
 *   plan.md       the finished plan
 *
 * A worker that dies cannot say so. `run.json` therefore names the worker's process, and a run whose worker is gone
 * reads as `held`, which `resume` picks up. Writers hold the run's lock; readers do not.
 */
import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	fstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { withFileLock, writeFileAtomic } from "../claude/atomic.ts";
import { CLI_LOCK } from "../claude/state.ts";
import { redactSecretShapes } from "../redact.ts";
import { isRecord } from "../shared.ts";
import { processIdentity } from "../swarm/lane.ts";
import type { Checkout } from "./duet-checkout.ts";
import type { CallEvent } from "./duet-journal.ts";
import { type PendingOwner, processAlive } from "./grokbot.ts";
import type { HostId } from "./types.ts";

const STATUSES = [
	"queued",
	"running",
	"held",
	"planned",
	"skipped",
	"failed",
	"cancelled",
] as const;
type DuetStatus = (typeof STATUSES)[number];

const OPEN: ReadonlySet<DuetStatus> = new Set(["queued", "running", "held"]);

/** A run that can still produce its plan. The same request on the same project joins it. */
export function isOpen(run: Pick<DuetRun, "status">): boolean {
	return OPEN.has(run.status);
}

/** How long a queued run may wait for its worker before it reads as held. */
const QUEUE_GRACE_MS = 60_000;

export type LaunchMode = "foreground" | "systemd" | "process";

export interface DuetRun {
	version: 1;
	runId: string;
	status: DuetStatus;
	/** Why the run is held, skipped or failed. */
	reason?: string;
	createdAt: string;
	updatedAt: string;
	/** Digest of the project folder and the request: the identity a repeated `start` is matched on. */
	requestDigest: string;
	/** Secrets were masked in the stored request; the plan is made from the masked text. */
	requestMasked: boolean;
	host: HostId;
	project: { path: string; commit?: string; branch?: string };
	/** The ultrathink checkout that last worked on the run. */
	ultrathink: Checkout;
	allowOffMain: boolean;
	launch?: { mode: LaunchMode; unit?: string };
	/** The process that holds the run. A cancelled run keeps it, so a repeated `cancel` can still stop it. */
	worker?: PendingOwner;
	plan?: { statePath: string; specPath: string; warnings: string[] };
}

export type DuetEvent = { at: string } & (
	| CallEvent
	| { type: "status"; from: DuetStatus | null; to: DuetStatus; reason?: string }
	| { type: "engine"; label: string }
	| { type: "checkout-changed"; from: string; to: string }
	| { type: "answers"; count: number }
);
type NewEvent = DuetEvent extends infer E ? (E extends DuetEvent ? Omit<E, "at"> : never) : never;

/** A command that cannot go on for a reason the caller can act on; printed without a stack. */
export class DuetError extends Error {}

const RUN_ID = /^duet-[0-9a-z]{6,12}-[0-9a-f]{8}$/;

/** `<state home>/ultrathink-duet/runs`, or `runs` inside `ULTRATHINK_STATE_DIR` when that is set. */
export function duetRoot(env: Record<string, string | undefined> = process.env): string {
	const override = env.ULTRATHINK_STATE_DIR?.trim();
	if (override) return join(override, "runs");
	const base = env.XDG_STATE_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".local", "state");
	return join(base, "ultrathink-duet", "runs");
}

/** The run's directory. A run id comes from the command line, so any other shape is refused before a path is built. */
export function runDir(root: string, runId: string): string {
	if (!RUN_ID.test(runId)) throw new DuetError(`not a run id: ${JSON.stringify(runId)}`);
	return join(root, runId);
}

const runFile = (dir: string): string => join(dir, "run.json");

export function readRun(root: string, runId: string): DuetRun {
	const dir = runDir(root, runId);
	if (!existsSync(runFile(dir))) throw new DuetError(`no run ${runId}`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(runFile(dir), "utf8"));
	} catch {
		parsed = undefined;
	}
	if (
		!isRecord(parsed) ||
		parsed.version !== 1 ||
		parsed.runId !== runId ||
		!STATUSES.includes(parsed.status as DuetStatus)
	)
		throw new DuetError(`run ${runId} has an unreadable run.json`);
	return parsed as unknown as DuetRun;
}

export function readRequest(root: string, runId: string): string {
	return readFileSync(join(runDir(root, runId), "request.txt"), "utf8");
}

export function planPath(root: string, runId: string): string {
	return join(runDir(root, runId), "plan.md");
}

/** The run as it stands now: a recorded worker that is gone, or that never came, holds the run. */
export function settled(run: DuetRun, now = Date.now()): DuetRun {
	if (run.status === "running" && !(run.worker && processAlive(run.worker)))
		return { ...run, status: "held", reason: "interrupted: the worker is gone" };
	if (run.status === "queued" && now - Date.parse(run.updatedAt) > QUEUE_GRACE_MS)
		return { ...run, status: "held", reason: "interrupted: no worker picked the run up" };
	return run;
}

function endsMidLine(path: string): boolean {
	if (!existsSync(path)) return false;
	const fd = openSync(path, "r");
	try {
		const { size } = fstatSync(fd);
		if (size === 0) return false;
		const last = Buffer.alloc(1);
		readSync(fd, last, 0, 1, size - 1);
		return last.toString() !== "\n";
	} finally {
		closeSync(fd);
	}
}

/** Appends one event. A line cut short by a kill is closed first, so it can never swallow the next one. */
export function appendEvent(root: string, runId: string, event: NewEvent): void {
	const path = join(runDir(root, runId), "events.jsonl");
	const line = `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;
	appendFileSync(path, endsMidLine(path) ? `\n${line}` : line, { mode: 0o600 });
}

/** Every readable event, oldest first; a line cut short by a kill is skipped. */
export function readEvents(root: string, runId: string): DuetEvent[] {
	const path = join(runDir(root, runId), "events.jsonl");
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.flatMap((line) => {
			try {
				const event: unknown = JSON.parse(line);
				return isRecord(event) && typeof event.type === "string" ? [event as DuetEvent] : [];
			} catch {
				// reason: the line a killed worker was writing; every whole line around it still counts
				return [];
			}
		});
}

function save(root: string, before: DuetRun | undefined, next: DuetRun): DuetRun {
	const run: DuetRun = { ...next, updatedAt: new Date().toISOString() };
	writeFileAtomic(runFile(runDir(root, run.runId)), `${JSON.stringify(run, null, 2)}\n`);
	if (before?.status !== run.status)
		appendEvent(root, run.runId, {
			type: "status",
			from: before?.status ?? null,
			to: run.status,
			...(run.reason ? { reason: run.reason } : {}),
		});
	return run;
}

/** Reads the run, lets `change` decide on its current state, and saves the result, all under the run's lock. */
export function updateRun(
	root: string,
	runId: string,
	change: (current: DuetRun) => DuetRun,
): DuetRun {
	return withFileLock(
		runFile(runDir(root, runId)),
		() => {
			const current = settled(readRun(root, runId));
			const next = change(current);
			return next === current ? current : save(root, current, next);
		},
		CLI_LOCK,
	);
}

/** Every run, newest first. An unreadable one is listed by id, never dropped. */
export function listRuns(root: string): { runs: DuetRun[]; unreadable: string[] } {
	const runs: DuetRun[] = [];
	const unreadable: string[] = [];
	for (const name of existsSync(root) ? readdirSync(root) : []) {
		if (!RUN_ID.test(name)) continue;
		try {
			runs.push(settled(readRun(root, name)));
		} catch {
			unreadable.push(name);
		}
	}
	runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId));
	return { runs, unreadable };
}

/** Creates a queued run, or returns the open one for the same project and request. */
export function createRun(
	root: string,
	input: Pick<DuetRun, "host" | "project" | "ultrathink" | "allowOffMain"> & { request: string },
): { run: DuetRun; existing: boolean } {
	const { request: raw, ...fields } = input;
	const request = redactSecretShapes(raw);
	const requestDigest = createHash("sha256")
		.update(fields.project.path)
		.update("\u0000")
		.update(request)
		.digest("hex");
	// One lock for the whole root: two starts at once must not both find no open run.
	return withFileLock(
		join(root, "start"),
		() => {
			const open = listRuns(root).runs.find(
				(run) => run.requestDigest === requestDigest && isOpen(run),
			);
			if (open) return { run: open, existing: true };
			const runId = `duet-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
			writeFileAtomic(join(runDir(root, runId), "request.txt"), request);
			const at = new Date().toISOString();
			const run = save(root, undefined, {
				version: 1,
				runId,
				status: "queued",
				createdAt: at,
				updatedAt: at,
				requestDigest,
				requestMasked: request !== raw,
				...fields,
			});
			return { run, existing: false };
		},
		{ ...CLI_LOCK, createParent: true },
	);
}

/** Makes this process the run's worker. Refused while another worker is alive and once the run is over. */
export function claimRun(root: string, runId: string, ultrathink: Checkout): DuetRun {
	const worker: PendingOwner = {
		pid: process.pid,
		startTime: processIdentity(process.pid) ?? "",
		run: randomBytes(8).toString("hex"),
	};
	let previous: Checkout | undefined;
	const run = updateRun(root, runId, (current) => {
		if (current.status === "running")
			throw new DuetError(`run ${runId} is already being worked on (pid ${current.worker?.pid})`);
		if (!isOpen(current))
			throw new DuetError(`run ${runId} is ${current.status}; start the request again`);
		previous = current.ultrathink;
		const { reason: _held, ...rest } = current;
		return { ...rest, status: "running", worker, ultrathink };
	});
	const [from, to] = [previous?.commit ?? "unknown", ultrathink.commit ?? "unknown"];
	if (from !== to) appendEvent(root, runId, { type: "checkout-changed", from, to });
	return run;
}

/** Whether the worker that claimed the run still holds it. A cancel or a later claim ends that. */
export function stillHeldBy(run: DuetRun, claimed: DuetRun): boolean {
	return run.status === "running" && run.worker?.run === claimed.worker?.run;
}

/** Ends the worker's hold on the run. A run cancelled or taken over in the meantime keeps its newer state. */
export function finishRun(
	root: string,
	claimed: DuetRun,
	outcome: Pick<DuetRun, "status" | "reason" | "plan">,
): DuetRun {
	return updateRun(root, claimed.runId, (current) => {
		if (!stillHeldBy(current, claimed)) return current;
		const { worker: _done, ...rest } = current;
		return { ...rest, ...outcome };
	});
}
