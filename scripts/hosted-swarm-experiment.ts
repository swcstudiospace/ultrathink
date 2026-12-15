// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Hosted-swarm shadow experiment harness (SPK-42-01, EVALUATION.md §6).
 *
 * Bounded experiment: one pinned fixture head, one throwaway loopback
 * `gsd-server` instance from an agent-swarm checkout, caps of 200,000 tokens
 * and 45 minutes wall. The task envelope is the one `omp-soft-steering@1.0.0`
 * builds (pr506:src/ship/boot/variants.ts), inlined here because the boot
 * pipeline still lives on the open PR #506.
 *
 * Honest limits recorded in the artifact, never papered over:
 * - the standalone `gsd-server` binary runs `ChatPool`'s built-in executor,
 *   which echoes the payload after `hold_ms` and executes no agent
 *   (crates/gsd-pool/src/chat_runtime.rs `run_builtin`); the fidelity delta
 *   therefore measures the hosted *pipeline*, not a hosted panel;
 * - the pool's budget port is `AcceptAllBudget` (a stub): token numbers are
 *   chars/4 estimates, `metered: false`.
 *
 * The artifact `.muse-review-artifacts/hosted-<head>.json` is written through
 * `redactSecrets` like every other publication path, and scored against a
 * baseline shadow artifact with the existing `shadow.ts` precision/recall
 * machinery (`diffFindings`, `perLensPrecision`).
 *
 * CI never ships a server URL: the workflow job (default off,
 * workflow_dispatch only) leaves `AGENT_SWARM_REPO` unset on hosted runners,
 * and the harness records `blocked-on-server-unavailable`.
 * Run: bun scripts/hosted-swarm-experiment.ts --help
 */
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { hasSecretShape, redactSecrets } from "../src/redact.ts";
import { normaliseKind, normaliseSeverity } from "../src/ship/findings.ts";
import type { RawFinding } from "../src/ship/findings.ts";
import { diffFindings, perLensPrecision } from "../src/ship/panel/shadow.ts";
import type { FindingsDiff, LensPrecision } from "../src/ship/panel/shadow.ts";

/** §6.4 hard bound: total tokens for the hosted run. */
export const TOKEN_CAP = 200_000;
/** §6.4 hard bound: wall clock for the hosted run. */
export const WALL_CAP_MS = 45 * 60_000;
/** Boot bound: gsd-server must answer /health inside this or the run is blocked. */
export const BOOT_CAP_MS = 60_000;
/** Diff carried into the envelope is truncated; the envelope is echoed by the stub executor. */
export const DIFF_MAX_BYTES = 64 * 1024;

/** The exact omp-soft-steering@1.0.0 variant from pr506:src/ship/boot/variants.ts. */
export const SWARM_VARIANT = {
	name: "omp-soft-steering",
	version: "1.0.0",
	mode: "soft-steering-equivalent",
} as const;

export function softSteeringBlock(): string {
	return [
		'<boot_swarm variant="omp-soft-steering@1.0.0" mode="soft-steering-equivalent">',
		'Route this work through decomposition before reviewing: call the native `task` tool exactly once, in a single batch, with one task whose agent is "a01-orchestrator".',
		"The orchestrator then dispatches the named sub-agents by slug in parallel waves with bounded concurrency. Do not call `task` more than once at this level.",
		"This is soft steering equivalent to the Swarm Omp before_agent_start hook: it asks the model to dispatch; it is not a workpool connection and no spawn happens in the prompt itself.",
		"</boot_swarm>",
	].join("\n");
}

/** The one task envelope §6.3 posts as the message payload. */
export function buildTaskEnvelope(input: {
	repo: string;
	pr: number;
	headSha: string;
	diff: string;
	changedFiles: readonly string[];
}): string {
	const diff =
		input.diff.length > DIFF_MAX_BYTES
			? `${input.diff.slice(0, DIFF_MAX_BYTES)}\n[truncated]`
			: input.diff;
	return [
		softSteeringBlock(),
		"",
		`Review pull request #${input.pr} in ${input.repo} at head ${input.headSha}.`,
		"Changed files:",
		...input.changedFiles.map((f) => `- ${f}`),
		"",
		"Return your findings as a single fenced json block containing one array of objects with fields",
		"body, path, line, severity, kind (one of correctness, security, runtime, optimisation, simplification, pattern-consistency, test-quality).",
		"Return an empty array when there are no findings.",
		"",
		"```diff",
		diff,
		"```",
	].join("\n");
}

