// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { claudeConfigPaths, loadConfig, type UltrathinkConfig, userConfigPath } from "../config.ts";
import { type LockOptions, withFileLock, writeFileAtomic } from "../claude/atomic.ts";
import { CLI_LOCK, degradedNodeIds, readControl, trackingCheckpoint } from "../claude/state.ts";
import type { SessionRecord } from "../claude/state.ts";
import { createGatewayTracker, type Tracker } from "../track/gateway.ts";
import { formatTrackingTodos, injectTrackingXml } from "../track/render.ts";
import { createMcpClient, loginHint } from "./client.ts";
import {
	BUNDLED_TASK_GRAPH_TEMPLATE_PATH,
	initTaskGraphDatabase,
	loadTaskGraphTemplate,
	notionPageId,
	type TaskGraphTemplate,
	writeNotionConfig,
} from "./notion-db.ts";
import {
	beginLogin,
	completeLogin,
	logout,
	recoverUnauthorized,
	resolveAuthHeader,
	setApiKey,
	status,
} from "./oauth.ts";
import type { AuthDeps, ProviderStatus } from "./oauth.ts";
import { checkOpenRouterKeyFormat, verifyOpenRouterKey } from "./openrouter-key.ts";
import {
	isMcpProviderId,
	isProviderId,
	MCP_PROVIDER_IDS,
	MCP_PROVIDERS,
	notMcpServer,
	USER_AGENT,
} from "./providers.ts";
import type { McpProviderId, ProviderId } from "./providers.ts";
import {
	defaultRun,
	mountTailscale,
	planRedirect,
	readTailscaleDns,
	unmountTailscale,
} from "./redirect.ts";
import type { RedirectPlan, Run } from "./redirect.ts";
import { runStdioRelay } from "./relay.ts";
import type { RelayAuth } from "./relay.ts";
import { storePath } from "./store.ts";

const USAGE = `usage:
  ultrathink-mcp serve <notion|linear|greptile>
  ultrathink-mcp auth status [--json]
  ultrathink-mcp auth set-key <provider> (--stdin | --env-file <path> --var <NAME>)
  (openrouter, hindsight, ragflow and coderabbit are API-key only: set-key, status and logout; never serve, check or login)
  (the openrouter key is Jev's alone: stored in the credential store, with ULTRATHINK_OPENROUTER_KEY as the fallback)
  ultrathink-mcp auth login <provider> [--port <n>] [--redirect <url>] [--tailscale] [--no-listen]
  ultrathink-mcp auth logout <provider>
  ultrathink-mcp check [provider...]
  ultrathink-mcp track complete --state <sessions/<id>.json>
  ultrathink-mcp session mark --state <sessions/<id>.json> <kicked-off|synced>
  ultrathink-mcp notion init --parent <notion page url or id> [--title <title>] [--from-template <path>] [--write-config]`;

class UsageError extends Error {}

function out(line: string): void {
	process.stdout.write(`${line}\n`);
}

function err(line: string): void {
	process.stderr.write(`${line}\n`);
}

/** Any credential provider: set-key, logout. */
function provider(value: string | undefined): ProviderId {
	if (!value || !isProviderId(value))
		throw new UsageError(`unknown provider: ${value ?? "(none)"}`);
	return value;
}

/** An MCP server: serve, check, login. A key provider is refused here, before any I/O. */
function mcpProvider(value: string | undefined): McpProviderId {
	const id = provider(value);
	if (!isMcpProviderId(id)) {
		throw new UsageError(
			`${notMcpServer(id)}: store its key with ultrathink-mcp auth set-key ${id} --stdin`,
		);
	}
	return id;
}

function flag(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	if (index < 0) return undefined;
	const value = args[index + 1];
	if (!value || value.startsWith("--")) throw new UsageError(`${name} needs a value`);
	return value;
}

function relayAuth(id: McpProviderId, deps: AuthDeps): RelayAuth {
	return {
		header: () => resolveAuthHeader(id, deps),
		unauthorized: (failed) => recoverUnauthorized(id, failed, deps),
	};
}

