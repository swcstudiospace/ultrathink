// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import pkg from "../../../package.json";
import { upstreamFiles, VENDOR_DIR, vendoredFiles } from "../../../scripts/vendor-xstate.ts";
import { createActor, createMachine } from "./xstate/xstate.esm.js";

const REPO = join(import.meta.dir, "../../..");
const PACKAGE = join(REPO, "node_modules/xstate");

describe("vendored XState", () => {
	test("runs a machine", () => {
		const machine = createMachine({ initial: "a", states: { a: { on: { GO: "b" } }, b: {} } });
		const actor = createActor(machine).start();
		actor.send({ type: "GO" });
		expect(actor.getSnapshot().value).toBe("b");
	});

	// The minimum-Bun CI leg installs no packages, so there is nothing to compare with there.
	test.skipIf(!existsSync(PACKAGE))("is byte-identical to the pinned package", () => {
		const installed = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8"));
		expect(installed.version).toBe(pkg.devDependencies.xstate);
		const upstream = upstreamFiles();
		// On a difference: bun scripts/vendor-xstate.ts
		expect(vendoredFiles()).toEqual([...upstream.keys()].sort());
		for (const [name, source] of upstream) {
			expect(readFileSync(join(VENDOR_DIR, name)).equals(readFileSync(source)), name).toBe(true);
		}
	});

	test("is the only XState the runtime loads", () => {
		const bare = /(?:\bfrom|\bimport|\breq(?:uire)?)\s*\(?\s*["']xstate(?:\/[\w-]+)?["']/;
		const offenders = ["src", "services", "hooks", "scripts"].flatMap((dir) =>
			[...new Glob("**/*.ts").scanSync(join(REPO, dir))]
				.map((path) => join(dir, path))
				.filter((path) => !path.endsWith(".d.ts") && !path.includes("node_modules"))
				.filter((path) => bare.test(readFileSync(join(REPO, path), "utf8"))),
		);
		expect(offenders).toEqual([]);
	});
});
