// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Boot config resolver (Wave 3, SPE-47514). Fail-closed, zero defaults:
 * every key the boot pipeline consumes must be present, typed, and known.
 * A missing key, an unknown leg/tool/key, or any schema violation aborts
 * naming the offending key. Shape mirrors the org repo boot config:
 * a root object with per-leg and per-tool entries, each carrying
 * enabled / order / transport / failure / promptVariant.
 */
export type BootLeg = "muse" | "qwen" | "openrouter";
type BootTool = "uplift" | "swarm" | "kb" | "substrate" | "core";
type BootTransport = "live" | "snapshot" | "off";
type BootFailure = "abort" | "degrade-loud";

interface BootLegConfig {
	enabled: boolean;
	order: number;
	transport: BootTransport;
	failure: BootFailure;
	promptVariant: string;
	spawnChannel: string;
}
export interface BootToolConfig {
	enabled: boolean;
	order: number;
	transport: BootTransport;
	failure: BootFailure;
	promptVariant: string;
}
interface BootSubstrateConfig extends BootToolConfig {
	snapshotPath: string | null;
	maxAgeSeconds: number;
}
export interface BootConfig {
	configVersion: string;
	legs: Record<BootLeg, BootLegConfig>;
	tools: {
		uplift: BootToolConfig;
		swarm: BootToolConfig;
		kb: BootToolConfig;
		substrate: BootSubstrateConfig;
		core: BootToolConfig;
	};
}

export class BootConfigError extends Error {
	readonly key: string;
	constructor(key: string, detail: string) {
		super(`boot config invalid at ${key}: ${detail}`);
		this.name = "BootConfigError";
		this.key = key;
	}
}

const LEGS: BootLeg[] = ["muse", "qwen", "openrouter"];
const TOOLS: BootTool[] = ["uplift", "swarm", "kb", "substrate", "core"];
const TRANSPORTS: BootTransport[] = ["live", "snapshot", "off"];
const FAILURES: BootFailure[] = ["abort", "degrade-loud"];

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}
function exactKeys(obj: Record<string, unknown>, expected: string[], at: string): void {
	for (const k of Object.keys(obj)) {
		if (!expected.includes(k)) throw new BootConfigError(`${at}.${k}`, "unknown key");
	}
	for (const k of expected) {
		if (!(k in obj))
			throw new BootConfigError(`${at}.${k}`, "missing required key (zero defaults)");
	}
}
function checkEntry(raw: unknown, at: string, extra: string[]): Record<string, unknown> {
	if (!isRecord(raw)) throw new BootConfigError(at, "must be an object");
	exactKeys(raw, ["enabled", "order", "transport", "failure", "promptVariant", ...extra], at);
	if (typeof raw.enabled !== "boolean")
		throw new BootConfigError(`${at}.enabled`, "must be a boolean");
	if (typeof raw.order !== "number" || !Number.isInteger(raw.order) || raw.order < 1)
		throw new BootConfigError(`${at}.order`, "must be a positive integer");
	if (!TRANSPORTS.includes(raw.transport as BootTransport))
		throw new BootConfigError(`${at}.transport`, `must be one of ${TRANSPORTS.join("|")}`);
	if (!FAILURES.includes(raw.failure as BootFailure))
		throw new BootConfigError(`${at}.failure`, `must be one of ${FAILURES.join("|")}`);
	if (typeof raw.promptVariant !== "string" || raw.promptVariant.trim() === "")
		throw new BootConfigError(`${at}.promptVariant`, "must be a non-empty string");
	return raw;
}

/** Validates unknown JSON into a BootConfig or throws BootConfigError naming the key. */
export function resolveBootConfig(raw: unknown): BootConfig {
	if (!isRecord(raw)) throw new BootConfigError("(root)", "boot config must be a JSON object");
	exactKeys(raw, ["configVersion", "legs", "tools"], "(root)");
	if (typeof raw.configVersion !== "string" || raw.configVersion.trim() === "")
		throw new BootConfigError("configVersion", "must be a non-empty string");
	if (!isRecord(raw.legs)) throw new BootConfigError("legs", "must be an object");
	exactKeys(raw.legs, LEGS, "legs");
	if (!isRecord(raw.tools)) throw new BootConfigError("tools", "must be an object");
	exactKeys(raw.tools, TOOLS, "tools");

	const legs = {} as Record<BootLeg, BootLegConfig>;
	const legOrders = new Set<number>();
	for (const leg of LEGS) {
		const e = checkEntry(raw.legs[leg], `legs.${leg}`, ["spawnChannel"]);
		if (typeof e.spawnChannel !== "string" || (e.spawnChannel as string).trim() === "")
			throw new BootConfigError(`legs.${leg}.spawnChannel`, "must be a non-empty string");
		if (legOrders.has(e.order as number))
			throw new BootConfigError(`legs.${leg}.order`, "duplicate leg order");
		legOrders.add(e.order as number);
		legs[leg] = { ...(e as unknown as BootLegConfig) };
	}
	const tools = {} as Record<string, unknown>;
	const toolOrders = new Set<number>();
	for (const tool of TOOLS) {
		const extra = tool === "substrate" ? ["snapshotPath", "maxAgeSeconds"] : [];
		const e = checkEntry(raw.tools[tool], `tools.${tool}`, extra);
		if (toolOrders.has(e.order as number))
			throw new BootConfigError(`tools.${tool}.order`, "duplicate tool order");
		toolOrders.add(e.order as number);
		if (tool === "substrate") {
			if (e.snapshotPath !== null && typeof e.snapshotPath !== "string")
				throw new BootConfigError("tools.substrate.snapshotPath", "must be a string path or null");
			if (
				typeof e.snapshotPath === "string" &&
				/placeholder/i.test(e.snapshotPath)
			)
				throw new BootConfigError(
					"tools.substrate.snapshotPath",
					"must be a real snapshot path, not a placeholder",
				);
			if (
				typeof e.maxAgeSeconds !== "number" ||
				!Number.isFinite(e.maxAgeSeconds) ||
				!Number.isInteger(e.maxAgeSeconds) ||
				!(e.maxAgeSeconds > 0)
			)
				throw new BootConfigError(
					"tools.substrate.maxAgeSeconds",
					"must be a positive finite integer",
				);
			if (
				e.transport === "snapshot" &&
				(typeof e.snapshotPath !== "string" || e.snapshotPath.trim() === "")
			)
				throw new BootConfigError(
					"tools.substrate.snapshotPath",
					"snapshot transport requires a snapshot path",
				);
		}
		tools[tool] = { ...e };
	}
	return {
		configVersion: raw.configVersion,
		legs,
		tools: tools as unknown as BootConfig["tools"],
	};
}

/** Parses JSON text then resolves; a parse error aborts naming the root. */
export function parseBootConfig(text: string): BootConfig {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new BootConfigError(
			"(root)",
			`invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return resolveBootConfig(parsed);
}
