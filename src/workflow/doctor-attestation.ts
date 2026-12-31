// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Estate doctor attestation (Ultrathink 40 feature 40). Pure: no
 * I/O beyond the hash, deterministic for a given input set.
 *
 * The doctor's scattered checks become ONE attestation: a single
 * snapshot of the Toolkit's health — versions, pins, gate states
 * and burn-sentinel readings across every subsystem — sealed with
 * an integrity digest over its canonical form. Anyone holding the
 * snapshot can recompute the digest and know the record they are
 * reading is the record that was attested; the digest is printed
 * on the snapshot itself, beside the verdicts.
 *
 * Sealing is not signing: the digest proves integrity, and the
 * `attestedBy` field names who assembled the snapshot. A
 * cryptographic signature belongs to whoever holds a key (the
 * host); this module never invents one.
 */
import { createHash } from "node:crypto";

export interface SubsystemReport {
	name: string;
	/** The subsystem's version or release identifier, as it reports it. */
	version: string;
	/** Pinned artefacts it depends on: name -> pin. */
	pins: Record<string, string>;
	/** Gate states by gate name. */
	gates: Record<string, "green" | "red" | "held" | "unknown">;
	/** Burn-sentinel reading for this subsystem, when it has one. */
	burn?: { weeklyPercent: number | null; sentinelState: "watching" | "blind" | "tripped" };
}

export interface DoctorAttestation {
	/** ISO instant the snapshot was assembled (supplied by the caller; this module reads no clock). */
	assembledAt: string;
	attestedBy: string;
	subsystems: SubsystemReport[];
	/** Subsystems with any red gate or a tripped sentinel. */
	unhealthy: string[];
	/** Subsystems whose state could not be fully read (unknown gates, blind sentinels, missing burn data). */
	unverifiable: string[];
	/** SHA-256 over the snapshot's canonical form (everything above this field). */
	digest: string;
	verdict: "healthy" | "unhealthy" | "unverifiable";
}

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => a.localeCompare(b));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/** Assemble the estate's health snapshot and seal it with its integrity digest. */
export function attestDoctor(
	subsystems: readonly SubsystemReport[],
	options: { assembledAt: string; attestedBy: string },
): DoctorAttestation {
	const unhealthy: string[] = [];
	const unverifiable: string[] = [];
	for (const subsystem of subsystems) {
		const gateStates = Object.values(subsystem.gates);
		if (gateStates.includes("red") || subsystem.burn?.sentinelState === "tripped") {
			unhealthy.push(subsystem.name);
		} else if (
			gateStates.includes("unknown") ||
			gateStates.includes("held") ||
			subsystem.burn?.sentinelState === "blind" ||
			(subsystem.burn !== undefined && subsystem.burn.weeklyPercent === null)
		) {
			unverifiable.push(subsystem.name);
		}
	}
	const verdict: DoctorAttestation["verdict"] =
		unhealthy.length > 0 ? "unhealthy" : unverifiable.length > 0 ? "unverifiable" : "healthy";
	// The verdict is INSIDE the sealed body: a snapshot whose verdict
	// was flipped after attestation must fail verification, exactly
	// like one whose numbers were.
	const body = {
		assembledAt: options.assembledAt,
		attestedBy: options.attestedBy,
		subsystems: [...subsystems],
		unhealthy,
		unverifiable,
		verdict,
	};
	const digest = createHash("sha256").update(canonical(body)).digest("hex");
	return { ...body, digest };
}

/** Recompute a snapshot's digest: true only when the record is exactly what was attested. */
export function verifyAttestation(attestation: DoctorAttestation): boolean {
	const { digest, ...rest } = attestation;
	return createHash("sha256").update(canonical(rest)).digest("hex") === digest;
}
