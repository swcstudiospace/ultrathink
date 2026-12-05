// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	AdversaryError,
	buildAdversaryPrompt,
	buildAdversarySystemPrompt,
	buildAdversaryUserPrompt,
	parseAdversaryReply,
	runAdversary,
	type AdversaryCompleter,
} from "./adversary.ts";

/** An echo-style fake completer: the canned reply with no binary, capturing its calls. */
function fakeCompleter(reply: string | Error): {
	completer: AdversaryCompleter;
	calls: { system: string; user: string }[];
} {
	const calls: { system: string; user: string }[] = [];
	const completer: AdversaryCompleter = async (system, user) => {
		calls.push({ system, user });
		if (reply instanceof Error) throw reply;
		return reply;
	};
	return { completer, calls };
}

describe("buildAdversaryPrompt", () => {
	test("the system prompt instructs refutation, never confirmation", () => {
		const prompt = buildAdversarySystemPrompt();
		expect(prompt).toContain("REFUTE");
		expect(prompt).toContain("Counterexample");
		expect(prompt).toContain("Type fact");
		expect(prompt).toContain("Test output");
		expect(prompt).toContain("refutation log");
		expect(prompt.toLowerCase()).not.toContain("confirm the claim");
	});

	test("the user prompt fences the untrusted claim with a per-call nonce", () => {
		const user = buildAdversaryUserPrompt(
			{ id: "F1", claim: "src/x.ts crashes on empty input", tier: "blocker" },
			"nonce123",
		);
		expect(user).toContain("F1");
		expect(user).toContain("<<<UNTRUSTED_FINDING_CLAIM_BEGIN_nonce123>>>");
		expect(user).toContain("<<<UNTRUSTED_FINDING_CLAIM_END_nonce123>>>");
		expect(user).toContain("src/x.ts crashes on empty input");
	});

	test("the full prompt is system then fenced user", () => {
		const full = buildAdversaryPrompt(
			{ id: "F1", claim: "claim text", tier: "minor" },
			"n",
		);
		expect(full.startsWith(buildAdversarySystemPrompt())).toBe(true);
		expect(full).toContain("claim text");
	});
});

describe("parseAdversaryReply", () => {
	test("a refuted reply parses with its counterexample", () => {
		const parsed = parseAdversaryReply(
			'{"verdict": "refuted", "counterexample": "empty input returns 200, not 500"}',
		);
		expect(parsed).toEqual({
			ok: true,
			verdict: { verdict: "refuted", counterexample: "empty input returns 200, not 500" },
		});
	});

	test("a survived reply parses with its refutation log", () => {
		const parsed = parseAdversaryReply(
			'{"verdict": "survived", "refutationLog": ["tried counterexample: none", "tried type fact: none"]}',
		);
		expect(parsed.ok).toBe(true);
		expect(parsed.ok && parsed.verdict.verdict).toBe("survived");
	});

	test("a single code fence around the JSON is accepted", () => {
		const parsed = parseAdversaryReply(
			'```json\n{"verdict": "refuted", "counterexample": "x"}\n```',
		);
		expect(parsed.ok).toBe(true);
	});

	test("malformed, verdictless, or evidence-free replies are rejected, never rescued", () => {
		expect(parseAdversaryReply("not json").ok).toBe(false);
		expect(parseAdversaryReply('{"verdict": "maybe"}').ok).toBe(false);
		expect(parseAdversaryReply('{"verdict": "refuted"}').ok).toBe(false);
		expect(parseAdversaryReply('{"verdict": "refuted", "counterexample": "  "}').ok).toBe(false);
		expect(parseAdversaryReply('{"verdict": "survived", "refutationLog": []}').ok).toBe(false);
		expect(parseAdversaryReply('{"verdict": "survived", "refutationLog": "none"}').ok).toBe(false);
		expect(parseAdversaryReply("").ok).toBe(false);
	});
});

describe("runAdversary", () => {
	const FINDING = {
		id: "F1",
		claim: "off-by-one in pager: last page unreachable",
		tier: "blocker" as const,
	};

	test("returns the verdict with its full transcript", async () => {
		const { completer, calls } = fakeCompleter(
			'{"verdict": "refuted", "counterexample": "page 3 of 3 renders"}',
		);
		const result = await runAdversary({ ...FINDING, completer });
		expect(result.verdict).toEqual({
			verdict: "refuted",
			counterexample: "page 3 of 3 renders",
		});
		expect(calls).toHaveLength(1);
		expect(result.transcript.system).toBe(calls[0]!.system);
		expect(result.transcript.user).toBe(calls[0]!.user);
		expect(result.transcript.reply).toContain("counterexample");
	});

	test("a transport failure throws, never reports survived", async () => {
		const { completer } = fakeCompleter(new Error("claude offline"));
		await expect(runAdversary({ ...FINDING, completer })).rejects.toBeInstanceOf(
			AdversaryError,
		);
	});

	test("an empty claim throws before any transport call", async () => {
		const { completer, calls } = fakeCompleter('{"verdict":"survived","refutationLog":["x"]}');
		await expect(
			runAdversary({ ...FINDING, claim: "  ", completer }),
		).rejects.toBeInstanceOf(AdversaryError);
		expect(calls).toHaveLength(0);
	});
});
