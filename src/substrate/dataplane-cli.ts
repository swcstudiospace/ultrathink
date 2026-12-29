// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * `ultrathink dataplane <verb>`: the facts an owner, executor, judge or operator states deliberately (no hook can
 * infer an acknowledgement, a verdict or an approval), plus the checks before starting or closing a node.
 */
import { readFileSync } from "node:fs";
import { claudeConfigPaths, loadConfig } from "../config.ts";
import { detectHost } from "../host/detect.ts";
import { resolveStateDir } from "../host/paths.ts";
import type { Run } from "../ship/types.ts";
import { closeNode, hostId, startNode, writePlanState } from "./dataplane-lifecycle.ts";
import { createDataplane, type Fact, factDigest, splitDigest } from "./dataplane.ts";

const USAGE = `usage: ultrathink dataplane <verb> --graph <id> [flags]
  delegate --to <surface>                     amend-ack --amendment <key>
  wave-ack --gate <key> --instruction <text>  node-failed --node <id>
  side-effect --node <id> --effect <id> [--irreversible]
  compensation-step --compensation <key> --effect <id> [--failed]
  stage-usage --request <key> --tokens <n>    overlap-accept --overlap <key> (--first <graph> | --owner <path>=<graph>...)
  contest-candidate --contest <key> --engine <name> --plan <file>
  drift-verdict --drift <key> --head <sha> --interfaces changed|unchanged
  tracker-closed --saga <key> --external-id <id>
  erasure-approve --erasure <key>             erasure-confirmed|erasure-unreachable --erasure <key> --surface <name>
  constraint-verdict --node <id> --constraint <key> --held yes|no
  start --node <id>    close --node <id>      fence --fence <n>    host`;

class UsageError extends Error {}

/** Every flag a verb takes; true for those that stand alone. */
const FLAGS: Record<string, boolean> = {
	irreversible: true,
	failed: true,
	...Object.fromEntries(
		"graph to amendment gate instruction node effect compensation request tokens overlap first owner contest engine plan drift head interfaces saga external-id erasure surface constraint held fence"
			.split(" ")
			.map((flag) => [flag, false]),
	),
};

type Flags = ReadonlyMap<string, readonly string[]>;

function parse(args: readonly string[]): Flags {
	const flags = new Map<string, string[]>();
	for (let index = 0; index < args.length; index++) {
		const name = args[index] as string;
		if (!name.startsWith("--")) throw new UsageError();
		const flag = name.slice(2);
		const next = args[index + 1];
		const value = next === undefined || next.startsWith("--") ? "" : next;
		if (value !== "") index++;
		// A misspelt or repeated flag would otherwise state a fact nobody meant (`--irreversable` as reversible).
		if (!Object.hasOwn(FLAGS, flag) || (FLAGS[flag] && value !== "")) throw new UsageError();
		const held = flags.get(flag);
		if (held && flag !== "owner") throw new UsageError();
		if (held) held.push(value);
		else flags.set(flag, [value]);
	}
	return flags;
}

function need(flags: Flags, name: string): string {
	const value = flags.get(name)?.[0];
	if (!value) throw new UsageError();
	return value;
}

function count(flags: Flags, name: string): number {
	const value = Number(need(flags, name));
	if (!Number.isSafeInteger(value) || value < 0) throw new UsageError();
	return value;
}

function oneOf<T extends string>(flags: Flags, name: string, values: readonly T[]): T {
	const value = need(flags, name);
	const found = values.find((candidate) => candidate === value);
	if (found === undefined) throw new UsageError();
	return found;
}

