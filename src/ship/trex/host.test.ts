// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	createEchoSandboxHost,
	SandboxError,
	type AcquireOptions,
	type RunOptions,
	type SandboxClock,
	type SandboxHandle,
	type SandboxHost,
	type SandboxLimits,
	type SandboxRunResult,
} from "./host.ts";

function host(limits: SandboxLimits = { slots: 2, leaseMs: 1_000 }): SandboxHost {
	return createEchoSandboxHost({ limits });
}

function runOptions(now: number): RunOptions {
	return { timeoutMs: 1_000, now };
}

function clockAt(fixed: number): SandboxClock {
	return () => fixed;
}

function isHandle(value: unknown): value is SandboxHandle {
	return typeof value === "object" && value !== null && "token" in value;
}

describe("acquire", () => {
	test("fills slots then refuses with a retry hint, never preempting", () => {
		const sandbox = host();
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
	});

	test("reclaims expired slots on acquire", () => {
		const sandbox = host();
		sandbox.acquire("/w/1", { now: 0 });
		const second = sandbox.acquire("/w/2", { now: 2_000 });
		expect(second.slot).toBe(0);
	});

	test("rejects bad limits and workdirs", () => {
		expect(() => createEchoSandboxHost({ limits: { slots: 0 } })).toThrow("bad-limits");
		expect(() => createEchoSandboxHost({ limits: { leaseMs: Number.NaN } })).toThrow("bad-limits");
		expect(() => host().acquire("", { now: 0 })).toThrow("bad-limits");
		expect(() => host().acquire("/w", { now: 0, leaseMs: -5 })).toThrow("bad-limits");
	});
});

describe("heartbeat and yield", () => {
	test("heartbeat extends, yield releases idempotently", () => {
		const sandbox = host();
		const handle = sandbox.acquire("/w/1", { now: 0 });
		const extended = sandbox.heartbeat(handle, { now: 900 });
		expect(extended.expiresAt).toBeGreaterThan(handle.expiresAt);
		sandbox.yield(handle);
		sandbox.yield(handle);
		expect(sandbox.liveHandles()).toBe(0);
		const reuse = sandbox.acquire("/w/2", { now: 950 });
		expect(reuse.slot).toBe(handle.slot);
	});

	test("heartbeat on an expired handle throws", () => {
		const sandbox = host();
		const handle = sandbox.acquire("/w/1", { now: 0 });
		expect(() => sandbox.heartbeat(handle, { now: 1_000 })).toThrow("expired");
	});
});

describe("run and kill", () => {
	test("runs the scripted responder for a live handle", async () => {
		const sandbox = createEchoSandboxHost({
			onRun: (cmd): SandboxRunResult => ({
				exitCode: 0,
				stdout: cmd.join(" "),
				stderr: "",
				timedOut: false,
			}),
		});
		const handle = sandbox.acquire("/w/1", { now: 0 });
		const result = await sandbox.run(handle, ["bun", "test"], { timeoutMs: 1_000, now: 10 });
		expect(result).toMatchObject({ exitCode: 0, stdout: "bun test", timedOut: false });
	});

	test("rejects bad commands and clocks", async () => {
		const sandbox = host();
		const handle = sandbox.acquire("/w/1", { now: 0 });
		await expect(sandbox.run(handle, [], { timeoutMs: 1_000, now: 10 })).rejects.toThrow(
			"bad-command",
		);
		await expect(sandbox.run(handle, ["x"], { timeoutMs: Number.NaN, now: 10 })).rejects.toThrow(
			"bad-command",
		);
	});

	test("kill ends one handle; killAll is explicit and counted", () => {
		const sandbox = host();
		const first = sandbox.acquire("/w/1", { now: 0 });
		const second = sandbox.acquire("/w/2", { now: 0 });
		sandbox.kill(first);
		expect(sandbox.liveHandles(10)).toBe(1);
		expect(sandbox.killAll()).toBe(1);
		expect(sandbox.liveHandles(10)).toBe(0);
		expect(() => sandbox.heartbeat(second, { now: 10 })).toThrow("unknown-handle");
	});

	test("a killed handle cannot run", async () => {
		const sandbox = host();
		const handle = sandbox.acquire("/w/1", { now: 0 });
		sandbox.kill(handle);
		await expect(sandbox.run(handle, ["x"], { timeoutMs: 1_000, now: 10 })).rejects.toThrow(
			"unknown-handle",
		);
	});

	test("option helpers thread through acquire and run", async () => {
		const sandbox = host();
		const options: AcquireOptions = { now: clockAt(0) };
		const handle = sandbox.acquire("/w/1", options);
		expect(isHandle(handle)).toBe(true);
		const result = await sandbox.run(handle, ["echo"], runOptions(10));
		expect(result.exitCode).toBe(0);
	});

	test("a non-finite clock fails closed on every clocked path", () => {
		const sandbox = host();
		expect(() => sandbox.acquire("/w/1", { now: Number.NaN })).toThrow("bad-clock");
		const handle = sandbox.acquire("/w/1", { now: 0 });
		expect(() => sandbox.heartbeat(handle, { now: () => Number.NaN })).toThrow("bad-clock");
		expect(() => sandbox.liveHandles(Number.NaN)).toThrow("bad-clock");
	});

	test("maxBytes is validated and truncates responder output", async () => {
		const sandbox = createEchoSandboxHost({
			onRun: () => ({ exitCode: 0, stdout: "0123456789", stderr: "abcdef", timedOut: false }),
		});
		const handle = sandbox.acquire("/w/1", { now: 0 });
		const capped = await sandbox.run(handle, ["x"], { timeoutMs: 1_000, now: 10, maxBytes: 4 });
		expect(capped.stdout).toBe("0123");
		expect(capped.stderr).toBe("abcd");
		await expect(
			sandbox.run(handle, ["x"], { timeoutMs: 1_000, now: 10, maxBytes: 0 }),
		).rejects.toThrow("bad-command");
	});

	test("liveHandles sweeps expired leases before counting", () => {
		const sandbox = host();
		sandbox.acquire("/w/1", { now: 0 });
		expect(sandbox.liveHandles(500)).toBe(1);
		expect(sandbox.liveHandles(1_000)).toBe(0);
	});
});
