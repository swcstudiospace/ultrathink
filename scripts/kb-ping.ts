// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB merge-ping sender (DESIGN.md §1): pure builders + a `--post` CLI, run by
 * `.github/workflows/kb-ping.yml` on push to the default branch. A squash merge
 * is one push = one merge SHA = exactly one thin signed ping (KB-42-01). The
 * caller holds ONLY the HMAC secret - no KB store credential exists on this
 * path, so the ping is a notification, never an ingestion command.
 *
 * `buildPingPayload` / `signPingPayload` are pure (fixed event, secret, ts,
 * nonce in, deterministic envelope out) so `src/kb/ping-sender.test.ts` golden
 * vectors pin the wire format.
 *
 * Phase 191, KB-42-01.
 */
import { randomUUID } from "node:crypto";
import {
	KB_PING_MAX_BODY_BYTES,
	KB_PING_MAX_CHANGED_PATHS,
	KB_PING_NONCE_HEADER,
	KB_PING_SIGNATURE_HEADER,
	KB_PING_TIMESTAMP_HEADER,
	kbPingEnvelopeError,
	kbPingSignatureHeader,
	type PingChangedPath,
	type PingEnvelope,
} from "../src/kb/ping-envelope.ts";

/** One commit inside a push event (only the path arrays are read). */
export interface PushCommitLike {
	added?: unknown;
	modified?: unknown;
	removed?: unknown;
}

/** The push-event fields the builder reads (GitHub push webhook shape). */
export interface PushEventLike {
	ref?: string;
	before?: string;
	after?: string;
	repository?: { full_name?: string };
	head_commit?: {
		id?: string;
		message?: string;
	} & Record<string, unknown>;
	commits?: PushCommitLike[];
	created?: boolean;
	deleted?: boolean;
	forced?: boolean;
}

export interface BuildPayloadInput {
	event: PushEventLike;
	runId: string;
	/** Injectable for golden tests; default `Date.now()/1000` floor. */
	ts?: number;
	/** Injectable for golden tests; default `randomUUID()`. */
	nonce?: string;
}

/** Canned-PR extraction: push payloads name the PR only opportunistically. */
function prFromEvent(event: PushEventLike): PingEnvelope["pr"] {
	const headCommit = event.head_commit;
	if (!headCommit || typeof headCommit !== "object") return null;
	const record = headCommit as Record<string, unknown>;
	// GitHub push payloads include pull-request metadata inconsistently; accept
	// either shape seen in practice (`pull-request` object or a `pull_requests`
	// array), best-effort per §8.3 - no GITHUB_TOKEN lookup in v1.
	const direct = record["pull-request"] ?? record.pull_request;
	if (direct !== null && typeof direct === "object") {
		const pr = direct as { number?: unknown; html_url?: unknown };
		if (typeof pr.number === "number" && typeof pr.html_url === "string") {
			return { number: pr.number, url: pr.html_url };
		}
	}
	return null;
}

/**
 * Build the thin envelope from a push event: `before` → baseSha, `after` →
 * mergeSha, added/modified/removed → changedPaths (A/M/D - renames are
 * reconstructed receiver-side from the git range, §1). Caps the path list at
 * `KB_PING_MAX_CHANGED_PATHS` with `truncated: true`, and refuses to emit an
 * envelope whose serialized body would exceed the 32 KiB wire cap by degrading
 * to `changedPaths: null` (the legal git-derive form).
 */
export function buildPingPayload(input: BuildPayloadInput): PingEnvelope | null {
	const { event, runId } = input;
	if (event.created === true || event.deleted === true || event.forced === true) return null;
	const repo = event.repository?.full_name;
	const mergeSha = event.after;
	const baseSha = event.before;
	if (typeof repo !== "string" || typeof mergeSha !== "string" || typeof baseSha !== "string") {
		return null;
	}
	// An all-zero `after` is a branch deletion; an all-zero `before` a fresh
	// branch - neither is a merge to be published.
	if (/^0+$/.test(mergeSha) || /^0+$/.test(baseSha)) return null;
	const headCommitId = typeof event.head_commit?.id === "string" ? event.head_commit.id : null;
	if (headCommitId !== null && headCommitId !== mergeSha) return null;

	// Net change across the push's commits, in order: a path added then
	// modified nets to A; removed nets to D (re-adding after a delete nets M -
	// conservative, and the receiver cross-checks the range anyway, §3.3).
	const net = new Map<string, "A" | "M" | "D">();
	for (const commit of Array.isArray(event.commits) ? event.commits : []) {
		for (const path of readStrings(commit.added)) net.set(path, "A");
		for (const path of readStrings(commit.modified))
			net.set(path, net.get(path) === "A" ? "A" : "M");
		for (const path of readStrings(commit.removed)) net.set(path, "D");
	}
	const paths: PingChangedPath[] = [...net.entries()].map(([path, status]) => ({ path, status }));

	const truncated = paths.length > KB_PING_MAX_CHANGED_PATHS;
	const changedPaths: PingChangedPath[] | null = truncated
		? paths.slice(0, KB_PING_MAX_CHANGED_PATHS)
		: paths;

	const envelope: PingEnvelope = {
		repo,
		mergeSha,
		baseSha,
		changedPaths,
		...(truncated ? { truncated: true } : {}),
		pr: prFromEvent(event),
		runId,
		ts: input.ts ?? Math.floor(Date.now() / 1000),
		nonce: input.nonce ?? randomUUID(),
	};
	// Thin-body guarantee: if the path list would push the JSON over the wire
	// cap, drop it and let the receiver derive from the git range instead.
	if (Buffer.byteLength(JSON.stringify(envelope), "utf8") > KB_PING_MAX_BODY_BYTES) {
		envelope.changedPaths = null;
		delete envelope.truncated;
	}
	return envelope;
}

