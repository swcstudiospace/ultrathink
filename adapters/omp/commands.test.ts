// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { createOmpConformanceSubject } from "../../conformance/omp-subject.ts";
import { CAPABILITY_FALLBACKS } from "../../core/src/capabilities/manifest.ts";
import { HOST_VERSION_FLOORS } from "../version-floor.ts";
import { OMP_DECLARED_FLAGS, type OmpCommandHandler, createOmpCommandPort } from "./commands.ts";

/** Omp version recorded in docs/plugin-research/host-contracts.md ("Host versions used"). The live version is not read. */
const RECORDED_OMP_VERSION = "18.19.0";

const input = { args: "now", ctx: {} };
const context = { correlationId: "test" };

function recordingHandlers(calls: string[]): ReadonlyMap<string, OmpCommandHandler> {
	return new Map<string, OmpCommandHandler>([
		[
			"ultrathink-status",
			(args) => {
				calls.push(args);
				return "status";
			},
		],
	]);
}

describe("createOmpCommandPort without an observed version", () => {
	test("lists and routes commands unchanged when no version is supplied", async () => {
		const calls: string[] = [];
		const port = createOmpCommandPort(recordingHandlers(calls));

		expect(port.list().map((definition) => definition.name)).toEqual(["ultrathink-status"]);
		expect(await port.invoke("ultrathink-status", input, context)).toEqual({
			ok: true,
			value: "status",
		});
		expect(calls).toEqual(["now"]);
	});

	test("a handler that throws still yields the fixed message, not its text", async () => {
		const port = createOmpCommandPort(
			new Map<string, OmpCommandHandler>([
				[
					"ultrathink-status",
					() => {
						throw new Error("token=abc");
					},
				],
			]),
		);

		expect(await port.invoke("ultrathink-status", input, context)).toEqual({
			ok: false,
			error: { category: "internal", message: "command failed" },
		});
	});
});

describe("createOmpCommandPort version floor", () => {
	test("the recorded version, which equals the floor, routes commands unchanged", async () => {
		expect(HOST_VERSION_FLOORS.omp).toBe(RECORDED_OMP_VERSION);
		const calls: string[] = [];
		const port = createOmpCommandPort(recordingHandlers(calls), {
			observedVersion: RECORDED_OMP_VERSION,
		});

		expect(port.list().map((definition) => definition.name)).toEqual(["ultrathink-status"]);
		expect(await port.invoke("ultrathink-status", input, context)).toEqual({
			ok: true,
			value: "status",
		});
		expect(calls).toEqual(["now"]);
	});

	test("a version above the floor routes commands unchanged", async () => {
		const port = createOmpCommandPort(recordingHandlers([]), { observedVersion: "18.20.0" });

		expect(await port.invoke("ultrathink-status", input, context)).toEqual({
			ok: true,
			value: "status",
		});
	});

	test("a version below the floor is refused: no command listed, handler never called", async () => {
		const calls: string[] = [];
		const port = createOmpCommandPort(recordingHandlers(calls), { observedVersion: "18.18.9" });

		expect(port.list()).toEqual([]);
		expect(await port.invoke("ultrathink-status", input, context)).toEqual({
			ok: false,
			error: {
				category: "internal",
				message: "omp version 18.18.9 is below the minimum 18.19.0",
			},
		});
		expect(calls).toEqual([]);
	});

	test("an unknown version is refused fail-closed", async () => {
		const calls: string[] = [];
		for (const { observedVersion, message } of [
			{ observedVersion: null, message: "omp version is unknown; minimum is 18.19.0" },
			{
				observedVersion: "unknown",
				message: "omp version unknown is unparseable; minimum is 18.19.0",
			},
			{ observedVersion: "1.x", message: "omp version 1.x is unparseable; minimum is 18.19.0" },
		] as const) {
			const port = createOmpCommandPort(recordingHandlers(calls), { observedVersion });

			expect(port.list()).toEqual([]);
			expect(await port.invoke("ultrathink-status", input, context)).toEqual({
				ok: false,
				error: { category: "internal", message },
			});
		}
		expect(calls).toEqual([]);
	});
});

describe("createOmpCommandPort declared capabilities", () => {
	test("OMP_DECLARED_FLAGS matches conformance/omp-subject.ts", () => {
		expect(OMP_DECLARED_FLAGS).toEqual(createOmpConformanceSubject().capabilities);
	});

	test("supports_slash_commands: declared true routes the handler natively", async () => {
		const calls: string[] = [];
		const port = createOmpCommandPort(recordingHandlers(calls), {
			declared: { ...OMP_DECLARED_FLAGS, supports_slash_commands: true },
		});

		expect(await port.invoke("ultrathink-status", input, context)).toEqual({
			ok: true,
			value: "status",
		});
		expect(calls).toEqual(["now"]);
	});

	test("supports_slash_commands: declared false returns its fallback and never runs the handler", async () => {
		const calls: string[] = [];
		const port = createOmpCommandPort(recordingHandlers(calls), {
			declared: { ...OMP_DECLARED_FLAGS, supports_slash_commands: false },
		});

		expect(await port.invoke("ultrathink-status", input, context)).toEqual({
			ok: true,
			value: CAPABILITY_FALLBACKS.supports_slash_commands,
		});
		expect(calls).toEqual([]);
	});

	test("supports_hooks: declared true routes the handler natively", async () => {
		const calls: string[] = [];
		const port = createOmpCommandPort(recordingHandlers(calls), {
			declared: { ...OMP_DECLARED_FLAGS, supports_hooks: true },
		});

		expect(await port.invoke("ultrathink-status", input, context)).toEqual({
			ok: true,
			value: "status",
		});
		expect(calls).toEqual(["now"]);
	});

	test("supports_hooks: declared false returns its fallback and never runs the handler", async () => {
		const calls: string[] = [];
		const port = createOmpCommandPort(recordingHandlers(calls), {
			declared: { ...OMP_DECLARED_FLAGS, supports_hooks: false },
		});

		expect(await port.invoke("ultrathink-status", input, context)).toEqual({
			ok: true,
			value: CAPABILITY_FALLBACKS.supports_hooks,
		});
		expect(calls).toEqual([]);
	});

	test("both gated flags false return both fallbacks, one per line", async () => {
		const calls: string[] = [];
		const port = createOmpCommandPort(recordingHandlers(calls), {
			declared: {
				...OMP_DECLARED_FLAGS,
				supports_slash_commands: false,
				supports_hooks: false,
			},
		});

		expect(await port.invoke("ultrathink-status", input, context)).toEqual({
			ok: true,
			value: `${CAPABILITY_FALLBACKS.supports_slash_commands}\n${CAPABILITY_FALLBACKS.supports_hooks}`,
		});
		expect(calls).toEqual([]);
	});

	test("flags the port does not request leave routing unchanged", async () => {
		const calls: string[] = [];
		const port = createOmpCommandPort(recordingHandlers(calls), {
			declared: {
				...OMP_DECLARED_FLAGS,
				supports_persistent_state: false,
				supports_subagents: true,
			},
		});

		expect(await port.invoke("ultrathink-status", input, context)).toEqual({
			ok: true,
			value: "status",
		});
		expect(calls).toEqual(["now"]);
	});
});
