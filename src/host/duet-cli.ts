// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * `bin/ultrathink-duet`: planning for a caller with no prompt hook that reaches this machine through a connector, such
 * as Claude Duet. The caller holds no state. Any session can read a run, answer its questions or resume it by its id.
 *
 * `result` prints the plan as text; everything else prints JSON, one object per line. Exit codes: 0 done, 1 refused or
 * failed, 2 wrong usage, 3 no plan yet.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import type { SessionRecord } from "../claude/state.ts";
import type { Clarification } from "../hitl/types.ts";
import { redactSecrets, redactSecretShapes } from "../redact.ts";
import { installChildReaper } from "../resilience/child.ts";
import { sleep } from "../resilience/sleep.ts";
import { errorMessage, isDirectory } from "../shared.ts";
import { detectHost } from "./detect.ts";
import { type Checkout, headOf, ultrathinkCheckout } from "./duet-checkout.ts";
import { launchWorker, unitName } from "./duet-detach.ts";
import { maskTokens, storedAnswers } from "./duet-journal.ts";
import { workRun } from "./duet-plan.ts";
import {
	appendEvent,
	createRun,
	DuetError,
	type DuetEvent,
	type DuetRun,
	duetRoot,
	isOpen,
	listRuns,
	planPath,
	readEvents,
	readRun,
	runDir,
	settled,
	updateRun,
} from "./duet-run.ts";
import { processAlive } from "./grokbot.ts";
import { parseAnswersInput, recordAnswers } from "./grokbot-hitl.ts";
import { HOSTS, isHostId } from "./types.ts";

const USAGE = `usage: ultrathink-duet <command>
  start --project DIR (--request-file F | --stdin) [--host H] [--detach] [--allow-off-main]
                             plan a request; prints the run id before any model call
  resume RUN [--detach] [--allow-off-main]   go on with a held run; stored model answers are not asked again
  status RUN                 state, model calls and open questions
  result RUN [--json]        the finished plan
  answers RUN (--file F | --stdin)           record answers: {"answers":{"q1":"..."}}
  cancel RUN                 stop a run for good
  list [--project DIR] [--open]              runs on this machine, newest first
  --host H     whose model route plans: ${HOSTS.filter((host) => host !== "omp").join(", ")} (default: detected)
  --detach     work in the background as the user unit ut-RUN, or as a detached process without systemd`;

const EXIT = { ok: 0, refused: 1, usage: 2, notReady: 3 } as const;
/** How long `cancel` waits for the worker to go before it reports it as still running. */
const CANCEL_WAIT_MS = 5_000;

/** Wrong arguments: the message is printed with exit code 2. */
class UsageError extends Error {}

interface Context {
	root: string;
	env: NodeJS.ProcessEnv;
	/** Root of the ultrathink checkout this CLI runs from. */
	home: string;
	/** Writes one line and resolves once it has left the process. */
	print: (text: string) => Promise<void>;
}

type Command = (args: string[], context: Context) => Promise<number>;

function parse<T extends NonNullable<ParseArgsConfig["options"]>>(
	args: string[],
	options: T,
	runId: boolean,
) {
	try {
		const parsed = parseArgs({ args, options, allowPositionals: true, strict: true });
		if (parsed.positionals.length !== (runId ? 1 : 0))
			throw new Error(
				runId ? "exactly one run id is needed" : `unexpected ${parsed.positionals[0]}`,
			);
		return { flags: parsed.values, runId: parsed.positionals[0] ?? "" };
	} catch (error) {
		throw new UsageError(errorMessage(error));
	}
}

async function readInput(file: string | undefined, stdin: boolean | undefined): Promise<string> {
	if ((file === undefined) === !stdin) throw new UsageError("give either a file or --stdin");
	return file === undefined
		? await new Response(Bun.stdin.stream()).text()
		: readFileSync(resolve(file), "utf8");
}

/** The checkout to run, or a refusal: a plan must not depend on whatever branch someone left checked out here. */
function trustedCheckout(home: string, allowOffMain: boolean): Checkout {
	const checkout = ultrathinkCheckout(home);
	if (checkout.onMain === false && !allowOffMain)
		throw new DuetError(
			`this ultrathink checkout is on ${checkout.branch ?? checkout.commit}, not main; check out main, or pass --allow-off-main to use it as it is`,
		);
	return checkout;
}

