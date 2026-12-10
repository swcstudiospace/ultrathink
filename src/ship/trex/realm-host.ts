// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Realm sandbox adapter for the TREX host contract (SPE-46304).
 *
 * The real Realm surface this adapts (sibling repo `agent-realm`, surveyed
 * 2026-12-10): a per-workspace daemon reached over a Unix-socket NDJSON
 * control channel (`src/daemon/channel.ts`: methods `status`, `up`, `down`,
 * `doctor`, `tool`, `metrics`, ...), a library client
 * (`src/daemon/client.ts`: `connectDaemon(socketPath, selection)` returning
 * `status`/`up`/`call`/`metrics`/`close`), and a CLI (`realm up|down|status
 * --workspace <path>`). Execution runs only through the dispatcher's `exec`
 * tool (`src/tools/dispatch.ts`): `call({ exec: { argv } })` resolves to a
 * done outcome carrying the OpenShell run outcome, or a refusal carrying a
 * catalogue code. There is no CLI exec, no per-holder slot/lease primitive,
 * and no `down` on the library client (down exists only as a control
 * method / CLI command). Nothing here invents an endpoint: the transport
 * seam below mirrors exactly those three operations.
 *
 * Mapping onto the synchronous {@link SandboxHost} contract: slot and
 * lease bookkeeping is local and mirrors the echo host in `host.ts`
 * exactly (bounded slots, no preemption, fail-closed clocks). The daemon
 * itself holds one sandbox per workspace root, so `up` is issued lazily
 * on the first `run` for a workdir and shared by every live handle for
 * that workdir; `heartbeat` extends only the local lease (Realm has no
 * lease to extend); `yield`/`kill`/`killAll` release locally at once and,
 * when the last local handle for a workdir goes away, issue the transport
 * `down` if one was supplied. Because those methods must return
 * synchronously, a `down` is tracked rather than awaited: call
 * {@link RealmSandboxHost.whenIdle} to await outstanding `up`/`down` work
 * (a failed `down` rejects `whenIdle`, it is never swallowed silently).
 * A `run` on a workdir whose `down` is still in flight waits for that
 * `down` before issuing a fresh `up`, so teardown and bring-up for one
 * workspace never race.
 *
 * Timeouts: the Realm dispatcher bounds every tool call at
 * {@link REALM_TOOL_CALL_TIMEOUT_MS} with the runner killed at
 * {@link REALM_EXEC_RUNNER_TIMEOUT_MS}; a refusal with code `TOOL_TIMEOUT`
 * therefore maps to a `timedOut` result. The adapter additionally races
 * the transport against the caller's `timeoutMs`, so a transport that
 * ignores its deadline still resolves `timedOut` locally. The race bounds
 * the wait only: killing the in-sandbox workload is the daemon watchdog's
 * job, and no Realm surface cancels a single exec on demand.
 */
import {
	SandboxError,
	type AcquireOptions,
	type RunOptions,
	type SandboxClock,
	type SandboxHandle,
	type SandboxHost,
	type SandboxLimits,
	type SandboxRunResult,
} from "./host.ts";
import { isRecord } from "../../shared.ts";

/** Mirrors `TOOL_CALL_TIMEOUT_MS` in Realm `src/tools/dispatch.ts`. */
export const REALM_TOOL_CALL_TIMEOUT_MS = 30_000;

/**
 * Mirrors the dispatcher's runner bound (`TOOL_CALL_TIMEOUT_MS` minus its
 * 2 s margin) in Realm `src/tools/dispatch.ts`: the runner is killed at
 * this bound and the workload watchdog fires inside the sandbox.
 */
export const REALM_EXEC_RUNNER_TIMEOUT_MS = REALM_TOOL_CALL_TIMEOUT_MS - 2_000;

/** The catalogue refusal code Realm returns when a tool call exceeds its bound. */
const REALM_TOOL_TIMEOUT_CODE = "TOOL_TIMEOUT";

/** Thrown when no usable Realm transport was supplied, or a reply is malformed. */
export class RealmUnavailableError extends Error {
	constructor(detail: string) {
		super(`realm unavailable: ${detail}`);
		this.name = "RealmUnavailableError";
	}
}

