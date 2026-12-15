// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Phase 191 KB-42-01 sender golden vectors (DESIGN.md §6 row 1): the signing
 * string and HMAC are versioned wire format — a silent change here breaks every
 * adopted repo's ping. Vectors are hand-pinned below (computed once from the
 * §1 canonical definition; the receiver recomputes independently from its own
 * primitives, so a shared-bug drift still fails this test).
 */
import { describe, expect, test } from "bun:test";
import {
	buildPingPayload,
	serializePingBody,
	signPingPayload,
	type PushEventLike,
} from "../../scripts/kb-ping.ts";
import {
	KB_PING_MAX_BODY_BYTES,
	KB_PING_NONCE_HEADER,
	KB_PING_SIGNATURE_HEADER,
	KB_PING_TIMESTAMP_HEADER,
	kbPingEnvelopeError,
	kbPingPathsDigest,
	kbPingSignatureHeader,
	kbPingSignatureMatches,
	kbPingSigningString,
	type PingEnvelope,
} from "./ping-envelope.ts";

const SECRET = "test-secret-42";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const TS = 1_765_000_000;
const NONCE = "nonce-fixed-1";

function envelope(overrides: Partial<PingEnvelope> = {}): PingEnvelope {
	return {
		repo: "acme/widget",
		mergeSha: SHA_A,
		baseSha: SHA_B,
		changedPaths: [
			{ path: "docs/z.md", status: "M" },
			{ path: "src/a.ts", status: "A" },
			{ path: "README.md", status: "M" },
		],
		pr: null,
		runId: "12345",
		ts: TS,
		nonce: NONCE,
		...overrides,
	};
}

describe("kbPingSigningString + golden HMAC vectors", () => {
	test("canonical signing string shape is v1|repo|mergeSha|pathsDigest", () => {
		expect(kbPingSigningString(envelope())).toBe(
			`v1|acme/widget|${SHA_A}|901afd7f9a00cd397c44e117502a3240cfbcf2e12fce7824804ef25401625263`,
		);
	});

	test("golden signature for the pinned vector (fixed secret/ts/nonce)", () => {
		expect(kbPingSignatureHeader(SECRET, envelope())).toBe(
			"sha256=69a71406f7bd7c4999e02630e46bcdb59c7baad07cf5d124354279d42d7d7766",
		);
	});

	test("golden signature for a null-changedPaths ping is the literal-`none` digest", () => {
		expect(kbPingPathsDigest(null)).toBe("none");
		expect(kbPingSignatureHeader(SECRET, envelope({ changedPaths: null }))).toBe(
			"sha256=475eb34b84f374245aac18f85dac82fad7a5dcde4335af0bb94e192724e9a27f",
		);
	});

	test("changedPaths order does not change the signature (sorted digest)", () => {
		const shuffled = envelope({
			changedPaths: [
				{ path: "README.md", status: "M" },
				{ path: "src/a.ts", status: "A" },
				{ path: "docs/z.md", status: "M" },
			],
		});
		expect(kbPingSignatureHeader(SECRET, shuffled)).toBe(kbPingSignatureHeader(SECRET, envelope()));
	});

	test("statuses do not enter the digest, but paths of any status do", () => {
		const differentStatuses = envelope({
			changedPaths: [
				{ path: "docs/z.md", status: "R", oldPath: "docs/y.md" },
				{ path: "src/a.ts", status: "A" },
				{ path: "README.md", status: "D" },
			],
		});
		expect(kbPingSignatureHeader(SECRET, differentStatuses)).toBe(
			kbPingSignatureHeader(SECRET, envelope()),
		);
	});

	test("empty changedPaths array signs identically to null (§1: no-change is not a merge)", () => {
		expect(kbPingPathsDigest([])).toBe("none");
	});
});

describe("signature verification (receiver side of the same core)", () => {
	test("valid signature matches; tampered repo/mergeSha/paths do not", () => {
		const signed = envelope();
		const signature = kbPingSignatureHeader(SECRET, signed);
		expect(kbPingSignatureMatches({ envelope: signed, signature, secret: SECRET })).toBe(true);
		expect(
			kbPingSignatureMatches({
				envelope: { ...signed, mergeSha: SHA_B },
				signature,
				secret: SECRET,
			}),
		).toBe(false);
		expect(
			kbPingSignatureMatches({
				envelope: { ...signed, changedPaths: [{ path: "extra.md", status: "A" }] },
				signature,
				secret: SECRET,
			}),
		).toBe(false);
		expect(kbPingSignatureMatches({ envelope: signed, signature, secret: "wrong-secret" })).toBe(
			false,
		);
	});

	test("fail closed on malformed signature or missing secret, never throws", () => {
		const signed = envelope();
		const signature = kbPingSignatureHeader(SECRET, signed);
		for (const bad of [
			"",
			"sha256=",
			"sha1=abc",
			`sha256=${"z".repeat(64)}`,
			`sha256=${"a".repeat(63)}`,
		]) {
			expect(kbPingSignatureMatches({ envelope: signed, signature: bad, secret: SECRET })).toBe(
				false,
			);
		}
		expect(kbPingSignatureMatches({ envelope: signed, signature, secret: null })).toBe(false);
		expect(kbPingSignatureMatches({ envelope: signed, signature: null, secret: SECRET })).toBe(
			false,
		);
	});
});

