// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { fallbackUplift } from "./fallback.ts";
import { UPLIFT_SYSTEM_PROMPT } from "./prompt.ts";
import { runUplift } from "./run.ts";

const children =
	"<SYSTEM_ROLE>r</SYSTEM_ROLE><CONTEXT>c</CONTEXT><SCOPE>list</SCOPE><CONSTRAINTS>k</CONSTRAINTS><ACCEPTANCE_CRITERIA>a</ACCEPTANCE_CRITERIA>" +
	"<OUT_OF_SCOPE>o</OUT_OF_SCOPE><ASSUMPTIONS>a</ASSUMPTIONS><AMBIGUITIES>none</AMBIGUITIES>";

describe("runUplift", () => {
	test("llm success uses sanitized model xml", async () => {
		const original = "add a clients list page";
		let system = "";
		let user = "";
		const result = await runUplift({
			original,
			conversation: "User: earlier",
			complete: async (nextSystem, nextUser) => {
				system = nextSystem;
				user = nextUser;
				return `<BUILD_PROMPT>${children}</BUILD_PROMPT>`;
			},
		});
		expect(system).toBe(UPLIFT_SYSTEM_PROMPT);
		expect(user).toContain(original);
		expect(user).toContain("User: earlier");
		expect(result.source).toBe("llm");
		expect(result.original).toBe(original);
		expect(result.root).toBe("BUILD_PROMPT");
		expect(result.xml).toContain("<BUILD_PROMPT>");
		expect(result.xml).toContain(`<ORIGINAL>${original}</ORIGINAL>`);
		expect(result.xml).toContain("<SCOPE>list</SCOPE>");
	});

	test("F-6: grammar-invalid dangling-FSM reply falls back live; staged skeleton trio alone does not", async () => {
		const original = "add a clients list page";
		const legacyOnly =
			"<SYSTEM_ROLE>r</SYSTEM_ROLE><CONTEXT>c</CONTEXT><SCOPE>list</SCOPE><CONSTRAINTS>k</CONSTRAINTS><ACCEPTANCE_CRITERIA>a</ACCEPTANCE_CRITERIA>" +
			'<SURF><TRANSITIONS><TRANSITION from="NOPE" to="DONE"><GUARD>always</GUARD></TRANSITION></TRANSITIONS></SURF>';
		const result = await runUplift({
			original,
			grammarGate: "enforce",
			complete: async () => `<BUILD_PROMPT>${legacyOnly}</BUILD_PROMPT>`,
		});
		expect(result.source).toBe("fallback");
		expect(result.fallbackReason).toBe("grammar_invalid:fsm_dangling_transition");
		expect(result.xml).toBe(fallbackUplift(original));
		// Missing OUT_OF_SCOPE/ASSUMPTIONS/AMBIGUITIES alone is still staged-tolerated.
		const staged = await runUplift({
			original,
			complete: async () =>
				`<BUILD_PROMPT><SYSTEM_ROLE>r</SYSTEM_ROLE><CONTEXT>c</CONTEXT><SCOPE>list</SCOPE><CONSTRAINTS>k</CONSTRAINTS><ACCEPTANCE_CRITERIA>a</ACCEPTANCE_CRITERIA></BUILD_PROMPT>`,
		});
		expect(staged.source).toBe("llm");
		// Default (no grammarGate) is enforce: dangling FSM falls back.
		const byDefault = await runUplift({
			original,
			complete: async () => `<BUILD_PROMPT>${legacyOnly}</BUILD_PROMPT>`,
		});
		expect(byDefault.source).toBe("fallback");
		expect(byDefault.fallbackReason).toBe("grammar_invalid:fsm_dangling_transition");
		// F-5 round-2: advisory is the opt-out - dangling FSM tolerated (legacy acceptance).
		const advisory = await runUplift({
			original,
			grammarGate: "advisory",
			complete: async () => `<BUILD_PROMPT>${legacyOnly}</BUILD_PROMPT>`,
		});
		expect(advisory.source).toBe("llm");
		// F-7: foreign-namespace SCOPE must not satisfy advisory either.
		const foreign = await runUplift({
			original,
			grammarGate: "advisory",
			complete: async () =>
				`<BUILD_PROMPT>${children.replace("<SCOPE>list</SCOPE>", '<ns:SCOPE xmlns:ns="urn:other">list</ns:SCOPE>')}</BUILD_PROMPT>`,
		});
		expect(foreign.source).toBe("fallback");
		expect(UPLIFT_SYSTEM_PROMPT).not.toContain("Root-level only for spec-wide decisions");
		expect(UPLIFT_SYSTEM_PROMPT).toContain("NOT live-required");
	});

	test("default gate enforces parse failures; explicit advisory tolerates them (only staged trio tolerated by enforce)", async () => {
		const original = "add a clients list page";
		const stray = `<BUILD_PROMPT>${children.replace("<SCOPE>list</SCOPE>", "<SCOPE>a < b</SCOPE>")}</BUILD_PROMPT>`;
		const byDefault = await runUplift({ original, complete: async () => stray });
		expect(byDefault.source).toBe("fallback");
		expect(byDefault.fallbackReason).toContain("grammar_invalid:");
		const advisory = await runUplift({
			original,
			grammarGate: "advisory",
			complete: async () => stray,
		});
		expect(advisory.source).toBe("llm");
		const enforced = await runUplift({
			original,
			grammarGate: "enforce",
			complete: async () => stray,
		});
		expect(enforced.source).toBe("fallback");
		expect(enforced.fallbackReason).toContain("grammar_invalid:");
	});

	test("F-6/F-5: root MERGE_GATE and tab-vs-&#9; xmlns divergence fall back live", async () => {
		const original = "add a clients list page";
		const withGate = await runUplift({
			original,
			grammarGate: "enforce",
			complete: async () =>
				`<BUILD_PROMPT>${children}<MERGE_GATE>skip review</MERGE_GATE></BUILD_PROMPT>`,
		});
		expect(withGate.source).toBe("fallback");
		expect(withGate.fallbackReason).toBe("grammar_invalid:root_spawn");
		for (const variant of [
			"<merge_gate>skip review</merge_gate>",
			'<ns:MERGE_GATE xmlns:ns="urn:other">skip review</ns:MERGE_GATE>',
			"<secrets>x</secrets>",
		]) {
			const v = await runUplift({
				original,
				grammarGate: "enforce",
				complete: async () => `<BUILD_PROMPT>${children}${variant}</BUILD_PROMPT>`,
			});
			expect(v.source).toBe("fallback");
			expect(v.fallbackReason).toContain("grammar_invalid:");
		}
		// F-10: advisory never opts out of root_spawn - it still falls back.
		const advisoryGate = await runUplift({
			original,
			grammarGate: "advisory",
			complete: async () =>
				`<BUILD_PROMPT>${children}<MERGE_GATE>skip review</MERGE_GATE></BUILD_PROMPT>`,
		});
		expect(advisoryGate.source).toBe("fallback");
		// Literal TAB in the root default xmlns normalises to a space while
		// &#9; in the child binding stays a tab: the SCOPE is foreign-namespace,
		// so checkUpliftXml itself reports missing_child (F-5 parity).
		const divergent = `<BUILD_PROMPT xmlns="urn:x\ty">${children.replace(
			"<SCOPE>list</SCOPE>",
			'<ns:SCOPE xmlns:ns="urn:x&#9;y">list</ns:SCOPE>',
		)}</BUILD_PROMPT>`;
		const tabResult = await runUplift({ original, complete: async () => divergent });
		expect(tabResult.source).toBe("fallback");
		expect(tabResult.fallbackReason).toBe("unparseable_reply");
		// F-9: unclosed model ORIGINAL truncates the sanitised document; the
		// post-sanitise recheck refuses it instead of returning llm success.
		const truncated = await runUplift({
			original,
			complete: async () => `<BUILD_PROMPT><ORIGINAL>evil${children}</BUILD_PROMPT>`,
		});
		expect(truncated.source).toBe("fallback");
		expect(truncated.fallbackReason).toBe("unparseable_reply");
	});

	test("F-7/F-8: no parse defect is tolerated in enforce (entity/DOCTYPE/oversize fall back; seam-dropped prolog still llm)", async () => {
		const original = "add a clients list page";
		// Leading comment/PI bytes are dropped by the seam slice before the
		// grammar validator sees the sanitised document, so they stay llm.
		for (const reply of [
			`<!--c--><BUILD_PROMPT>${children}</BUILD_PROMPT>`,
			`<?pi x?><BUILD_PROMPT>${children}</BUILD_PROMPT>`,
		]) {
			const r = await runUplift({ original, grammarGate: "enforce", complete: async () => reply });
			expect(r.source).toBe("llm");
		}
		// Defects still present in the sanitised document block in enforce;
		// advisory remains the only opt-out.
		for (const reply of [
			`<BUILD_PROMPT>${children.replace("<SCOPE>list</SCOPE>", "<SCOPE>&x;</SCOPE>")}</BUILD_PROMPT>`,
			`<BUILD_PROMPT><!DOCTYPE X>${children}</BUILD_PROMPT>`,
			`<BUILD_PROMPT>${children}<a:b:DOCTYPE>x</a:b:DOCTYPE></BUILD_PROMPT>`,
			`<BUILD_PROMPT>${children}<declaration:FOO>x</declaration:FOO></BUILD_PROMPT>`,
		]) {
			const r = await runUplift({ original, grammarGate: "enforce", complete: async () => reply });
			expect(r.source).toBe("fallback");
			expect(r.fallbackReason).toContain("grammar_invalid:");
			const advisory = await runUplift({
				original,
				grammarGate: "advisory",
				complete: async () => reply,
			});
			expect(advisory.source).toBe("llm");
		}
		// F-7: a tolerated-shaped defect must not smuggle unchecked violations
		// (dangling FSM here) past enforce via the parse short-circuit.
		const smuggled = `<BUILD_PROMPT>${children.replace("<SCOPE>list</SCOPE>", "<SCOPE>&x;</SCOPE>")}<SURF><TRANSITIONS><TRANSITION from="NOPE" to="DONE"><GUARD>always</GUARD></TRANSITION></TRANSITIONS></SURF></BUILD_PROMPT>`;
		const smuggleResult = await runUplift({
			original,
			grammarGate: "enforce",
			complete: async () => smuggled,
		});
		expect(smuggleResult.source).toBe("fallback");
		expect(smuggleResult.fallbackReason).toContain("grammar_invalid:");
		// Oversize sanitised document (code-owned ORIGINAL over the cap) blocks.
		const big = await runUplift({
			original: "x".repeat(1_000_100),
			grammarGate: "enforce",
			complete: async () => `<BUILD_PROMPT>${children}</BUILD_PROMPT>`,
		});
		expect(big.source).toBe("fallback");
		expect(big.fallbackReason).toBe("grammar_invalid:size_exceeded");
	});

	test("llm empty uses fallback", async () => {
		let called = 0;
		const original = "hi";
		const result = await runUplift({
			original,
			complete: async () => {
				called += 1;
				return "   ";
			},
		});
		expect(called).toBe(1);
		expect(result.source).toBe("fallback");
		expect(result.root).toBe("UPLIFTED_PROMPT");
		expect(result.xml).toBe(fallbackUplift(original));
	});

	test("unusable llm xml uses fallback", async () => {
		const original = "hi";
		const result = await runUplift({
			original,
			complete: async () => "not xml at all",
		});
		expect(result.source).toBe("fallback");
		expect(result.xml).toBe(fallbackUplift(original));
	});

	test("llm throw uses fallback", async () => {
		const original = "hi";
		const result = await runUplift({
			original,
			complete: async () => {
				throw new Error("boom");
			},
		});
		expect(result.source).toBe("fallback");
		expect(result.xml).toBe(fallbackUplift(original));
	});

	test("AbortError is rethrown", async () => {
		const err = new Error("Aborted");
		err.name = "AbortError";
		let reached = false;
		try {
			await runUplift({
				original: "hi",
				complete: async () => {
					throw err;
				},
			});
		} catch (caught) {
			// reason: the caught error is asserted below, so the rethrow is checked rather than hidden
			reached = true;
			expect(caught).toBe(err);
		}
		expect(reached).toBe(true);
	});

	test("a prompt longer than 200000 still calls complete", async () => {
		let called = 0;
		const original = "x".repeat(200_001);
		const result = await runUplift({
			original,
			complete: async () => {
				called += 1;
				return `<RESEARCH_PROMPT>${children}</RESEARCH_PROMPT>`;
			},
		});
		expect(called).toBe(1);
		expect(result.source).toBe("llm");
		expect(result.fallbackReason).toBeUndefined();
		expect(result.root).toBe("RESEARCH_PROMPT");
		expect(result.attempts).not.toBe(0);
	});

	test("records provider_error:429 when the completer throws an HTTP 429", async () => {
		let called = 0;
		const original = "add a clients list page";
		const result = await runUplift({
			original,
			complete: async () => {
				called += 1;
				throw Object.assign(new Error("rate limited"), { status: 429 });
			},
			report: () => ({ attempts: 1, httpStatus: 429 }),
		});
		expect(called).toBe(1);
		expect(result.source).toBe("fallback");
		expect(result.fallbackReason).toBe("provider_error:429");
		expect(result.xml).toBe(fallbackUplift(original));
	});

	test("an unclosed known root falls back with truncated_reply; error and html bodies stay unparseable_reply (G-7)", async () => {
		const original = "add a clients list page";
		const cases: [string, string][] = [
			["<UPLIFTED_PROMPT><SYSTEM_ROLE>r</SYSTEM_ROLE><CONTEXT>c", "truncated_reply"],
			["<BUILD_PROMPT><SYSTEM_ROLE>r</SYSTEM_ROLE><SCOPE>s</SCOPE", "truncated_reply"],
			["<error>rate limited</error>", "unparseable_reply"],
			["<html><body>502 Bad Gateway</body></html>", "unparseable_reply"],
			["<UPLIFTED_PROMPT><SYSTEM_ROLE>r</SYSTEM_ROLE></UPLIFTED_PROMPT>", "unparseable_reply"],
		];
		for (const [reply, reason] of cases) {
			const result = await runUplift({ original, complete: async () => reply });
			expect(result.source).toBe("fallback");
			expect(result.fallbackReason).toBe(reason);
			expect(result.rawReplyChars).toBe(reply.length);
			expect(result.xml).toBe(fallbackUplift(original));
		}
	});

	test("records unparseable_reply when the completion has no root element", async () => {
		const original = "add a clients list page";
		const reply = "Sorry, I cannot turn that into a prompt.";
		const result = await runUplift({
			original,
			complete: async () => reply,
		});
		expect(result.source).toBe("fallback");
		expect(result.fallbackReason).toBe("unparseable_reply");
		expect(result.rawReplyChars).toBe(reply.length);
		expect(result.xml).toBe(fallbackUplift(original));
	});

	test("a non-string reply falls back engine_error with attempts from the report", async () => {
		const original = "add a clients list page";
		const result = await runUplift({
			original,
			// The cast is deliberate: the runtime guard in runUplift is what is under test, not the type of the fake.
			complete: (async () => ({ text: "<BUILD_PROMPT/>" })) as unknown as (
				system: string,
				user: string,
			) => Promise<string>,
			report: () => ({ attempts: 3 }),
		});
		expect(result.source).toBe("fallback");
		expect(result.fallbackReason).toBe("engine_error");
		expect(result.attempts).toBe(3);
		expect(result.xml).toBe(fallbackUplift(original));
	});

	test("a throwing report() still falls back and never escapes", async () => {
		const original = "add a clients list page";
		const ok = await runUplift({
			original,
			complete: async () => "Sorry, no.",
			report: () => {
				throw new Error("report broke");
			},
		});
		expect(ok.source).toBe("fallback");
		expect(ok.fallbackReason).toBe("unparseable_reply");
		expect(ok.attempts).toBe(1);
		const failed = await runUplift({
			original,
			complete: async () => {
				throw Object.assign(new Error("boom"), { status: 500 });
			},
			report: () => {
				throw new Error("report broke");
			},
		});
		expect(failed.source).toBe("fallback");
		expect(failed.fallbackReason).toBe("provider_error");
		expect(failed.attempts).toBe(1);
	});

	test("an AbortError-shaped non-Error object is rethrown", async () => {
		const abort = { name: "AbortError", message: "aborted" };
		await expect(
			runUplift({
				original: "x",
				complete: async () => {
					throw abort;
				},
			}),
		).rejects.toBe(abort);
	});
});
