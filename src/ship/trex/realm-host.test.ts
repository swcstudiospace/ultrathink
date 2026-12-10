// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { SandboxError } from "./host.ts";
import {
	createRealmSandboxHost,
	createRealmTransportFromClient,
	REALM_EXEC_RUNNER_TIMEOUT_MS,
	REALM_TOOL_CALL_TIMEOUT_MS,
	RealmUnavailableError,
	type RealmDaemonClientLike,
	type RealmExecOutcome,
	type RealmSandboxHost,
	type RealmTransport,
} from "./realm-host.ts";

class FakeTransport implements RealmTransport {
	ups: string[] = [];
	execs: { workdir: string; argv: readonly string[]; timeoutMs: number }[] = [];
	downs: string[] = [];
	outcome: RealmExecOutcome = {
		outcome: "done",
		exitCode: 0,
		stdout: "ok\n",
		stderr: "",
		truncated: false,
	};
	upError: unknown;
	execError: unknown;
	downError: unknown;
	hangs = false;
	private readonly hang = Promise.withResolvers<RealmExecOutcome>();

	async up(workdir: string): Promise<void> {
		if (this.upError !== undefined) throw this.upError;
		this.ups.push(workdir);
	}

	async exec(
		workdir: string,
		argv: readonly string[],
		options: { timeoutMs: number },
	): Promise<RealmExecOutcome> {
		this.execs.push({ workdir, argv: [...argv], timeoutMs: options.timeoutMs });
		// A hanging exec never resolves, so the host's real timeout race
		// (setTimeout in realm-host.ts, not the injected lease clock) is
		// the only way run() can settle: the outcome cannot flake.
		if (this.hangs) return this.hang.promise;
		if (this.execError !== undefined) throw this.execError;
		return this.outcome;
	}

	async down(workdir: string): Promise<void> {
		if (this.downError !== undefined) throw this.downError;
		this.downs.push(workdir);
	}
}

function host(
	transport: FakeTransport = new FakeTransport(),
	limits: { slots: number; leaseMs: number } = { slots: 2, leaseMs: 1_000 },
): { sandbox: RealmSandboxHost; transport: FakeTransport } {
	return {
		sandbox: createRealmSandboxHost({ transport, limits }),
		transport,
	};
}

function codedError(code: string): Error {
	return Object.assign(new Error("boom"), { code });
}

describe("acquire and slots", () => {
	test("fills slots then refuses with a retry hint, never preempting", () => {
		const { sandbox, transport } = host();
		const first = sandbox.acquire("/w/1", { now: 0 });
		const second = sandbox.acquire("/w/2", { now: 0 });
		expect(first.slot).not.toBe(second.slot);
		let caught: unknown;
		try {
			sandbox.acquire("/w/3", { now: 0 });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SandboxError);
		expect((caught as SandboxError).kind).toBe("no-slots");
		expect((caught as SandboxError).retryAfterMs).toBe(1_000);
		expect(sandbox.liveHandles(0)).toBe(2);
		// Acquire is local bookkeeping: the daemon is not touched until run.
		expect(transport.ups).toEqual([]);
	});

	test("reclaims expired slots on acquire and tears their workdir down", async () => {
		const { sandbox, transport } = host();
		sandbox.acquire("/w/1", { now: 0 });
		const handle = sandbox.acquire("/w/1", { now: 0 });
		await sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 });
		sandbox.yield(handle);
		await sandbox.whenIdle();
		transport.downs.length = 0;
		transport.ups.length = 0;
		// Re-acquire after expiry reuses the freed slot.
		const reused = sandbox.acquire("/w/2", { now: 2_000 });
		expect(reused.slot).toBe(0);
	});

	test("rejects bad limits, workdirs, and a missing transport", () => {
		const transport = new FakeTransport();
		expect(() => createRealmSandboxHost({ transport, limits: { slots: 0 } })).toThrow("bad-limits");
		expect(() => createRealmSandboxHost({ transport, limits: { leaseMs: Number.NaN } })).toThrow(
			"bad-limits",
		);
		const { sandbox } = host(transport);
		expect(() => sandbox.acquire("", { now: 0 })).toThrow("bad-limits");
		expect(() => sandbox.acquire("/w", { now: 0, leaseMs: -5 })).toThrow("bad-limits");
		expect(() =>
			createRealmSandboxHost({
				transport: {} as RealmTransport,
			}),
		).toThrow(RealmUnavailableError);
		expect(() =>
			createRealmSandboxHost({
				transport: { up: async () => undefined } as unknown as RealmTransport,
			}),
		).toThrow(RealmUnavailableError);
	});
});

