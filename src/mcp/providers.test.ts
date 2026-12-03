// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { isMcpProviderId, isProviderId, notMcpServer, PROVIDERS } from "./providers.ts";

describe("provider registry", () => {
	test("the openrouter key variable is the dedicated one, never the generic name SDKs auto-read", () => {
		const provider = PROVIDERS.openrouter;
		expect(provider.kind).toBe("key");
		if (provider.kind !== "key") return;
		expect(provider.envVar).toBe("ULTRATHINK_OPENROUTER_KEY");
		expect(provider.envVar).not.toBe("OPENROUTER_API_KEY");
	});
	test("coderabbit resolves as an API-key provider, never an MCP server", () => {
		const provider = PROVIDERS.coderabbit;
		expect(provider.kind).toBe("key");
		if (provider.kind !== "key") return;
		expect(provider.label).toBe("CodeRabbit");
		expect(provider.envVar).toBe("CODERABBIT_API_KEY");
		expect(provider.apiKey).toBe(true);
		expect(provider.oauth).toBe(false);
		expect(isProviderId("coderabbit")).toBe(true);
		expect(isMcpProviderId("coderabbit")).toBe(false);
		expect(notMcpServer("coderabbit")).toBe("coderabbit is an API-key provider, not an MCP server");
	});
});
