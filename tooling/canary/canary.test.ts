// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { $ } from "bun";
import { fileURLToPath } from "node:url";
import {
	assertCanaryPath,
	buildCanaryEnv,
	buildCanaryUnit,
	CANARY_ENV_PATH,
	CANARY_PORT,
	CANARY_SERVICE,
	CANARY_STATE_DIR,
	CANARY_SYSLOG,
	CANARY_UNIT_PATH,
	type CanaryArgs,
	parseArgs,
	smokeProbes,
	teardownSteps,
} from "./canary.ts";

const PROD_UNIT = `Description=x
Documentation=file:///opt/ultrathink/current/docs/ops/runbook-ultrathink.md
WorkingDirectory=/opt/ultrathink/current
EnvironmentFile=/etc/ultrathink/ultrathink.env
Environment=HOME=/var/lib/ultrathink/home
StateDirectory=ultrathink
SyslogIdentifier=ultrathink-web

[Install]
WantedBy=multi-user.target
`;

describe("canary unit builder", () => {
	test("renders env, unit, and teardown from the runbook procedure", () => {
		expect(buildCanaryEnv()).toBe(
			"ULTRATHINK_PORT=8796\nULTRATHINK_STATE_DIR=/var/lib/ultrathink-canary\n",
		);
		const unit = buildCanaryUnit(PROD_UNIT, "/opt/ultrathink/releases/abc");
		expect(unit).toContain("WorkingDirectory=/opt/ultrathink/releases/abc");
		expect(unit).toContain("Environment=HOME=/var/lib/ultrathink-canary/home");
		expect(unit).toContain("StateDirectory=ultrathink-canary");
		expect(unit).toContain(`SyslogIdentifier=${CANARY_SYSLOG}`);
		expect(unit).toContain(`EnvironmentFile=${CANARY_ENV_PATH}`);
		expect(unit).not.toContain("Documentation=");
		expect(unit).not.toContain("[Install]");
		expect(unit).not.toContain("/opt/ultrathink/current");
		expect(unit).not.toContain("/var/lib/ultrathink/home");
	});

	test("fails closed when the production unit has no EnvironmentFile line", () => {
		expect(() => buildCanaryUnit("StateDirectory=ultrathink\n", "/rel")).toThrow(
			"no EnvironmentFile= line",
		);
	});

	test("probes hit the canary port and teardown only touches canary paths", () => {
		const probes = smokeProbes();
		expect(probes.length).toBe(2);
		expect(probes[0]).toContain(`127.0.0.1:${CANARY_PORT}/healthz`);
		expect(probes[1]).toContain(`127.0.0.1:${CANARY_PORT}/readyz`);
		const steps = teardownSteps();
		expect(steps.filter((step) => step.startsWith("rm"))).not.toEqual([]);
		for (const step of steps.filter((step) => step.startsWith("rm"))) {
			expect(step).toContain("canary");
		}
		expect(() => assertCanaryPath("/etc/ultrathink/ultrathink.env")).toThrow("non-canary path");
		expect(() => assertCanaryPath(CANARY_STATE_DIR)).not.toThrow();
	});

	test("dry-run is the default and prints steps without writing", async () => {
		const parsed: CanaryArgs = parseArgs([]);
		expect(parsed).toMatchObject({ dryRun: true, apply: false, teardown: false });
		expect(parseArgs(["--apply", "--release", "/rel"])).toMatchObject({
			dryRun: false,
			apply: true,
			release: "/rel",
		});
		const script = fileURLToPath(new URL("./canary.ts", import.meta.url));
		const out = await $`bun ${script} --dry-run --release /tmp/rel-dry`.text();
		expect(out).toContain("8796");
		expect(out).toContain(CANARY_SERVICE);
		expect(out).toContain(CANARY_ENV_PATH);
		expect(out).toContain(CANARY_UNIT_PATH);
	});
});