/** The fact a reporting verb states, or undefined for a verb that states none. */
function factOf(
	verb: string,
	flags: Flags,
	readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): Fact | undefined {
	const graphId = need(flags, "graph");
	switch (verb) {
		case "delegate":
			return { action: "ultrathink.plan.delegate", graphId, payload: { to: need(flags, "to") } };
		case "amend-ack":
			return {
				action: "ultrathink.plan.amend.ack",
				graphId,
				payload: { amendment: need(flags, "amendment") },
			};
		case "wave-ack":
			return {
				action: "ultrathink.wave.ack",
				graphId,
				payload: {
					gate: need(flags, "gate"),
					instructionDigest: factDigest(need(flags, "instruction")),
				},
			};
		case "node-failed":
			return {
				action: "ultrathink.node.failed",
				graphId,
				nodeId: need(flags, "node"),
				payload: {},
			};
		case "side-effect":
			return {
				action: "ultrathink.node.side_effect",
				graphId,
				nodeId: need(flags, "node"),
				payload: { effectId: need(flags, "effect"), reversible: !flags.has("irreversible") },
			};
		case "compensation-step":
			return {
				action: "ultrathink.compensation.step",
				graphId,
				payload: {
					compensation: need(flags, "compensation"),
					effectId: need(flags, "effect"),
					ok: !flags.has("failed"),
				},
			};
		case "stage-usage":
			return {
				action: "ultrathink.stage.usage",
				graphId,
				payload: { request: need(flags, "request"), tokens: count(flags, "tokens") },
			};
		case "overlap-accept": {
			const overlap = need(flags, "overlap");
			const owners = flags.get("owner");
			if (owners === undefined)
				return {
					action: "ultrathink.overlap.accept",
					graphId,
					payload: { overlap, first: need(flags, "first") },
				};
			const pairs = owners.map((entry) => {
				const at = entry.lastIndexOf("=");
				if (at < 1) throw new UsageError();
				return [entry.slice(0, at), entry.slice(at + 1)] as const;
			});
			return {
				action: "ultrathink.overlap.accept",
				graphId,
				payload: { overlap, split: splitDigest(Object.fromEntries(pairs)) },
			};
		}
		case "contest-candidate":
			return {
				action: "ultrathink.contest.candidate",
				graphId,
				payload: {
					contest: need(flags, "contest"),
					engine: need(flags, "engine"),
					planDigest: factDigest(readFile(need(flags, "plan"))),
				},
			};
		case "drift-verdict":
			return {
				action: "ultrathink.drift.verdict",
				graphId,
				payload: {
					drift: need(flags, "drift"),
					headCommit: need(flags, "head"),
					interfacesChanged: oneOf(flags, "interfaces", ["changed", "unchanged"]) === "changed",
				},
			};
		case "tracker-closed":
			return {
				action: "ultrathink.tracker.closed",
				graphId,
				payload: { saga: need(flags, "saga"), externalId: need(flags, "external-id") },
			};
		case "erasure-confirmed":
		case "erasure-unreachable":
			return {
				action:
					verb === "erasure-confirmed"
						? "ultrathink.erasure.surface_confirmed"
						: "ultrathink.erasure.surface_unreachable",
				graphId,
				payload: {
					erasure: need(flags, "erasure"),
					surface: oneOf(flags, "surface", ["memory", "tracker", "local", "ledger"]),
				},
			};
		case "constraint-verdict":
			return {
				action: "ultrathink.constraint.verdict",
				graphId,
				nodeId: need(flags, "node"),
				payload: {
					constraint: need(flags, "constraint"),
					held: oneOf(flags, "held", ["yes", "no"]) === "yes",
				},
			};
		default:
			return undefined;
	}
}

export interface DataplaneCommandInput {
	env?: Record<string, string | undefined>;
	cwd?: string;
	fetch?: typeof fetch;
	stateDir?: string;
	url?: string;
	run?: Run;
}

/** Exit 0 sent or clear, 1 not sent or held, 2 usage. Never throws. */
export async function runDataplaneCommand(
	args: readonly string[],
	input: DataplaneCommandInput = {},
): Promise<{ code: number; text: string }> {
	const env = input.env ?? process.env;
	const cwd = input.cwd ?? process.cwd();
	const [verb = "", ...rest] = args;
	try {
		const host = detectHost(env);
		const stateDir = input.stateDir ?? resolveStateDir(env);
		if (verb === "host") {
			const id = hostId(stateDir);
			return id === undefined
				? { code: 1, text: "ultrathink: dataplane: the host id cannot be read or written" }
				: { code: 0, text: id };
		}
		const flags = parse(rest);
		const dataplane = createDataplane({
			env,
			url: input.url ?? loadConfig(claudeConfigPaths(cwd)).substrate.url,
			host,
			...(input.fetch ? { fetch: input.fetch } : {}),
		});
		const off = {
			code: 1,
			text: "the data plane is off: set ULTRATHINK_DATAPLANE=1 and a Substrate URL; nothing was sent",
		};
		if (verb === "fence") {
			writePlanState(stateDir, need(flags, "graph"), { fence: count(flags, "fence") });
			return { code: 0, text: "fence recorded" };
		}
		if (verb === "start" || verb === "close") {
			const graphId = need(flags, "graph");
			const nodeId = need(flags, "node");
			if (!dataplane) return off;
			if (verb === "close") {
				const held = await closeNode({ dataplane }, graphId, nodeId);
				return held === undefined
					? { code: 0, text: `${nodeId}: clear to close` }
					: { code: 1, text: `HOLD ${nodeId}: ${held}` };
			}
			const lines = await startNode(
				{ dataplane, stateDir, cwd, ...(input.run ? { run: input.run } : {}) },
				graphId,
				nodeId,
			);
			return {
				code: lines.some((line) => line.startsWith("HOLD")) ? 1 : 0,
				text: lines.join("\n") || `${nodeId}: clear to start`,
			};
		}
		if (verb === "erasure-approve") {
			// The second approval is the operator's own `start` call: the server reads who made it from the bearer.
			need(flags, "graph");
			const key = need(flags, "erasure");
			if (!dataplane) return off;
			const started = await dataplane.act("CF-ULTRATHINK-16", key, "start");
			return started.ok
				? { code: 0, text: `erasure ${key}: ${started.result.state}` }
				: { code: 1, text: `erasure ${key} was not started: ${started.reason}` };
		}
		const fact = factOf(verb, flags);
		if (!fact) return { code: 2, text: USAGE };
		if (!dataplane) return off;
		return (await dataplane.report(fact))
			? { code: 0, text: `reported ${fact.action}` }
			: { code: 1, text: `not reported: Substrate did not accept ${fact.action}` };
	} catch (error) {
		if (error instanceof UsageError) return { code: 2, text: USAGE };
		return {
			code: 1,
			text: `ultrathink: dataplane: ${error instanceof Error ? error.name : "error"}`,
		};
	}
}
