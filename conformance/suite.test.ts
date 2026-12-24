// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConformanceSubject, registerConformance } from "./suite.ts";

const DECLARED_COMMANDS: readonly string[] = ["ping", "status"];

const fakeSubject: ConformanceSubject = {
	name: "fake-adapter",
	capabilities: { streaming: false, cancellation: true },
	commands: DECLARED_COMMANDS,
	invoke: async (command, _input, _correlationId) => {
		if (DECLARED_COMMANDS.includes(command)) {
			return { ok: true };
		}
		return {
			ok: false,
			error: { category: "invalid_input", message: `unknown command: ${command}` },
		};
	},
};

registerConformance(fakeSubject);

test("the suite fails a subject whose declared command returns ok false", async () => {
	const dir = mkdtempSync(join(tmpdir(), "conformance-broken-"));
	try {
		writeFileSync(
			join(dir, "broken.test.ts"),
			`import { registerConformance } from ${JSON.stringify(join(import.meta.dir, "suite.ts"))};
registerConformance({
	name: "broken-adapter",
	capabilities: {},
	commands: ["ping"],
	invoke: async (command) => ({
		ok: false,
		error: { category: command === "ping" ? "internal" : "invalid_input", message: "broken" },
	}),
});
`,
		);
		const run = Bun.spawn([process.execPath, "test", "./broken.test.ts"], {
			cwd: dir,
			stdout: "ignore",
			stderr: "pipe",
		});
		const [stderr, exitCode] = await Promise.all([new Response(run.stderr).text(), run.exited]);
		expect(exitCode).toBe(1);
		expect(stderr).toContain("(fail) broken-adapter > every declared command succeeds");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);
