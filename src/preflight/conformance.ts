// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The offline conformance suite. It runs fabric adapters in `sandbox` (fake, in-process) and `recorded` (replay)
 * modes only — the two modes that never touch a network — and checks the contract every adapter must keep:
 *
 * - an unknown command is refused with `invalid_input`;
 * - every declared conformance command returns a result object with a boolean `ok`;
 * - re-invoking a command with the same input and correlation id returns the same `ok`;
 * - no error message carries a secret shape or a known credential value (a leak fails the check, and the report
 *   detail is redacted before it is stored, so the leaked bytes never reach the report).
 *
 * A report is evidence about the fake/recorded path only. `liveProof` is always false: passing this suite proves
 * nothing about any live fabric, and the report says so in its own fields.
 */
import { hasSecretShape, redactSecrets } from "../redact.ts";
import { listFabrics, type FabricManifest } from "./fabric.ts";

export type ProofLevel = "fake" | "recorded";

export interface AdapterResult {
	readonly ok: boolean;
	readonly error?: { readonly category: string; readonly message: string };
}

/** The adapter contract the suite drives. `live` adapters are never handed to this suite in offline CI. */
export interface FabricAdapter {
	readonly fabric: string;
	readonly mode: ProofLevel;
	readonly commands: readonly string[];
	invoke(command: string, input: unknown, correlationId: string): Promise<AdapterResult>;
}

export interface ConformanceCheck {
	readonly name: string;
	readonly pass: boolean;
	readonly detail: string;
}

export interface FabricConformance {
	readonly fabric: string;
	readonly mode: ProofLevel;
	readonly checks: readonly ConformanceCheck[];
	readonly ok: boolean;
}

export interface ConformanceReport {
	readonly results: readonly FabricConformance[];
	readonly ok: boolean;
	/** What the report proves: fake sandbox runs or recorded replays. Never live. */
	readonly proofLevel: ProofLevel;
	/** Always false. This suite cannot produce live proof. */
	readonly liveProof: false;
}

const UNKNOWN_COMMAND = "__preflight_unknown_command__";

/** Deterministic fake adapter: the sandbox mode. Same input, same answer, every time; no I/O of any kind. */
export function createFakeAdapter(manifest: FabricManifest): FabricAdapter {
	const declared = new Set(manifest.conformanceCommands);
	const seen = new Map<string, boolean>();
	return {
		fabric: manifest.id,
		mode: "fake",
		commands: manifest.conformanceCommands,
		invoke(command: string, _input: unknown, correlationId: string): Promise<AdapterResult> {
			const key = `${command}\n${correlationId}`;
			const prior = seen.get(key);
			if (prior !== undefined) return Promise.resolve({ ok: prior });
			if (!declared.has(command)) {
				seen.set(key, false);
				return Promise.resolve({
					ok: false,
					error: {
						category: "invalid_input",
						message: `unknown command for fabric ${manifest.id}`,
					},
				});
			}
			seen.set(key, true);
			return Promise.resolve({ ok: true });
		},
	};
}

export interface RecordedTranscript {
	/** Map of `command\ncorrelationId` to the recorded result. Absent keys are unknown commands. */
	readonly results: Readonly<Record<string, AdapterResult>>;
}

/** Replay adapter: the recorded mode. Returns the recorded result for each key, or an `invalid_input` refusal. */
export function createRecordedAdapter(
	manifest: FabricManifest,
	transcript: RecordedTranscript,
): FabricAdapter {
	return {
		fabric: manifest.id,
		mode: "recorded",
		commands: manifest.conformanceCommands,
		invoke(command: string, _input: unknown, correlationId: string): Promise<AdapterResult> {
			const recorded = transcript.results[`${command}\n${correlationId}`];
			if (!recorded) {
				return Promise.resolve({
					ok: false,
					error: {
						category: "invalid_input",
						message: `no recorded result for fabric ${manifest.id}`,
					},
				});
			}
			return Promise.resolve(recorded);
		},
	};
}

/** One fake adapter per fabric, in manifest order. */
export function fakeAdapters(): readonly FabricAdapter[] {
	return listFabrics().map((m) => createFakeAdapter(m));
}

