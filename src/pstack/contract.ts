// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm-plan contract for bound workbooks (§E2, here side only): the
 * citation a caller hands a workbook across a boundary, and the digest
 * check that refuses a workbook whose cited digest does not hold.
 *
 * `swarm_plan` (agent-swarm side) accepts a {@link WorkbookRef} /
 * `expectedDigest`; this module is the verification half of that handshake.
 * Refusals are typed values, never throws: callers turn an `ok: false`
 * result into their own fail-closed / fail-open policy without parsing
 * error text. Pure: no I/O, no clocks.
 */
import { validateWorkbook, workbookHandle, type Workbook } from "./workbook.ts";

/**
 * Citation of one bound workbook across a boundary (the §E2 contract):
 * the content digest, the registry handle derived from it (`wb:<digest>`),
 * and the playbook version the digest was compiled under. Distinct from
 * `BoundWorkbookRef` in `./workbook.ts` (no `version`) and from the
 * file-workbook `WorkbookRef` in `./outcome.ts` (a path + digest of a
 * workbook *file*); this one cites a compiled *artifact* with the
 * version the swarm side needs to refuse a stale citation.
 */
export interface WorkbookRef {
	digest: string;
	handle: string;
	version: string;
}

/** Reason codes for a refused workbook citation. */
export type EContractReason = "stale" | "mismatch";

/**
 * Typed refusal for a digest that does not hold. `stale` means the caller
 * cited the digest of the workbook this one supersedes (`predecessor`):
 * the citation is a real past workbook, but a changed plan has moved on,
 * so the caller must re-fetch or re-compile. `mismatch` means the cited
 * digest is not this workbook at all: a wrong digest, or content that no
 * longer checksums to the digest it carries (tampering or corruption).
 */
export class EContractError extends Error {
	readonly code = "E-CONTRACT" as const;
	readonly reason: EContractReason;
	readonly expectedDigest: string;
	readonly actualDigest: string;
	constructor(reason: EContractReason, expectedDigest: string, actualDigest: string) {
		super(
			`E-CONTRACT (${reason}): expected digest ${expectedDigest}, workbook carries ${actualDigest}`,
		);
		this.name = "EContractError";
		this.reason = reason;
		this.expectedDigest = expectedDigest;
		this.actualDigest = actualDigest;
	}
}

/** Result of {@link verifyDigestOrRefuse}: the verified workbook, or the typed refusal. */
export type VerifyDigestResult =
	| { ok: true; workbook: Workbook }
	| { ok: false; error: EContractError };

const HEX64 = /^[0-9a-f]{64}$/;

/** Builds the §E2 citation for a workbook: `wb:<digest>` handle + playbook version. */
export function workbookRefFor(workbook: Workbook): WorkbookRef {
	return {
		digest: workbook.digest,
		handle: workbookHandle(workbook.digest),
		version: workbook.playbook.version,
	};
}

/** Type guard for a §E2 citation: a sha256 hex digest, its derived handle, and a non-empty version. */
export function isWorkbookRef(value: unknown): value is WorkbookRef {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const ref = value as Record<string, unknown>;
	return (
		typeof ref.digest === "string" &&
		HEX64.test(ref.digest) &&
		ref.handle === workbookHandle(ref.digest) &&
		typeof ref.version === "string" &&
		ref.version.trim().length > 0
	);
}

/**
 * Verifies a workbook against the digest a caller cited for it. Returns
 * the workbook when the citation holds; otherwise a typed {@link
 * EContractError} as a value. Never throws: a malformed citation, a
 * superseded digest, and digest/content disagreement are all refusals,
 * not exceptions.
 *
 * Order: a citation different from the workbook's own digest is `stale`
 * when it names the workbook this one supersedes (`predecessor`) and
 * `mismatch` otherwise; a citation equal to the digest still fails when
 * the content no longer checksums to it (`validateWorkbook` re-derives
 * the digest over the canonical JSON), which reads as `mismatch`.
 */
export function verifyDigestOrRefuse(
	workbook: Workbook,
	expectedDigest: string,
): VerifyDigestResult {
	try {
		if (typeof expectedDigest !== "string" || !HEX64.test(expectedDigest)) {
			return {
				ok: false,
				error: new EContractError("mismatch", String(expectedDigest), workbook.digest),
			};
		}
		if (expectedDigest !== workbook.digest) {
			const reason: EContractReason =
				workbook.predecessor !== undefined && expectedDigest === workbook.predecessor
					? "stale"
					: "mismatch";
			return { ok: false, error: new EContractError(reason, expectedDigest, workbook.digest) };
		}
		const valid = validateWorkbook(workbook);
		if (!valid.ok) {
			return { ok: false, error: new EContractError("mismatch", expectedDigest, workbook.digest) };
		}
		return { ok: true, workbook };
	} catch {
		// reason: a verifier must never throw past its caller; an unexpected
		// failure (e.g. a malformed workbook object) is a refused citation.
		return {
			ok: false,
			error: new EContractError("mismatch", String(expectedDigest), workbook?.digest ?? ""),
		};
	}
}