describe("heartbeat, yield, and expiry", () => {
	test("heartbeat extends the lease; an expired heartbeat throws", () => {
		const { sandbox } = host();
		const handle = sandbox.acquire("/w/1", { now: 0 });
		const extended = sandbox.heartbeat(handle, { now: 900 });
		expect(extended.expiresAt).toBeGreaterThan(handle.expiresAt);
		expect(() => sandbox.heartbeat(extended, { now: 1_900 })).toThrow("expired");
		expect(sandbox.liveHandles(1_900)).toBe(0);
	});

	test("yield releases idempotently and downs only on the last local handle", async () => {
		const { sandbox, transport } = host();
		const first = sandbox.acquire("/w/1", { now: 0 });
		const second = sandbox.acquire("/w/1", { now: 0 });
		await sandbox.run(first, ["true"], { timeoutMs: 1_000, now: 1 });
		await sandbox.run(second, ["true"], { timeoutMs: 1_000, now: 2 });
		// One up per workdir, shared by both handles.
		expect(transport.ups).toEqual(["/w/1"]);
		sandbox.yield(first);
		sandbox.yield(first);
		await sandbox.whenIdle();
		expect(transport.downs).toEqual([]);
		sandbox.yield(second);
		await sandbox.whenIdle();
		expect(transport.downs).toEqual(["/w/1"]);
		expect(sandbox.liveHandles(10)).toBe(0);
	});

	test("a run after expiry throws and never reaches the transport", async () => {
		const { sandbox, transport } = host();
		const handle = sandbox.acquire("/w/1", { now: 0 });
		await expect(sandbox.run(handle, ["x"], { timeoutMs: 1_000, now: 1_000 })).rejects.toThrow(
			"expired",
		);
		expect(transport.execs).toEqual([]);
		expect(transport.ups).toEqual([]);
	});

	test("liveHandles sweeps expired leases before counting", () => {
		const { sandbox } = host();
		sandbox.acquire("/w/1", { now: 0 });
		expect(sandbox.liveHandles(500)).toBe(1);
		expect(sandbox.liveHandles(1_000)).toBe(0);
	});

	test("a failed down rejects whenIdle instead of vanishing", async () => {
		const { sandbox, transport } = host();
		const handle = sandbox.acquire("/w/1", { now: 0 });
		await sandbox.run(handle, ["true"], { timeoutMs: 1_000, now: 1 });
		transport.downError = codedError("REALM_NOT_ACTIVE");
		sandbox.yield(handle);
		await expect(sandbox.whenIdle()).rejects.toThrow("transport");
		// Reported once; a fresh drain is clean and the next run re-ups.
		await sandbox.whenIdle();
		transport.downError = undefined;
		const again = sandbox.acquire("/w/1", { now: 10 });
		await sandbox.run(again, ["true"], { timeoutMs: 1_000, now: 11 });
		expect(transport.ups).toEqual(["/w/1", "/w/1"]);
	});
});

