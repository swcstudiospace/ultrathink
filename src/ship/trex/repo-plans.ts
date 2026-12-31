// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Per-repo TREX run-plan loading and Realm host resolution for the CI
 * driver (Greptile-Parity Phase 6 wiring).
 *
 * The plan source is `<cwd>/.muse/repro-plan.json`, validated through
 * the same parser the sandbox modules use (`rehearsePlan` over
 * `parseRunPlan`). Loading is fail-open by contract: an absent or
 * malformed plan yields a typed reason and no plan, never a throw - the
 * review proceeds without TREX and the verdict records why.
 *
 * Live reproduction requires a real sandbox host. The echo host is
 * rehearsal-only and is never substituted here: resolution succeeds
 * only from an explicitly injected transport/host seam, from
 * `REALM_SOCKET` paired with a real Realm daemon client
 * (`connectDaemon`/`selectionOf` from the sibling agent-realm client,
 * loaded dynamically when this checkout bundles one), or from the
 * runner host on a GitHub-hosted Actions runner. Anything else is
 * `realm-transport-missing`, recorded as a skipped TREX stage.
 *
 * The runner rung's activation is provenance, not env (design
 * §C-1/§5/§6, Amendment 2, 2026-12-18 owner ruling after PR #541
 * findings F-12/F-15/F-14): env strings are settable by the code
 * under review, so they cannot be a trust boundary. The rung fires
 * only when ALL of the following hold:
 * (1) Enablement: {@link RUNNER_HOST_RUNG_ENABLED} in this module -
 * committed driver code. The driver that executes in the review job
 * is always the default-branch checkout (or a caller's pinned
 * REVIEWER_REF), never the PR head, so enablement changes only by a
 * reviewed merge or a pin bump, never by the PR under review. There
 * is no env opt-in; the 2026-12-17 three-signal shape (including the
 * `ULTRATHINK_TREX_RUNNER_HOST` workflow opt-in) is superseded.
 * (2) Context: `GITHUB_ACTIONS` is `true` and `RUNNER_ENVIRONMENT`
 * is `github-hosted`. These scope where the rung is meaningful;
 * they are NOT claimed as a trust boundary.
 * (3) Provenance: `verifyRunnerProvenance` passes - the executing
 * driver tree is a pristine git worktree whose HEAD equals the
 * default-branch head resolved from the GitHub API, and the
 * API-resolved PR object is same-repo (see runner-provenance.ts).
 * Any element missing, different or unverifiable -> the rung does
 * not fire. The echo host remains test-only.
 *
 * Env read here: `REALM_SOCKET` (path of the per-workspace Realm
 * daemon socket), `GITHUB_ACTIONS`, `RUNNER_ENVIRONMENT` (context),
 * and - as provenance lookup coordinates only - `REPO`,
 * `PR_NUMBER`, `GH_TOKEN`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "../../redact.ts";
import type { SandboxHost } from "./host.ts";
import { rehearsePlan, type RepoRunPlan } from "./plans.ts";
import {
	createRealmSandboxHost,
	createRealmTransportFromClient,
	type RealmDaemonClientLike,
	type RealmTransport,
} from "./realm-host.ts";
import { createRunnerSandboxHost } from "./runner-host.ts";
import {
	defaultVerifyRunnerProvenance,
	type RunnerProvenanceVerdict,
	type VerifyRunnerProvenance,
} from "./runner-provenance.ts";
import { isRecord } from "../../shared.ts";

export type { RunnerProvenanceVerdict, VerifyRunnerProvenance } from "./runner-provenance.ts";

/**
 * Runner-rung enablement (Amendment 2, 2026-12-18). This constant is
 * the opt-in: it ships in the driver source, so it can change only
 * through a reviewed change to the driver itself - a merge to the
 * default branch, or a caller pin bump to a driver that carries it.
 * The PR under review can never flip it, because the executing
 * driver is the default-branch/pinned checkout, not the PR head.
 * Per-repo adoption remains the plan opt-in (`loadRepoRunPlan`) plus
 * the pin rollout; `MUSE_TREX=off` still sits above the rung.
 */
export const RUNNER_HOST_RUNG_ENABLED = true;

/** One line of a failure message, at most 200 chars, secrets masked. */
function short(text: string): string {
	return redactSecrets(text).replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
}

/** Outcome of loading one repo's TREX run plan: a validated plan, or a reason. */
export interface RepoPlanLoad {
	plan?: RepoRunPlan;
	/** Machine-readable-ish cause: `plan-loaded`, `plan-missing`, `plan-malformed: ...`. */
	reason: string;
}