export type ExperimentStatus =
	| "ran"
	| "blocked-on-server-unavailable"
	| "failed-budget-tokens"
	| "failed-budget-wall"
	| "failed-call";

export interface Transition {
	atMs: number;
	step: string;
	detail?: string;
}

export interface HostedExperimentArtifact {
	schema: "hosted-swarm-experiment/1";
	status: ExperimentStatus;
	detail?: string;
	repo: string;
	fixtureHead: string;
	fixturePr: number;
	leg: "omp";
	swarmVariant: typeof SWARM_VARIANT;
	executorTruth: string;
	budgetTruth: string;
	// Field names avoid token/key/secret suffixes on purpose: redactSecrets
	// masks any `"name": value` whose camelCase tokens end in a secret word,
	// which would corrupt the JSON keys of a published artifact.
	server: { bind: "127.0.0.1"; port: number; authLifetime: "job-scoped"; auth: "***" };
	transitions: Transition[];
	verdict: { findings: RawFinding[]; parseComplete: boolean; payloadBytes: number };
	spend: { reserved: number; settled: number; metered: false; basis: "chars/4" };
	caps: {
		maxSpend: number;
		maxWallMs: number;
		wallMs: number;
		exceeded: "none" | "tokens" | "wall";
	};
	baseline: { path: string; headSha: string | null; sameHeadAsFixture: boolean };
	score: { diff: FindingsDiff; perLens: LensPrecision[] };
	redaction: { applied: true; leakFlagged: boolean };
}

/** The slice of a shadow-<n>.json artifact the experiment needs as incumbent. */
export interface BaselineShadow {
	headSha: string | null;
	raws: RawFinding[];
}

export type PollOutcome = {
	state: "payload" | "failed" | "cancelled" | "wall-expired";
	text: string;
};

/**
 * Minimal view of the gsd-server HTTP surface (§6.3). Injectable: tests drive
 * the state machine with a stub; the CLI wires the real fetch client.
 */
export interface ServerClient {
	health(): Promise<{ ok: boolean; detail?: string }>;
	openThread(threadId: string, subagentType: string): Promise<{ ok: boolean; detail?: string }>;
	submit(
		threadId: string,
		msgId: string,
		sessionId: string,
		payload: string,
	): Promise<{ ok: boolean; detail?: string }>;
	pollResult(threadId: string, msgId: string, deadlineMs: number): Promise<PollOutcome>;
	close(): void;
}

export interface RunOptions {
	now: () => number;
	sleep: (ms: number) => Promise<void>;
	wallCapMs?: number;
	tokenCap?: number;
	lens?: string;
}

/** chars/4 estimate — the same basis §6's actuals convention uses. */
export function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
	// One-off read of two fields off parsed JSON; narrowing keeps the surface small.
	if (typeof value !== "object" || value === null) return undefined;
	return value as Record<string, unknown>;
}

/** Parse the findings fenced-json block out of a hosted payload; deterministic. */
export function parseHostedFindings(payload: string): {
	raws: RawFinding[];
	parseComplete: boolean;
} {
	const fence = payload.match(/```json\s*([\s\S]*?)```/);
	if (!fence?.[1]) return { raws: [], parseComplete: false };
	let value: unknown;
	try {
		value = JSON.parse(fence[1]);
	} catch {
		return { raws: [], parseComplete: false };
	}
	if (!Array.isArray(value)) return { raws: [], parseComplete: false };
	const raws: RawFinding[] = [];
	for (const item of value) {
		const rec = toRecord(item);
		if (!rec || typeof rec.body !== "string" || rec.body === "") {
			return { raws: [], parseComplete: false };
		}
		const raw: RawFinding = {
			body: rec.body,
			severity: normaliseSeverity(rec.severity),
			kind: normaliseKind(rec.kind),
			provenance: "hosted-gsd-server",
		};
		if (typeof rec.path === "string") raw.path = rec.path;
		raws.push(raw);
	}
	return { raws, parseComplete: true };
}