/**
 * The outcome of one transport exec, structurally mirroring Realm's
 * `ToolOutcome` for the `exec` tool (`src/tools/dispatch.ts`): a done
 * outcome carries the OpenShell run outcome; a refusal carries the
 * catalogue code (`TOOL_TIMEOUT` when the dispatch bound fires).
 */
export type RealmExecOutcome =
	| {
			outcome: "done";
			exitCode: number | null;
			stdout: string;
			stderr: string;
			truncated?: boolean;
	  }
	| { outcome: "refused"; code: string; retryable: boolean };

/**
 * The injected transport seam. `up`/`exec` mirror the library client's
 * `up()` and `call({ exec })`; `down` mirrors the control method / CLI
 * command Realm exposes outside the library client, so it is optional:
 * absent, releasing the last local handle leaves the daemon-owned
 * workspace sandbox up (the next `run` reuses it through idempotent `up`).
 */
export interface RealmTransport {
	up(workdir: string): Promise<void>;
	exec(
		workdir: string,
		argv: readonly string[],
		options: { timeoutMs: number },
	): Promise<RealmExecOutcome>;
	down?(workdir: string): Promise<void>;
}

/**
 * The structural subset of Realm's `DaemonClient`
 * (`src/daemon/client.ts`) this adapter needs. A real client built by
 * `connectDaemon(socketPath, selectionOf(workdir))` satisfies it; method
 * syntax keeps the check bivariant like Realm's own interface.
 */
export interface RealmDaemonClientLike {
	up(options?: { graphId?: string; tenancy?: unknown }): Promise<unknown>;
	call(tool: unknown): Promise<unknown>;
}

export interface RealmTransportFromClientOptions {
	/**
	 * Workspace teardown, e.g. a `realm down --workspace <path>` runner.
	 * Absent: no `down` is issued (see {@link RealmTransport}).
	 */
	down?: (workdir: string) => Promise<void>;
}

/**
 * Builds a {@link RealmTransport} over per-workdir Realm daemon clients.
 * One client is created (through `clientForWorkdir`) and cached per
 * workdir; `exec` sends the argv tool form `{ exec: { argv } }` and maps
 * the dispatcher's outcome, refusing malformed replies with
 * {@link RealmUnavailableError} instead of guessing at their shape.
 */
export function createRealmTransportFromClient(
	clientForWorkdir: (workdir: string) => RealmDaemonClientLike,
	options: RealmTransportFromClientOptions = {},
): RealmTransport {
	if (typeof clientForWorkdir !== "function") {
		throw new RealmUnavailableError("expected a client factory function");
	}
	if (options.down !== undefined && typeof options.down !== "function") {
		throw new RealmUnavailableError("expected a down function when one is supplied");
	}
	const clients = new Map<string, RealmDaemonClientLike>();
	function clientFor(workdir: string): RealmDaemonClientLike {
		let client = clients.get(workdir);
		if (client === undefined) {
			client = clientForWorkdir(workdir);
			if (
				!isRecord(client) ||
				typeof client.up !== "function" ||
				typeof client.call !== "function"
			) {
				throw new RealmUnavailableError(
					"expected a daemon client with up() and call() for this workdir",
				);
			}
			clients.set(workdir, client);
		}
		return client;
	}
	const transport: RealmTransport = {
		async up(workdir: string): Promise<void> {
			await clientFor(workdir).up();
		},
		async exec(
			workdir: string,
			argv: readonly string[],
			_execOptions: { timeoutMs: number },
		): Promise<RealmExecOutcome> {
			// The daemon owns the timeout bound (see module header); the
			// caller's timeoutMs is enforced by the host's race, so it is
			// accepted here for seam symmetry and not forwarded.
			const raw: unknown = await clientFor(workdir).call({ exec: { argv: [...argv] } });
			if (!isRecord(raw)) {
				throw new RealmUnavailableError("malformed tool outcome: expected an object");
			}
			if (raw.outcome === "done" && raw.tool === "exec" && isRecord(raw.value)) {
				const { exitCode, stdout, stderr, truncated } = raw.value;
				if (
					(exitCode !== null && typeof exitCode !== "number") ||
					(stdout !== undefined && typeof stdout !== "string") ||
					(stderr !== undefined && typeof stderr !== "string") ||
					(truncated !== undefined && typeof truncated !== "boolean")
				) {
					throw new RealmUnavailableError("malformed exec outcome value");
				}
				return {
					outcome: "done",
					exitCode: exitCode as number | null,
					stdout: (stdout as string | undefined) ?? "",
					stderr: (stderr as string | undefined) ?? "",
					...(truncated === undefined ? {} : { truncated: truncated as boolean }),
				};
			}
			if (raw.outcome === "refused" && typeof raw.code === "string") {
				return { outcome: "refused", code: raw.code, retryable: raw.retryable === true };
			}
			throw new RealmUnavailableError(
				"malformed tool outcome: expected a done exec or a coded refusal",
			);
		},
	};
	if (options.down !== undefined) {
		const down = options.down;
		transport.down = async (workdir: string): Promise<void> => {
			await down(workdir);
		};
	}
	return transport;
}

