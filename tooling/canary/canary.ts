// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Canary console: scripts the manual canary procedure from
 * docs/ops/runbook-ultrathink.md (first-cutover section 2) and stages the
 * promote path, without live writes unless the operator asks for them.
 *
 * Subcommands (console interface):
 * - `up --release DIR [--dry-run] [--apply]`: stand the canary up (dry run
 *   prints, apply writes env + unit, reloads, starts, probes).
 * - `verify --release DIR [options]`: staged pre-promote checks (unit file,
 *   release dir, unit active, smoke probes); first failure stops with its name.
 * - `promote --release DIR --confirm [options]`: refuses without --confirm
 *   (never automatic); verifies first, audits, swaps current, restarts the
 *   prod unit, probes; on failure auto-restores and reports.
 * - `rollback [--dry-run]`: delegates to `deploy/ultrathink-release.sh
 *   rollback` (single command; dry run prints it). Covered by the release
 *   drill tests; no duplicated logic here.
 * - `teardown [--dry-run]`: stops the canary and removes canary-shaped paths.
 *
 * Legacy bare flags (`--dry-run`, `--apply`, `--teardown`, `--release`) keep
 * working exactly as before by mapping onto `up` / `teardown`.
 */
import { appendFile, chmod, readFile, rm, writeFile } from "node:fs/promises";
import {
	existsSync,
	lstatSync,
	readlinkSync,
	realpathSync,
	renameSync,
	symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { $ } from "bun";

export const CANARY_PORT = 8796;
export const CANARY_STATE_DIR = "/var/lib/ultrathink-canary";
export const CANARY_ENV_PATH = "/etc/ultrathink/canary.env";
export const CANARY_UNIT_PATH = "/etc/systemd/system/ultrathink-canary.service";
export const CANARY_SERVICE = "ultrathink-canary";
export const CANARY_SYSLOG = "ultrathink-canary";

const TLS_BASE = "/etc/ultrathink/tls";
const RELEASE_SCRIPT = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"deploy",
	"ultrathink-release.sh",
);

/** Renders the canary env file: port + isolated state dir, nothing else. */
export function buildCanaryEnv(): string {
	return `ULTRATHINK_PORT=${CANARY_PORT}\nULTRATHINK_STATE_DIR=${CANARY_STATE_DIR}\n`;
}

function transformLine(line: string, releaseDir: string): string | null {
	if (/^Documentation=/.test(line)) return null;
	if (/^StateDirectory=ultrathink$/.test(line)) return `StateDirectory=${CANARY_SERVICE}`;
	if (/^SyslogIdentifier=.*/.test(line)) return `SyslogIdentifier=${CANARY_SYSLOG}`;
	return line
		.replaceAll("/opt/ultrathink/current", releaseDir)
		.replaceAll("/var/lib/ultrathink", CANARY_STATE_DIR);
}

/**
 * Renders the canary unit from the production unit text plus the release dir.
 * Mirrors the runbook sed script line-for-line, except it fails closed when
 * the production unit has no EnvironmentFile= line instead of silently
 * dropping the canary env include.
 */
export function buildCanaryUnit(prodUnit: string, releaseDir: string): string {
	const out: string[] = [];
	let inInstall = false;
	let sawEnvFile = false;
	for (const raw of prodUnit.split("\n")) {
		if (/^\[Install\]/.test(raw)) {
			inInstall = true;
			continue;
		}
		if (inInstall) continue;
		const mapped = transformLine(raw, releaseDir);
		if (mapped === null) continue;
		out.push(mapped);
		if (/^EnvironmentFile=/.test(raw)) {
			sawEnvFile = true;
			out.push(`EnvironmentFile=${CANARY_ENV_PATH}`);
		}
	}
	if (!sawEnvFile) {
		throw new Error("refusing canary unit: production unit has no EnvironmentFile= line");
	}
	return out.join("\n");
}