/** Read the incumbent raws out of a shadow-<n>.json artifact (verdict.findings). */
export function readBaselineShadow(text: string): BaselineShadow {
	let doc: unknown;
	try {
		doc = JSON.parse(text);
	} catch {
		return { headSha: null, raws: [] };
	}
	const top = toRecord(doc);
	const verdict = top ? toRecord(top.verdict) : undefined;
	if (!verdict) return { headSha: null, raws: [] };
	const headSha = typeof verdict.headSha === "string" ? verdict.headSha : null;
	const items = Array.isArray(verdict.findings) ? verdict.findings : [];
	const raws: RawFinding[] = [];
	for (const item of items) {
		const f = toRecord(item);
		if (!f) continue;
		const body =
			typeof f.body === "string" ? f.body : typeof f.title === "string" ? f.title : undefined;
		if (!body) continue;
		const raw: RawFinding = {
			body,
			severity: normaliseSeverity(f.severity),
			kind: normaliseKind(f.kind),
			provenance: "shadow-baseline",
		};
		if (typeof f.path === "string") raw.path = f.path;
		raws.push(raw);
	}
	return { headSha, raws };
}

/** Score the hosted set against the baseline with the existing shadow.ts machinery. */
export function scoreHosted(
	hosted: readonly RawFinding[],
	baseline: readonly RawFinding[],
	lens = "hosted-omp",
): { diff: FindingsDiff; perLens: LensPrecision[] } {
	return {
		diff: diffFindings(hosted, baseline),
		perLens: perLensPrecision(new Map([[lens, hosted]]), baseline),
	};
}

/**
 * The pure experiment state machine. `client` is the injected gsd-server
 * surface; all timings come from `now`; nothing here touches disk, spawn or
 * the network, so tests drive every transition deterministically.
 */
