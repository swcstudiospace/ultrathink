// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Deterministic probe fixtures for the admission tests: every {@link RealmProbe} shape the compiler must handle,
 * fixed timestamps, plus malformed schema-drift payloads carrying canary secrets that must never survive into a
 * snapshot, an annotation or a parked reason.
 */

import type { RealmProbe } from "./realm.ts";

export const T0 = Date.UTC(2026, 9, 28, 12, 0, 0);
export const PROBED_AT = new Date(T0).toISOString();
export const TRANSITION_AT = "2026-10-28T11:59:00.000Z";
export const CANARY = "sk-or-v1-CANARYCANARYCANARY1234";
export const CANARY_URL = "https://canary.invalid/CANARYANDA5678";

export type PresentProbe = Extract<RealmProbe, { kind: "present" }>;

function present(over: Partial<PresentProbe>): PresentProbe {
	return {
		kind: "present",
		stateDir: "/run/user/1000/realm",
		state: "active",
		label: "realm active",
		degraded: false,
		reason: "ok",
		mode: "fail-closed",
		lastTransitionAt: TRANSITION_AT,
		workspaceMatches: true,
		via: "socket",
		probedAt: PROBED_AT,
		...over,
	};
}

/** Every probe shape, keyed by name. No timers, no randomness: compiling any fixture is byte-stable. */
export const probeFixtures: Record<string, RealmProbe> = {
	absent: { kind: "absent" },
	disabled: { kind: "unknown", why: "disabled" },
	timeout: { kind: "unknown", why: "timeout" },
	schema: { kind: "unknown", why: "schema" },
	io: { kind: "unknown", why: "io" },
	"untrusted-socket": { kind: "unknown", why: "untrusted-socket" },
	"daemon-down": { kind: "daemon-down", stateDir: "/run/user/1000/realm" },
	"present-enforcing": present({}),
	"present-advisory": present({
		mode: "advisory",
		reason: "advisory mode: writes are not contained",
	}),
	"present-degraded": present({ state: "degraded", degraded: true, reason: "containment lost" }),
	"present-error": present({ state: "error", degraded: true, reason: "daemon fault" }),
	"present-unbound": present({
		state: "unbound",
		label: "realm disconnected",
		reason: "no workspace",
	}),
};

/**
 * Malformed schema drift: the probe answered with fields outside the snapshot vocabulary. `raw` is what a caller
 * still holding the wire value would pass; the canaries must appear ONLY in `quarantine.fields` names, never in
 * any copied value.
 */
export const schemaDrift: {
	probe: RealmProbe;
	raw: Record<string, unknown>;
	canaryFields: string[];
} = {
	probe: { kind: "unknown", why: "schema" },
	raw: {
		kind: "present",
		state: "active",
		mode: "fail-closed",
		via: "socket",
		image: CANARY,
		andaUrl: CANARY_URL,
		futureV2Field: "DRIFT-VALUE-CANARY",
	},
	canaryFields: ["andaUrl", "futureV2Field", "image"],
};

export const extraFieldDrift: {
	probe: RealmProbe;
	raw: Record<string, unknown>;
	canaryFields: string[];
} = {
	probe: probeFixtures["present-enforcing"] as PresentProbe,
	raw: {
		kind: "present",
		state: "active",
		mode: "fail-closed",
		via: "socket",
		image: CANARY,
	},
	canaryFields: ["image"],
};