export interface RealmHostOptions {
	/** Required: the Realm transport. There is no default Realm endpoint to fall back to. */
	transport: RealmTransport;
	limits?: Partial<SandboxLimits>;
}

/** A {@link SandboxHost} plus a drain for tracked asynchronous teardown. */
export interface RealmSandboxHost extends SandboxHost {
	/**
	 * Resolves once every tracked `up`/`down` has settled. Rejects with a
	 * `transport` {@link SandboxError} when a tracked `down` failed.
	 */
	whenIdle(): Promise<void>;
}

function resolveNow(now: number | SandboxClock | undefined): number {
	if (typeof now === "function") return now();
	return now ?? Date.now();
}

function resolveCheckedNow(now: number | SandboxClock | undefined, where: string): number {
	const resolved = resolveNow(now);
	if (typeof resolved !== "number" || !Number.isFinite(resolved)) {
		throw new SandboxError("bad-clock", `expected a finite clock at ${where}`);
	}
	return resolved;
}

function checkedLease(leaseMs: number | undefined, fallback: number): number {
	const resolved = leaseMs ?? fallback;
	if (!Number.isFinite(resolved) || resolved <= 0) {
		throw new SandboxError("bad-limits", "expected a finite leaseMs > 0");
	}
	return resolved;
}

interface LiveHandle extends SandboxHandle {
	killed: boolean;
}

/** Catalogue-shaped code carried by a transport rejection, when it has one. */
function transportCode(error: unknown): string | undefined {
	if (error instanceof Error && "code" in error && typeof error.code === "string") {
		return error.code;
	}
	return undefined;
}

function transportError(what: string, error: unknown): SandboxError {
	const code = transportCode(error);
	return new SandboxError(
		"transport",
		code ? `realm ${what} refused (${code})` : `realm ${what} failed`,
	);
}

/**
 * Creates a {@link SandboxHost} over an injected Realm transport. Slot,
 * lease, and no-preemption semantics mirror the echo host in `host.ts`;
 * only `run` touches the transport (plus tracked `down` on release), so
 * `acquire`/`heartbeat` stay synchronous and deterministic.
 */