export function cleanKey(raw: string): string {
	let value = raw.trim();
	if (value.startsWith("export ")) value = value.slice(7).trim();
	const quoted = /^(['"])(.*)\1$/.exec(value);
	if (quoted) value = (quoted[2] ?? "").trim();
	return value;
}

export function keyFromEnvFile(text: string, name: string): string | undefined {
	for (const rawLine of text.split(/\r?\n/)) {
		let line = rawLine.trim();
		if (line.startsWith("export ")) line = line.slice(7).trim();
		const eq = line.indexOf("=");
		if (eq < 0 || line.slice(0, eq).trim() !== name) continue;
		return cleanKey(line.slice(eq + 1));
	}
	return undefined;
}

async function readLine(
	stream: ReadableStream<Uint8Array>,
	signal: AbortSignal,
): Promise<string | undefined> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	signal.addEventListener(
		"abort",
		() =>
			void reader.cancel().catch(() => {
				// reason: the cancel rejection is irrelevant once the signal has aborted
			}),
		{ once: true },
	);
	try {
		while (!signal.aborted) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const nl = buffer.indexOf("\n");
			if (nl >= 0) return buffer.slice(0, nl).trim();
		}
		return signal.aborted ? undefined : buffer.trim() || undefined;
	} finally {
		reader.releaseLock();
	}
}

/**
 * Feeds the `auth login` wait from stdin: a pasted line completes it. A stdin read error rejects the wait with that
 * error only when no callback listener is registered; with one, the callback path still completes the login.
 */
export function feedLoginInput(
	stream: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	listen: boolean,
	received: { resolve(line: string): void; reject(reason: unknown): void },
): Promise<void> {
	return readLine(stream, signal).then(
		(line) => {
			if (line) received.resolve(line);
			else if (!listen) received.reject(new Error("no callback URL provided"));
		},
		(error: unknown) => {
			if (!listen) received.reject(error);
		},
	);
}

/**
 * Plans the OAuth callback route for `auth login`. Tailscale is used only when asked for with `--tailscale` or
 * `ULTRATHINK_OAUTH_TAILSCALE=1`; then the `tailscale serve` handler is added, and `mount` is returned only if
 * that worked (the caller removes it). If it fails, the login falls back to the loopback route.
 */
export function prepareRedirect(input: {
	args: string[];
	env: Record<string, string | undefined>;
	port: number;
	run: Run;
}): { plan: RedirectPlan; mount?: NonNullable<RedirectPlan["mount"]> } {
	const { env, port, run } = input;
	const redirect = flag(input.args, "--redirect");
	const tailscale = input.args.includes("--tailscale") || env.ULTRATHINK_OAUTH_TAILSCALE === "1";
	let plan: RedirectPlan;
	try {
		plan = planRedirect({
			env,
			port,
			redirect,
			tailscale,
			tailscaleDns: () => readTailscaleDns(run),
		});
	} catch (error) {
		throw new UsageError(error instanceof Error ? error.message : String(error));
	}
	const mount = plan.mount;
	if (!mount) return { plan };
	if (mountTailscale(mount, run)) return { plan, mount };
	const fallback = planRedirect({ env, port, tailscale, tailscaleDns: () => undefined });
	return {
		plan: {
			...fallback,
			hint: [
				`The Tailscale route (tailscale serve ${mount.path}) could not be set up; using ${fallback.redirectUri} instead.`,
				...fallback.hint,
			],
		},
	};
}

