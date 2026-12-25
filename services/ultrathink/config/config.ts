// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { isAbsolute } from "node:path";
import { isPlanningPath } from "../../../src/host/paths.ts";
import { ROUTE_DEFAULT_MODELS } from "../../../src/route-defaults.ts";
import { type AnomalyRule, parseAnomalyRules } from "../obs/anomaly.ts";

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

type PlanFallback = "none" | "grok";

/** `host:port` of the syslog audit sink. */
interface AuditSyslogTarget {
	readonly host: string;
	readonly port: number;
}

/** Absolute paths of the mTLS listener files: server certificate, its key, and the CA that signs client certificates. */
export interface TlsFiles {
	readonly certFile: string;
	readonly keyFile: string;
	readonly clientCaFile: string;
}

export interface UltrathinkConfig {
	publicOrigin: string;
	ownerPasswordHash: string;
	sessionSecret: string;
	/** Earlier session secrets still accepted for existing cookies, so a rotation does not sign everyone out. */
	sessionSecretPrevious: string[];
	stateDir: string;
	dbPath: string;
	port: number;
	maxInputChars: number;
	maxAnswerChars: number;
	maxBodyBytes: number;
	runTokenCeiling: number;
	dailyTokenCeiling: number;
	planningModel: string;
	connectorKey: string | undefined;
	/**
	 * Plane webhook signing secret (PLANE_WEBHOOK_SECRET); absent means the hosted
	 * `/plane/webhooks` receiver is not mounted. Never echoed in errors.
	 */
	planeWebhookSecret?: string;
	allowedOrigins: string[];
	oauthRedirectOrigins: string[];
	serverPlanning: boolean;
	/** Whether a failed Claude call fails over to Grok. Absent means `none`. */
	planFallback?: PlanFallback;
	/** Most `claude` children in flight at once. Absent means 2. */
	planConcurrency?: number;
	maxConcurrentPlans: number;
	modelTimeoutMs: number;
	planTimeoutMs: number;
	modelMaxOutputTokens: number;
	/** Names of removed OpenRouter-era variables that are still set; names only, never values. */
	legacyEnvIgnored: string[];
	/** Failures counted within `breakerWindowMs` that open the upstream breaker; 0 disables it. */
	breakerFailures: number;
	/** Window in which upstream failures are counted. */
	breakerWindowMs: number;
	/** How long the upstream breaker stays open before it lets a trial request through. */
	breakerOpenMs: number;
	/** Upper bound on concurrent HTTP requests the router admits. */
	maxInflight: number;
	/** Share of `maxInflight` (percent, 0..90) that non-owner classes may not take, so owners always have headroom. */
	priorityReservePct: number;
	/** Over-budget HTTP requests that may wait per priority class; 0 refuses at once. */
	fairQueueDepth: number;
	/** Longest wait in the HTTP fair-share queue before the request is refused. */
	fairQueueWaitMs: number;
	/** Lowest percentage the adaptive quota may shrink the request windows to. */
	adaptiveQuotaMinPct: number;
	/** Event-loop lag above which the process counts as under pressure and the adaptive quota shrinks. */
	lagTargetMs: number;
	/** Requests per second one replica is assumed to serve; uncalibrated until a load test sets it. */
	replicaCapacityRps: number;
	/** Failed credentials and rate-limit refusals per minute from one IP that start an abuse penalty. */
	abuseFailuresPerMinute: number;
	/** Length of an IP's first abuse penalty block. */
	penaltyBaseSec: number;
	/** Longest abuse penalty block; never below `penaltyBaseSec`. */
	penaltyMaxSec: number;
	/** Wait after shutdown begins, before the server stops, so in-flight work can finish. */
	drainMs: number;
	/** Days of finished jobs, sessions and journals to keep; 0 disables the sweep. */
	retentionDays: number;
	/** Whether the append-only audit log is written. */
	auditLog: boolean;
	/** Audit records between anchor records (hash-chain checkpoints). */
	auditAnchorEvery: number;
	/** Size at which the active audit file is sealed into a segment. */
	auditSegmentBytes: number;
	/** Days of sealed audit segments kept; 0 keeps all. */
	auditRetentionDays: number;
	/** Interval of the audit tamper watch. */
	auditWatchMs: number;
	/** Envelopes each audit sink may hold waiting before the oldest is dropped. */
	auditSinkQueue: number;
	/** Anomaly rules; absent means the built-in rules. */
	auditRules?: AnomalyRule[];
	/** HTTP audit sink endpoint: https, or http to 127.0.0.1 or localhost. */
	auditHttpUrl?: string;
	/** Token for the HTTP audit sink. Never echoed in errors. */
	auditHttpToken?: string;
	/** Syslog audit sink target. */
	auditSyslog?: AuditSyslogTarget;
	/** Kafka REST proxy endpoint; set together with auditKafkaTopic. */
	auditKafkaRestUrl?: string;
	/** Kafka topic; set together with auditKafkaRestUrl. */
	auditKafkaTopic?: string;
	/** OTLP/JSON trace collector base URL: https, or http to 127.0.0.1, localhost or [::1]. Absent disables span export. */
	otlpEndpoint?: string;
	/** mTLS listener files: absolute paths, all three or none. Absent only with the plaintext loopback opt-in. */
	tls: TlsFiles | undefined;
	/** SPIFFE trust domain that peer certificate identities must belong to. */
	spiffeTrustDomain: string;
	/** Set when the service may run without TLS: dev and local smoke only. */
	plaintextLoopback: boolean;
	/** Chaos gate (ULTRATHINK_CHAOS). Fault injection at the upstream seam is armed only when this is true. */
	chaosEnabled: boolean;
	/** ULTRATHINK_CHAOS_ENV; must be `staging` whenever chaos is enabled. */
	chaosEnv?: string;
	/** Absolute fault-plan path (ULTRATHINK_CHAOS_PLAN); required whenever chaos is enabled. */
	chaosPlanPath?: string;
}

