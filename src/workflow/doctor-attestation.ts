// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Estate doctor attestation (Ultrathink 40 feature 40). Pure: no
 * I/O beyond the hash, deterministic for a given input set.
 *
 * The doctor's scattered checks become ONE attestation: a single
 * snapshot of the Toolkit's health — versions, pins, gate states
 * and burn-sentinel readings across every subsystem — sealed over
 * its canonical form. The seal comes in two grades, and the
 * snapshot NAMES which one it carries:
 *
 *   - KEYED (an HMAC over the canonical form, key supplied by the
 *     attester): tamper-evident — a reader without the key cannot
 *     re-seal an altered snapshot. This is the attestation grade.
 *   - UNKEYED (a plain SHA-256): an integrity CHECKSUM only. It
 *     detects accidental corruption and proves the record is
 *     self-consistent; it does NOT prove nobody altered it,
 *     because anyone can recompute it. The snapshot says
 *     "sha256-unkeyed" so no reader mistakes it for more.
 *
 * A cryptographic SIGNATURE (asymmetric, publicly verifiable)
 * belongs to whoever holds such a keypair (the host); this module
 * never invents one.
 */
import { createHash, createHmac } from "node:crypto";

export interface SubsystemReport {
	name: string;
	/** The subsystem's version or release identifier, as it reports it. */
	version: string;
	/** Pinned artefacts it depends on: name -> pin. */
	pins: Record<string, string>;
	/** Gate states by gate name. */
	gates: Record<string, "green" | "red" | "held" | "unknown">;
	/**
	 * Burn-sentinel reading, for subsystems that HAVE a sentinel.
	 * Absent means not-applicable (the subsystem has none), which
	 * is not a data gap; a present reading with a null percent or
	 * a blind sentinel IS one.
	 */
	burn?: { weeklyPercent: number | null; sentinelState: "watching" | "blind" | "tripped" };
}

export type SealKind = "hmac-sha256" | "sha256-unkeyed";

export interface DoctorAttestation {
	/** ISO instant the snapshot was assembled (supplied by the caller; this module reads no clock). */
	assembledAt: string;
	attestedBy: string;
	subsystems: SubsystemReport[];
	/** Subsystems with any red gate or a tripped sentinel. */
	unhealthy: string[];
	/** Subsystems whose state could not be fully read (unknown/held gates, blind sentinels, null burn readings). */
	unverifiable: string[];
	verdict: "healthy" | "unhealthy" | "unverifiable";
	/** Which seal this snapshot carries — read it before trusting the digest. */
	seal: SealKind;
	/** The seal over the snapshot's canonical form (everything except this field). */
	digest: string;
}

/**
 * Canonical form: object keys sorted by CODE UNIT (never locale —
 * localeCompare orders differently in different environments, and
 * a canonical form that varies by machine is not canonical), and
 * non-finite numbers encoded distinctly (JSON would collapse NaN
 * and Infinity to null, merging snapshots that differ).
 */
function canonical(value: unknown): string {
	if (typeof value === "number" && !Number.isFinite(value)) {
		return Number.isNaN(value) ? '"__NaN__"' : value > 0 ? '"__Infinity__"' : '"__-Infinity__"';
	}
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function seal(body: unknown, key?: string): { digest: string; seal: SealKind } {
	const form = canonical(body);
	if (key !== undefined) {
		return { digest: createHmac("sha256", key).update(form).digest("hex"), seal: "hmac-sha256" };
	}
	return { digest: createHash("sha256").update(form).digest("hex"), seal: "sha256-unkeyed" };
}

/** Assemble the estate's health snapshot and seal it. Pass the attester's key for the attestation grade. */
export function attestDoctor(
	subsystems: readonly SubsystemReport[],
	options: { assembledAt: string; attestedBy: string; key?: string },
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
	const { digest, seal: sealKind } = seal(body, options.key);
	return { ...body, seal: sealKind, digest };
}

/**
 * Recompute a snapshot's seal: true only when the record is
 * exactly what was attested. A keyed snapshot verifies only with
 * the same key; an unkeyed snapshot verifies for anyone (it is a
 * checksum — see the module header).
 */
export function verifyAttestation(attestation: DoctorAttestation, key?: string): boolean {
	const { digest, seal: _seal, ...rest } = attestation;
	void _seal;
	const expected = seal(rest, key);
	return expected.digest === digest && expected.seal === attestation.seal;
}