async function login(id: McpProviderId, args: string[], deps: AuthDeps): Promise<void> {
	const portText = flag(args, "--port") ?? "8765";
	const port = Number(portText);
	if (!Number.isInteger(port) || port < 1 || port > 65535)
		throw new UsageError(`invalid port: ${portText}`);
	const listen = !args.includes("--no-listen");
	const { plan, mount } = prepareRedirect({ args, env: process.env, port, run: defaultRun });
	let mounted = mount !== undefined;
	const unmount = (): void => {
		if (!mount || !mounted) return;
		mounted = false;
		unmountTailscale(mount, defaultRun);
	};
	const onSignal = (signal: NodeJS.Signals): void => {
		unmount();
		process.exit(signal === "SIGINT" ? 130 : 143);
	};
	if (mounted) {
		process.on("SIGINT", onSignal);
		process.on("SIGTERM", onSignal);
	}
	const received = Promise.withResolvers<string>();
	const abort = new AbortController();
	let server: Bun.Server<undefined> | undefined;
	try {
		const pending = await beginLogin(id, { ...deps, redirectUri: plan.redirectUri });
		out(
			`Open this URL in any browser to authorize ${MCP_PROVIDERS[id].label}:\n\n${pending.url}\n`,
		);
		for (const line of plan.hint) out(line);
		out(
			listen
				? "\nWaiting for the callback; or paste the full redirected URL here and press Enter:"
				: "\nPaste the full redirected URL here and press Enter:",
		);
		if (listen) {
			const callbackPaths = plan.callbackPaths;
			server = Bun.serve({
				hostname: "127.0.0.1",
				port: plan.port,
				fetch(request) {
					const url = new URL(request.url);
					if (!callbackPaths.includes(url.pathname))
						return new Response("not found", { status: 404 });
					if (url.searchParams.get("state") !== pending.state) {
						return new Response("state mismatch", { status: 400 });
					}
					received.resolve(url.search);
					return new Response("ultrathink-mcp: authorization received, you can close this tab.", {
						headers: { "content-type": "text/plain; charset=utf-8" },
					});
				},
			});
		}
		feedLoginInput(Bun.stdin.stream(), abort.signal, listen, received);
		const input = await received.promise;
		await completeLogin(pending, input, deps);
	} finally {
		abort.abort();
		server?.stop(true);
		unmount();
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
	out(`${id}: logged in`);
}

async function setKey(id: ProviderId, args: string[], deps: AuthDeps): Promise<void> {
	let key: string | undefined;
	if (args.includes("--stdin")) {
		key = cleanKey(await Bun.stdin.text());
	} else {
		const file = flag(args, "--env-file");
		const name = flag(args, "--var");
		if (!file || !name)
			throw new UsageError("set-key needs --stdin or --env-file <path> --var <NAME>");
		key = keyFromEnvFile(readFileSync(file, "utf8"), name);
		if (key === undefined) throw new Error(`${name} not found in ${file}`);
	}
	if (!key) throw new Error("empty api key");
	if (id === "openrouter") {
		const check = args.includes("--no-verify")
			? checkOpenRouterKeyFormat(key)
			: await verifyOpenRouterKey(key, { fetch: deps.fetch });
		if (!check.ok) throw new Error(check.message);
	}
	await setApiKey(id, key, deps);
	out(`${id}: api key stored (${key.length} chars)`);
	if (id === "openrouter")
		out("Jev reads it from the credential store first, then ULTRATHINK_OPENROUTER_KEY.");
}

/** One provider's check through the real client: initialize, list every tools/list page, close. Returns the tool count. */
export async function checkOne(id: McpProviderId, deps: AuthDeps): Promise<number> {
	const client = createMcpClient(id, { storePath: deps.storePath, fetch: deps.fetch });
	try {
		return (await client.listTools()).length;
	} finally {
		client.close();
	}
}

async function trackComplete(args: string[], seams: CliSeams): Promise<number> {
	const statePath = flag(args, "--state");
	if (!statePath) throw new UsageError("track complete needs --state <path>");
	if (!statePath.endsWith(".json"))
		throw new UsageError(
			"track complete needs --state <sessions/<id>.json>: the .xml sidecar is named from it",
		);
	// The state file lives at <host state dir>/sessions/<id>.json; control.json sits in the state dir.
	if (readControl(dirname(dirname(statePath))).trackEnabled === false) {
		err("ultrathink-mcp: tracking is off (/ultrathink-track on to enable)");
		return 0;
	}
	const record = readRecord(statePath);
	if (!record) return 1;
	const plan = record.plan;
	if (!plan) {
		err(`ultrathink-mcp: session record has no plan: ${statePath}`);
		return 1;
	}
	const config = loadConfig(claudeConfigPaths(process.cwd()));
	const tracker = (seams.tracker ?? createGatewayTracker)(config);
	if (!tracker) {
		err(
			`ultrathink-mcp: tracking not configured: set linear.team and/or notion.dataSourceUrl in ${userConfigPath()} (or run: ultrathink-mcp notion init --parent <page>)`,
		);
		return 0;
	}
	const tracking = await tracker({
		plan,
		graph: record.graph,
		existing: record.tracking,
		degradedNodes: degradedNodeIds(record),
		// Every created row is checkpointed into the record under its lock, so a run killed mid-way keeps the rows made so far.
		onRef: (live) => {
			try {
				updateRecord(statePath, trackingCheckpoint(plan.graphId, live));
			} catch (error) {
				err(
					`ultrathink-mcp: tracking checkpoint failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		},
	});
	if (!tracking) {
		err("ultrathink-mcp: no tracker credentials: run ultrathink-mcp auth status");
		return 1;
	}
	// The tracker call above can take long enough for another process to update the record (a ship step, a mark), so the
	// record is read again under the lock and only the tracking and its spec XML are applied to it.
	let planReplaced = false;
	const saved = updateRecord(
		statePath,
		(current) => {
			if (current.plan?.graphId !== plan.graphId) {
				planReplaced = true;
				return undefined;
			}
			const xml = injectTrackingXml(current.result.xml, plan, tracking);
			return { ...current, tracking, result: { ...current.result, xml } };
		},
		(next) => next.result.xml,
	);
	if (!saved) {
		if (planReplaced)
			err(
				`ultrathink-mcp: the session record has a newer plan than the one tracked; rerun track complete: ${statePath}`,
			);
		return 1;
	}
	out(
		`tracking ${tracking.status} · ${Object.keys(tracking.linear.nodes).length} issues · ${Object.keys(tracking.linear.steps).length} sub-issues · graph ${tracking.graphId}`,
	);
	for (const error of tracking.errors) out(`! ${error}`);
	out("");
	out(formatTrackingTodos(plan, tracking));
	return tracking.status === "failed" ? 1 : 0;
}

/** Reads a session record, or reports one stderr line and returns undefined. */
function readRecord(statePath: string): SessionRecord | undefined {
	try {
		const record = JSON.parse(readFileSync(statePath, "utf8")) as Partial<SessionRecord> | null;
		if (
			record &&
			typeof record === "object" &&
			record.result &&
			typeof record.result === "object"
		) {
			return record as SessionRecord;
		}
	} catch {
		// reason: Reported below.
	}
	err(`ultrathink-mcp: cannot read session record: ${statePath}`);
	return undefined;
}
/**
 * Locked read-modify-write of a session record, atomic and owner-only on disk. Returns the written record, or
 * undefined when the record cannot be read (reported on stderr) or `mutate` returns undefined (nothing written).
 * An optional `xml` projection is written as the `.xml` sidecar inside the same lock, so the sidecar can never
 * lag a concurrent JSON update that lands between the record write and the sidecar write.
 */
function updateRecord(
	statePath: string,
	mutate: (record: SessionRecord) => SessionRecord | undefined,
	xml?: (next: SessionRecord) => string | undefined,
	lock?: LockOptions,
): SessionRecord | undefined {
	return withFileLock(
		statePath,
		() => {
			const record = readRecord(statePath);
			if (!record) return undefined;
			const next = mutate(record);
			if (!next) return undefined;
			writeFileAtomic(statePath, `${JSON.stringify(next, null, 2)}\n`);
			const text = xml?.(next);
			if (text !== undefined) writeFileAtomic(statePath.replace(/\.json$/, ".xml"), text);
			return next;
		},
		{ ...CLI_LOCK, ...lock },
	);
}
function sessionMark(args: string[]): number {
	const statePath = flag(args, "--state");
	if (!statePath) throw new UsageError("session mark needs --state <path>");
	const marks = args.filter((arg, index) => arg !== "--state" && args[index - 1] !== "--state");
	const mark = marks.length === 1 ? marks[0] : undefined;
	const field = mark === "kicked-off" ? "kickedOff" : mark === "synced" ? "synced" : undefined;
	if (!field)
		throw new UsageError(
			`session mark needs one of kicked-off, synced: ${marks.join(" ") || "(none)"}`,
		);
	// Plan-scoped: the mark describes the plan now in the record; the session's next planned prompt replaces the record
	// with a new graph whose kickedOff and synced start false, because that graph has not been kicked off or synced.
	// A CLI caller outside every hook, so a long wait for the lock is right: a short one would run the update unlocked and lose a concurrent mark.
	const marked = updateRecord(
		statePath,
		(record) => {
			const next = { ...record };
			next[field] = true;
			return next;
		},
		undefined,
		{ timeoutMs: 120_000 },
	);
	return marked ? 0 : 1;
}

async function notionInit(args: string[], deps: AuthDeps): Promise<number> {
	const parent = flag(args, "--parent");
	if (!parent) throw new UsageError("notion init needs --parent <notion page url or id>");
	if (notionPageId(parent) === undefined)
		throw new UsageError(`--parent is not a Notion page url or id: ${parent}`);
	const fromTemplate = flag(args, "--from-template") ?? BUNDLED_TASK_GRAPH_TEMPLATE_PATH;
	let template: TaskGraphTemplate;
	try {
		template = loadTaskGraphTemplate(fromTemplate);
	} catch (error) {
		throw new UsageError(error instanceof Error ? error.message : String(error));
	}
	const title = flag(args, "--title") ?? template.title;
	if ((await resolveAuthHeader("notion", deps)) === undefined) {
		err(`ultrathink-mcp: notion is not logged in: ${loginHint("notion")}`);
		return 1;
	}
	// Generous timeout: a create that times out here may still land in Notion, and a rerun would duplicate it.
	const client = createMcpClient("notion", { storePath: deps.storePath, callTimeoutMs: 120_000 });
	const created = await initTaskGraphDatabase(client, { parent, title, template }).finally(() =>
		client.close(),
	);
	const configPath = userConfigPath();
	out(`created Notion database "${title}"${created.url ? `: ${created.url}` : ""}`);
	out(`data source: ${created.dataSourceUrl}`);
	out(`\nultrathink config (${configPath}):`);
	out(`{ "notion": { "dataSourceUrl": ${JSON.stringify(created.dataSourceUrl)} } }`);
	if (args.includes("--write-config")) {
		writeNotionConfig(configPath, created.dataSourceUrl);
		out(`wrote notion.dataSourceUrl to ${configPath}`);
	}
	if (created.relationError === undefined) return 0;
	err(
		`ultrathink-mcp: the database exists, but adding its "Parent Item" self-relation failed: ${created.relationError}`,
	);
	err(
		'ultrathink-mcp: rows stay flat until you add a two-way relation "Parent Item" (synced as "Sub-Items") from the database to itself in Notion',
	);
	return 1;
}

export interface CliSeams {
	/** Test seam for the tracker `track complete` runs (default: the gateway tracker of the loaded config). */
	tracker?: (config: UltrathinkConfig) => Tracker | undefined;
	/** Test seam for one provider check (default: the real relay-based check). */
	checkOne?: (id: McpProviderId, deps: AuthDeps) => Promise<number>;
}

/** The effective ship reviewer and its credential readiness, for the final `auth status` line. */
export interface ShipReviewerStatus {
	reviewer: string;
	/** True/false for a credential-backed reviewer (greptile, coderabbit); null when none is needed (claude, none). */
	ready: boolean | null;
	detail: string;
}

/**
 * Effective ship reviewer from the user config alone — the same surface onboard's `defaultReadConfig` reads
 * (`loadConfig` over `userConfigPath()`, never the project layer, so a cloned repo cannot name the reviewer
 * whose credential this reports). An unreadable or invalid user config falls back to the default reviewer so
 * `auth status` still lists every provider. Credential readiness is that reviewer's own provider status;
 * claude and none need no credential.
 */
export function shipReviewerStatus(statuses: readonly ProviderStatus[]): ShipReviewerStatus {
	let reviewer: string;
	try {
		reviewer = loadConfig([userConfigPath()]).ship.reviewer;
	} catch {
		reviewer = "greptile";
	}
	if (reviewer === "greptile" || reviewer === "coderabbit") {
		const providerStatus = statuses.find((s) => s.provider === reviewer);
		return {
			reviewer,
			ready: providerStatus?.ready ?? false,
			detail: providerStatus?.detail ?? "not configured",
		};
	}
	return { reviewer, ready: null, detail: "no credential required" };
}

export async function main(argv: string[], seams: CliSeams = {}): Promise<number> {
	const [command, ...rest] = argv;
	const deps: AuthDeps = { storePath: storePath() };
	try {
		if (command === "serve") {
			const id = mcpProvider(rest[0]);
			const debug = process.env.ULTRATHINK_MCP_DEBUG === "1";
			await runStdioRelay({
				url: MCP_PROVIDERS[id].url,
				userAgent: USER_AGENT,
				loginHint: loginHint(id),
				auth: relayAuth(id, deps),
				log: debug ? (message) => err(`ultrathink-mcp[${id}]: ${message}`) : undefined,
			});
			return 0;
		}
		if (command === "check") {
			const ids = rest.length ? rest.map(mcpProvider) : MCP_PROVIDER_IDS;
			const check = seams.checkOne ?? checkOne;
			let failed = false;
			for (const id of ids) {
				try {
					out(`${id}: OK ${await check(id, deps)} tools`);
				} catch (error) {
					// reason: the failure is printed as FAIL and sets the exit status; the loop continues to the next server
					failed = true;
					out(`${id}: FAIL ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			return failed ? 1 : 0;
		}
		if (command === "track" && rest[0] === "complete")
			return await trackComplete(rest.slice(1), seams);
		if (command === "session" && rest[0] === "mark") return sessionMark(rest.slice(1));
		if (command === "notion" && rest[0] === "init") return await notionInit(rest.slice(1), deps);
		if (command === "auth") {
			const [sub, ...args] = rest;
			if (sub === "status") {
				const statuses = status(deps);
				if (args.includes("--json")) {
					out(
						JSON.stringify({
							providers: statuses,
							store: deps.storePath,
							reviewer: shipReviewerStatus(statuses),
						}),
					);
					return 0;
				}
				for (const s of statuses)
					out(`${s.provider}  ${s.kind}  ${s.ready ? "ready" : "not ready"}  ${s.detail}`);
				out(`store: ${deps.storePath}`);
				const reviewer = shipReviewerStatus(statuses);
				out(
					reviewer.ready === null
						? `reviewer: ${reviewer.reviewer}  no credential required`
						: `reviewer: ${reviewer.reviewer}  ${reviewer.ready ? "ready" : "not ready"}  ${reviewer.detail}`,
				);
				return 0;
			}
			if (sub === "set-key") {
				await setKey(provider(args[0]), args.slice(1), deps);
				return 0;
			}
			if (sub === "login") {
				await login(mcpProvider(args[0]), args.slice(1), deps);
				return 0;
			}
			if (sub === "logout") {
				const id = provider(args[0]);
				await logout(id, deps);
				out(`${id}: logged out`);
				return 0;
			}
		}
		throw new UsageError(
			command ? `unknown command: ${[command, ...rest.slice(0, 1)].join(" ")}` : "missing command",
		);
	} catch (error) {
		if (error instanceof UsageError) {
			err(`ultrathink-mcp: ${error.message}\n${USAGE}`);
			return 2;
		}
		err(`ultrathink-mcp: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

if (import.meta.main) {
	process.exit(await main(process.argv.slice(2)));
}