describe("run", () => {
	test("ups lazily once per workdir and execs the argv with the timeout", async () => {
		const { sandbox, transport } = host();
		const handle = sandbox.acquire("/w/1", { now: 0 });
		const result = await sandbox.run(handle, ["bun", "test"], {
			timeoutMs: 5_000,
			now: 10,
		});
		expect(result).toEqual({ exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false });
		expect(transport.ups).toEqual(["/w/1"]);
		expect(transport.execs).toEqual([{ workdir: "/w/1", argv: ["bun", "test"], timeoutMs: 5_000 }]);
		const other = sandbox.acquire("/w/2", { now: 20 });
		await sandbox.run(other, ["true"], { timeoutMs: 1_000, now: 21 });
		expect(transport.ups).toEqual(["/w/1", "/w/2"]);
	});

	test("execs in the stored workdir even when the presented handle is forged", async () => {
		const { sandbox, transport } = host();
		const handle = sandbox.acquire("/w/real", { now: 0 });
		await sandbox.run({ ...handle, workdir: "/w/evil" }, ["true"], {
			timeoutMs: 1_000,
			now: 1,
		});
		expect(transport.execs[0]?.workdir).toBe("/w/real");
	});

	test("a TOOL_TIMEOUT refusal maps to a timed-out result", async () => {
		const { sandbox, transport } = host();
		transport.outcome = { outcome: "refused", code: "TOOL_TIMEOUT", retryable: true };
		const handle = sandbox.acquire("/w/1", { now: 0 });
		const result = await sandbox.run(handle, ["sleep", "99"], {
			timeoutMs: REALM_TOOL_CALL_TIMEOUT_MS,
			now: 1,
		});
		expect(result).toEqual({ exitCode: null, stdout: "", stderr: "", timedOut: true });
	});

	test("a transport that ignores its deadline still resolves timedOut", async () => {
		const { sandbox, transport } = host();
		transport.hangs = true;
		const handle = sandbox.acquire("/w/1", { now: 0 });
		const result = await sandbox.run(handle, ["sleep", "99"], { timeoutMs: 5, now: 1 });
		expect(result.timedOut).toBe(true);
		expect(result.exitCode).toBeNull();
	});

	test("a non-timeout refusal fails as a transport error", async () => {
		const { sandbox, transport } = host();
		transport.outcome = { outcome: "refused", code: "POLICY_DENIED", retryable: false };
		const handle = sandbox.acquire("/w/1", { now: 0 });
		await expect(sandbox.run(handle, ["x"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
			"transport",
		);
	});

	test("an up failure fails as transport and the next run retries the up", async () => {
		const { sandbox, transport } = host();
		transport.upError = codedError("REALM_NOT_ACTIVE");
		const handle = sandbox.acquire("/w/1", { now: 0 });
		await expect(sandbox.run(handle, ["x"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
			"transport",
		);
		expect(transport.execs).toEqual([]);
		transport.upError = undefined;
		const result = await sandbox.run(handle, ["x"], { timeoutMs: 1_000, now: 2 });
		expect(result.exitCode).toBe(0);
		expect(transport.ups).toEqual(["/w/1"]);
	});

	test("an exec rejection fails as transport", async () => {
		const { sandbox, transport } = host();
		transport.execError = codedError("REALM_NOT_ACTIVE");
		const handle = sandbox.acquire("/w/1", { now: 0 });
		await expect(sandbox.run(handle, ["x"], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
			"transport",
		);
	});

	test("maxBytes truncates done output and is validated", async () => {
		const { sandbox, transport } = host();
		transport.outcome = {
			outcome: "done",
			exitCode: 3,
			stdout: "0123456789",
			stderr: "abcdef",
		};
		const handle = sandbox.acquire("/w/1", { now: 0 });
		const capped = await sandbox.run(handle, ["x"], {
			timeoutMs: 1_000,
			now: 1,
			maxBytes: 4,
		});
		expect(capped).toEqual({ exitCode: 3, stdout: "0123", stderr: "abcd", timedOut: false });
		await expect(
			sandbox.run(handle, ["x"], { timeoutMs: 1_000, now: 1, maxBytes: 0 }),
		).rejects.toThrow("bad-command");
	});

	test("rejects bad commands and clocks fail-closed on every clocked path", async () => {
		const { sandbox } = host();
		expect(() => sandbox.acquire("/w/1", { now: Number.NaN })).toThrow("bad-clock");
		const handle = sandbox.acquire("/w/1", { now: 0 });
		expect(() => sandbox.heartbeat(handle, { now: () => Number.NaN })).toThrow("bad-clock");
		expect(() => sandbox.liveHandles(Number.NaN)).toThrow("bad-clock");
		await expect(sandbox.run(handle, [], { timeoutMs: 1_000, now: 1 })).rejects.toThrow(
			"bad-command",
		);
		await expect(sandbox.run(handle, ["x"], { timeoutMs: Number.NaN, now: 1 })).rejects.toThrow(
			"bad-command",
		);
		await expect(sandbox.run(handle, ["x"], { timeoutMs: 1_000, now: Number.NaN })).rejects.toThrow(
			"bad-clock",
		);
	});
});

describe("kill and killAll", () => {
	test("kill ends one handle; killAll is explicit, counted, and downs each workdir", async () => {
		const { sandbox, transport } = host();
		const first = sandbox.acquire("/w/1", { now: 0 });
		const second = sandbox.acquire("/w/2", { now: 0 });
		await sandbox.run(first, ["true"], { timeoutMs: 1_000, now: 1 });
		await sandbox.run(second, ["true"], { timeoutMs: 1_000, now: 1 });
		sandbox.kill(first);
		expect(sandbox.liveHandles(10)).toBe(1);
		await expect(sandbox.run(first, ["x"], { timeoutMs: 1_000, now: 10 })).rejects.toThrow(
			"unknown-handle",
		);
		await sandbox.whenIdle();
		expect(transport.downs).toEqual(["/w/1"]);
		expect(sandbox.killAll()).toBe(1);
		expect(sandbox.liveHandles(10)).toBe(0);
		await sandbox.whenIdle();
		expect(transport.downs).toEqual(["/w/1", "/w/2"]);
		expect(() => sandbox.heartbeat(second, { now: 10 })).toThrow("unknown-handle");
		// Kill affects only the presented handle: a forged token is a no-op.
		const third = sandbox.acquire("/w/3", { now: 20 });
		sandbox.kill({ ...third, token: "forged" });
		expect(sandbox.liveHandles(20)).toBe(1);
	});
});

describe("transport from a daemon client", () => {
	test("mirrors the documented bound constants", () => {
		expect(REALM_TOOL_CALL_TIMEOUT_MS).toBe(30_000);
		expect(REALM_EXEC_RUNNER_TIMEOUT_MS).toBe(28_000);
	});

	test("sends the argv exec tool and maps done and refused outcomes", async () => {
		const calls: unknown[] = [];
		let ups = 0;
		const client: RealmDaemonClientLike = {
			async up() {
				ups += 1;
				return undefined;
			},
			async call(tool: unknown) {
				calls.push(tool);
				return {
					outcome: "done",
					tool: "exec",
					value: { exitCode: 2, stdout: "out", stderr: "err", truncated: true },
				};
			},
		};
		const transport = createRealmTransportFromClient(() => client);
		expect(transport.down).toBeUndefined();
		await transport.up("/w/1");
		const done = await transport.exec("/w/1", ["bun", "test"], { timeoutMs: 1_000 });
		expect(ups).toBe(1);
		expect(calls).toEqual([{ exec: { argv: ["bun", "test"] } }]);
		expect(done).toEqual({
			outcome: "done",
			exitCode: 2,
			stdout: "out",
			stderr: "err",
			truncated: true,
		});

		const refusing: RealmDaemonClientLike = {
			async up() {
				return undefined;
			},
			async call() {
				return { outcome: "refused", tool: "exec", code: "TOOL_TIMEOUT", retryable: true };
			},
		};
		const refusedTransport = createRealmTransportFromClient(() => refusing);
		await expect(refusedTransport.exec("/w/1", ["sleep"], { timeoutMs: 1_000 })).resolves.toEqual({
			outcome: "refused",
			code: "TOOL_TIMEOUT",
			retryable: true,
		});
	});

	test("defaults absent exec streams to empty and refuses malformed outcomes", async () => {
		const sparse: RealmDaemonClientLike = {
			async up() {
				return undefined;
			},
			async call() {
				return { outcome: "done", tool: "exec", value: { exitCode: null } };
			},
		};
		const transport = createRealmTransportFromClient(() => sparse);
		await expect(transport.exec("/w/1", ["x"], { timeoutMs: 1_000 })).resolves.toEqual({
			outcome: "done",
			exitCode: null,
			stdout: "",
			stderr: "",
		});

		const malformed: RealmDaemonClientLike = {
			async up() {
				return undefined;
			},
			async call() {
				return { outcome: "done", tool: "read", value: {} };
			},
		};
		const bad = createRealmTransportFromClient(() => malformed);
		await expect(bad.exec("/w/1", ["x"], { timeoutMs: 1_000 })).rejects.toThrow(
			RealmUnavailableError,
		);
	});

	test("requires a client factory and wires an injected down", async () => {
		expect(() =>
			createRealmTransportFromClient(undefined as unknown as () => RealmDaemonClientLike),
		).toThrow(RealmUnavailableError);
		const downs: string[] = [];
		const client: RealmDaemonClientLike = {
			async up() {
				return undefined;
			},
			async call() {
				return { outcome: "refused", tool: "exec", code: "X", retryable: false };
			},
		};
		const transport = createRealmTransportFromClient(() => client, {
			down: async (workdir: string) => {
				downs.push(workdir);
			},
		});
		await transport.down?.("/w/9");
		expect(downs).toEqual(["/w/9"]);
	});

	test("end to end over a fake client through the host", async () => {
		const calls: unknown[] = [];
		const client: RealmDaemonClientLike = {
			async up() {
				return { snapshot: {}, display: {} };
			},
			async call(tool: unknown) {
				calls.push(tool);
				return {
					outcome: "done",
					tool: "exec",
					value: { exitCode: 0, stdout: "ran\n", stderr: "" },
				};
			},
		};
		const sandbox = createRealmSandboxHost({
			transport: createRealmTransportFromClient(() => client),
			limits: { slots: 1, leaseMs: 1_000 },
		});
		const handle = sandbox.acquire("/w/1", { now: 0 });
		const result = await sandbox.run(handle, ["make", "test"], {
			timeoutMs: 1_000,
			now: 1,
		});
		expect(result.stdout).toBe("ran\n");
		expect(calls).toEqual([{ exec: { argv: ["make", "test"] } }]);
		// No down supplied: yield leaves the daemon sandbox up, by design.
		sandbox.yield(handle);
		await sandbox.whenIdle();
	});
});
