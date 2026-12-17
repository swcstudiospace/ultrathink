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
 * The runner rung fires only when ALL THREE signals hold (design
 * §C-1/§5/§6, as amended 2026-12-17 by owner ruling): (1)
 * `GITHUB_ACTIONS` is `true` (the job is an Actions job), (2)
 * `RUNNER_ENVIRONMENT` is `github-hosted` (the runner is a
 * GitHub-hosted single-use VM - this signal enforces the disposal
 * premise; self-hosted runners, where it is false, are excluded),
 * and (3) `ULTRATHINK_TREX_RUNNER_HOST` is `true` (an explicit
 * opt-in set only by the review workflow, `muse-review.yml`, whose
 * token scope, fork guard and `persist-credentials: false` were
 * designed for review work - activation is that workflow's
 * deliberate act, never a side effect of merely running in
 * Actions). Any signal missing or different -> the rung does not
 * fire. The echo host remains test-only.
 *
 * Env read here: `REALM_SOCKET` (path of the per-workspace Realm
 * daemon socket), `GITHUB_ACTIONS`, `RUNNER_ENVIRONMENT` and
 * `ULTRATHINK_TREX_RUNNER_HOST` (the three runner-rung signals).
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
 * Resolves the live TREX sandbox host, in order: an injected seam, a
 * real Realm transport built over the daemon client named by
 * `REALM_SOCKET`, then the runner host - and only when all three
 * runner signals hold together (`GITHUB_ACTIONS` is `true`,
 * `RUNNER_ENVIRONMENT` is `github-hosted`, and
 * `ULTRATHINK_TREX_RUNNER_HOST` is `true`; see the module header for
 * why each signal is required). The runner host is a real host; the
 * echo host remains test-only and is never substituted for live
 * claims.
 *
 * A `REALM_SOCKET` that is set but unusable (no daemon client
 * available in this checkout, or client/host construction throws)
 * fails closed: the socket failure is the reported reason and is
 * never discarded in favour of the runner rung.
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
	if (socketFailure) return { reason: socketFailure };
	if (
		env.GITHUB_ACTIONS === "true" &&
		env.RUNNER_ENVIRONMENT === "github-hosted" &&
		env.ULTRATHINK_TREX_RUNNER_HOST === "true"
	) {
		const host = createRunnerSandboxHost({ env });
		return { host, reason: "runner-host", drain: () => host.whenIdle() };
	}
	return { reason: "realm-transport-missing" };
}