/** The two smoke probes; both must answer 200. Returned as shell strings for the operator log. */
export function smokeProbes(): string[] {
	const base = [
		"curl -s",
		`--cacert ${TLS_BASE}/ca.pem`,
		`--cert ${TLS_BASE}/ops/cert.pem --key ${TLS_BASE}/ops/key.pem`,
	].join(" ");
	return [
		`${base} -o /dev/null -w '%{http_code}\\n' https://127.0.0.1:${CANARY_PORT}/healthz`,
		`${base} -w '\\n%{http_code}\\n' https://127.0.0.1:${CANARY_PORT}/readyz`,
	];
}

/** Ordered teardown shell steps. Every destructive path is canary-shaped (see assertCanaryPath). */
export function teardownSteps(): string[] {
	return [
		`systemctl stop ${CANARY_SERVICE}`,
		`rm ${CANARY_UNIT_PATH} ${CANARY_ENV_PATH}`,
		`rm -rf ${CANARY_STATE_DIR}`,
		"systemctl daemon-reload",
	];
}

/** Fail-closed guard: destructive steps may only touch canary-shaped paths. */
export function assertCanaryPath(path: string): void {
	if (!path.includes("canary")) {
		throw new Error(`refusing destructive step on non-canary path: ${path}`);
	}
}

export interface CanaryArgs {
	dryRun: boolean;
	apply: boolean;
	teardown: boolean;
	release: string;
}

/** Parses legacy bare flags. Dry-run is the default; --apply and --teardown are explicit. */
export function parseArgs(argv: readonly string[]): CanaryArgs {
	const args: CanaryArgs = { dryRun: true, apply: false, teardown: false, release: "" };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--apply") {
			args.apply = true;
			args.dryRun = false;
		} else if (arg === "--teardown") {
			args.teardown = true;
			args.dryRun = false;
		} else if (arg === "--dry-run") {
			args.dryRun = true;
			args.apply = false;
			args.teardown = false;
		} else if (arg === "--release" && i + 1 < argv.length) {
			args.release = argv[++i] ?? "";
		}
	}
	return args;
}

export type ConsoleCommand = "up" | "verify" | "promote" | "rollback" | "teardown";

export const CONSOLE_COMMANDS: readonly string[] = [
	"up",
	"verify",
	"promote",
	"rollback",
	"teardown",
];

export interface ConsoleArgs {
	command: ConsoleCommand;
	dryRun: boolean;
	confirm: boolean;
	release: string;
	unitFile: string;
	service: string;
	prodRoot: string;
	prodUnit: string;
	prodEnv: string;
	tlsDir: string;
	port: number | null;
	auditLog: string;
	releaseScript: string;
}

/** Resolves production paths: explicit flags win, then ULTRATHINK_* env, then on-host defaults. */
export function defaultProdPaths(env: NodeJS.ProcessEnv = process.env): {
	root: string;
	unit: string;
	envFile: string;
	tlsDir: string;
} {
	const root = env.ULTRATHINK_ROOT ?? "/opt/ultrathink";
	return {
		root,
		unit: env.ULTRATHINK_UNIT ?? "ultrathink-web",
		envFile: env.ULTRATHINK_ENV_FILE ?? "/etc/ultrathink/ultrathink.env",
		tlsDir: env.ULTRATHINK_TLS_DIR ?? TLS_BASE,
	};
}

