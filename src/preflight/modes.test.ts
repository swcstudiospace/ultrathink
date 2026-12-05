// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	DEFAULT_ADAPTER_MODE,
	ALLOWLIST_ENV,
	LIVE_ENV_GATE,
	isAdapterMode,
	parseAllowlist,
	resolveMode,
} from "./modes.ts";

describe("adapter modes", () => {
	test("absent mode defaults to sandbox, the offline-safe fake", () => {
		expect(DEFAULT_ADAPTER_MODE).toBe("sandbox");
		expect(resolveMode("omp", { env: {} })).toEqual({ ok: true, mode: "sandbox", live: false });
	});

	test("live is default-deny: no env gate, no allowlist, refusal naming the env gate", () => {
		expect(resolveMode("omp", { mode: "live", env: {} })).toEqual({
			ok: false,
			mode: "live",
			reason: "live_gate_closed",
			missingGate: "env",
		});
	});

	test("live with env gate but no allowlist entry refuses naming the allowlist", () => {
		expect(resolveMode("omp", { mode: "live", env: { [LIVE_ENV_GATE]: "1" } })).toEqual({
			ok: false,
			mode: "live",
			reason: "live_gate_closed",
			missingGate: "allowlist",
		});
		// Allowlisting a different fabric does not open this one.
		expect(
			resolveMode("omp", { mode: "live", allowlist: ["hermes"], env: { [LIVE_ENV_GATE]: "1" } }).ok,
		).toBe(false);
	});

	test("live with both gates passes; env allowlist is parsed", () => {
		expect(
			resolveMode("omp", {
				mode: "live",
				env: { [LIVE_ENV_GATE]: "1", [ALLOWLIST_ENV]: " hermes, omp ,,hermes " },
			}),
		).toEqual({ ok: true, mode: "live", live: true });
		// The env gate is exact: anything but "1" stays closed.
		expect(
			resolveMode("omp", { mode: "live", allowlist: ["omp"], env: { [LIVE_ENV_GATE]: "true" } }).ok,
		).toBe(false);
		expect(
			resolveMode("omp", { mode: "live", allowlist: ["omp"], env: { [LIVE_ENV_GATE]: " 1 " } }).ok,
		).toBe(false);
	});

	test("explicit allowlist wins over the env var", () => {
		expect(
			resolveMode("omp", {
				mode: "live",
				allowlist: [],
				env: { [LIVE_ENV_GATE]: "1", [ALLOWLIST_ENV]: "omp" },
			}).ok,
		).toBe(false);
	});

	test("recorded, sandbox and null need no live gates", () => {
		for (const mode of ["recorded", "sandbox", "null"] as const) {
			expect(resolveMode("muse", { mode, env: {} })).toEqual({ ok: true, mode, live: false });
		}
	});

	test("unknown fabric is refused in every mode", () => {
		expect(resolveMode("nope", { mode: "sandbox", env: {} })).toEqual({
			ok: false,
			mode: "sandbox",
			reason: "unknown_fabric",
		});
	});

	test("parseAllowlist trims, drops blanks and dedupes", () => {
		expect(parseAllowlist(undefined)).toEqual([]);
		expect(parseAllowlist("")).toEqual([]);
		expect(parseAllowlist(" a, b ,,a ,")).toEqual(["a", "b"]);
		expect(isAdapterMode("live")).toBe(true);
		expect(isAdapterMode("bogus")).toBe(false);
	});
});