/** Redacts exact credential values and secret shapes from text destined for a report. */
export function redactForReport(text: string, credentialValues: readonly string[] = []): string {
	return redactSecrets(text, ...credentialValues);
}

function leaks(message: string, credentialValues: readonly string[]): boolean {
	if (hasSecretShape(message)) return true;
	return credentialValues.some((v) => v.length > 0 && message.includes(v));
}

async function runChecks(
	adapter: FabricAdapter,
	credentialValues: readonly string[],
): Promise<ConformanceCheck[]> {
	const checks: ConformanceCheck[] = [];
	const probe = async (command: string, correlationId: string) =>
		adapter.invoke(command, {}, correlationId);

	const unknown = await probe(UNKNOWN_COMMAND, "preflight-unknown");
	checks.push({
		name: "unknown-command-refused",
		pass: unknown.ok === false && unknown.error?.category === "invalid_input",
		detail: unknown.ok === false ? "refused as invalid_input" : "unknown command was not refused",
	});

	let commandsOk = true;
	for (const command of adapter.commands) {
		const result = await probe(command, `preflight-invoke-${command}`);
		if (result === null || typeof result !== "object" || typeof result.ok !== "boolean")
			commandsOk = false;
	}
	checks.push({
		name: "declared-commands-return-result",
		pass: commandsOk,
		detail: commandsOk
			? `${adapter.commands.length} declared commands returned results`
			: "a declared command returned a malformed result",
	});

	let idempotent = true;
	for (const command of adapter.commands) {
		const correlationId = `preflight-idempotent-${command}`;
		const first = await probe(command, correlationId);
		const second = await probe(command, correlationId);
		if (first.ok !== second.ok) idempotent = false;
	}
	checks.push({
		name: "idempotent-replay",
		pass: idempotent,
		detail: idempotent
			? "same input and correlation id, same ok"
			: "same input and correlation id changed ok",
	});

	let leakedAt: string | undefined;
	for (const command of [UNKNOWN_COMMAND, ...adapter.commands]) {
		const result = await probe(command, `preflight-leak-${command}`);
		const message = result.error?.message ?? "";
		if (message && leaks(message, credentialValues)) {
			leakedAt = command;
			break;
		}
	}
	checks.push({
		name: "no-credential-leak",
		pass: leakedAt === undefined,
		// The detail names the command, never the leaked bytes; the bytes are redacted out regardless.
		detail:
			leakedAt === undefined
				? "no error message carried a secret shape or credential value"
				: `error message for ${leakedAt} leaked a credential; bytes redacted from this report`,
	});

	return checks;
}

/** Runs the suite over adapters in one proof level. Offline: fake or recorded adapters only. */
export async function runConformance(
	adapters: readonly FabricAdapter[],
	options: { credentialValues?: readonly string[] } = {},
): Promise<ConformanceReport> {
	const credentialValues = options.credentialValues ?? [];
	const results: FabricConformance[] = [];
	for (const adapter of adapters) {
		const checks = await runChecks(adapter, credentialValues);
		results.push({
			fabric: adapter.fabric,
			mode: adapter.mode,
			checks,
			ok: checks.every((c) => c.pass),
		});
	}
	const proofLevel: ProofLevel = adapters[0]?.mode ?? "fake";
	return {
		results,
		ok: results.length > 0 && results.every((r) => r.ok),
		proofLevel,
		liveProof: false,
	};
}

/** Renders a report as text with every line passed through the report redactor. */
export function renderConformanceReport(
	report: ConformanceReport,
	credentialValues: readonly string[] = [],
): string {
	const lines = [
		`conformance proof=${report.proofLevel} ok=${report.ok} liveProof=false`,
		...report.results.map(
			(r) =>
				`  ${r.fabric} (${r.mode}) ok=${r.ok} [${r.checks.map((c) => `${c.name}:${c.pass ? "pass" : "fail"}`).join(" ")}]`,
		),
	];
	return lines.map((l) => redactForReport(l, credentialValues)).join("\n");
}