/** Parses `canary.ts <command> [options]`. --confirm is never implied. */
export function parseConsoleArgs(argv: readonly string[]): ConsoleArgs {
	const command = argv[0] as ConsoleCommand;
	const defaults = defaultProdPaths();
	const args: ConsoleArgs = {
		command,
		dryRun: command !== "promote",
		confirm: false,
		release: "",
		unitFile: CANARY_UNIT_PATH,
		service: CANARY_SERVICE,
		prodRoot: defaults.root,
		prodUnit: defaults.unit,
		prodEnv: defaults.envFile,
		tlsDir: defaults.tlsDir,
		port: null,
		auditLog: join(CANARY_STATE_DIR, "promotions.log"),
		releaseScript: RELEASE_SCRIPT,
	};
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i];
		const next = (): string => {
			const value = argv[++i];
			if (value === undefined) throw new Error(`console: ${arg} needs a value`);
			return value;
		};
		if (arg === "--dry-run") {
			args.dryRun = true;
		} else if (arg === "--apply") {
			args.dryRun = false;
		} else if (arg === "--confirm") {
			args.confirm = true;
			args.dryRun = false;
		} else if (arg === "--release") args.release = next();
		else if (arg === "--unit-file") args.unitFile = next();
		else if (arg === "--service") args.service = next();
		else if (arg === "--prod-root") args.prodRoot = next();
		else if (arg === "--prod-unit") args.prodUnit = next();
		else if (arg === "--prod-env") args.prodEnv = next();
		else if (arg === "--tls-dir") args.tlsDir = next();
		else if (arg === "--port") args.port = Number(next());
		else if (arg === "--audit-log") args.auditLog = next();
		else if (arg === "--release-script") args.releaseScript = next();
		else throw new Error(`console: unknown argument ${arg}`);
	}
	return args;
}

async function runSystemctl(
	args: string[],
	env?: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; stdout: string }> {
	const proc = Bun.spawn(["systemctl", ...args], {
		stdout: "pipe",
		stderr: "pipe",
		...(env === undefined ? {} : { env }),
	});
	const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	return { exitCode, stdout: stdout.trim() };
}

async function probeEndpoint(
	port: number,
	tlsDir: string,
	path: "/healthz" | "/readyz",
	env?: NodeJS.ProcessEnv,
): Promise<string> {
	const proc = Bun.spawn(
		[
			"curl",
			"-s",
			"-o",
			"/dev/null",
			"-w",
			"%{http_code}",
			"--max-time",
			"5",
			"--cacert",
			join(tlsDir, "ca.pem"),
			"--cert",
			join(tlsDir, "ops", "cert.pem"),
			"--key",
			join(tlsDir, "ops", "key.pem"),
			`https://127.0.0.1:${port}${path}`,
		],
		{ stdout: "pipe", stderr: "pipe", ...(env === undefined ? {} : { env }) },
	);
	const [out] = (await Promise.all([new Response(proc.stdout).text(), proc.exited])) as [
		string,
		number,
	];
	return out.trim();
}

export interface VerifyStage {
	stage: string;
	ok: boolean;
	detail: string;
}

/** Reads ULTRATHINK_PORT from a systemd-style env file; undefined when absent. */
export function readPortFromEnvFile(text: string): number | undefined {
	for (const line of text.split("\n")) {
		const match = /^ULTRATHINK_PORT=(\d+)\s*$/.exec(line.trim());
		if (match) return Number(match[1]);
	}
	return undefined;
}

/**
 * Staged pre-promote verification. Fail-fast in stage order; every stage names
 * itself and its evidence. Pure except for the is-active check and the probes,
 * which run against the given service and port (stub systemctl + stub server
 * in tests).
 */
