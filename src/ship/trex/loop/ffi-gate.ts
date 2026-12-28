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

/** Arms a refusal and returns the only way to take it back. Nothing else can clear it. */
interface FfiGate {
	readonly arm: (refusal: Refusal) => () => void;
}

type FfiExports = Record<string, unknown> & { [SWITCH]?: FfiGate };

/** The gate, null in a runtime without bun:ffi, or undefined when this runtime will not take one. */
function install(): FfiGate | null | undefined {
	let ffi: FfiExports;
	try {
		ffi = createRequire(import.meta.url)("bun:ffi") as FfiExports;
	} catch {
		return null;
	}
	if (ffi[SWITCH] !== undefined) return ffi[SWITCH];
	// The gate sits on the shared exports, where the code it refuses can read it, so it
	// only hands out arming: the list of refusals stays in this closure.
	const armed: { refusal: Refusal }[] = [];
	const gate: FfiGate = Object.freeze({
		arm(refusal: Refusal) {
			const entry = { refusal };
			armed.push(entry);
			return () => {
				const at = armed.indexOf(entry);
				if (at >= 0) armed.splice(at, 1);
			};
		},
	});
	try {
		wrap(ffi, gate, () => armed.at(-1)?.refusal);
	} catch {
		return undefined;
	}
	return gate;
}

function wrap(ffi: FfiExports, gate: FfiGate, current: () => Refusal | undefined): void {
	for (const name of NATIVE_CALLS) {
		const native = ffi[name];
		if (typeof native !== "function") continue;
		ffi[name] = function (this: unknown, ...args: unknown[]): unknown {
			const refusal = current();
			if (refusal !== undefined) return refusal();
			return new.target === undefined
				? Reflect.apply(native as Native, this, args)
				: Reflect.construct(native, args);
		};
	}
	Object.defineProperty(ffi, SWITCH, { value: gate });
}

const gate = install();

/**
 * Refuses every `bun:ffi` native call until the returned function is called.
 * `armed` is false when the switch could not go in, or when something imported
 * the module before this file did and so holds functions it cannot reach.
 */
export async function refuseFfi(
	refusal: Refusal,
): Promise<{ armed: boolean; restore: () => void }> {
	if (!gate) return { armed: gate === null, restore: () => undefined };
	const restore = gate.arm(refusal);
	const imported = (await import("bun:ffi")) as unknown as FfiExports & { default: FfiExports };
	return {
		armed: NATIVE_CALLS.every((name) => imported[name] === imported.default[name]),
		restore,
	};
}