const DEFAULT_STATE_DIR = "/var/lib/ultrathink";
const DEFAULT_PORT = 8795;
// Far above any model context. 0 means no limit; MAX_BODY_BYTES still bounds a request.
const DEFAULT_MAX_INPUT_CHARS = 4000000;
const DEFAULT_MAX_ANSWER_CHARS = 20000;
const MAX_BODY_BYTES = 1048576;
// 0 means unlimited for both token ceilings.
const DEFAULT_RUN_TOKEN_CEILING = 0;
const DEFAULT_DAILY_TOKEN_CEILING = 0;
const MIN_SESSION_SECRET_LENGTH = 32;
const MIN_CONNECTOR_KEY_LENGTH = 32;
const MAX_PREVIOUS_SESSION_SECRETS = 4;
const INTEGER_PATTERN = /^[0-9]+$/;
const PLANNING_MODEL_PATTERN = /^[A-Za-z0-9._:-]{1,80}$/;
const DEFAULT_MAX_CONCURRENT_PLANS = 2;
export const DEFAULT_PLAN_CONCURRENCY = 2;
const MAX_PLAN_CONCURRENCY = 6;
// 0 means unlimited; a positive value is an explicit cap.
const DEFAULT_MODEL_TIMEOUT_MS = 0;
const DEFAULT_PLAN_TIMEOUT_MS = 0;
// 0 means no configured cap; with a token ceiling set, each call is capped to the budget left, and to at most 16000 tokens.
const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 0;
/** Removed variables (the OpenRouter key/base URL family and the reasoning effort); matched by pattern so no name is spelled out here. */
const LEGACY_ENV_PATTERN = /openrouter|^ULTRATHINK_MODEL_REASONING_EFFORT$/i;
// The formats Bun.password.verify accepts: PHC argon2 strings and modular-crypt bcrypt strings.
const OWNER_HASH_FORMAT =
	/^(?:\$argon2(?:id|i|d)\$v=\d+\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+|\$2[abxy]\$\d{2}\$[./A-Za-z0-9]{53})$/;
const LOOPBACK_HOSTS: Record<string, true> = { localhost: true, "127.0.0.1": true };
const OTLP_LOOPBACK_HOSTS: Record<string, true> = {
	localhost: true,
	"127.0.0.1": true,
	"[::1]": true,
};
const DEFAULT_AUDIT_ANCHOR_EVERY = 1000;
const DEFAULT_AUDIT_SEGMENT_BYTES = 67108864;
const DEFAULT_AUDIT_RETENTION_DAYS = 365;
const DEFAULT_AUDIT_WATCH_MS = 1000;
const DEFAULT_AUDIT_SINK_QUEUE = 10000;
const MIN_AUDIT_HTTP_TOKEN_LENGTH = 16;
const DEFAULT_SPIFFE_TRUST_DOMAIN = "ultrathink.internal";
const TRUST_DOMAIN_PATTERN = /^[a-z0-9._-]{1,255}$/;
const TLS_VARIABLES = [
	"ULTRATHINK_TLS_CERT",
	"ULTRATHINK_TLS_KEY",
	"ULTRATHINK_TLS_CLIENT_CA",
] as const;

/**
 * Runs one reader. A ConfigError is recorded in `problems` and `fallback` is returned so the load carries on and every
 * problem is reported together; the fallback never escapes because loadConfig throws whenever `problems` is non-empty.
 */