export async function verifyRelease(options: {
	unitFile: string;
	releaseDir: string;
	service: string;
	port: number | null;
	prodEnvFile: string | null;
	tlsDir: string;
	probeAttempts?: number;
	env?: NodeJS.ProcessEnv;
}): Promise<VerifyStage[]> {
	const stages: VerifyStage[] = [];
	const fail = (stage: string, detail: string): VerifyStage[] => [
		...stages,
		{ stage, ok: false, detail },
	];
	let unitText: string;
	try {
		unitText = await readFile(options.unitFile, "utf8");
	} catch {
		return fail("unit-file", `${options.unitFile}: missing or unreadable`);
	}
	if (!/^EnvironmentFile=/m.test(unitText) || !/^ExecStart=/m.test(unitText)) {
		return fail("unit-file", `${options.unitFile}: missing EnvironmentFile or ExecStart`);
	}
	stages.push({ stage: "unit-file", ok: true, detail: options.unitFile });
	if (!existsSync(options.releaseDir)) {
		return fail("release-dir", `${options.releaseDir}: missing`);
	}
	if (!existsSync(join(options.releaseDir, "REVISION"))) {
		return fail("release-dir", `${options.releaseDir}: no REVISION file`);
	}
	stages.push({ stage: "release-dir", ok: true, detail: options.releaseDir });
	const active = await runSystemctl(["is-active", options.service], options.env);
	if (active.stdout !== "active") {
		return fail(
			"unit-active",
			`${options.service}: is-active answered "${active.stdout || "empty"}"`,
		);
	}
	stages.push({ stage: "unit-active", ok: true, detail: options.service });
	const port = await resolvePort(options.port, options.prodEnvFile);
	if (port === null) {
		return fail("probes", "no port: pass --port or set ULTRATHINK_PORT in the prod env file");
	}
	const attempts = options.probeAttempts ?? 10;
	for (const path of ["/healthz", "/readyz"] as const) {
		let code = "";
		for (let attempt = 0; attempt < attempts; attempt++) {
			code = await probeEndpoint(port, options.tlsDir, path, options.env);
			if (code === "200") break;
			await Bun.sleep(1000);
		}
		if (code !== "200") {
			const shown = code === "" || code === "000" ? "connection failed" : code;
			return fail("probes", `${path} on 127.0.0.1:${port}: last code "${shown}"`);
		}
	}
	stages.push({ stage: "probes", ok: true, detail: `127.0.0.1:${port} /healthz + /readyz 200` });
	return stages;
}

/** Atomically points link at target (tmp symlink + rename, same as the release script). */
export function atomicSymlink(link: string, target: string): void {
	const tmp = `${link}.new.${process.pid}`;
	symlinkSync(target, tmp);
	renameSync(tmp, link);
}

async function resolvePort(
	port: number | null,
	prodEnvFile: string | null,
): Promise<number | null> {
	if (port !== null) return port;
	if (prodEnvFile === null) return null;
	try {
		return readPortFromEnvFile(await readFile(prodEnvFile, "utf8")) ?? null;
	} catch {
		return null;
	}
}

async function probeBoth(
	port: number,
	tlsDir: string,
	attempts: number,
	env?: NodeJS.ProcessEnv,
): Promise<boolean> {
	for (const path of ["/healthz", "/readyz"] as const) {
		let code = "";
		for (let attempt = 0; attempt < attempts; attempt++) {
			code = await probeEndpoint(port, tlsDir, path, env);
			if (code === "200") break;
			await Bun.sleep(1000);
		}
		if (code !== "200") return false;
	}
	return true;
}

export interface PromoteResult {
	swapped: boolean;
	restored: boolean;
	auditLine: string;
}

/**
 * Operator-gated promotion. Refuses without explicit confirm (never automatic).
 * Verifies first, audits the attempt, swaps current at target (saving previous),
 * restarts the prod unit and probes. On any failure it puts both links back as they
 * were, restarts the unit on the restored release, probes it and reports. With no
 * previous release it removes the current link and stops the unit.
 * All paths are explicit parameters (temp roots in tests); only the defaults
 * point at /opt (see defaultProdPaths).
 */