function readStrings(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

/** The exact POST body bytes for an envelope (stable key order via literals). */
export function serializePingBody(envelope: PingEnvelope): string {
	const body: Record<string, unknown> = {
		repo: envelope.repo,
		mergeSha: envelope.mergeSha,
		baseSha: envelope.baseSha,
		changedPaths: envelope.changedPaths ?? null,
		pr: envelope.pr ?? null,
		runId: envelope.runId,
		ts: envelope.ts,
		nonce: envelope.nonce,
	};
	if (envelope.truncated === true) body.truncated = true;
	return JSON.stringify(body);
}

/** Sign an envelope: the three wire headers, values only. */
export function signPingPayload(
	envelope: PingEnvelope,
	secret: string,
): {
	[KB_PING_SIGNATURE_HEADER]: string;
	[KB_PING_TIMESTAMP_HEADER]: string;
	[KB_PING_NONCE_HEADER]: string;
} {
	return {
		[KB_PING_SIGNATURE_HEADER]: kbPingSignatureHeader(secret, envelope),
		[KB_PING_TIMESTAMP_HEADER]: String(envelope.ts),
		[KB_PING_NONCE_HEADER]: envelope.nonce,
	};
}

export interface PostResult {
	status: number;
	body: string;
}

/** POST the signed ping; network errors reject so the CLI maps them to exit 1. */
export async function postPing(
	url: string,
	envelope: PingEnvelope,
	secret: string,
	fetchImpl: typeof fetch = fetch,
): Promise<PostResult> {
	const body = serializePingBody(envelope);
	const response = await fetchImpl(url, {
		method: "POST",
		headers: { "content-type": "application/json", ...signPingPayload(envelope, secret) },
		body,
	});
	return { status: response.status, body: await response.text() };
}

/** CLI glue: `kb-ping.ts --from-event <push.json> --post <url>` (workflow) or
 *  `--repo/--merge/--base [--paths-added ...] --post <url>` (operator re-ping). */
export async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
	const flag = (name: string): string | null => {
		const index = argv.indexOf(name);
		return index >= 0 && index + 1 < argv.length ? (argv[index + 1] as string) : null;
	};
	const secret = env.KB_PING_SECRET?.trim();
	if (!secret) {
		process.stderr.write("kb-ping: KB_PING_SECRET is required\n");
		return 1;
	}
	const url = flag("--post") ?? env.KB_PING_URL?.trim();
	if (!url) {
		process.stderr.write("kb-ping: --post <url> or KB_PING_URL is required\n");
		return 1;
	}
	let envelope: PingEnvelope | null = null;
	const eventFile = flag("--from-event");
	if (eventFile !== null) {
		const event = JSON.parse(await Bun.file(eventFile).text()) as PushEventLike &
			Record<string, unknown>;
		envelope = buildPingPayload({ event, runId: flag("--run-id") ?? env.GITHUB_RUN_ID ?? "local" });
	} else {
		const repo = flag("--repo");
		const mergeSha = flag("--merge");
		const baseSha = flag("--base");
		if (repo === null || mergeSha === null || baseSha === null) {
			process.stderr.write("kb-ping: --from-event <file> or --repo --merge --base are required\n");
			return 1;
		}
		envelope = {
			repo,
			mergeSha,
			baseSha,
			changedPaths: null,
			pr: null,
			runId: flag("--run-id") ?? `reping-${randomUUID()}`,
			ts: Math.floor(Date.now() / 1000),
			nonce: randomUUID(),
		};
	}
	if (envelope === null) {
		// Not a merge-shaped push (branch create/delete/force): nothing to ping.
		process.stdout.write("kb-ping: push not eligible for a ping; skipping\n");
		return 0;
	}
	const shapeError = kbPingEnvelopeError(envelope);
	if (shapeError !== null) {
		process.stderr.write(`kb-ping: refusing to send - ${shapeError}\n`);
		return 1;
	}
	try {
		const result = await postPing(url, envelope, secret);
		process.stdout.write(`kb-ping: ${result.status} ${result.body.slice(0, 512)}\n`);
		return result.status >= 200 && result.status < 300 ? 0 : 1;
	} catch (error) {
		process.stderr.write(
			`kb-ping: post failed: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		return 1;
	}
}

if (import.meta.main) {
	process.exitCode = await main(process.argv.slice(2), process.env);
}