describe("buildPingPayload — push event extraction", () => {
	function pushEvent(overrides: Partial<PushEventLike> = {}): PushEventLike {
		return {
			ref: "refs/heads/main",
			before: SHA_B,
			after: SHA_A,
			repository: { full_name: "acme/widget" },
			head_commit: { id: SHA_A, message: "feat: thing (#12)" },
			commits: [
				{
					added: ["src/new.ts"],
					modified: ["docs/guide.md"],
					removed: [],
				},
				{
					added: [],
					modified: ["src/new.ts", "README.md"],
					removed: ["docs/old.md"],
				},
			],
			created: false,
			deleted: false,
			forced: false,
			...overrides,
		};
	}

	test("before→baseSha, after→mergeSha, net A/M/D paths from the commit list", () => {
		const built = buildPingPayload({ event: pushEvent(), runId: "99", ts: TS, nonce: NONCE });
		expect(built).not.toBeNull();
		expect(built?.repo).toBe("acme/widget");
		expect(built?.mergeSha).toBe(SHA_A);
		expect(built?.baseSha).toBe(SHA_B);
		// src/new.ts added then modified nets to A; README.md first touched by a
		// modify is M; docs/old.md removed is D.
		expect(built?.changedPaths).toEqual([
			{ path: "src/new.ts", status: "A" },
			{ path: "docs/guide.md", status: "M" },
			{ path: "README.md", status: "M" },
			{ path: "docs/old.md", status: "D" },
		]);
		expect(built?.runId).toBe("99");
		expect(built?.ts).toBe(TS);
		expect(built?.nonce).toBe(NONCE);
		expect(kbPingEnvelopeError(built)).toBeNull();
	});

	test("PR reference is extracted opportunistically from head_commit.pull-request", () => {
		const event = pushEvent();
		(event.head_commit as Record<string, unknown>)["pull-request"] = {
			number: 77,
			html_url: "https://github.com/acme/widget/pull/77",
		};
		const built = buildPingPayload({ event, runId: "99", ts: TS, nonce: NONCE });
		expect(built?.pr).toEqual({ number: 77, url: "https://github.com/acme/widget/pull/77" });
	});

	test("branch create/delete/force pushes are not merge pings (null)", () => {
		expect(
			buildPingPayload({ event: pushEvent({ created: true }), runId: "9", ts: TS, nonce: NONCE }),
		).toBeNull();
		expect(
			buildPingPayload({ event: pushEvent({ deleted: true }), runId: "9", ts: TS, nonce: NONCE }),
		).toBeNull();
		expect(
			buildPingPayload({ event: pushEvent({ forced: true }), runId: "9", ts: TS, nonce: NONCE }),
		).toBeNull();
		expect(
			buildPingPayload({
				event: pushEvent({ after: "0".repeat(40) }),
				runId: "9",
				ts: TS,
				nonce: NONCE,
			}),
		).toBeNull();
	});

	test("changedPaths caps at 500 entries with truncated: true", () => {
		const event = pushEvent({
			commits: Array.from({ length: 600 }, (_, i) => ({
				added: [`src/f${i}.ts`],
				modified: [],
				removed: [],
			})),
		});
		const built = buildPingPayload({ event, runId: "9", ts: TS, nonce: NONCE });
		expect(built?.changedPaths?.length ?? 0).toBe(500);
		expect(built?.truncated).toBe(true);
	});

	test("a body that would exceed the thin cap degrades to git-derive (changedPaths null)", () => {
		// 500 paths at the entry cap can still blow the 32 KiB wire limit with
		// long names — the sender must fall back to null, never POST oversized.
		const event = pushEvent({
			commits: Array.from({ length: 500 }, (_, i) => ({
				added: [`src/very/long/directory/path/for-cap-testing/file-${i}-${"x".repeat(60)}.ts`],
				modified: [],
				removed: [],
			})),
		});
		const built = buildPingPayload({ event, runId: "9", ts: TS, nonce: NONCE });
		expect(built).not.toBeNull();
		expect(built?.changedPaths).toBeNull();
		expect(built?.truncated).toBeUndefined();
		expect(Buffer.byteLength(serializePingBody(built as PingEnvelope), "utf8")).toBeLessThanOrEqual(
			KB_PING_MAX_BODY_BYTES,
		);
	});
});

describe("serializePingBody + signPingPayload wire contract", () => {
	test("serialized body is valid envelope JSON and verifies against its headers", () => {
		const signed = envelope();
		const body = serializePingBody(signed);
		const parsed = JSON.parse(body) as PingEnvelope;
		const headers = signPingPayload(signed, SECRET);
		expect(Object.keys(headers).sort()).toEqual(
			[KB_PING_NONCE_HEADER, KB_PING_SIGNATURE_HEADER, KB_PING_TIMESTAMP_HEADER].sort(),
		);
		expect(headers[KB_PING_TIMESTAMP_HEADER]).toBe(String(TS));
		expect(headers[KB_PING_NONCE_HEADER]).toBe(NONCE);
		expect(
			kbPingSignatureMatches({
				envelope: parsed,
				signature: headers[KB_PING_SIGNATURE_HEADER],
				secret: SECRET,
			}),
		).toBe(true);
	});
});
