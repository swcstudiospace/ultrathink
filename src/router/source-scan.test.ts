// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { isPureDelegatingSource } from "./provenance.ts";
import {
	CALL_ANYWHERE,
	callsAnywhere,
	LEADING_CALL,
	leadingComputedCall,
	MEMBER_STEP,
} from "./source-scan.ts";

/** Generous for a loaded machine, and still far below what one backtracking pattern would take. */
const LIMIT_MS = 2_000;

/** Runs `scan` and fails when it took longer than a linear or quadratic scan can. */
function promptly<T>(scan: () => T): T {
	const started = performance.now();
	const result = scan();
	expect(performance.now() - started).toBeLessThan(LIMIT_MS);
	return result;
}

/** The source text of a function of `input` with this body, which is all that the scan looks at. */
const withBody = (body: string): string => `function anonymous(input\n) {\n${body}\n}`;

describe("call shapes", () => {
	test("calls through every path spelling are seen", () => {
		for (const call of [
			"backend(x)",
			"backend.classify(x)",
			"backend?.(x)",
			"backend?.classify(x)",
			"backend ?. classify ?. (x)",
			"backend?.[key](x)",
			"backend ?. [ key ] (x)",
			"backend[key].classify(x)",
			"backend?.[a]?.[b]?.c(x)",
		]) {
			expect(CALL_ANYWHERE.test(call), call).toBe(true);
			expect(LEADING_CALL.test(call), call).toBe(true);
			expect(CALL_ANYWHERE.test(`[...${call}]`), call).toBe(true);
			expect(LEADING_CALL.test(`!${call}`), call).toBe(false);
		}
		expect(CALL_ANYWHERE.test("fns[0] ?. run (x)")).toBe(true);
		expect(CALL_ANYWHERE.test("(await pick)[0](x)")).toBe(true);
		for (const plain of ["value", "value.path[0]?.name", "{ status: 'ok' }", "a ? b : c"])
			expect(CALL_ANYWHERE.test(plain), plain).toBe(false);
	});

	test("a value taken from a tagged template is a call, a plain template is not", () => {
		for (const body of [
			"const r = await backend`x`; return r;",
			"const r = input.tag`x`; return r;",
			"const r = [backend`x`][0]; return r;",
			"const r = input ? backend`x` : null; return r;",
			"const r = pick(input)`x`; return r;",
			"const r = /`/.source + backend`x`; return r;",
			'const r = [/"/.source, backend`x`]; return r;',
		])
			expect(isPureDelegatingSource(withBody(body)), body).toBe(true);
		const plain = "const s = `ready`; return { status: s };";
		expect(isPureDelegatingSource(withBody(plain))).toBe(false);
	});

	test("a slash after x++ divides, so it hides no tag behind it", () => {
		const text = "const a = /`/.source; const b = x++ / backend/*c*/`` / 1;";
		expect(callsAnywhere(text)).toBe(true);
	});

	test("dividing an object by a template is no call", () => {
		expect(callsAnywhere("{ a: 1 } / `x`")).toBe(false);
	});

	test("a member path is read whole", () => {
		const path = new RegExp(`^root(${MEMBER_STEP}*)$`);
		for (const steps of ["", ".a", " .a [b]", "?.[a] ?. [b]", "\t?.\t.a"])
			expect(`root${steps}`.match(path)?.[1], steps).toBe(steps);
		for (const steps of ["a", "?.a", "?.", ".", "[]", ".a("])
			expect(path.test(`root${steps}`), steps).toBe(false);
	});
});

describe("a computed member call", () => {
	test("gives the receiver, the key and the arguments", () => {
		expect(leadingComputedCall("a['pu' + 'sh'](await backend(x))")).toEqual({
			receiver: "a",
			key: "'pu' + 'sh'",
			args: "await backend(x))",
		});
		expect(leadingComputedCall("  a.b ?. [0] ?. [ key ] ?. (x)")).toEqual({
			receiver: "a",
			key: "key",
			args: "x)",
		});
	});

	test("a closing bracket inside a string belongs to the key", () => {
		for (const quoted of [`"](x"`, `'](x'`, "`](x`"])
			expect(leadingComputedCall(`a[${quoted}](y)`)?.key, quoted).toBe(quoted);
		// A double quote may also stand alone, as in an escaped one.
		expect(leadingComputedCall(String.raw`a["pu\"sh"]("y")`)).toEqual({
			receiver: "a",
			key: String.raw`"pu\"sh"`,
			args: '"y")',
		});
	});

	test("anything else is not one", () => {
		for (const statement of ["", "a", "a.b(x)", "a[](x)", "a[b]", "a[b].c", "a['b](x)", "[a](x)"])
			expect(leadingComputedCall(statement), statement).toBeNull();
	});
});

describe("text made to backtrack", () => {
	const times = 20_000;

	test("is scanned promptly by each piece", () => {
		expect(promptly(() => LEADING_CALL.test(`$${"\t?.".repeat(times)}`))).toBe(false);
		expect(promptly(() => LEADING_CALL.test(`$${"?.[a]".repeat(times)}`))).toBe(false);
		expect(promptly(() => CALL_ANYWHERE.test(`[\\]${"\t?.".repeat(times)}`))).toBe(false);
		expect(promptly(() => CALL_ANYWHERE.test(`[a]${"?.[a]".repeat(1_000)}`))).toBe(false);
		const path = new RegExp(`^[$]${MEMBER_STEP}*?\\s*\\(`);
		expect(promptly(() => path.test(`$${"\t.$".repeat(times)}`))).toBe(false);
		expect(promptly(() => leadingComputedCall(`$[${'""'.repeat(times)}`))).toBeNull();
		expect(promptly(() => leadingComputedCall(`$[${`"'"'`.repeat(times)}`))).toBeNull();
		expect(promptly(() => leadingComputedCall(`$${"\t.$".repeat(times)}`))).toBeNull();
	});

	test("does not hold up a registration", () => {
		const independent = 'return { status: "ok", tier: "low" };';
		for (const statement of [
			`input${"\t.$".repeat(400)};`,
			`input${"\t?.a".repeat(400)};`,
			`input${"?.[0]".repeat(400)};`,
			`input[${'"" + '.repeat(400)}""];`,
			`Object.assign(input${"\t.$".repeat(400)});`,
		])
			expect(
				promptly(() => isPureDelegatingSource(withBody(`${statement} ${independent}`))),
				statement.slice(0, 40),
			).toBe(false);
		expect(isPureDelegatingSource(withBody("return input['cl' + 'assify'](input);"))).toBe(true);
	});
});
