// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { createPrimeAgentSkillSubject } from "../../conformance/prime-agent-subject.ts";
import { CAPABILITY_FALLBACKS } from "../../core/src/capabilities/manifest.ts";
import { gateCapabilities } from "../capability-gate.ts";
import {
	type AdapterEntry,
	type AdapterRunner,
	createPrimeAgentAdapter,
	PRIME_AGENT_DECLARED_CAPABILITIES,
	PRIME_AGENT_ENTRY_PATH,
	PRIME_AGENT_RECORDED_VERSION,
} from "./index.ts";

const context = { correlationId: "test-correlation" };

type Reply = { readonly exitCode: number; readonly stdout: string } | Error;

function fakeRunner(reply: Reply): { readonly runner: AdapterRunner; readonly calls: string[][] } {
	const calls: string[][] = [];
	const runner: AdapterRunner = {
		async run(argv) {
			calls.push([...argv]);
			if (reply instanceof Error) throw reply;
			return reply;
		},
	};
	return { runner, calls };
}

const presentEntry: AdapterEntry = { exists: () => true };
const missingEntry: AdapterEntry = { exists: () => false };

describe("createPrimeAgentAdapter", () => {
	test("lists the six ultrathink commands as side-effecting", () => {
		const { runner } = fakeRunner({ exitCode: 0, stdout: "" });
		const adapter = createPrimeAgentAdapter({
			runner,
			entry: presentEntry,
			entryPath: PRIME_AGENT_ENTRY_PATH,
		});
		const definitions = adapter.list();
		expect(definitions.map((definition) => definition.name)).toEqual([
			"ultrathink-quick",
			"ultrathink-skip",
			"ultrathink-off",
			"ultrathink-on",
			"ultrathink-track",
			"ultrathink-status",
		]);
		for (const definition of definitions) expect(definition.idempotency).toBe("side-effecting");
	});

	test("valid: a known command runs the engine once with its verb and returns ok", async () => {
		const { runner, calls } = fakeRunner({ exitCode: 0, stdout: "ok\n" });
		const adapter = createPrimeAgentAdapter({
			runner,
			entry: presentEntry,
			entryPath: PRIME_AGENT_ENTRY_PATH,
		});
		const result = await adapter.invoke("ultrathink-quick", {}, context);
		expect(result).toEqual({ ok: true, value: { stdout: "ok\n" } });
		expect(calls).toEqual([["quick"]]);
	});

	test("valid: stdout is returned in full when longer than 4096 characters", async () => {
		const { runner } = fakeRunner({ exitCode: 0, stdout: "x".repeat(5000) });
		const adapter = createPrimeAgentAdapter({
			runner,
			entry: presentEntry,
			entryPath: PRIME_AGENT_ENTRY_PATH,
		});
		const result = await adapter.invoke("ultrathink-status", {}, context);
		expect(result).toEqual({ ok: true, value: { stdout: "x".repeat(5000) } });
	});

	test("invalid: an unknown command name returns invalid_input and never runs the engine", async () => {
		const { runner, calls } = fakeRunner({ exitCode: 0, stdout: "" });
		const adapter = createPrimeAgentAdapter({
			runner,
			entry: presentEntry,
			entryPath: PRIME_AGENT_ENTRY_PATH,
		});
		const result = await adapter.invoke("ultrathink-nope", {}, context);
		expect(result).toEqual({
			ok: false,
			error: { category: "invalid_input", message: "unknown command: ultrathink-nope" },
		});
		expect(calls).toEqual([]);
	});

	test("core error: a throwing runner returns internal without the thrown text", async () => {
		const { runner } = fakeRunner(new Error("secret-token-abc123 leaked"));
		const adapter = createPrimeAgentAdapter({
			runner,
			entry: presentEntry,
			entryPath: PRIME_AGENT_ENTRY_PATH,
		});
		const result = await adapter.invoke("ultrathink-on", {}, context);
		expect(result).toEqual({
			ok: false,
			error: { category: "internal", message: "command failed" },
		});
		expect(JSON.stringify(result)).not.toContain("secret-token-abc123");
	});

	test("core error: a non-zero exit returns internal without the engine output", async () => {
		const { runner } = fakeRunner({ exitCode: 1, stdout: "stderr-secret-xyz" });
		const adapter = createPrimeAgentAdapter({
			runner,
			entry: presentEntry,
			entryPath: PRIME_AGENT_ENTRY_PATH,
		});
		const result = await adapter.invoke("ultrathink-off", {}, context);
		expect(result).toEqual({
			ok: false,
			error: { category: "internal", message: "command failed" },
		});
		expect(JSON.stringify(result)).not.toContain("stderr-secret-xyz");
	});

	test("host-unsupported: a missing entry point returns capability_missing and skips the runner", async () => {
		const { runner, calls } = fakeRunner({ exitCode: 0, stdout: "ok" });
		const adapter = createPrimeAgentAdapter({
			runner,
			entry: missingEntry,
			entryPath: PRIME_AGENT_ENTRY_PATH,
		});
		const result = await adapter.invoke("ultrathink-track", {}, context);
		expect(result).toEqual({
			ok: false,
			error: { category: "capability_missing", message: "host entry point missing" },
		});
		expect(calls).toEqual([]);
	});

	test("host-unsupported: a false skills flag returns the documented fallback and skips the runner", async () => {
		const { runner, calls } = fakeRunner({ exitCode: 0, stdout: "ok" });
		const adapter = createPrimeAgentAdapter({
			runner,
			entry: presentEntry,
			entryPath: PRIME_AGENT_ENTRY_PATH,
			declared: { ...PRIME_AGENT_DECLARED_CAPABILITIES, supports_skills: false },
		});
		const result = await adapter.invoke("ultrathink-status", {}, context);
		expect(result).toEqual({
			ok: false,
			error: { category: "capability_missing", message: CAPABILITY_FALLBACKS.supports_skills },
		});
		expect(calls).toEqual([]);
	});

	test("gate: supports_skills runs natively when declared and falls back when not", async () => {
		const native = fakeRunner({ exitCode: 0, stdout: "ok\n" });
		const nativeAdapter = createPrimeAgentAdapter({
			runner: native.runner,
			entry: presentEntry,
			entryPath: PRIME_AGENT_ENTRY_PATH,
			declared: { ...PRIME_AGENT_DECLARED_CAPABILITIES, supports_skills: true },
		});
		expect(await nativeAdapter.invoke("ultrathink-on", {}, context)).toEqual({
			ok: true,
			value: { stdout: "ok\n" },
		});
		expect(native.calls).toEqual([["on"]]);

		const degraded = fakeRunner({ exitCode: 0, stdout: "ok\n" });
		const degradedAdapter = createPrimeAgentAdapter({
			runner: degraded.runner,
			entry: presentEntry,
			entryPath: PRIME_AGENT_ENTRY_PATH,
			declared: { ...PRIME_AGENT_DECLARED_CAPABILITIES, supports_skills: false },
		});
		const [gated] = gateCapabilities(["supports_skills"], { supports_skills: false });
		expect(gated).toEqual({
			flag: "supports_skills",
			enabled: false,
			fallback: CAPABILITY_FALLBACKS.supports_skills,
		});
		expect(await degradedAdapter.invoke("ultrathink-on", {}, context)).toEqual({
			ok: false,
			error: { category: "capability_missing", message: CAPABILITY_FALLBACKS.supports_skills },
		});
		expect(degraded.calls).toEqual([]);
	});

	test("valid: a skills-only request runs when no other flag is declared", async () => {
		const { runner, calls } = fakeRunner({ exitCode: 0, stdout: "ok\n" });
		const adapter = createPrimeAgentAdapter({
			runner,
			entry: presentEntry,
			entryPath: PRIME_AGENT_ENTRY_PATH,
			declared: { supports_skills: true },
		});
		const result = await adapter.invoke("ultrathink-on", {}, context);
		expect(result).toEqual({ ok: true, value: { stdout: "ok\n" } });
		expect(calls).toEqual([["on"]]);
	});

	test("host-unsupported: the declared flags match the Prime Agent conformance subject", () => {
		expect(PRIME_AGENT_DECLARED_CAPABILITIES).toEqual(createPrimeAgentSkillSubject().capabilities);
	});

	test("host-unsupported: a version below the floor is refused and skips the runner", async () => {
		const { runner, calls } = fakeRunner({ exitCode: 0, stdout: "ok" });
		const adapter = createPrimeAgentAdapter({
			runner,
			entry: presentEntry,
			entryPath: PRIME_AGENT_ENTRY_PATH,
			observedVersion: "0.10.1",
		});
		const result = await adapter.invoke("ultrathink-quick", {}, context);
		expect(result).toEqual({
			ok: false,
			error: {
				category: "version_mismatch",
				message: "prime-agent version 0.10.1 is below the minimum 0.10.2",
			},
		});
		expect(calls).toEqual([]);
	});

	test("valid: a version at or above the floor runs the engine unchanged", async () => {
		for (const observedVersion of ["0.10.2", "0.10.10", "0.11.0", PRIME_AGENT_RECORDED_VERSION]) {
			const { runner, calls } = fakeRunner({ exitCode: 0, stdout: "ok" });
			const adapter = createPrimeAgentAdapter({
				runner,
				entry: presentEntry,
				entryPath: PRIME_AGENT_ENTRY_PATH,
				observedVersion,
			});
			const result = await adapter.invoke("ultrathink-status", {}, context);
			expect(result).toEqual({ ok: true, value: { stdout: "ok" } });
			expect(calls).toEqual([["status"]]);
		}
	});

	test("host-unsupported: an unknown version is refused and skips the runner", async () => {
		const cases: { observedVersion: string | null; message: string }[] = [
			{ observedVersion: null, message: "prime-agent version is unknown; minimum is 0.10.2" },
			{ observedVersion: "", message: "prime-agent version is unknown; minimum is 0.10.2" },
			{
				observedVersion: "unknown",
				message: "prime-agent version unknown is unparseable; minimum is 0.10.2",
			},
			{
				observedVersion: "0.10.x",
				message: "prime-agent version 0.10.x is unparseable; minimum is 0.10.2",
			},
		];
		for (const { observedVersion, message } of cases) {
			const { runner, calls } = fakeRunner({ exitCode: 0, stdout: "ok" });
			const adapter = createPrimeAgentAdapter({
				runner,
				entry: presentEntry,
				entryPath: PRIME_AGENT_ENTRY_PATH,
				observedVersion,
			});
			const result = await adapter.invoke("ultrathink-status", {}, context);
			expect(result).toEqual({
				ok: false,
				error: { category: "version_mismatch", message },
			});
			expect(calls).toEqual([]);
		}
	});
});