function collect<T>(problems: string[], fallback: T, read: () => T): T {
	try {
		return read();
	} catch (error) {
		if (error instanceof ConfigError) {
			problems.push(error.message);
			return fallback;
		}
		throw error;
	}
}

function readOptional(env: Record<string, string | undefined>, name: string): string | undefined {
	const trimmed = env[name]?.trim();
	return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

function readRequired(env: Record<string, string | undefined>, name: string): string {
	const value = readOptional(env, name);
	if (value === undefined) {
		throw new ConfigError(`${name} is required`);
	}
	return value;
}

function readInteger(
	env: Record<string, string | undefined>,
	name: string,
	fallback: number,
	min: number,
	max: number,
): number {
	const raw = readOptional(env, name);
	if (raw === undefined) {
		return fallback;
	}
	const message = `${name} must be an integer between ${min} and ${max}`;
	if (!INTEGER_PATTERN.test(raw)) {
		throw new ConfigError(message);
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw new ConfigError(message);
	}
	return value;
}

/** Like readInteger, but `0` is accepted and means unlimited; any other value must lie in min..max. */
function readLimit(
	env: Record<string, string | undefined>,
	name: string,
	fallback: number,
	min: number,
	max: number,
): number {
	const raw = readOptional(env, name);
	if (raw !== undefined && INTEGER_PATTERN.test(raw) && Number(raw) === 0) {
		return 0;
	}
	return readInteger(env, name, fallback, min, max);
}

function readPublicOrigin(env: Record<string, string | undefined>): string {
	const raw = readRequired(env, "ULTRATHINK_PUBLIC_ORIGIN");
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new ConfigError("ULTRATHINK_PUBLIC_ORIGIN must be an absolute https:// URL");
	}
	if (
		url.protocol !== "https:" &&
		!(url.protocol === "http:" && LOOPBACK_HOSTS[url.hostname] === true)
	) {
		throw new ConfigError(
			"ULTRATHINK_PUBLIC_ORIGIN must use https:// (http:// is allowed only for localhost or 127.0.0.1)",
		);
	}
	// Consumers build "<origin>/mcp" and compare it with the browser's Origin
	// header, so only scheme, host and port may be configured; a trailing slash
	// is dropped and the host is lower-cased by url.origin.
	if (
		url.username !== "" ||
		url.password !== "" ||
		url.pathname !== "/" ||
		raw.includes("?") ||
		raw.includes("#")
	) {
		throw new ConfigError(
			"ULTRATHINK_PUBLIC_ORIGIN must be an origin only (scheme, host and optional port, with no credentials, path, query or fragment)",
		);
	}
	return url.origin;
}

function readOwnerPasswordHash(env: Record<string, string | undefined>): string {
	const hash = readRequired(env, "ULTRATHINK_OWNER_PASSWORD_HASH");
	if (!OWNER_HASH_FORMAT.test(hash)) {
		// A "$argon2id$..." value expanded by a shell or compose file loses its
		// "$name" segments; never echo the value.
		throw new ConfigError(
			"ULTRATHINK_OWNER_PASSWORD_HASH must be an argon2 or bcrypt hash as produced by Bun.password.hash (check that no '$' segment was shell-expanded)",
		);
	}
	return hash;
}

function readSessionSecret(env: Record<string, string | undefined>): string {
	const secret = readRequired(env, "ULTRATHINK_SESSION_SECRET");
	if (secret.length < MIN_SESSION_SECRET_LENGTH) {
		throw new ConfigError(
			`ULTRATHINK_SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters`,
		);
	}
	return secret;
}

function readPreviousSessionSecrets(env: Record<string, string | undefined>): string[] {
	const raw = readOptional(env, "ULTRATHINK_SESSION_SECRET_PREVIOUS");
	if (raw === undefined) {
		return [];
	}
	const secrets = raw
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");
	if (secrets.some((secret) => secret.length < MIN_SESSION_SECRET_LENGTH)) {
		throw new ConfigError(
			`ULTRATHINK_SESSION_SECRET_PREVIOUS entries must be at least ${MIN_SESSION_SECRET_LENGTH} characters`,
		);
	}
	if (secrets.length > MAX_PREVIOUS_SESSION_SECRETS) {
		throw new ConfigError(
			`ULTRATHINK_SESSION_SECRET_PREVIOUS may list at most ${MAX_PREVIOUS_SESSION_SECRETS} secrets`,
		);
	}
	return secrets;
}

