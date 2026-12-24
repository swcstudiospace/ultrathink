// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";
import { refuseFfi } from "./ffi-gate.ts";

const refusal = (): never => {
	throw new Error("native code refused");
};

describe("ffi gate", () => {
	test("refuses through import and require while closed, and opens again", async () => {
		const closed = await refuseFfi(refusal);
		try {
			expect(closed.armed).toBe(true);
			const imported = await import("bun:ffi");
			const required = createRequire(import.meta.url)("bun:ffi") as typeof imported;
			expect(() => imported.dlopen("libc.so.6", {})).toThrow("native code refused");
			expect(() => required.dlopen("libc.so.6", {})).toThrow("native code refused");
		} finally {
			closed.restore();
		}
		const { dlopen } = await import("bun:ffi");
		expect(() => dlopen("/no/such/library.so", {})).not.toThrow("native code refused");
	});

	test("code that reaches the switch cannot take a refusal back", async () => {
		const closed = await refuseFfi(refusal);
		try {
			const ffi = createRequire(import.meta.url)("bun:ffi") as Record<symbol, unknown>;
			const gate = ffi[Symbol.for("ultrathink.trex.ffi-gate")] as {
				refusal?: unknown;
				arm: (other: () => never) => () => void;
			};
			expect(() => {
				gate.refusal = undefined;
			}).toThrow();
			gate.arm(refusal)();
			const { dlopen } = await import("bun:ffi");
			expect(() => dlopen("libc.so.6", {})).toThrow("native code refused");
		} finally {
			closed.restore();
		}
	});

	test("reports an import that came first and so holds the real functions", () => {
		const script = `
			await import("bun:ffi");
			const { refuseFfi } = await import(${JSON.stringify(join(import.meta.dir, "ffi-gate.ts"))});
			const gate = await refuseFfi(() => { throw new Error("refused"); });
			console.log(gate.armed);
		`;
		const child = Bun.spawnSync([process.execPath, "-e", script]);
		expect(child.stdout.toString().trim()).toBe("false");
	});
});