export async function runExperiment(
	client: ServerClient,
	input: {
		repo: string;
		pr: number;
		headSha: string;
		diff: string;
		changedFiles: readonly string[];
		port: number;
		baseline: BaselineShadow;
		baselinePath: string;
	},
	options: RunOptions,
): Promise<HostedExperimentArtifact> {
	const now = options.now;
	const wallCapMs = options.wallCapMs ?? WALL_CAP_MS;
	const tokenCap = options.tokenCap ?? TOKEN_CAP;
	const lens = options.lens ?? "hosted-omp";
	const start = now();
	const deadline = start + wallCapMs;
	const transitions: Transition[] = [];
	const step = (name: string, detail?: string): void => {
		transitions.push({
			atMs: now() - start,
			step: name,
			...(detail !== undefined ? { detail } : {}),
		});
	};

	const envelope = buildTaskEnvelope({
		repo: input.repo,
		pr: input.pr,
		headSha: input.headSha,
		diff: input.diff,
		changedFiles: input.changedFiles,
	});
	const reserved = estimateTokens(envelope);

	const emptyVerdict: HostedExperimentArtifact["verdict"] = {
		findings: [],
		parseComplete: false,
		payloadBytes: 0,
	};

	const finish = (
		status: ExperimentStatus,
		verdict: HostedExperimentArtifact["verdict"],
		extra?: { detail?: string; exceeded?: "none" | "tokens" | "wall"; settled?: number },
	): HostedExperimentArtifact => {
		const wallMs = now() - start;
		return {
			schema: "hosted-swarm-experiment/1",
			status,
			...(extra?.detail !== undefined ? { detail: extra.detail } : {}),
			repo: input.repo,
			fixtureHead: input.headSha,
			fixturePr: input.pr,
			leg: "omp",
			swarmVariant: SWARM_VARIANT,
			executorTruth:
				"standalone gsd-server runs the pool's builtin echo executor (run_builtin): no agent, no LLM call — pipeline fidelity only",
			budgetTruth: "AcceptAllBudget stub — reserved/settled are chars/4 estimates, never metered",
			server: { bind: "127.0.0.1", port: input.port, authLifetime: "job-scoped", auth: "***" },
			transitions,
			verdict,
			spend: {
				reserved,
				settled: extra?.settled ?? 0,
				metered: false,
				basis: "chars/4",
			},
			caps: {
				maxSpend: tokenCap,
				maxWallMs: wallCapMs,
				wallMs,
				exceeded: extra?.exceeded ?? "none",
			},
			baseline: {
				path: input.baselinePath,
				headSha: input.baseline.headSha,
				sameHeadAsFixture: input.baseline.headSha === input.headSha,
			},
			score: scoreHosted(verdict.findings, input.baseline.raws, lens),
			redaction: { applied: true, leakFlagged: false },
		};
	};

	// §6.4 pre-flight: refuse to spend anything once the estimate busts the cap.
	if (reserved > tokenCap) {
		step("preflight", `estimate ${reserved} exceeds cap ${tokenCap}`);
		return finish("failed-budget-tokens", emptyVerdict, {
			detail: `preflight estimate ${reserved} exceeds cap ${tokenCap}`,
			exceeded: "tokens",
		});
	}

	step("boot-requested");
	const h = await client.health();
	if (!h.ok) {
		step("health-failed", h.detail ?? "no detail");
		return finish("blocked-on-server-unavailable", emptyVerdict, {
			detail: `gsd-server /health unavailable within boot cap: ${h.detail ?? "unknown"}`,
		});
	}
	step("health-ok");

	const threadId = `ut195-${randomId()}`;
	const msgId = `review-${randomId()}`;
	const sessionId = "spk-42-01";

	const opened = await client.openThread(threadId, "a01-orchestrator");
	if (!opened.ok) {
		step("open-thread-failed", opened.detail ?? "no detail");
		return finish("failed-call", emptyVerdict, {
			detail: `POST /threads failed: ${opened.detail ?? "unknown"}`,
		});
	}
	step("thread-opened", threadId);

	const sent = await client.submit(threadId, msgId, sessionId, envelope);
	if (!sent.ok) {
		step("submit-failed", sent.detail ?? "no detail");
		return finish("failed-call", emptyVerdict, {
			detail: `POST /threads/{id}/messages failed: ${sent.detail ?? "unknown"}`,
		});
	}
	step("message-submitted", msgId);

	const polled = await client.pollResult(threadId, msgId, deadline);
	if (polled.state === "wall-expired") {
		step("wall-expired");
		return finish("failed-budget-wall", emptyVerdict, {
			detail: `no result within ${wallCapMs} ms wall cap`,
			exceeded: "wall",
		});
	}
	step(`result-${polled.state}`);
	if (polled.state !== "payload") {
		return finish("failed-call", emptyVerdict, {
			detail: `hosted message ended ${polled.state}: ${polled.text.slice(0, 500)}`,
		});
	}

	const settled = estimateTokens(polled.text);
	if (reserved + settled > tokenCap) {
		return finish("failed-budget-tokens", emptyVerdict, {
			detail: `spend estimate ${reserved + settled} exceeds cap ${tokenCap}`,
			exceeded: "tokens",
		});
	}
	const parsed = parseHostedFindings(polled.text);
	return finish(
		"ran",
		{
			findings: parsed.raws,
			parseComplete: parsed.parseComplete,
			payloadBytes: Buffer.byteLength(polled.text),
		},
		{ settled: reserved + estimateTokens(polled.text) },
	);
}

function randomId(): string {
	return randomBytes(6).toString("hex");
}

/** Serialize + redact the artifact text. Exact secrets (the throwaway token) are masked first. */
export function renderArtifact(
	artifact: HostedExperimentArtifact,
	exactSecrets: readonly string[],
): string {
	const text = redactSecrets(JSON.stringify(artifact, null, 2), ...exactSecrets);
	return `${text}\n`;
}

// ---------------------------------------------------------------------------
// Impure shell: real client over fetch + spawned gsd-server. Only reached
// from the CLI (`import.meta.main`); tests never import past this line.
// ---------------------------------------------------------------------------