/** The model runs on the Claude plan login, so an OpenRouter-style `vendor/model` id can never work. */
function readPlanningModel(env: Record<string, string | undefined>): string {
	const model = readOptional(env, "ULTRATHINK_PLANNING_MODEL");
	if (model?.includes("/")) {
		throw new ConfigError(
			"ULTRATHINK_PLANNING_MODEL names an OpenRouter-style model id; the hosted planner runs on the Claude plan login (default claude-haiku-5-5). Remove the line or set a Claude model id.",
		);
	}
	if (model !== undefined && !PLANNING_MODEL_PATTERN.test(model)) {
		throw new ConfigError(
			"ULTRATHINK_PLANNING_MODEL must be 1-80 characters from A-Z, a-z, 0-9, '.', '_', ':', '-'",
		);
	}
	return model ?? ROUTE_DEFAULT_MODELS.claude;
}

function rejectRemovedPlanningBackend(env: Record<string, string | undefined>): void {
	if (readOptional(env, "ULTRATHINK_PLANNING_BACKEND") !== undefined) {
		throw new ConfigError(
			"ULTRATHINK_PLANNING_BACKEND was removed: the hosted planner always runs on the Claude plan login; OpenRouter is reserved for Jev decisions. Remove the line.",
		);
	}
}

function readPlanFallback(env: Record<string, string | undefined>): PlanFallback {
	const raw = readOptional(env, "ULTRATHINK_PLANNING_FALLBACK");
	if (raw === undefined) {
		return "none";
	}
	if (raw !== "none" && raw !== "grok") {
		throw new ConfigError("ULTRATHINK_PLANNING_FALLBACK must be none or grok");
	}
	return raw;
}

function readConnectorKey(env: Record<string, string | undefined>): string | undefined {
	const key = readOptional(env, "ULTRATHINK_CONNECTOR_KEY");
	if (key !== undefined && key.length < MIN_CONNECTOR_KEY_LENGTH) {
		throw new ConfigError(
			`ULTRATHINK_CONNECTOR_KEY must be at least ${MIN_CONNECTOR_KEY_LENGTH} characters`,
		);
	}
	return key;
}

function readFlag(env: Record<string, string | undefined>, name: string): boolean | undefined {
	const raw = readOptional(env, name);
	if (raw === undefined) {
		return undefined;
	}
	if (raw === "1") {
		return true;
	}
	if (raw === "0") {
		return false;
	}
	throw new ConfigError(`${name} must be 0 or 1`);
}

/** Comma list of bare origins (scheme://host[:port], no path, query, fragment or credentials), normalized and de-duplicated. */
function readOriginList(
	env: Record<string, string | undefined>,
	name: string,
	protocols: readonly string[],
): string[] {
	const raw = readOptional(env, name);
	if (raw === undefined) {
		return [];
	}
	const schemes = protocols.map((protocol) => `${protocol}//`).join(" or ");
	const message = `${name} must be a comma-separated list of bare origins starting with ${schemes} (no path, query, fragment or credentials)`;
	const origins = new Set<string>();
	for (const part of raw.split(",")) {
		const entry = part.trim();
		if (entry === "") {
			continue;
		}
		let url: URL;
		try {
			url = new URL(entry);
		} catch {
			throw new ConfigError(message);
		}
		const authority = entry.slice(entry.indexOf("//") + 2);
		if (
			!protocols.includes(url.protocol) ||
			!entry.toLowerCase().startsWith(`${url.protocol}//`) ||
			authority === "" ||
			/[/?#@\\]/.test(authority)
		) {
			throw new ConfigError(message);
		}
		origins.add(url.origin);
	}
	return [...origins];
}

/**
 * The state directory from ULTRATHINK_STATE_DIR, or `fallback` when it is unset or blank. An explicit value must be
 * absolute and must not sit in a `.planning` tree; either refusal throws ConfigError. Trailing slashes are dropped,
 * because `dbPath` appends `/ultrathink.sqlite`.
 */
export function resolveStateDir(
	env: Record<string, string | undefined>,
	fallback = DEFAULT_STATE_DIR,
): string {
	const raw = readOptional(env, "ULTRATHINK_STATE_DIR");
	if (raw === undefined) {
		return fallback;
	}
	if (!isAbsolute(raw)) {
		throw new ConfigError("ULTRATHINK_STATE_DIR must be an absolute path");
	}
	if (isPlanningPath(raw)) {
		throw new ConfigError("ULTRATHINK_STATE_DIR must not point into a .planning tree");
	}
	return raw.replace(/(?<=.)\/+$/, "");
}

/** An http:// URL is accepted only for loopback, so audit records never leave the host in plaintext. */
function readSinkUrl(env: Record<string, string | undefined>, name: string): string | undefined {
	const raw = readOptional(env, name);
	if (raw === undefined) {
		return undefined;
	}
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new ConfigError(`${name} must be an absolute URL`);
	}
	if (url.username !== "" || url.password !== "") {
		throw new ConfigError(`${name} must not contain credentials`);
	}
	if (
		url.protocol === "https:" ||
		(url.protocol === "http:" && LOOPBACK_HOSTS[url.hostname] === true)
	) {
		return raw;
	}
	throw new ConfigError(`${name} must use https://, or http:// to 127.0.0.1 or localhost`);
}