function checkoutWarnings(checkout: Checkout): string[] {
	if (checkout.commit === undefined)
		return ["this ultrathink copy has no git history, so its version is unknown"];
	return [
		...(checkout.onMain ? [] : [`ultrathink runs from ${checkout.branch ?? "a commit"}, not main`]),
		...(checkout.modified ? ["the ultrathink checkout has uncommitted changes"] : []),
	];
}

function readRecord(run: DuetRun): SessionRecord | undefined {
	return run.plan
		? (JSON.parse(readFileSync(run.plan.statePath, "utf8")) as SessionRecord)
		: undefined;
}

function questionView(item: Clarification) {
	const { id, question, why, options, blocking } = item;
	return { id, question, why, options, blocking, default: item.default };
}

function openQuestions(run: DuetRun) {
	return (readRecord(run)?.clarifications ?? [])
		.filter((item) => item.answer === undefined)
		.map(questionView);
}

/** Calls the last worker started and never finished. A kill loses exactly these. */
function unfinishedCalls(events: readonly DuetEvent[]): number {
	const claimed = events.findLastIndex(
		(event) => event.type === "status" && event.to === "running",
	);
	return events.slice(claimed + 1).reduce((open, event) => {
		if (event.type === "call-started") return open + 1;
		return event.type === "call-stored" || event.type === "call-failed" ? open - 1 : open;
	}, 0);
}

const NEXT: Partial<Record<DuetRun["status"], string>> = {
	queued: "status",
	running: "status",
	held: "resume",
	planned: "result",
};

function statusView(root: string, run: DuetRun) {
	const events = readEvents(root, run.runId);
	const last = events.findLast((event) => event.type.startsWith("call-"));
	const next = NEXT[run.status];
	return {
		runId: run.runId,
		status: run.status,
		...(run.reason ? { reason: run.reason } : {}),
		host: run.host,
		project: run.project,
		ultrathink: run.ultrathink,
		createdAt: run.createdAt,
		updatedAt: last && last.at > run.updatedAt ? last.at : run.updatedAt,
		...(run.launch ? { launch: run.launch } : {}),
		modelCalls: {
			answered: storedAnswers(runDir(root, run.runId)),
			[run.status === "running" ? "inFlight" : "interrupted"]: unfinishedCalls(events),
		},
		...(last && "stage" in last ? { lastCall: { stage: last.stage, node: last.nodeId } } : {}),
		...(run.plan ? { warnings: run.plan.warnings, questions: openQuestions(run) } : {}),
		...(run.requestMasked ? { note: "secrets in the request were masked before planning" } : {}),
		...(next ? { next: `ultrathink-duet ${next} ${run.runId}` } : {}),
	};
}

const line = (value: unknown): string => JSON.stringify(value);

function exitFor(run: DuetRun): number {
	if (run.status === "planned" || run.status === "skipped") return EXIT.ok;
	return run.status === "failed" || run.status === "cancelled" ? EXIT.refused : EXIT.notReady;
}

/** Works the run in this process, or hands it to a detached worker. */
async function work(
	context: Context,
	run: DuetRun,
	options: { detach: boolean; allowOffMain: boolean; checkout: Checkout },
): Promise<number> {
	const { root, env, home, print } = context;
	const { runId } = run;
	const warnings = checkoutWarnings(options.checkout);
	if (options.detach) {
		// A resumed run waits for its worker as a new one does, and keeps the owner's leave to run off main.
		updateRun(root, runId, (current) => {
			if (current.status !== "held" && current.status !== "queued")
				throw new DuetError(`run ${runId} is ${current.status}`);
			const { reason: _held, ...rest } = current;
			return { ...rest, status: "queued", allowOffMain: options.allowOffMain };
		});
		const { withheld, ...launch } = launchWorker({ home, runId, project: run.project.path, env });
		updateRun(root, runId, (current) => ({ ...current, launch }));
		if (withheld.length > 0)
			warnings.push(`not passed to the background unit: ${withheld.join(", ")}`);
		if (launch.mode === "process")
			warnings.push(
				"no user systemd manager: a restart of the service that started this can stop the run; resume continues it",
			);
		await print(line({ runId, status: "queued", launch, warnings }));
		return EXIT.ok;
	}
	installChildReaper({ signals: true });
	const done = await workRun(root, runId, {
		checkout: options.checkout,
		env,
		onClaimed: () => print(line({ runId, status: "running", warnings })),
	});
	await print(line(statusView(root, done)));
	return exitFor(done);
}