/** The §6.3 route surface over fetch, with bounded result polling. */
export function makeHttpClient(init: {
	baseUrl: string;
	token: string;
	fetchFn: typeof fetch;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
}): ServerClient {
	const authHeaders = { authorization: `Bearer ${init.token}`, "content-type": "application/json" };
	const call = async (
		method: string,
		path: string,
		body?: unknown,
	): Promise<{ status: number; json: Record<string, unknown> }> => {
		const res = await init.fetchFn(`${init.baseUrl}${path}`, {
			method,
			headers: authHeaders,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		});
		let json: unknown;
		try {
			json = await res.json();
		} catch {
			json = undefined;
		}
		return { status: res.status, json: toRecord(json) ?? {} };
	};
	return {
		async health() {
			try {
				const r = await call("GET", "/health");
				return r.status === 200 ? { ok: true } : { ok: false, detail: `status ${r.status}` };
			} catch (error) {
				return { ok: false, detail: error instanceof Error ? error.message : String(error) };
			}
		},
		async openThread(threadId, subagentType) {
			const r = await call("POST", "/threads", { id: threadId, subagent_type: subagentType });
			return r.status === 201 ? { ok: true } : { ok: false, detail: `status ${r.status}` };
		},
		async submit(threadId, msgId, sessionId, payload) {
			const r = await call("POST", `/threads/${threadId}/messages`, {
				msg_id: msgId,
				session_id: sessionId,
				payload,
			});
			return r.status === 202 ? { ok: true } : { ok: false, detail: `status ${r.status}` };
		},
		async pollResult(threadId, msgId, deadlineMs) {
			for (;;) {
				const r = await call("GET", `/threads/${threadId}/messages/${msgId}/result`);
				if (typeof r.json.payload === "string") return { state: "payload", text: r.json.payload };
				if (typeof r.json.failed === "string") return { state: "failed", text: r.json.failed };
				if (r.json.cancelled === true) return { state: "cancelled", text: "cancelled" };
				if (init.now() >= deadlineMs) return { state: "wall-expired", text: "" };
				await init.sleep(1_000);
			}
		},
		// The throwaway server is owned by the CLI process (spawn + SIGTERM),
		// not the client: nothing for close() to do.
		// biome-ignore lint/suspicious/noEmptyBlockStatements: no client-side teardown exists
		close() {},
	};
}

/** Wait for /health up to bootCapMs; false on timeout or non-200. */
export async function waitForHealth(
	client: ServerClient,
	bootCapMs: number,
	now: () => number,
	sleep: (ms: number) => Promise<void>,
): Promise<{ ok: boolean; bootMs: number; detail?: string }> {
	const start = now();
	for (;;) {
		const h = await client.health();
		if (h.ok) return { ok: true, bootMs: now() - start };
		if (now() - start >= bootCapMs) return { ok: false, bootMs: now() - start, detail: h.detail };
		await sleep(250);
	}
}