/**
 * The span collector base URL, stored without trailing slashes ("/v1/traces" is appended by the exporter). Plaintext
 * http is accepted only for loopback. The value is never echoed: a userinfo password must not reach a log.
 */
function readOtlpEndpoint(env: Record<string, string | undefined>): string | undefined {
	const name = "ULTRATHINK_OTLP_ENDPOINT";
	const raw = readOptional(env, name);
	if (raw === undefined) {
		return undefined;
	}
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new ConfigError(`${name} must be an absolute URL`);
	}
	if (
		url.protocol !== "https:" &&
		!(url.protocol === "http:" && OTLP_LOOPBACK_HOSTS[url.hostname] === true)
	) {
		throw new ConfigError(`${name} must use https://, or http:// to 127.0.0.1, localhost or [::1]`);
	}
	if (url.username !== "" || url.password !== "" || raw.includes("?") || raw.includes("#")) {
		throw new ConfigError(`${name} must be a URL without credentials, query or fragment`);
	}
	return raw.replace(/\/+$/, "");
}

function readAuditHttpToken(env: Record<string, string | undefined>): string | undefined {
	const name = "ULTRATHINK_AUDIT_HTTP_TOKEN";
	const token = readOptional(env, name);
	if (token === undefined) {
		return undefined;
	}
	if (token.length < MIN_AUDIT_HTTP_TOKEN_LENGTH) {
		throw new ConfigError(`${name} must be at least ${MIN_AUDIT_HTTP_TOKEN_LENGTH} characters`);
	}
	if (!/^[\x21-\x7e]+$/.test(token)) {
		throw new ConfigError(`${name} must contain only printable ASCII characters without spaces`);
	}
	return token;
}

/** `host:port`: host from letters, digits, '.', '_' and '-'; port from 1 to 65535. */
function readAuditSyslog(env: Record<string, string | undefined>): AuditSyslogTarget | undefined {
	const name = "ULTRATHINK_AUDIT_SYSLOG";
	const raw = readOptional(env, name);
	if (raw === undefined) {
		return undefined;
	}
	const message = `${name} must be host:port with a port from 1 to 65535`;
	const separator = raw.lastIndexOf(":");
	if (separator <= 0) {
		throw new ConfigError(message);
	}
	const host = raw.slice(0, separator);
	const digits = raw.slice(separator + 1);
	if (!/^[A-Za-z0-9._-]+$/.test(host) || !INTEGER_PATTERN.test(digits)) {
		throw new ConfigError(message);
	}
	const port = Number(digits);
	if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
		throw new ConfigError(message);
	}
	return { host, port };
}

/** Unset means the built-in rules. The JSON is parsed by the same validator the anomaly detector uses. */
function readAuditRules(env: Record<string, string | undefined>): AnomalyRule[] | undefined {
	const name = "ULTRATHINK_AUDIT_RULES";
	const raw = readOptional(env, name);
	if (raw === undefined) {
		return undefined;
	}
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		throw new ConfigError(`${name} must be a JSON array of anomaly rules`);
	}
	try {
		return parseAnomalyRules(value);
	} catch (error) {
		// The validator's text quotes the operator's rule and field names; keep the position and the expectation only.
		const reason = (error instanceof Error ? error.message : "invalid rule")
			.replace(/"[^"]*"/g, '"…"')
			.replace(/where\.\S+/g, "where.…");
		throw new ConfigError(`${name} is invalid: ${reason}`);
	}
}

/** The Kafka REST sink needs both its URL and its topic, or neither. */
function readKafkaSink(
	env: Record<string, string | undefined>,
	problems: string[],
): {
	auditKafkaRestUrl: string | undefined;
	auditKafkaTopic: string | undefined;
} {
	const before = problems.length;
	const auditKafkaRestUrl = collect(problems, undefined, () =>
		readSinkUrl(env, "ULTRATHINK_AUDIT_KAFKA_REST_URL"),
	);
	const auditKafkaTopic = readOptional(env, "ULTRATHINK_AUDIT_KAFKA_TOPIC");
	// A rejected URL says nothing about whether it was set, so the pairing is judged only when it parsed.
	const urlParsed = problems.length === before;
	if (urlParsed && (auditKafkaRestUrl === undefined) !== (auditKafkaTopic === undefined)) {
		problems.push(
			"ULTRATHINK_AUDIT_KAFKA_REST_URL and ULTRATHINK_AUDIT_KAFKA_TOPIC must be set together",
		);
	}
	return { auditKafkaRestUrl, auditKafkaTopic };
}

