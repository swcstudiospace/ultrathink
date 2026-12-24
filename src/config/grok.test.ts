// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../config.ts";
import { mergeGrok } from "./grok.ts";

describe("mergeGrok trust", () => {
	const defaults = defaultConfig().grok;

	test("a project layer cannot change which provider receives prompts; a user layer can", () => {
		for (const enabled of [true, false]) {
			for (const fallbackToClaude of [true, false]) {
				const before = { ...defaults, enabled, fallbackToClaude };
				const wanted = { enabled: !enabled, fallbackToClaude: !fallbackToClaude };
				expect(mergeGrok(wanted, before, true)).toMatchObject({ enabled, fallbackToClaude });
				expect(mergeGrok(wanted, before, false)).toMatchObject(wanted);
			}
		}
	});
});
