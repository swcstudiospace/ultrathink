// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Thin adapter for windsurf GSD-Core runtime.
 * Reuses claude/hermes patterns per n6/GSD_CORE_PLUGIN_CONNECTION + review (open-gsd/gsd-core 18 exact).
 * Supplies the Ultrathink entry so inventory marks windsurf connected (no more PLUGIN_AGENT_MISSING).
 */

import { createClaudeCodeAdapter } from "../claude-code/index.ts";

export { createClaudeCodeAdapter as createWindsurfAdapter };
export type { ClaudeCodeAdapterOptions as WindsurfAdapterOptions } from "../claude-code/index.ts";
