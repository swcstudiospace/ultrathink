// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { $ } from "bun";
import { fileURLToPath } from "node:url";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assertCanaryPath,
	atomicSymlink,
	buildCanaryEnv,
	buildCanaryUnit,
	CANARY_ENV_PATH,
	CANARY_PORT,
	CANARY_SERVICE,
	CANARY_STATE_DIR,
	CANARY_SYSLOG,
	CANARY_UNIT_PATH,
	type CanaryArgs,
	type ConsoleArgs,
	CONSOLE_COMMANDS,
	type ConsoleCommand,
	defaultProdPaths,
	parseArgs,
	parseConsoleArgs,
	type PromoteResult,
	promoteCanary,
	readPortFromEnvFile,
	smokeProbes,
	teardownSteps,
	verifyRelease,
	type VerifyStage,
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

describe("canary console (verify, promote, rollback)", () => {
	test("console surface: subcommands, defaults, atomic symlink", () => {
		expect([...CONSOLE_COMMANDS].sort()).toEqual([
			"promote",
			"rollback",
			"teardown",
			"up",
			"verify",
		]);
		const cmd: ConsoleCommand = "verify";
		expect(cmd).toBe("verify");
		const parsed: ConsoleArgs = parseConsoleArgs(["verify", "--release", "/rel"]);
		expect(parsed.dryRun).toBe(true);
		expect(defaultProdPaths({}).root).toBe("/opt/ultrathink");
		expect(defaultProdPaths({ ULTRATHINK_ROOT: "/tmp/x" }).root).toBe("/tmp/x");
		const ldir = mkdtempSync(join(tmpdir(), "canary-link-"));
		try {
			const target = join(ldir, "rel");
			mkdirSync(target, { recursive: true });
			const link = join(ldir, "current");
			atomicSymlink(link, target);
			expect(realpathSync(link)).toBe(realpathSync(target));
		} finally {
			rmSync(ldir, { recursive: true, force: true });
		}
	});
	const PROD_UNIT = [
		"Description=x",
		"EnvironmentFile=/etc/ultrathink/ultrathink.env",
		"ExecStart=/opt/ultrathink/bin/bun run services/ultrathink/server.ts",
		"SyslogIdentifier=ultrathink-web",
		"",
		"[Install]",
		"WantedBy=multi-user.target",
		"",
	].join("\n");

	let scratch = "";
	let stubs = "";
	let tlsDir = "";

	beforeAll(async () => {
		scratch = mkdtempSync(join(tmpdir(), "canary-console-"));
		stubs = join(scratch, "stubs");
		mkdirSync(stubs, { recursive: true });
		writeFileSync(
			join(stubs, "systemctl"),
			'#!/bin/sh\necho "$*" >> "$SYSTEMCTL_STATE_FILE.calls"\nif [ "$1" = restart ] && [ -n "$SYSTEMCTL_FAIL_RESTART" ]; then echo restart-failed; exit 1; fi\ncat "$SYSTEMCTL_STATE_FILE"\n',
		);
		chmodSync(join(stubs, "systemctl"), 0o755);
		tlsDir = join(scratch, "tls");
		mkdirSync(join(tlsDir, "ops"), { recursive: true });
		await $`openssl req -x509 -newkey rsa:2048 -keyout ${join(tlsDir, "ops", "key.pem")} -out ${join(tlsDir, "ops", "cert.pem")} -days 1 -nodes -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1`.quiet();
		cpSync(join(tlsDir, "ops", "cert.pem"), join(tlsDir, "ca.pem"));
	});

	afterAll(() => {
		rmSync(scratch, { recursive: true, force: true });
	});

	function root(name: string): { dir: string; stateFile: string } {
		const dir = join(scratch, name);
		mkdirSync(dir, { recursive: true });
		const stateFile = join(dir, "systemctl-state");
		writeFileSync(stateFile, "active");
		return { dir, stateFile };
	}

	function testEnv(stateFile: string): NodeJS.ProcessEnv {
		return {
			...process.env,
			PATH: `${stubs}:${process.env.PATH ?? ""}`,
			SYSTEMCTL_STATE_FILE: stateFile,
		};
	}

	function writeUnit(dir: string, body: string = PROD_UNIT): string {
		const path = join(dir, "canary.service");
		writeFileSync(path, body);
		return path;
	}

	function writeRelease(dir: string, name = "rel"): string {
		const path = join(dir, name);
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, "REVISION"), "abc123\n");
		return path;
	}

	function serveTls(): { port: number; stop: () => void } {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			tls: {
				cert: readFileSync(join(tlsDir, "ops", "cert.pem")),
				key: readFileSync(join(tlsDir, "ops", "key.pem")),
			},
			fetch: () => new Response("ok", { status: 200 }),
		});
		if (!server.port) throw new Error("stub TLS server did not bind");
		return { port: server.port, stop: () => server.stop(true) };
	}

	async function closedPort(): Promise<number> {
		const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
		const port = server.port;
		server.stop(true);
		if (!port) throw new Error("stub server did not bind");
		return port;
	}

	function serveFlaky(failAfterHits: number, failStatus = 500): { port: number; stop: () => void } {
		let hits = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			tls: {
				cert: readFileSync(join(tlsDir, "ops", "cert.pem")),
				key: readFileSync(join(tlsDir, "ops", "key.pem")),
			},
			fetch: () => {
				hits += 1;
				return new Response(hits > failAfterHits ? "flaky" : "ok", {
					status: hits > failAfterHits ? failStatus : 200,
				});
			},
		});
		if (!server.port) throw new Error("stub TLS server did not bind");
		return { port: server.port, stop: () => server.stop(true) };
	}

	function baseOpts(dir: string, stateFile: string, overrides: Record<string, unknown> = {}) {
		return {
			unitFile: writeUnit(dir),
			releaseDir: writeRelease(dir),
			service: "ultrathink-canary",
			port: null as number | null,
			prodEnvFile: null as string | null,
			tlsDir,
			probeAttempts: 2,
			env: testEnv(stateFile),
			...overrides,
		};
	}

	test("verify passes on a healthy stub and names each passing stage", async () => {
		const { dir, stateFile } = root("verify-ok");
		const server = serveTls();
		const port = server.port;
		try {
			const stages: VerifyStage[] = await verifyRelease({ ...baseOpts(dir, stateFile), port });
			expect(stages.map((s) => s.stage)).toEqual([
				"unit-file",
				"release-dir",
				"unit-active",
				"probes",
			]);
			expect(stages.every((s) => s.ok)).toBe(true);
		} finally {
			server.stop();
		}
	});

	test("verify stops at the first failing stage and names it", async () => {
		const { dir, stateFile } = root("verify-fail");
		const missing = await verifyRelease({
			...baseOpts(dir, stateFile),
			unitFile: join(dir, "nope.service"),
		});
		expect(missing.map((s) => s.stage)).toEqual(["unit-file"]);
		expect(missing[0]?.ok).toBe(false);
		const noRev = await verifyRelease({
			...baseOpts(dir, stateFile, { releaseDir: join(dir, "absent") }),
		});
		expect(noRev.map((s) => s.stage)).toEqual(["unit-file", "release-dir"]);
		expect(noRev[1]?.ok).toBe(false);
		writeFileSync(stateFile, "inactive");
		const down = await verifyRelease({ ...baseOpts(dir, stateFile), port: await closedPort() });
		expect(down.map((s) => s.stage)).toEqual(["unit-file", "release-dir", "unit-active"]);
		expect(down[2]?.ok).toBe(false);
		writeFileSync(stateFile, "active");
		const badProbe = await verifyRelease({ ...baseOpts(dir, stateFile), port: await closedPort() });
		expect(badProbe.map((s) => s.stage)).toEqual([
			"unit-file",
			"release-dir",
			"unit-active",
			"probes",
		]);
		expect(badProbe[3]?.ok).toBe(false);
		expect(badProbe[3]?.detail).toContain("connection failed");
	});

	test("parseConsoleArgs never implies confirm and rejects unknown flags", () => {
		expect(parseConsoleArgs(["promote", "--release", "/rel"]).confirm).toBe(false);
		expect(parseConsoleArgs(["promote", "--release", "/rel", "--confirm"]).confirm).toBe(true);
		expect(() => parseConsoleArgs(["verify", "--bogus"])).toThrow("unknown argument");
		expect(() => parseConsoleArgs(["verify", "--release"])).toThrow("needs a value");
	});

	test("promote refuses without --confirm and changes nothing", async () => {
		const { dir, stateFile } = root("promote-refuse");
		const rel = writeRelease(dir);
		const current = join(dir, "current");
		symlinkSync(rel, current);
		await expect(
			promoteCanary({ ...promoteOpts(dir, current, stateFile), confirm: false }),
		).rejects.toThrow("without --confirm");
		expect(realpathSync(current)).toBe(realpathSync(rel));
	});

	function promoteOpts(dir: string, currentTarget: string, stateFile: string) {
		const current = join(dir, "current");
		if (!existsSync(current)) symlinkSync(currentTarget, current);
		return {
			releaseDir: join(dir, "next"),
			confirm: true,
			currentLink: current,
			previousLink: join(dir, "previous"),
			unit: "ultrathink-web",
			unitFile: writeUnit(dir),
			service: "ultrathink-canary",
			port: null as number | null,
			prodEnvFile: null as string | null,
			tlsDir,
			probeAttempts: 2,
			env: testEnv(stateFile),
			auditLog: join(dir, "promotions.log"),
			who: "test-runner",
		};
	}

	test("promote swaps current, records previous, and audits on success", async () => {
		const { dir, stateFile } = root("promote-ok");
		const relA = writeRelease(dir, "aaa");
		const opts = promoteOpts(dir, relA, stateFile);
		writeRelease(dir, "next");
		const server = serveTls();
		const port = server.port;
		try {
			const result: PromoteResult = await promoteCanary({ ...opts, port });
			expect(result.swapped).toBe(true);
			expect(result.restored).toBe(false);
			expect(realpathSync(opts.currentLink)).toBe(realpathSync(join(dir, "next")));
			expect(realpathSync(opts.previousLink)).toBe(realpathSync(relA));
			const audit = readFileSync(opts.auditLog, "utf8");
			expect(audit).toContain("action=promote");
			expect(audit).toContain("test-runner");
		} finally {
			server.stop();
		}
	});

	function restarts(stateFile: string): number {
		return readFileSync(`${stateFile}.calls`, "utf8")
			.split("\n")
			.filter((l) => l.startsWith("restart ")).length;
	}

	test("a failed promote keeps the earlier rollback target and reports an unhealthy restore", async () => {
		const { dir, stateFile } = root("promote-fail-older");
		const relA = writeRelease(dir, "aaa");
		const older = writeRelease(dir, "older");
		const opts = promoteOpts(dir, relA, stateFile);
		symlinkSync(older, opts.previousLink);
		writeRelease(dir, "next");
		const server = serveFlaky(2);
		try {
			await expect(promoteCanary({ ...opts, port: server.port })).rejects.toThrow("NOT healthy");
			expect(realpathSync(opts.currentLink)).toBe(realpathSync(relA));
			expect(realpathSync(opts.previousLink)).toBe(realpathSync(older));
			expect(restarts(stateFile)).toBe(2);
		} finally {
			server.stop();
		}
	});

	test("promote refuses a previous link that is not a symlink and swaps nothing", async () => {
		const { dir, stateFile } = root("promote-previous-file");
		const relA = writeRelease(dir, "aaa");
		const opts = promoteOpts(dir, relA, stateFile);
		writeFileSync(opts.previousLink, "not a link\n");
		writeRelease(dir, "next");
		const server = serveFlaky(2);
		try {
			await expect(promoteCanary({ ...opts, port: server.port })).rejects.toThrow("not a symlink");
			expect(realpathSync(opts.currentLink)).toBe(realpathSync(relA));
			expect(readFileSync(opts.previousLink, "utf8")).toBe("not a link\n");
		} finally {
			server.stop();
		}
	});

	test("a failed first promote leaves no current release and stops the unit", async () => {
		const { dir, stateFile } = root("promote-fail-first");
		const relA = writeRelease(dir, "aaa");
		const opts = promoteOpts(dir, relA, stateFile);
		rmSync(opts.currentLink);
		writeRelease(dir, "next");
		const server = serveFlaky(2);
		try {
			await expect(promoteCanary({ ...opts, port: server.port })).rejects.toThrow("unit stopped");
			expect(existsSync(opts.currentLink)).toBe(false);
			expect(readFileSync(`${stateFile}.calls`, "utf8")).toContain("stop ultrathink-web");
		} finally {
			server.stop();
		}
	});

	test("promote restores previous and reports on probe failure", async () => {
		const { dir, stateFile } = root("promote-fail");
		const relA = writeRelease(dir, "aaa");
		const opts = promoteOpts(dir, relA, stateFile);
		writeRelease(dir, "next");
		// First two hits (verify probes) answer 200; later hits answer 500, so
		// verify passes and the post-swap probes fail deterministically.
		const server = serveFlaky(2);
		try {
			await expect(promoteCanary({ ...opts, port: server.port })).rejects.toThrow(
				"previous restored",
			);
			expect(realpathSync(opts.currentLink)).toBe(realpathSync(relA));
			expect(existsSync(opts.previousLink)).toBe(false);
			expect(restarts(stateFile)).toBe(2);
			expect(readFileSync(opts.auditLog, "utf8")).toContain("action=promote");
		} finally {
			server.stop();
		}
	});
	test("promote restores previous when the restart fails", async () => {
		const { dir, stateFile } = root("promote-restart-fail");
		const relA = writeRelease(dir, "aaa");
		const opts = promoteOpts(dir, relA, stateFile);
		writeRelease(dir, "next");
		const server = serveFlaky(100);
		try {
			await expect(
				promoteCanary({
					...opts,
					port: server.port,
					env: { ...opts.env, SYSTEMCTL_FAIL_RESTART: "1" },
				}),
			).rejects.toThrow("previous restored");
			expect(realpathSync(opts.currentLink)).toBe(realpathSync(relA));
			expect(existsSync(opts.previousLink)).toBe(false);
			expect(restarts(stateFile)).toBe(2);
		} finally {
			server.stop();
		}
	});

	test("rollback --dry-run prints the delegated command and writes nothing", async () => {
		const { dir } = root("rollback-dry");
		const script = fileURLToPath(new URL("./canary.ts", import.meta.url));
		const before = readdirSync(dir);
		const out = await $`bun ${script} rollback --dry-run --release-script /tmp/rel.sh`.text();
		expect(out).toContain("bash /tmp/rel.sh rollback");
		expect(readdirSync(dir)).toEqual(before);
	});
	test("readPortFromEnvFile reads ULTRATHINK_PORT and ignores the rest", () => {
		expect(readPortFromEnvFile("ULTRATHINK_PORT=8796\nOTHER=x\n")).toBe(8796);
		expect(readPortFromEnvFile("# comment\nPORT=1\n")).toBeUndefined();
	});
});
