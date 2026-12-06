// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { ROUTE_DEFAULT_MODELS } from "../route-defaults.ts";

/** The Muse route default (`ROUTE_DEFAULT_MODELS.muse`); `DEFAULT_MUSE_CONFIG.model` references it. */
export const MUSE_MODEL_DEFAULT = ROUTE_DEFAULT_MODELS.muse;

export const MUSE_EFFORTS = [
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra",
] as const;

export type MuseEffort = (typeof MUSE_EFFORTS)[number];

export interface MuseConfig {
	/** `muse` binary used for headless completions. */
	bin: string;
	/**
	 * Model id for the uplift and thinking calls; defaults to `ROUTE_DEFAULT_MODELS.muse`
	 * (`muse-spark-1.3-contributor`). Any non-empty string is accepted (Ember-ready, no
	 * allowlist); empty inherits the CLI session default (the completer omits `--model`).
	 */
	model: string;
	/** Meta reasoning effort for child calls. */
	reasoningEffort: MuseEffort;
	/** Per-call timeout for one headless completion. Default 300000 ms, matching the Claude route; 0 = no timer (explicit opt-out). */
	callTimeoutMs: number;
}

export const DEFAULT_MUSE_CONFIG: MuseConfig = {
	bin: "muse",
	model: MUSE_MODEL_DEFAULT,
	reasoningEffort: "high",
	callTimeoutMs: 300_000,
};