export async function promoteCanary(options: {
	releaseDir: string;
	confirm: boolean;
	currentLink: string;
	previousLink: string;
	unit: string;
	unitFile: string;
	service: string;
	port: number | null;
	prodEnvFile: string | null;
	tlsDir: string;
	auditLog: string;
	probeAttempts?: number;
	env?: NodeJS.ProcessEnv;
	who?: string;
}): Promise<PromoteResult> {
	if (!options.confirm) {
		throw new Error("refusing promote without --confirm (promotion is never automatic)");
	}
	const stages = await verifyRelease({
		unitFile: options.unitFile,
		releaseDir: options.releaseDir,
		service: options.service,
		port: options.port,
		prodEnvFile: options.prodEnvFile,
		tlsDir: options.tlsDir,
		probeAttempts: options.probeAttempts,
		env: options.env,
	});
	const failed = stages.find((stage) => !stage.ok);
	if (failed) {
		throw new Error(`refusing promote: verify failed at stage "${failed.stage}": ${failed.detail}`);
	}
	const who = options.who ?? process.env.USER ?? "operator";
	const stamp = new Date().toISOString();
	const previous = existsSync(options.currentLink) ? realpathSync(options.currentLink) : null;
	const previousEntry = lstatSync(options.previousLink, { throwIfNoEntry: false });
	if (previousEntry && !previousEntry.isSymbolicLink()) {
		throw new Error(`refusing promote: ${options.previousLink} is not a symlink`);
	}
	const priorPrevious = previousEntry ? readlinkSync(options.previousLink) : null;
	atomicSymlink(options.currentLink, options.releaseDir);
	if (previous !== null) {
		atomicSymlink(options.previousLink, previous);
	}
	const auditLine = `${stamp} user=${who} action=promote target=${options.releaseDir} verify=pass\n`;
	await appendFile(options.auditLog, auditLine);
	const probePort = await resolvePort(options.port, options.prodEnvFile);
	const attempts = options.probeAttempts ?? 10;
	const restartAndProbe = async () => {
		const { exitCode } = await runSystemctl(["restart", options.unit], options.env);
		const healthy =
			exitCode === 0 &&
			probePort !== null &&
			(await probeBoth(probePort, options.tlsDir, attempts, options.env));
		return { exitCode, healthy };
	};
	const promoted = await restartAndProbe();
	if (promoted.healthy) return { swapped: true, restored: false, auditLine };
	const failure = `promote failed after swap (restart exit ${promoted.exitCode})`;
	if (previous === null) {
		await rm(options.currentLink, { force: true });
		const { exitCode } = await runSystemctl(["stop", options.unit], options.env);
		throw new Error(
			`${failure}; no previous release to restore, current link removed, unit ${exitCode === 0 ? "stopped" : `NOT stopped, stop exit ${exitCode}`}`,
		);
	}
	atomicSymlink(options.currentLink, previous);
	if (priorPrevious === null) await rm(options.previousLink, { force: true });
	else atomicSymlink(options.previousLink, priorPrevious);
	const restored = await restartAndProbe();
	throw new Error(
		`${failure}; previous restored: ${previous} (${restored.healthy ? "healthy" : `NOT healthy, restart exit ${restored.exitCode}`})`,
	);
}

async function applyCanary(release: string): Promise<void> {
	if (!release) throw new Error("--apply needs --release DIR");
	const prodUnit = await readFile("deploy/ultrathink-web.service", "utf8");
	const unit = buildCanaryUnit(prodUnit, release);
	await writeFile(CANARY_ENV_PATH, buildCanaryEnv(), { mode: 0o600 });
	await chmod(CANARY_ENV_PATH, 0o600);
	await writeFile(CANARY_UNIT_PATH, unit.endsWith("\n") ? unit : `${unit}\n`);
	await $`systemctl daemon-reload && systemctl start ${CANARY_SERVICE}`.quiet();
	for (const probe of smokeProbes()) {
		const out = await $`bash -c ${probe}`.text();
		const code = out.trim().split("\n").at(-1);
		if (code !== "200") throw new Error(`canary probe failed: ${probe} -> ${code}`);
	}
	console.log("canary: up, both probes 200");
}

async function teardownCanary(): Promise<void> {
	for (const path of [CANARY_UNIT_PATH, CANARY_ENV_PATH, CANARY_STATE_DIR]) {
		assertCanaryPath(path);
	}
	await $`systemctl stop ${CANARY_SERVICE}`.quiet();
	await rm(CANARY_UNIT_PATH, { force: true });
	await rm(CANARY_ENV_PATH, { force: true });
	await rm(CANARY_STATE_DIR, { recursive: true, force: true });
	await $`systemctl daemon-reload`.quiet();
	console.log("canary: torn down");
}