/** Test seams for plan loading; production defaults read the real file. */
export interface RepoPlanSeams {
	readFile?: (path: string) => string;
	planPath?: string;
}

/** The default plan location under a checkout: `.muse/repro-plan.json`. */
function repoPlanPath(cwd: string): string {
	return join(cwd, ".muse", "repro-plan.json");
}

/**
 * Loads and validates `<cwd>/.muse/repro-plan.json`. Absent → `plan-missing`;
 * unreadable or malformed → `plan-malformed: <detail>`. Never throws.
 */
export function loadRepoRunPlan(cwd: string, seams: RepoPlanSeams = {}): RepoPlanLoad {
	const path = seams.planPath ?? repoPlanPath(cwd);
	const readFile = seams.readFile ?? ((target: string) => readFileSync(target, "utf8"));
	let text: string;
	try {
		text = readFile(path);
	} catch (error) {
		const code = (error as { code?: unknown } | null)?.code;
		if (code === "ENOENT") return { reason: "plan-missing" };
		const detail = error instanceof Error ? error.message : String(error);
		return { reason: `plan-unreadable: ${short(detail)}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { reason: "plan-malformed: invalid JSON" };
	}
	const rehearsed = rehearsePlan(parsed);
	if (!rehearsed.ok) return { reason: `plan-malformed: ${short(rehearsed.error)}` };
	return { plan: rehearsed.plan, reason: "plan-loaded" };
}

/**
 * The real-filesystem artifact checker TREX requires: a required
 * artifact counts only when it exists under the reproduction workdir.
 * (The default checker in `runRepro` finds nothing, fail-closed.)
 */
export function fsArtifactChecker(workdir: string, paths: readonly string[]): readonly string[] {
	return paths.filter((path) => {
		try {
			return existsSync(join(workdir, path));
		} catch {
			return false;
		}
	});
}

/** Injectable seams for host resolution; production uses env + the bundled client. */
export interface TrexHostSeams {
	/** A prebuilt sandbox host (tests). Labelled `injected-host` wherever recorded. */
	sandboxHost?: SandboxHost;
	/** A real Realm transport (production embedders, tests). */
	realmTransport?: RealmTransport;
	/** Builds a Realm daemon client for one socket + workdir (production embedders, tests). */
	realmClientForWorkdir?: (socketPath: string, workdir: string) => RealmDaemonClientLike;
	/**
	 * Test/embedder override for {@link RUNNER_HOST_RUNG_ENABLED}.
	 * Production callers leave it unset: the in-source constant governs.
	 */
	runnerRungEnabled?: boolean;
	/**
	 * Provenance verification for the runner rung (Amendment 2).
	 * Production default is the real verifier (git + GitHub API);
	 * tests inject verdicts.
	 */
	verifyRunnerProvenance?: VerifyRunnerProvenance;
	/**
	 * Overall deadline for one provenance verification (test/embedder
	 * override). Production callers leave it unset: the default bounds
	 * the verifier's sequential git + API calls so a hanging lookup
	 * cannot stall the round (review F-6).
	 */
	provenanceDeadlineMs?: number;
}

/** Outcome of host resolution: a live host, or the reason none exists. */
export interface TrexHostResolution {
	host?: SandboxHost;
	/** `injected-host`, `injected-transport`, `realm-socket`, `runner-host`, or a `realm-transport-missing...` cause. */
	reason: string;
	/** Awaits tracked host teardown (`whenIdle`) when the host has any. */
	drain?: () => Promise<void>;
	/**
	 * Runner rung only (Amendment 2): re-verifies the executing
	 * driver tree after the stage. Returns a failure detail, or
	 * undefined when the tree is intact. The caller fails the review
	 * closed on a detail - no verdict from a tampered tree.
	 */
	postRunCheck?: () => Promise<string | undefined>;
}

/**
 * Loads the bundled Realm daemon client factory when this checkout
 * vendors one at `src/daemon/client.ts` (sibling agent-realm layout).
 * Absent or shapeless → undefined; the caller records transport-missing
 * instead of inventing an endpoint.
 */
async function loadBundledRealmClientFactory(): Promise<
	((socketPath: string, workdir: string) => RealmDaemonClientLike) | undefined
> {
	try {
		// Dynamic import: the Realm daemon client is a sibling-repo module
		// that may not exist in this checkout, so a static import cannot
		// work; absence fails open to undefined (transport-missing).
		const spec = new URL("../../daemon/client.ts", import.meta.url).href;
		const mod: unknown = await import(spec);
		if (!isRecord(mod)) return undefined;
		const connectDaemon = mod.connectDaemon;
		const selectionOf = mod.selectionOf;
		if (typeof connectDaemon !== "function" || typeof selectionOf !== "function") {
			return undefined;
		}
		return (socketPath: string, workdir: string): RealmDaemonClientLike => {
			const client: unknown = connectDaemon(socketPath, selectionOf(workdir));
			if (
				!isRecord(client) ||
				typeof client.up !== "function" ||
				typeof client.call !== "function"
			) {
				throw new Error("bundled Realm client has no up()/call()");
			}
			return client as unknown as RealmDaemonClientLike;
		};
	} catch {
		return undefined;
	}
}

/**
 * Resolves the live TREX sandbox host, in order: an injected seam, a
 * real Realm transport built over the daemon client named by
 * `REALM_SOCKET`, then the runner host - and only when the rung is
 * enabled in the driver source, the runner context signals hold
 * (`GITHUB_ACTIONS` is `true`, `RUNNER_ENVIRONMENT` is
 * `github-hosted`; scoping only), and provenance verification
 * passes (see the module header and runner-provenance.ts). The
 * runner host is a real host; the echo host remains test-only and
 * is never substituted for live claims.
 *
 * A `REALM_SOCKET` that is set but unusable (no daemon client
 * available in this checkout, or client/host construction throws)
 * fails closed: the socket failure is the reported reason and is
 * never discarded in favour of the runner rung.
 */
/** Production bound for one provenance verification (review F-6). */
const PROVENANCE_DEADLINE_MS = 60_000;

/**
 * Races a provenance verification against an overall deadline; expiry
 * is an ordinary unverified verdict, never a hang and never a throw.
 * The verifier itself is read-only, so the losing call is simply
 * abandoned.
 */
async function verifyWithDeadline(
	verify: VerifyRunnerProvenance,
	env: Record<string, string | undefined>,
	deadlineMs: number,
): Promise<RunnerProvenanceVerdict> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			verify(env),
			new Promise<RunnerProvenanceVerdict>((resolveRace) => {
				timer = setTimeout(
					() => resolveRace({ ok: false, reason: "provenance verification timed out" }),
					deadlineMs,
				);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export async function resolveTrexHost(
	env: Record<string, string | undefined>,
	seams: TrexHostSeams = {},
): Promise<TrexHostResolution> {
	if (seams.sandboxHost) return { host: seams.sandboxHost, reason: "injected-host" };
	if (seams.realmTransport) {
		const host = createRealmSandboxHost({ transport: seams.realmTransport });
		return { host, reason: "injected-transport", drain: () => host.whenIdle() };
	}
	let socketFailure: string | undefined;
	const socket = env.REALM_SOCKET?.trim();
	if (socket) {
		const clientForWorkdir = seams.realmClientForWorkdir ?? (await loadBundledRealmClientFactory());
		if (!clientForWorkdir) {
			socketFailure =
				"realm-transport-missing: REALM_SOCKET is set but no Realm daemon client is available in this checkout (inject realmTransport or realmClientForWorkdir)";
		} else {
			try {
				const transport = createRealmTransportFromClient((workdir) =>
					clientForWorkdir(socket, workdir),
				);
				const host = createRealmSandboxHost({ transport });
				return { host, reason: "realm-socket", drain: () => host.whenIdle() };
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				socketFailure = `realm-transport-missing: ${short(detail)}`;
			}
		}
	}
	if (socketFailure) return { reason: socketFailure };
	const rungEnabled = seams.runnerRungEnabled ?? RUNNER_HOST_RUNG_ENABLED;
	if (rungEnabled && env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted") {
		const verify = seams.verifyRunnerProvenance ?? defaultVerifyRunnerProvenance;
		const verdict = await verifyWithDeadline(
			verify,
			env,
			seams.provenanceDeadlineMs ?? PROVENANCE_DEADLINE_MS,
		);
		if (!verdict.ok) {
			return {
				reason: `realm-transport-missing: runner-host provenance unverified (${verdict.reason})`,
			};
		}
		const host = createRunnerSandboxHost({ env });
		return {
			host,
			reason: "runner-host",
			drain: () => host.whenIdle(),
			postRunCheck: verdict.recheckTree,
		};
	}
	return { reason: "realm-transport-missing" };
}