const start: Command = async (args, context) => {
	const { flags } = parse(
		args,
		{
			project: { type: "string" },
			"request-file": { type: "string" },
			stdin: { type: "boolean" },
			host: { type: "string" },
			detach: { type: "boolean" },
			"allow-off-main": { type: "boolean" },
		},
		false,
	);
	const { root, env, home, print } = context;
	const project = resolve(flags.project ?? process.cwd());
	if (!isDirectory(project)) throw new UsageError(`--project is not a folder: ${project}`);
	const host = flags.host ?? detectHost(env);
	// Omp plans on its live session's model, which no other process can reach.
	if (!isHostId(host) || host === "omp") throw new UsageError(`--host cannot be ${host}`);
	const request = await readInput(flags["request-file"], flags.stdin);
	if (!request.trim()) throw new UsageError("the request is empty");
	const allowOffMain = flags["allow-off-main"] ?? false;
	const checkout = trustedCheckout(home, allowOffMain);
	const path = realpathSync(project);
	const { run, existing } = createRun(root, {
		host,
		project: { path, ...headOf(path) },
		ultrathink: checkout,
		allowOffMain,
		request,
	});
	if (existing) {
		await print(line({ existing: true, ...statusView(root, run) }));
		return EXIT.ok;
	}
	return await work(context, run, { detach: flags.detach ?? false, allowOffMain, checkout });
};

const resume: Command = async (args, context) => {
	const { flags, runId } = parse(
		args,
		{ detach: { type: "boolean" }, "allow-off-main": { type: "boolean" } },
		true,
	);
	const run = settled(readRun(context.root, runId));
	if (run.status !== "held" && run.status !== "queued") {
		await context.print(line(statusView(context.root, run)));
		return exitFor(run);
	}
	const allowOffMain = flags["allow-off-main"] ?? run.allowOffMain;
	const checkout = trustedCheckout(context.home, allowOffMain);
	return await work(context, run, { detach: flags.detach ?? false, allowOffMain, checkout });
};

const status: Command = async (args, { root, print }) => {
	const { runId } = parse(args, {}, true);
	await print(line(statusView(root, settled(readRun(root, runId)))));
	return EXIT.ok;
};

const result: Command = async (args, { root, print }) => {
	const { flags, runId } = parse(args, { json: { type: "boolean" } }, true);
	const run = settled(readRun(root, runId));
	const record = readRecord(run);
	if (run.status !== "planned" || !record) {
		await print(line(statusView(root, run)));
		return exitFor(run) === EXIT.ok ? EXIT.refused : exitFor(run);
	}
	const given = (record.clarifications ?? []).filter((item) => item.source === "user");
	const answered = given.map((item) => `- ${item.question}\n  Answer: ${item.answer}`);
	const plan = maskTokens(
		[
			readFileSync(planPath(root, runId), "utf8").trimEnd(),
			// The plan was written before these came in, and it still names the defaults they replace.
			...(answered.length > 0
				? [`## Answers from the user (they replace the defaults above)\n\n${answered.join("\n")}`]
				: []),
		].join("\n\n"),
	);
	await print(flags.json ? line({ ...statusView(root, run), ...run.plan, plan }) : plan);
	return EXIT.ok;
};

