// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Embedding-plane provenance for recall (UT-4, F2). Substrate's dual-plane embed router (SB-2) stamps every
 * answer it serves with the plane that served it; this module is the consumer-side vocabulary for that stamp
 * and for what a plane outage does to each recall function. Pure: no I/O, no clock, no client calls. A plane
 * that is not reported is recorded as not reported, never guessed: the stamp reaches Ultrathink only when a
 * Substrate surface sends it, and until one does, reach answers read `unreported` here.
 */

/** The planes an embed answer can name, mirroring Substrate's `EMBED_ANSWER_PLANES` (SB-2). Closed. */
export const EMBED_PLANES = ["local", "tailnet", "cache", "mixed"] as const;
export type EmbedPlane = (typeof EMBED_PLANES)[number];

/**
 * Validate an untrusted value (a response header, a payload field) as an embed plane. Anything outside the
 * closed set, including a differently-cased or padded word, reads as undefined: unreported, not a guess.
 */
export function parseEmbedPlane(value: unknown): EmbedPlane | undefined {
	return typeof value === "string" && (EMBED_PLANES as readonly string[]).includes(value)
		? (value as EmbedPlane)
		: undefined;
}

/** The recall functions whose embedding path this module attributes. Closed. */
export const RECALL_FUNCTIONS = ["substrate", "hindsight", "ragflow"] as const;
export type RecallFunction = (typeof RECALL_FUNCTIONS)[number];

/**
 * How a function's embedding is reached. `reach`: through Substrate's embedding reach, so the dual plane
 * serves it and SB-2's stamp applies. `external`: the function's own server embeds (Hindsight, RagFlow), so
 * no reach plane serves it and none is recorded.
 */
type PlaneSource = "reach" | "external";

/** One function's plane attribution for a recall round. `plane` is present only when the reach reported it. */
export interface PlaneProvenanceEntry {
	fn: RecallFunction;
	source: PlaneSource;
	plane?: EmbedPlane;
}

/** One function's raw attribution for a round, before it becomes a provenance entry. */
export interface PlaneAttribution {
	fn: RecallFunction;
	source: PlaneSource;
	plane?: EmbedPlane;
}

/**
 * Build the plane provenance entries for one round from the functions' attributions. Copies into fresh entry
 * objects (never aliases them), ordered by RECALL_FUNCTIONS (unlisted functions keep their input order, last).
 */
export function buildPlaneProvenance(
	attributions: readonly PlaneAttribution[],
): PlaneProvenanceEntry[] {
	const rank = (fn: RecallFunction): number => {
		const index = RECALL_FUNCTIONS.indexOf(fn);
		return index === -1 ? RECALL_FUNCTIONS.length : index;
	};
	return attributions
		.map((attribution, index) => ({ attribution, index }))
		.sort((a, b) => rank(a.attribution.fn) - rank(b.attribution.fn) || a.index - b.index)
		.map(({ attribution }) => ({
			fn: attribution.fn,
			source: attribution.source,
			...(attribution.plane !== undefined ? { plane: attribution.plane } : {}),
		}));
}

/** Whether the entry was served by the understudy: the reach reporting the tailnet plane. */
export function isUnderstudyServed(entry: PlaneProvenanceEntry): boolean {
	return entry.source === "reach" && entry.plane === "tailnet";
}

/**
 * Doctor findings for the reach functions whose plane story needs naming: one line per reach function the
 * tailnet plane served (the local plane did not), and one per reach function that reported no plane at all.
 * External functions are silent: their server embeds for them, so an absent plane is correct, not missing.
 */
export function planeFindings(provenance: readonly PlaneProvenanceEntry[]): string[] {
	const findings: string[] = [];
	for (const entry of provenance) {
		if (entry.source !== "reach") continue;
		if (entry.plane === undefined)
			findings.push(
				`recall function "${entry.fn}" reported no embedding plane: the reach did not stamp its answer`,
			);
		else if (entry.plane === "tailnet")
			findings.push(
				`recall function "${entry.fn}" was served by the tailnet embedding plane: the local plane did not serve`,
			);
	}
	return findings;
}

/** What one plane outage does to one recall function. Closed. */
type PlaneOutageOutcome =
	/** The local plane serves, as usual. */
	| "primary"
	/** The tailnet plane serves in the local plane's place, and the answer is marked with its plane. */
	| "understudy"
	/** Nothing serves: the function returns its existing no-answer outcome. */
	| "absent"
	/** The function embeds on its own server; reach planes do not affect it. */
	| "unaffected";

/** One function's degradation row: its outcome under each plane outage. */
export interface FunctionDegradation {
	localDown: PlaneOutageOutcome;
	tailnetDown: PlaneOutageOutcome;
	bothDown: PlaneOutageOutcome;
}

/**
 * The per-function degradation map (UT-4). The brief rides Substrate's reach: the surviving plane serves,
 * marked with its stamp, and with both planes down the brief is absent, which is the brief's existing
 * fail-open outcome. Hindsight and RagFlow embed on their own servers, so a reach plane outage does not
 * degrade them; their entries in the provenance record say `external` instead of naming a plane.
 */
export const PLANE_DEGRADATION: Record<RecallFunction, FunctionDegradation> = {
	substrate: { localDown: "understudy", tailnetDown: "primary", bothDown: "absent" },
	hindsight: { localDown: "unaffected", tailnetDown: "unaffected", bothDown: "unaffected" },
	ragflow: { localDown: "unaffected", tailnetDown: "unaffected", bothDown: "unaffected" },
};