export function createRealmSandboxHost(options: RealmHostOptions): RealmSandboxHost {
	const transport = options?.transport;
	if (
		!isRecord(transport) ||
		typeof transport.up !== "function" ||
		typeof transport.exec !== "function" ||
		(transport.down !== undefined && typeof transport.down !== "function")
	) {
		throw new RealmUnavailableError(
			"expected a transport with up() and exec() (and down() when supplied)",
		);
	}
	const limits: SandboxLimits = {
		slots: options.limits?.slots ?? 2,
		leaseMs: options.limits?.leaseMs ?? 60_000,
	};
	if (!Number.isInteger(limits.slots) || limits.slots <= 0) {
		throw new SandboxError("bad-limits", "expected a positive integer slot count");
	}
	checkedLease(limits.leaseMs, 1);
	const live = new Map<number, LiveHandle>();
	let tokenCounter = 0;
	const upped = new Set<string>();
	const upInFlight = new Map<string, Promise<void>>();
	const downsInFlight = new Map<string, Promise<void>>();
	const downFailures: unknown[] = [];

	function liveValid(handle: SandboxHandle, now: number): LiveHandle {
		const record = live.get(handle.slot);
		if (!record || record.token !== handle.token || record.killed) {
			throw new SandboxError("unknown-handle", "no live handle for this slot and token");
		}
		if (now >= record.expiresAt) {
			live.delete(handle.slot);
			maybeDown(record.workdir);
			throw new SandboxError("expired", "handle lease has expired");
		}
		return record;
	}

	function hasLiveWorkdir(workdir: string): boolean {
		for (const record of live.values()) {
			if (record.workdir === workdir) return true;
		}
		return false;
	}

	/** Issues the tracked `down` for a workdir with no live handles left. */
	function maybeDown(workdir: string): void {
		if (transport.down === undefined || !upped.has(workdir) || hasLiveWorkdir(workdir)) {
			return;
		}
		upped.delete(workdir);
		const pending: Promise<void> = (async () => {
			// Method call on the transport, not an extracted function, so
			// class-based transports keep their receiver.
			await transport.down?.(workdir);
		})();
		downsInFlight.set(workdir, pending);
		const settle = (): void => {
			if (downsInFlight.get(workdir) === pending) downsInFlight.delete(workdir);
		};
		pending.then(settle, (error: unknown) => {
			downFailures.push(error);
			settle();
		});
	}

	function sweep(now: number): void {
		const affected = new Set<string>();
		for (const [slot, record] of live) {
			if (now >= record.expiresAt) {
				live.delete(slot);
				affected.add(record.workdir);
			}
		}
		for (const workdir of affected) maybeDown(workdir);
	}

	async function ensureUp(workdir: string): Promise<void> {
		const pendingDown = downsInFlight.get(workdir);
		if (pendingDown !== undefined) {
			await pendingDown.catch(() => undefined);
		}
		if (upped.has(workdir)) return;
		let pending = upInFlight.get(workdir);
		if (pending === undefined) {
			pending = (async () => transport.up(workdir))();
			upInFlight.set(workdir, pending);
			const started = pending;
			pending.then(
				() => {
					upped.add(workdir);
					if (upInFlight.get(workdir) === started) upInFlight.delete(workdir);
				},
				() => {
					if (upInFlight.get(workdir) === started) upInFlight.delete(workdir);
				},
			);
		}
		try {
			await pending;
		} catch (error) {
			throw transportError("up", error);
		}
	}

	function release(handle: SandboxHandle): boolean {
		const record = live.get(handle.slot);
		if (!record || record.token !== handle.token) return false;
		live.delete(handle.slot);
		maybeDown(record.workdir);
		return true;
	}

	async function execWithTimeout(
		workdir: string,
		cmd: readonly string[],
		timeoutMs: number,
	): Promise<RealmExecOutcome> {
		const timedOut = Promise.withResolvers<"timed-out">();
		const timer = setTimeout(() => timedOut.resolve("timed-out"), timeoutMs);
		try {
			const raced = await Promise.race([
				transport.exec(workdir, cmd, { timeoutMs }),
				timedOut.promise,
			]);
			if (raced === "timed-out") {
				return { outcome: "refused", code: REALM_TOOL_TIMEOUT_CODE, retryable: true };
			}
			return raced;
		} catch (error) {
			throw transportError("exec", error);
		} finally {
			clearTimeout(timer);
		}
	}

	return {
		limits,
		acquire(workdir: string, acquireOptions: AcquireOptions = {}): SandboxHandle {
			if (typeof workdir !== "string" || workdir.length === 0) {
				throw new SandboxError("bad-limits", "expected a non-empty workdir");
			}
			const now = resolveCheckedNow(acquireOptions.now, "acquire");
			sweep(now);
			const free = Array.from({ length: limits.slots }, (_, slot) => slot).find(
				(slot) => !live.has(slot),
			);
			if (free === undefined) {
				const earliest = Math.min(...[...live.values()].map((record) => record.expiresAt));
				throw new SandboxError(
					"no-slots",
					"all sandbox slots are held",
					Math.max(earliest - now, 0),
				);
			}
			const leaseMs = checkedLease(acquireOptions.leaseMs, limits.leaseMs);
			tokenCounter += 1;
			const handle: LiveHandle = {
				slot: free,
				token: `realm-${tokenCounter}`,
				workdir,
				issuedAt: now,
				expiresAt: now + leaseMs,
				killed: false,
			};
			live.set(free, handle);
			const { killed: _killed, ...publicHandle } = handle;
			return publicHandle;
		},
		heartbeat(handle: SandboxHandle, heartbeatOptions = {}): SandboxHandle {
			const now = resolveCheckedNow(heartbeatOptions.now, "heartbeat");
			const record = liveValid(handle, now);
			const leaseMs = checkedLease(heartbeatOptions.leaseMs, record.expiresAt - record.issuedAt);
			record.expiresAt = now + leaseMs;
			record.issuedAt = now;
			const { killed: _killed, ...publicHandle } = { ...record };
			return publicHandle;
		},
		yield(handle: SandboxHandle): void {
			release(handle);
		},
		async run(
			handle: SandboxHandle,
			cmd: readonly string[],
			runOptions: RunOptions,
		): Promise<SandboxRunResult> {
			if (!Array.isArray(cmd) || cmd.length === 0 || cmd.some((part) => typeof part !== "string")) {
				throw new SandboxError("bad-command", "expected a non-empty string command");
			}
			if (!Number.isFinite(runOptions.timeoutMs) || runOptions.timeoutMs <= 0) {
				throw new SandboxError("bad-command", "expected a finite timeoutMs > 0");
			}
			const maxBytes = runOptions.maxBytes;
			if (maxBytes !== undefined && (!Number.isFinite(maxBytes) || maxBytes <= 0)) {
				throw new SandboxError("bad-command", "expected a finite maxBytes > 0");
			}
			// The stored record's workdir wins over the caller-presented
			// handle, so a forged handle cannot steer exec elsewhere.
			const record = liveValid(handle, resolveCheckedNow(runOptions.now, "run"));
			await ensureUp(record.workdir);
			const outcome = await execWithTimeout(record.workdir, cmd, runOptions.timeoutMs);
			if (outcome.outcome === "refused") {
				if (outcome.code === REALM_TOOL_TIMEOUT_CODE) {
					return { exitCode: null, stdout: "", stderr: "", timedOut: true };
				}
				throw new SandboxError("transport", `realm exec refused (${outcome.code})`);
			}
			if (
				(outcome.exitCode !== null && typeof outcome.exitCode !== "number") ||
				typeof outcome.stdout !== "string" ||
				typeof outcome.stderr !== "string"
			) {
				throw new SandboxError("transport", "realm exec returned a malformed outcome");
			}
			return {
				exitCode: outcome.exitCode,
				stdout: maxBytes === undefined ? outcome.stdout : outcome.stdout.slice(0, maxBytes),
				stderr: maxBytes === undefined ? outcome.stderr : outcome.stderr.slice(0, maxBytes),
				timedOut: false,
			};
		},
		kill(handle: SandboxHandle): void {
			const record = live.get(handle.slot);
			if (!record || record.token !== handle.token) return;
			record.killed = true;
			release(handle);
		},
		killAll(): number {
			const count = live.size;
			const workdirs = new Set([...live.values()].map((record) => record.workdir));
			live.clear();
			for (const workdir of workdirs) maybeDown(workdir);
			return count;
		},
		liveHandles(now?: number | SandboxClock): number {
			sweep(resolveCheckedNow(now, "liveHandles"));
			return live.size;
		},
		async whenIdle(): Promise<void> {
			const pending = [...downsInFlight.values(), ...upInFlight.values()];
			if (pending.length > 0) {
				await Promise.allSettled(pending);
			}
			if (downFailures.length > 0) {
				const [first] = downFailures.splice(0, downFailures.length);
				throw transportError("down", first);
			}
		},
	};
}