const answers: Command = async (args, { root, print }) => {
	const { flags, runId } = parse(
		args,
		{ file: { type: "string" }, stdin: { type: "boolean" } },
		true,
	);
	const raw = await readInput(flags.file, flags.stdin);
	const run = settled(readRun(root, runId));
	if (run.status !== "planned" || !run.plan)
		throw new DuetError(`run ${runId} is ${run.status}; questions exist once it is planned`);
	let input: ReturnType<typeof parseAnswersInput>;
	try {
		input = parseAnswersInput(JSON.parse(raw));
	} catch (error) {
		throw new UsageError(`the answers are not usable: ${errorMessage(error)}`);
	}
	const outcome = recordAnswers(run.plan.statePath, {
		answers: Object.fromEntries(
			Object.entries(input.answers ?? {}).map(([id, text]) => [id, redactSecretShapes(text)]),
		),
		...(input.response ? { response: redactSecretShapes(input.response) } : {}),
	});
	if (outcome.unknownIds.length > 0)
		throw new DuetError(`no such question: ${outcome.unknownIds.join(", ")}; nothing was recorded`);
	if (outcome.refused) throw new DuetError(outcome.refused);
	appendEvent(root, runId, { type: "answers", count: outcome.matched.length });
	await print(line({ runId, recorded: outcome.matched.length, questions: openQuestions(run) }));
	return EXIT.ok;
};

const cancel: Command = async (args, { root, print }) => {
	const { runId } = parse(args, {}, true);
	let worker: DuetRun["worker"];
	const run = updateRun(root, runId, (current) => {
		if (current.status === "cancelled") return current;
		if (!isOpen(current)) throw new DuetError(`run ${runId} is already ${current.status}`);
		// The worker loses the run here: whatever it still finishes is not recorded, and it starts no further call.
		const { worker: holder, reason: _held, ...rest } = current;
		worker = holder;
		return { ...rest, status: "cancelled" };
	});
	let stopped = true;
	if (worker && processAlive(worker)) {
		process.kill(worker.pid, "SIGTERM");
		const deadline = Date.now() + CANCEL_WAIT_MS;
		while (processAlive(worker) && Date.now() < deadline) await sleep(50);
		stopped = !processAlive(worker);
	}
	await print(
		line({
			runId,
			status: run.status,
			stopped,
			...(stopped ? {} : { note: `still running: pid ${worker?.pid}, unit ${unitName(runId)}` }),
		}),
	);
	return EXIT.ok;
};

const list: Command = async (args, { root, print }) => {
	const { flags } = parse(args, { project: { type: "string" }, open: { type: "boolean" } }, false);
	const wanted = flags.project === undefined ? undefined : resolve(flags.project);
	const project = wanted && existsSync(wanted) ? realpathSync(wanted) : wanted;
	const { runs, unreadable } = listRuns(root);
	for (const run of runs) {
		if (project !== undefined && run.project.path !== project) continue;
		if (flags.open && !isOpen(run)) continue;
		const { runId, reason, createdAt, host } = run;
		await print(
			line({ runId, status: run.status, reason, createdAt, host, project: run.project.path }),
		);
	}
	for (const runId of unreadable) await print(line({ runId, status: "unreadable" }));
	return EXIT.ok;
};

const COMMANDS: Record<string, Command> = { start, resume, status, result, answers, cancel, list };

/** Writes through the file descriptor: `process.exit` after a buffered write would cut a long plan off at the pipe. */
async function printLine(text: string): Promise<void> {
	await Bun.write(Bun.stdout, `${text}\n`);
}

export async function main(argv: string[], context: Context): Promise<number> {
	const [name, ...args] = argv;
	const command = name && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
	if (!command) {
		await context.print(USAGE);
		return name === undefined || name === "help" || name === "--help" ? EXIT.ok : EXIT.usage;
	}
	try {
		return await command(args, context);
	} catch (error) {
		if (!(error instanceof DuetError) && !(error instanceof UsageError)) throw error;
		await context.print(line({ error: redactSecrets(error.message) }));
		return error instanceof UsageError ? EXIT.usage : EXIT.refused;
	}
}

if (import.meta.main) {
	main(process.argv.slice(2), {
		root: duetRoot(),
		env: process.env,
		home: join(import.meta.dir, "..", ".."),
		print: printLine,
	}).then(
		(code) => process.exit(code),
		(error: unknown) => {
			process.stderr.write(`ultrathink-duet: ${redactSecrets(errorMessage(error))}\n`);
			process.exit(1);
		},
	);
}
