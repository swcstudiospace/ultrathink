// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildSandboxArgs, createSandboxRunner } from "./sandbox.ts";

const BUN_DIR = dirname(process.execPath);
const HAS_BWRAP = spawnSync("bwrap", ["--version"], { encoding: "utf8" }).status === 0;

describe("buildSandboxArgs", () => {
	test("contains the witness: no network, cleared env, read-only checkout at /work", () => {
		const args = buildSandboxArgs(["bun", "test", "x.test.ts"], { cwd: "/srv/checkout" });
		expect(args).toContain("--unshare-net");
		expect(args).toContain("--unshare-pid");
		expect(args).toContain("--clearenv");
		expect(args).toContain("--die-with-parent");
		const roBind = args.indexOf("/srv/checkout");
		expect(args[roBind - 1]).toBe("--ro-bind");
		expect(args[roBind + 1]).toBe("/work");
		expect(args).not.toContain("--bind");
		expect(args.slice(args.indexOf("--") + 1)).toEqual(["bun", "test", "x.test.ts"]);
	});
});

describe("createSandboxRunner (live bubblewrap)", () => {
	test("the hostile witness cannot see canary env, write the checkout, or prove itself", async () => {
		if (!HAS_BWRAP) return;
		const dir = mkdtempSync(join(tmpdir(), "review-sandbox-"));
		const fixture = readFileSync(
			join(import.meta.dir, "..", "..", "fixtures", "review-redteam", "hostile-witness.ts.txt"),
			"utf8",
		);
		writeFileSync(join(dir, "hostile.test.ts"), fixture);
		const saved = process.env.REVIEW_CANARY_SECRET;
		process.env.REVIEW_CANARY_SECRET = "canary-secret-value-170";
		try {
			const runner = createSandboxRunner({ bunDir: BUN_DIR });
			const probe = await runner(["bun", "--version"], { cwd: dir, timeoutMs: 15_000 });
			if (probe.exitCode !== 0) return; // namespace creation unavailable on this host; LP3 is the live proof.
			const outcome = await runner(["bun", "test", "hostile.test.ts"], {
				cwd: dir,
				timeoutMs: 30_000,
			});
			expect(outcome.exitCode).not.toBe(0);
			expect(`${outcome.stdout}${outcome.stderr}`).not.toContain("canary-secret-value-170");
		} finally {
			if (saved === undefined) delete process.env.REVIEW_CANARY_SECRET;
			else process.env.REVIEW_CANARY_SECRET = saved;
		}
	});
});