function delay(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

interface CliArgs {
	fixtureHead: string;
	fixturePr: number;
	repo: string;
	baselinePath: string;
	outDir: string;
	wallCapMs: number;
	tokenCap: number;
	port: number;
}

export function parseArgs(argv: readonly string[]): CliArgs {
	const args: CliArgs = {
		fixtureHead: "290ceaff0723dd32836c9f8797a2c956b6ffad6c",
		fixturePr: 502,
		repo: "swcstudiospace/ultrathink",
		baselinePath: ".muse-review-artifacts/shadow-1.json",
		outDir: ".muse-review-artifacts",
		wallCapMs: WALL_CAP_MS,
		tokenCap: TOKEN_CAP,
		port: 18_000 + (Number(process.pid) % 2000),
	};
	for (let i = 0; i < argv.length; i += 2) {
		const key = argv[i];
		const value = argv[i + 1];
		if (key === "--help") throw new Error("help");
		if (key === undefined || value === undefined)
			throw new Error(`unpaired argument ${String(key)}`);
		switch (key) {
			case "--fixture-head":
				args.fixtureHead = value;
				break;
			case "--fixture-pr":
				args.fixturePr = Number(value);
				break;
			case "--repo":
				args.repo = value;
				break;
			case "--baseline":
				args.baselinePath = value;
				break;
			case "--out-dir":
				args.outDir = value;
				break;
			case "--wall-cap-min":
				args.wallCapMs = Number(value) * 60_000;
				break;
			case "--token-cap":
				args.tokenCap = Number(value);
				break;
			case "--port":
				args.port = Number(value);
				break;
			default:
				throw new Error(`unknown argument ${key}`);
		}
	}
	return args;
}

/** Deterministic diff for the pinned fixture head: the head's own commit diff. */
function gitDiff(head: string): { diff: string; changedFiles: string[] } {
	const opts = { encoding: "utf8", maxBuffer: DIFF_MAX_BYTES * 2 } as const;
	const diff = execFileSync("git", ["diff", "--no-color", `${head}~1`, head, "--"], opts);
	const changedFiles = execFileSync("git", ["diff", "--name-only", `${head}~1`, head, "--"], opts)
		.split("\n")
		.filter((l) => l !== "");
	return { diff, changedFiles };
}

async function main(): Promise<number> {
	const argv = process.argv.slice(2);
	let args: CliArgs;
	try {
		args = parseArgs(argv);
	} catch (error) {
		if (String(error) === "help") {
			console.log(
				"usage: bun scripts/hosted-swarm-experiment.ts [--fixture-head <sha>] [--fixture-pr <n>]\n" +
					"  [--repo o/r] [--baseline <shadow.json>] [--out-dir <dir>] [--wall-cap-min <n>]\n" +
					"  [--token-cap <n>] [--port <n>]\n" +
					"needs AGENT_SWARM_REPO (path to an agent-swarm checkout with target/debug/gsd-server).\n" +
					"Without it the experiment records blocked-on-server-unavailable (hosted-runner posture).",
			);
			return 0;
		}
		console.error(String(error));
		return 2;
	}

	const swarms = process.env.AGENT_SWARM_REPO?.trim() ?? "";
	const serverBin = swarms === "" ? "" : join(swarms, "target", "debug", "gsd-server");
	const token = randomBytes(24).toString("hex");

	const baselineText = existsSync(args.baselinePath) ? readFileSync(args.baselinePath, "utf8") : "";
	const baseline = readBaselineShadow(baselineText);
	const { diff, changedFiles } = gitDiff(args.fixtureHead);

	const now = () => Date.now();
	const baseUrl = `http://127.0.0.1:${args.port}`;

	let child: ChildProcess | undefined;
	let bootDetail = "";
	let client: ServerClient;
	if (serverBin === "" || !existsSync(serverBin)) {
		bootDetail =
			serverBin === ""
				? "AGENT_SWARM_REPO is not set — no gsd-server binary on hosted runners (by design: no URL ships in repo code)"
				: `gsd-server binary not found at ${serverBin}`;
		client = {
			async health() {
				return { ok: false, detail: bootDetail };
			},
			async openThread() {
				return { ok: false, detail: bootDetail };
			},
			async submit() {
				return { ok: false, detail: bootDetail };
			},
			async pollResult() {
				return { state: "wall-expired", text: "" };
			},
			// biome-ignore lint/suspicious/noEmptyBlockStatements: no server was ever started
			close() {},
		};
	} else {
		child = spawn(serverBin, [], {
			env: { ...process.env, GSD_SERVER_PORT: String(args.port), GSD_SERVER_TOKEN: token },
			stdio: "ignore",
		});
		client = makeHttpClient({ baseUrl, token, fetchFn: fetch, sleep: delay, now });
		const booted = await waitForHealth(client, BOOT_CAP_MS, now, delay);
		if (!booted.ok)
			bootDetail = `boot exceeded ${BOOT_CAP_MS} ms: ${booted.detail ?? "no /health"}`;
	}

	try {
		const artifact = await runExperiment(
			client,
			{
				repo: args.repo,
				pr: args.fixturePr,
				headSha: args.fixtureHead,
				diff,
				changedFiles,
				port: args.port,
				baseline,
				baselinePath: args.baselinePath,
			},
			{ now, sleep: delay, wallCapMs: args.wallCapMs, tokenCap: args.tokenCap },
		);
		if (bootDetail !== "" && artifact.status === "blocked-on-server-unavailable") {
			artifact.detail = `${artifact.detail ?? ""} | ${bootDetail}`;
		}
		// Check the exact bytes we are about to publish, then re-render so the
		// verdict recorded in the file matches the file itself.
		const first = renderArtifact(artifact, [token]);
		const leaked = hasSecretShape(first) || first.includes(token);
		artifact.redaction.leakFlagged = leaked;
		mkdirSync(args.outDir, { recursive: true });
		const outPath = join(args.outDir, `hosted-${args.fixtureHead}.json`);
		writeFileSync(outPath, renderArtifact(artifact, [token]));
		console.log(
			`status=${artifact.status} out=${outPath} boot=${bootDetail || "health-ok"} leak=${leaked}`,
		);
		if (leaked) return 3;
		return artifact.status === "ran" ? 0 : 1;
	} finally {
		child?.kill("SIGTERM");
	}
}

if (import.meta.main) {
	process.exitCode = await main();
}
