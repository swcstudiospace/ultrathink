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
 * loaded dynamically when this checkout bundles one), or - where a
 * trusted workflow has explicitly opted in (see `runnerHostEligible`)
 * on a GitHub-hosted Actions runner, where the runner itself is the
 * sandbox - from the runner host. Anything else is
 * `realm-transport-missing`, recorded as a skipped TREX stage.
 *
 * Env read here: `REALM_SOCKET` (path of the per-workspace Realm daemon
 * socket), `GITHUB_ACTIONS`, `RUNNER_ENVIRONMENT`,
 * `ULTRATHINK_TREX_RUNNER_HOST`, and - for pull-request events only -
 * `GITHUB_EVENT_NAME`/`GITHUB_EVENT_PATH`, all set by the Actions
 * runner itself or by the (trusted) review workflow. No other
 * environment is consulted.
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
import { isRecord } from "../../shared.ts";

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
}

/** Outcome of host resolution: a live host, or the reason none exists. */
export interface TrexHostResolution {
	host?: SandboxHost;
	/** `injected-host`, `injected-transport`, `realm-socket`, `runner-host`, or a `realm-transport-missing...` cause. */
	reason: string;
	/** Awaits tracked host teardown (`whenIdle`) when the host has any. */
	drain?: () => Promise<void>;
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
 * Whether this pull-request event comes from a fork (head repo differs
 * from the base repo), read from the runner-written event payload at
 * `GITHUB_EVENT_PATH`. Fail-closed: a PR event whose payload is
 * missing, unreadable, or shapeless counts as a fork, so the runner
 * rung stays unavailable rather than guessing. Non-PR events are
 * never forks.
 */
function isForkPullRequestEvent(env: Record<string, string | undefined>): boolean {
	if (!env.GITHUB_EVENT_NAME?.trim().startsWith("pull_request")) return false;
	const eventPath = env.GITHUB_EVENT_PATH?.trim();
	if (!eventPath) return true;
	try {
		const payload: unknown = JSON.parse(readFileSync(eventPath, "utf8"));
		if (!isRecord(payload)) return true;
		const pr = payload.pull_request;
		if (!isRecord(pr) || !isRecord(pr.head) || !isRecord(pr.base)) return true;
		const headRepo = pr.head.repo;
		const baseRepo = pr.base.repo;
		if (!isRecord(headRepo) || !isRecord(baseRepo)) return true;
		const headName = headRepo.full_name;
		const baseName = baseRepo.full_name;
		if (typeof headName !== "string" || typeof baseName !== "string") return true;
		return headName.toLowerCase() !== baseName.toLowerCase();
	} catch {
		return true;
	}
}

/**
 * Whether the runner-host rung may execute TREX run plans directly on
 * this host. `GITHUB_ACTIONS` alone is never sufficient: any Actions
 * environment - including long-lived customer/self-hosted runners -
 * sets it, and this code cannot verify a workflow's fork exclusion,
 * `persist-credentials: false`, or single-job VM teardown. The rung
 * therefore requires facts the runner itself supplies plus an
 * explicit opt-in from the trusted review workflow:
 *
 * - `GITHUB_ACTIONS` is `true` and `RUNNER_ENVIRONMENT` is
 *   `github-hosted` (self-hosted/persistent runners excluded; only
 *   GitHub-hosted runners are single-use VMs destroyed at job end);
 * - the workflow sets `ULTRATHINK_TREX_RUNNER_HOST=true`, recording
 *   that it accepts the design-§6 trade (confinement at the per-job
 *   VM boundary instead of Realm's per-process boundary) for plans
 *   it runs;
 * - the event is not a fork pull request (checked against the
 *   runner-written payload, fail-closed).
 */
function runnerHostEligible(env: Record<string, string | undefined>): boolean {
	return (
		env.GITHUB_ACTIONS === "true" &&
		env.RUNNER_ENVIRONMENT === "github-hosted" &&
		env.ULTRATHINK_TREX_RUNNER_HOST === "true" &&
		!isForkPullRequestEvent(env)
	);
}

/**
 * Resolves the live TREX sandbox host, in order: an injected seam, a
 * real Realm transport built over the daemon client named by
 * `REALM_SOCKET`, then - where `runnerHostEligible` holds - the
 * runner host, for which the single-use runner VM is itself the
 * sandbox. The runner host is a real host; the echo host remains
 * test-only and is never substituted for live claims.
 *
 * A `REALM_SOCKET` that is set but unusable (no daemon client
 * available in this checkout, or client/host construction throws)
 * does not mask the runner rung: the failure is remembered and the
 * runner rung is tried next, so a stray/stale socket on an eligible
 * runner cannot silently skip TREX. When no rung resolves, the
 * remembered socket failure is the reported reason. TREX stays
 * advisory: the runner rung changes where TREX executes, never what
 * its verdict does.
 */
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
	if (runnerHostEligible(env)) {
		const host = createRunnerSandboxHost({ env });
		return { host, reason: "runner-host", drain: () => host.whenIdle() };
	}
	return { reason: socketFailure ?? "realm-transport-missing" };
}