/** Penalty blocks: the cap may not sit below the first block, or every escalation would be capped from the start. */
function readPenaltyBlocks(
	env: Record<string, string | undefined>,
	problems: string[],
): {
	penaltyBaseSec: number;
	penaltyMaxSec: number;
} {
	const before = problems.length;
	const penaltyBaseSec = collect(problems, 60, () =>
		readInteger(env, "ULTRATHINK_PENALTY_BASE_SEC", 60, 1, 86400),
	);
	const penaltyMaxSec = collect(problems, 3600, () =>
		readInteger(env, "ULTRATHINK_PENALTY_MAX_SEC", 3600, 1, 86400),
	);
	if (problems.length === before && penaltyMaxSec < penaltyBaseSec) {
		problems.push(
			"ULTRATHINK_PENALTY_MAX_SEC must be greater than or equal to ULTRATHINK_PENALTY_BASE_SEC",
		);
	}
	return { penaltyBaseSec, penaltyMaxSec };
}

/** Absolute path from a variable that must be set; errors name the variable, never the path. */
function readAbsoluteFile(env: Record<string, string | undefined>, name: string): string {
	const path = readRequired(env, name);
	if (!isAbsolute(path)) {
		throw new ConfigError(`${name} must be an absolute path`);
	}
	return path;
}

/**
 * The three mTLS files are one set. Unset is allowed only with the plaintext loopback opt-in, the single way to run
 * without TLS; a partial set is refused even with it. `plaintextLoopback` is undefined when that flag itself was
 * rejected: whether TLS is then required is unknown, so only the files that are set are judged.
 */
function readTlsFiles(
	env: Record<string, string | undefined>,
	plaintextLoopback: boolean | undefined,
	problems: string[],
): TlsFiles | undefined {
	const present = TLS_VARIABLES.filter((name) => readOptional(env, name) !== undefined);
	if (present.length === 0) {
		if (plaintextLoopback !== false) {
			return undefined;
		}
		problems.push(
			`${TLS_VARIABLES.join(", ")} must be set to absolute paths; ULTRATHINK_PLAINTEXT_LOOPBACK=1 allows plaintext for dev and local smoke only`,
		);
		return undefined;
	}
	const missing = TLS_VARIABLES.filter((name) => !present.includes(name));
	if (missing.length > 0) {
		problems.push(
			`${TLS_VARIABLES.join(", ")} must be set together; missing ${missing.join(", ")}`,
		);
		return undefined;
	}
	return {
		certFile: collect(problems, "", () => readAbsoluteFile(env, "ULTRATHINK_TLS_CERT")),
		keyFile: collect(problems, "", () => readAbsoluteFile(env, "ULTRATHINK_TLS_KEY")),
		clientCaFile: collect(problems, "", () => readAbsoluteFile(env, "ULTRATHINK_TLS_CLIENT_CA")),
	};
}

function readSpiffeTrustDomain(env: Record<string, string | undefined>): string {
	const domain = readOptional(env, "ULTRATHINK_SPIFFE_TRUST_DOMAIN") ?? DEFAULT_SPIFFE_TRUST_DOMAIN;
	if (!TRUST_DOMAIN_PATTERN.test(domain)) {
		throw new ConfigError(
			"ULTRATHINK_SPIFFE_TRUST_DOMAIN must be 1-255 characters from a-z, 0-9, '.', '_' and '-'",
		);
	}
	return domain;
}

/**
 * Chaos gate. Fault injection is off unless ULTRATHINK_CHAOS=1. It is armed only with ULTRATHINK_CHAOS_ENV=staging and
 * an absolute ULTRATHINK_CHAOS_PLAN. A plan path without the flag is refused, so a stray variable cannot arm it.
 */
