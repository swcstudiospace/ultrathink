// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * A switch in front of `bun:ffi`, which runs native code no other check sees.
 *
 * An ES module namespace cannot be patched, and Bun copies a builtin's exports
 * into one the first time anything imports it. So the switch goes in as this
 * file loads, before that copy: every later import and require gets functions
 * that ask the switch first. `armed` reports whether that order held.
 */
import { createRequire } from "node:module";

type Native = (...args: unknown[]) => unknown;
type Refusal = () => never;

const NATIVE_CALLS = ["dlopen", "linkSymbols", "CFunction", "cc"] as const;
const SWITCH = Symbol.for("ultrathink.trex.ffi-gate");

interface FfiGate {
	refusal: Refusal | undefined;
}

type FfiExports = Record<string, unknown> & { [SWITCH]?: FfiGate };

function install(): FfiGate | undefined {
	let ffi: FfiExports;
	try {
		ffi = createRequire(import.meta.url)("bun:ffi") as FfiExports;
	} catch {
		return undefined;
	}
	if (ffi[SWITCH] !== undefined) return ffi[SWITCH];
	const gate: FfiGate = { refusal: undefined };
	for (const name of NATIVE_CALLS) {
		const native = ffi[name];
		if (typeof native !== "function") continue;
		ffi[name] = function (this: unknown, ...args: unknown[]): unknown {
			if (gate.refusal !== undefined) return gate.refusal();
			return new.target === undefined
				? Reflect.apply(native as Native, this, args)
				: Reflect.construct(native, args);
		};
	}
	Object.defineProperty(ffi, SWITCH, { value: gate });
	return gate;
}

const gate = install();

/**
 * Refuses every `bun:ffi` native call until the returned function is called.
 * `armed` is false when something imported the module before this file did,
 * because that import holds functions the switch cannot reach.
 */
export async function refuseFfi(
	refusal: Refusal,
): Promise<{ armed: boolean; restore: () => void }> {
	if (gate === undefined) return { armed: true, restore: () => undefined };
	gate.refusal = refusal;
	const imported = (await import("bun:ffi")) as unknown as FfiExports & { default: FfiExports };
	return {
		armed: NATIVE_CALLS.every((name) => imported[name] === imported.default[name]),
		restore: () => {
			gate.refusal = undefined;
		},
	};
}
