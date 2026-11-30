// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Canary helper: scripts the manual canary procedure from
 * docs/ops/runbook-ultrathink.md (first-cutover section 2) without live writes
 * unless the operator passes --apply, and never touches production paths.
 *
 * - `--dry-run` (default): prints every step, writes nothing, starts nothing.
 * - `--apply --release DIR`: writes the canary env + unit files, reloads
 *   systemd, starts the canary, then runs the two smoke probes (both must
 *   be 200). Production unit, env, and state are never referenced.
 * - `--teardown`: stops the canary and removes only canary-shaped paths
 *   (every destructive path must contain "canary"), then reloads systemd.
 */
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { $ } from "bun";

export const CANARY_PORT = 8796;
export const CANARY_STATE_DIR = "/var/lib/ultrathink-canary";
export const CANARY_ENV_PATH = "/etc/ultrathink/canary.env";
export const CANARY_UNIT_PATH = "/etc/systemd/system/ultrathink-canary.service";
export const CANARY_SERVICE = "ultrathink-canary";
export const CANARY_SYSLOG = "ultrathink-canary";

const TLS_BASE = "/etc/ultrathink/tls";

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

/** Parses argv. Dry-run is the default; --apply and --teardown are explicit. */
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

if (import.meta.main) {
	await main(process.argv.slice(2));
}