function readChaosGate(
	env: Record<string, string | undefined>,
	problems: string[],
): {
	chaosEnabled: boolean;
	chaosEnv: string | undefined;
	chaosPlanPath: string | undefined;
} {
	const before = problems.length;
	const flag = collect<boolean | undefined>(problems, undefined, () =>
		readFlag(env, "ULTRATHINK_CHAOS"),
	);
	const chaosEnabled = flag ?? false;
	const chaosEnv = readOptional(env, "ULTRATHINK_CHAOS_ENV");
	const chaosPlanPath = readOptional(env, "ULTRATHINK_CHAOS_PLAN");
	// A rejected flag leaves the gate state unknown, so the checks that depend on it are skipped.
	if (problems.length > before) {
		return { chaosEnabled, chaosEnv, chaosPlanPath };
	}
	if (!chaosEnabled) {
		if (chaosPlanPath !== undefined) {
			problems.push("ULTRATHINK_CHAOS_PLAN requires ULTRATHINK_CHAOS=1");
		}
		return { chaosEnabled, chaosEnv, chaosPlanPath };
	}
	if (chaosEnv !== "staging") {
		problems.push(
			"ULTRATHINK_CHAOS=1 requires ULTRATHINK_CHAOS_ENV=staging; chaos never runs outside staging",
		);
	}
	if (chaosPlanPath === undefined) {
		problems.push("ULTRATHINK_CHAOS=1 requires ULTRATHINK_CHAOS_PLAN to be set");
	} else if (!isAbsolute(chaosPlanPath)) {
		problems.push("ULTRATHINK_CHAOS_PLAN must be an absolute path");
	}
	return { chaosEnabled, chaosEnv, chaosPlanPath };
}

/**
 * Reads every variable and reports every problem at once. One `ConfigError` is thrown after the last reader: its first
 * line is `ultrathink: N configuration problems`, then one indented line per problem in reader order. Each line names
 * a variable and what it expects, never a value.
 */