async function main(argv: readonly string[]): Promise<void> {
	const [first, ...rest] = argv;
	if (first !== undefined && (CONSOLE_COMMANDS as readonly string[]).includes(first)) {
		await mainConsole(first as ConsoleCommand, rest);
		return;
	}
	const args = parseArgs(argv);
	if (args.teardown) {
		if (args.dryRun) {
			console.log(["# canary teardown (dry run)", ...teardownSteps()].join("\n"));
			return;
		}
		await teardownCanary();
		return;
	}
	if (args.dryRun) {
		const prodUnit = await readFile("deploy/ultrathink-web.service", "utf8").catch(() => "");
		const release = args.release || "<release-dir>";
		const steps = [
			"# canary stand-up (dry run)",
			`write ${CANARY_ENV_PATH}:\n${buildCanaryEnv().trimEnd()}`,
			...(prodUnit
				? [`write ${CANARY_UNIT_PATH} from deploy/ultrathink-web.service + ${release}`]
				: []),
			"systemctl daemon-reload && systemctl start ultrathink-canary",
			...smokeProbes(),
			"journalctl -u ultrathink-canary -n 30 --no-pager",
		];
		console.log(steps.join("\n"));
		return;
	}
	await applyCanary(args.release);
}

async function mainConsole(command: ConsoleCommand, argv: readonly string[]): Promise<void> {
	const args = parseConsoleArgs([command, ...argv]);
	if (command === "up") {
		if (args.dryRun) {
			console.log(
				[
					"# canary stand-up (dry run)",
					`write ${CANARY_ENV_PATH}:\n${buildCanaryEnv().trimEnd()}`,
					`write ${CANARY_UNIT_PATH} from deploy/ultrathink-web.service + ${args.release || "<release-dir>"}`,
					"systemctl daemon-reload && systemctl start ultrathink-canary",
					...smokeProbes(),
					"journalctl -u ultrathink-canary -n 30 --no-pager",
				].join("\n"),
			);
			return;
		}
		await applyCanary(args.release);
		return;
	}
	if (command === "verify") {
		if (!args.release) throw new Error("console: verify needs --release DIR");
		const stages = await verifyRelease({
			unitFile: args.unitFile,
			releaseDir: args.release,
			service: args.service,
			port: args.port,
			prodEnvFile: args.prodEnv,
			tlsDir: args.tlsDir,
			probeAttempts: 10,
		});
		for (const stage of stages) {
			console.log(`${stage.ok ? "pass" : "FAIL"} ${stage.stage}: ${stage.detail}`);
		}
		if (stages.some((stage) => !stage.ok)) {
			process.exit(1);
		}
		return;
	}
	if (command === "promote") {
		if (!args.release) throw new Error("console: promote needs --release DIR");
		const result = await promoteCanary({
			releaseDir: args.release,
			confirm: args.confirm,
			currentLink: join(args.prodRoot, "current"),
			previousLink: join(args.prodRoot, "previous"),
			unit: args.prodUnit,
			unitFile: args.unitFile,
			service: args.service,
			port: args.port,
			prodEnvFile: args.prodEnv,
			tlsDir: args.tlsDir,
			auditLog: args.auditLog,
		});
		console.log(`promote: swapped=${result.swapped} restored=${result.restored}`);
		return;
	}
	if (command === "rollback") {
		if (args.dryRun) {
			console.log(`# canary rollback (dry run)\nbash ${args.releaseScript} rollback`);
			return;
		}
		const proc = Bun.spawn(["bash", args.releaseScript, "rollback"], {
			stdout: "inherit",
			stderr: "inherit",
		});
		const exitCode = await proc.exited;
		if (exitCode !== 0) process.exit(exitCode);
		return;
	}
	if (args.dryRun) {
		console.log(["# canary teardown (dry run)", ...teardownSteps()].join("\n"));
		return;
	}
	await teardownCanary();
}

if (import.meta.main) {
	await main(process.argv.slice(2));
}