export function loadConfig(
	env: Record<string, string | undefined> = process.env,
): UltrathinkConfig {
	const problems: string[] = [];
	const int = (name: string, fallback: number, min: number, max: number): number =>
		collect(problems, fallback, () => readInteger(env, name, fallback, min, max));
	const limit = (name: string, fallback: number, min: number, max: number): number =>
		collect(problems, fallback, () => readLimit(env, name, fallback, min, max));
	const flag = (name: string): boolean | undefined =>
		collect<boolean | undefined>(problems, undefined, () => readFlag(env, name));
	const stateDir = collect(problems, DEFAULT_STATE_DIR, () => resolveStateDir(env));
	collect(problems, undefined, () => {
		rejectRemovedPlanningBackend(env);
		return undefined;
	});
	const planningModel = collect(problems, ROUTE_DEFAULT_MODELS.claude, () =>
		readPlanningModel(env),
	);
	const plaintextBefore = problems.length;
	const plaintextFlag = flag("ULTRATHINK_PLAINTEXT_LOOPBACK");
	const plaintextRejected = problems.length > plaintextBefore;
	const plaintextLoopback = plaintextFlag === true;
	const config: UltrathinkConfig = {
		publicOrigin: collect(problems, "", () => readPublicOrigin(env)),
		ownerPasswordHash: collect(problems, "", () => readOwnerPasswordHash(env)),
		sessionSecret: collect(problems, "", () => readSessionSecret(env)),
		sessionSecretPrevious: collect(problems, [], () => readPreviousSessionSecrets(env)),
		stateDir,
		dbPath: `${stateDir}/ultrathink.sqlite`,
		port: int("ULTRATHINK_PORT", DEFAULT_PORT, 1024, 65535),
		maxInputChars: limit(
			"ULTRATHINK_MAX_INPUT_CHARS",
			DEFAULT_MAX_INPUT_CHARS,
			1,
			Number.MAX_SAFE_INTEGER,
		),
		maxAnswerChars: int("ULTRATHINK_MAX_ANSWER_CHARS", DEFAULT_MAX_ANSWER_CHARS, 1, 200000),
		maxBodyBytes: MAX_BODY_BYTES,
		runTokenCeiling: limit(
			"ULTRATHINK_RUN_TOKEN_CEILING",
			DEFAULT_RUN_TOKEN_CEILING,
			1,
			Number.MAX_SAFE_INTEGER,
		),
		dailyTokenCeiling: limit(
			"ULTRATHINK_DAILY_TOKEN_CEILING",
			DEFAULT_DAILY_TOKEN_CEILING,
			1,
			Number.MAX_SAFE_INTEGER,
		),
		planningModel,
		connectorKey: collect(problems, undefined, () => readConnectorKey(env)),
		planeWebhookSecret: collect(problems, undefined, () =>
			readOptional(env, "PLANE_WEBHOOK_SECRET"),
		),
		allowedOrigins: collect(problems, [], () =>
			readOriginList(env, "ULTRATHINK_ALLOWED_ORIGINS", ["https:", "http:"]),
		),
		oauthRedirectOrigins: collect(problems, [], () =>
			readOriginList(env, "ULTRATHINK_OAUTH_REDIRECT_ORIGINS", ["https:"]),
		),
		serverPlanning: flag("ULTRATHINK_SERVER_PLANNING") === true,
		planFallback: collect<PlanFallback>(problems, "none", () => readPlanFallback(env)),
		planConcurrency: int(
			"ULTRATHINK_PLAN_CONCURRENCY",
			DEFAULT_PLAN_CONCURRENCY,
			1,
			MAX_PLAN_CONCURRENCY,
		),
		maxConcurrentPlans: int("ULTRATHINK_MAX_CONCURRENT_PLANS", DEFAULT_MAX_CONCURRENT_PLANS, 1, 8),
		modelTimeoutMs: limit("ULTRATHINK_MODEL_TIMEOUT_MS", DEFAULT_MODEL_TIMEOUT_MS, 5000, 600000),
		planTimeoutMs: limit("ULTRATHINK_PLAN_TIMEOUT_MS", DEFAULT_PLAN_TIMEOUT_MS, 30000, 1800000),
		modelMaxOutputTokens: limit(
			"ULTRATHINK_MODEL_MAX_OUTPUT_TOKENS",
			DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
			256,
			32000,
		),
		legacyEnvIgnored: Object.keys(env)
			.filter((name) => LEGACY_ENV_PATTERN.test(name) && readOptional(env, name) !== undefined)
			.sort(),
		breakerFailures: int("ULTRATHINK_BREAKER_FAILURES", 5, 0, 100),
		breakerWindowMs: int("ULTRATHINK_BREAKER_WINDOW_MS", 60000, 1000, 3600000),
		breakerOpenMs: int("ULTRATHINK_BREAKER_OPEN_MS", 30000, 1000, 600000),
		maxInflight: int("ULTRATHINK_MAX_INFLIGHT", 256, 1, 10000),
		priorityReservePct: int("ULTRATHINK_PRIORITY_RESERVE_PCT", 25, 0, 90),
		fairQueueDepth: int("ULTRATHINK_FAIR_QUEUE_DEPTH", 16, 0, 1000),
		fairQueueWaitMs: int("ULTRATHINK_FAIR_QUEUE_WAIT_MS", 1500, 1, 60000),
		adaptiveQuotaMinPct: int("ULTRATHINK_ADAPTIVE_QUOTA_MIN_PCT", 50, 10, 100),
		lagTargetMs: int("ULTRATHINK_LAG_TARGET_MS", 100, 10, 5000),
		replicaCapacityRps: int("ULTRATHINK_REPLICA_CAPACITY_RPS", 20, 1, 100000),
		abuseFailuresPerMinute: int("ULTRATHINK_ABUSE_FAILURES_PER_MINUTE", 20, 1, 10000),
		...readPenaltyBlocks(env, problems),
		drainMs: int("ULTRATHINK_DRAIN_MS", 5000, 0, 60000),
		retentionDays: int("ULTRATHINK_RETENTION_DAYS", 30, 0, 3650),
		auditLog: flag("ULTRATHINK_AUDIT_LOG") ?? true,
		auditAnchorEvery: int("ULTRATHINK_AUDIT_ANCHOR_EVERY", DEFAULT_AUDIT_ANCHOR_EVERY, 1, 1000000),
		auditSegmentBytes: int(
			"ULTRATHINK_AUDIT_SEGMENT_BYTES",
			DEFAULT_AUDIT_SEGMENT_BYTES,
			1048576,
			4294967296,
		),
		auditRetentionDays: int(
			"ULTRATHINK_AUDIT_RETENTION_DAYS",
			DEFAULT_AUDIT_RETENTION_DAYS,
			0,
			36500,
		),
		auditWatchMs: int("ULTRATHINK_AUDIT_WATCH_MS", DEFAULT_AUDIT_WATCH_MS, 100, 1000),
		auditSinkQueue: int("ULTRATHINK_AUDIT_SINK_QUEUE", DEFAULT_AUDIT_SINK_QUEUE, 1, 1000000),
		auditRules: collect(problems, undefined, () => readAuditRules(env)),
		auditHttpUrl: collect(problems, undefined, () => readSinkUrl(env, "ULTRATHINK_AUDIT_HTTP_URL")),
		auditHttpToken: collect(problems, undefined, () => readAuditHttpToken(env)),
		auditSyslog: collect(problems, undefined, () => readAuditSyslog(env)),
		otlpEndpoint: collect(problems, undefined, () => readOtlpEndpoint(env)),
		tls: readTlsFiles(env, plaintextRejected ? undefined : plaintextLoopback, problems),
		spiffeTrustDomain: collect(problems, DEFAULT_SPIFFE_TRUST_DOMAIN, () =>
			readSpiffeTrustDomain(env),
		),
		plaintextLoopback,
		...readChaosGate(env, problems),
		...readKafkaSink(env, problems),
	};
	if (problems.length > 0) {
		throw new ConfigError(
			[
				`ultrathink: ${problems.length} configuration problems`,
				...problems.map((problem) => `  ${problem}`),
			].join("\n"),
		);
	}
	return config;
}
