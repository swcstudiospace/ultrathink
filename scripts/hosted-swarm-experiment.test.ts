// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	buildTaskEnvelope,
	type HostedExperimentArtifact,
	parseArgs,
	parseHostedFindings,
	readBaselineShadow,
	renderArtifact,
	runExperiment,
	type ServerClient,
	scoreHosted,
	softSteeringBlock,
} from "./hosted-swarm-experiment.ts";
import { hasSecretShape } from "../src/redact.ts";

function stubClient(overrides: Partial<ServerClient> = {}): ServerClient & { calls: string[] } {
	const calls: string[] = [];
	const base: ServerClient = {
		async health() {
			return { ok: true };
		},
		async openThread() {
			return { ok: true };
		},
		async submit() {
			return { ok: true };
		},
		async pollResult() {
			return { state: "payload", text: "```json\n[]\n```" };
		},
		// biome-ignore lint/suspicious/noEmptyBlockStatements: stub
		close() {},
		...overrides,
	};
	return {
		calls,
		async health() {
			calls.push("health");
			return base.health();
		},
		async openThread(id, kind) {
			calls.push("open");
			return base.openThread(id, kind);
		},
		async submit(id, msg, session, payload) {
			calls.push("submit");
			return base.submit(id, msg, session, payload);
		},
		async pollResult(id, msg, deadline) {
			calls.push("poll");
			return base.pollResult(id, msg, deadline);
		},
		// biome-ignore lint/suspicious/noEmptyBlockStatements: stub
		close() {},
	};
}

const BASE_INPUT = {
	repo: "swcstudiospace/ultrathink",
	pr: 502,
	headSha: "290ceaff0723dd32836c9f8797a2c956b6ffad6c",
	diff: "+const x = 1;\n",
	changedFiles: ["src/a.ts"],
	port: 18999,
	baseline: { headSha: "290ceaff0723dd32836c9f8797a2c956b6ffad6c", raws: [] },
	baselinePath: ".muse-review-artifacts/shadow-1.json",
};

function fakeClock(): { now: () => number; advance: (ms: number) => void } {
	let t = 1_000;
	return { now: () => t, advance: (ms: number) => (t += ms) };
}

const neverSleep = (_ms: number): Promise<void> => Promise.resolve();

async function makeRanArtifact(): Promise<HostedExperimentArtifact> {
	return runExperiment(stubClient(), BASE_INPUT, { now: fakeClock().now, sleep: neverSleep });
}

describe("softSteeringBlock", () => {
	test("carries the omp-soft-steering@1.0.0 identity and honesty line", () => {
		const block = softSteeringBlock();
		expect(block).toContain('variant="omp-soft-steering@1.0.0"');
		expect(block).toContain("a01-orchestrator");
		expect(block).toContain("no spawn happens in the prompt itself");
	});
});

describe("buildTaskEnvelope", () => {
	test("embeds the variant block, head and truncated diff", () => {
		const env = buildTaskEnvelope({
			repo: "o/r",
			pr: 7,
			headSha: "abc",
			diff: "x".repeat(200_000),
			changedFiles: ["a.ts", "b.ts"],
		});
		expect(env).toContain(softSteeringBlock());
		expect(env).toContain("head abc");
		expect(env).toContain("[truncated]");
		expect(env.length).toBeLessThan(200_000);
	});
});

describe("parseHostedFindings", () => {
	test("parses the fenced json array", () => {
		const payload =
			'noise\n```json\n[{"body":"bad thing","path":"a.ts","severity":"major","kind":"security"}]\n```';
		const r = parseHostedFindings(payload);
		expect(r.parseComplete).toBe(true);
		expect(r.raws).toHaveLength(1);
		expect(r.raws[0]?.kind).toBe("security");
		expect(r.raws[0]?.provenance).toBe("hosted-gsd-server");
	});

	test("an echo payload with no json fence is parse-incomplete, not a crash", () => {
		const r = parseHostedFindings("just an echo of the envelope");
		expect(r).toEqual({ raws: [], parseComplete: false });
	});

	test("a malformed entry fails the parse completely", () => {
		const r = parseHostedFindings('```json\n[{"nope":1}]\n```');
		expect(r.parseComplete).toBe(false);
	});
});

describe("readBaselineShadow", () => {
	test("reads headSha and findings out of a shadow artifact", () => {
		const text = JSON.stringify({
			verdict: {
				headSha: "deadbeef",
				findings: [{ body: "b1", path: "p.ts", kind: "correctness", severity: "blocker" }],
			},
		});
		const b = readBaselineShadow(text);
		expect(b.headSha).toBe("deadbeef");
		expect(b.raws[0]?.body).toBe("b1");
	});

	test("garbage yields an empty incumbent", () => {
		expect(readBaselineShadow("{").raws).toEqual([]);
	});
});

describe("scoreHosted", () => {
	test("agreement keys come from shadow.ts finding identity machinery", () => {
		const raw = (body: string) => ({
			body,
			severity: "major" as const,
			kind: "correctness" as const,
			provenance: "x",
		});
		const s = scoreHosted([raw("same"), raw("only-hosted")], [raw("same"), raw("only-base")]);
		expect(s.diff.agreed).toHaveLength(1);
		expect(s.diff.panelOnly).toHaveLength(1);
		expect(s.diff.incumbentOnly).toHaveLength(1);
		expect(s.perLens[0]?.lens).toBe("hosted-omp");
		expect(s.perLens[0]?.precision).toBeCloseTo(0.5);
		expect(s.perLens[0]?.recall).toBeCloseTo(0.5);
	});
});

describe("runExperiment", () => {
	test("happy path: ran, transitions in order, reserve/settle recorded", async () => {
		const clock = fakeClock();
		const artifact = await runExperiment(stubClient(), BASE_INPUT, {
			now: clock.now,
			sleep: neverSleep,
		});
		expect(artifact.status).toBe("ran");
		expect(artifact.transitions.map((t) => t.step)).toEqual([
			"boot-requested",
			"health-ok",
			"thread-opened",
			"message-submitted",
			"result-payload",
		]);
		expect(artifact.spend.reserved).toBeGreaterThan(0);
		expect(artifact.spend.settled).toBeGreaterThanOrEqual(artifact.spend.reserved);
		expect(artifact.spend.metered).toBe(false);
		expect(artifact.baseline.sameHeadAsFixture).toBe(true);
	});

	test("dead server: blocked-on-server-unavailable, no thread call attempted", async () => {
		const clock = fakeClock();
		const client = stubClient({
			async health() {
				return { ok: false, detail: "ECONNREFUSED" };
			},
		});
		const artifact = await runExperiment(client, BASE_INPUT, { now: clock.now, sleep: neverSleep });
		expect(artifact.status).toBe("blocked-on-server-unavailable");
		expect(artifact.detail).toContain("ECONNREFUSED");
		expect(client.calls).toEqual(["health"]);
	});

	test("token pre-flight: estimate over cap fails before any call", async () => {
		const clock = fakeClock();
		const client = stubClient();
		const artifact = await runExperiment(client, BASE_INPUT, {
			now: clock.now,
			sleep: neverSleep,
			tokenCap: 10,
		});
		expect(artifact.status).toBe("failed-budget-tokens");
		expect(artifact.caps.exceeded).toBe("tokens");
		expect(client.calls).toEqual([]);
	});

	test("wall cap: expired poll is failed-budget-wall", async () => {
		const clock = fakeClock();
		const client = stubClient({
			async pollResult() {
				clock.advance(50 * 60_000);
				return { state: "wall-expired", text: "" };
			},
		});
		const artifact = await runExperiment(client, BASE_INPUT, { now: clock.now, sleep: neverSleep });
		expect(artifact.status).toBe("failed-budget-wall");
		expect(artifact.caps.exceeded).toBe("wall");
	});

	test("submit rejection is failed-call with the server detail", async () => {
		const clock = fakeClock();
		const client = stubClient({
			async submit() {
				return { ok: false, detail: "status 429" };
			},
		});
		const artifact = await runExperiment(client, BASE_INPUT, { now: clock.now, sleep: neverSleep });
		expect(artifact.status).toBe("failed-call");
		expect(artifact.detail).toContain("429");
	});

	test("echo payloads (no findings) score as parse-incomplete against a non-empty baseline", async () => {
		const clock = fakeClock();
		const raw = {
			body: "real finding",
			severity: "major" as const,
			kind: "correctness" as const,
			provenance: "b",
		};
		const artifact = await runExperiment(
			stubClient({
				async pollResult() {
					return { state: "payload", text: "echo of envelope, no json fence" };
				},
			}),
			{ ...BASE_INPUT, baseline: { headSha: BASE_INPUT.headSha, raws: [raw] } },
			{ now: clock.now, sleep: neverSleep },
		);
		expect(artifact.status).toBe("ran");
		expect(artifact.verdict.parseComplete).toBe(false);
		expect(artifact.score.diff.incumbentOnly).toHaveLength(1);
		expect(artifact.score.perLens[0]?.recall).toBe(0);
	});
});

describe("renderArtifact", () => {
	test("masks the throwaway token and secret shapes", async () => {
		const token = `ghp_${"A".repeat(36)}`;
		const artifact: HostedExperimentArtifact = {
			...(await makeRanArtifact()),
			verdict: {
				findings: [
					{
						body: `leaked key ${token} here`,
						severity: "major",
						kind: "security",
						provenance: "hosted",
					},
				],
				parseComplete: true,
				payloadBytes: 1,
			},
		};
		const text = renderArtifact(artifact, [token]);
		expect(text).not.toContain(token);
		expect(hasSecretShape(text)).toBe(false);
	});

	test("softSteeringBlock survives redaction unchanged", () => {
		expect(hasSecretShape(softSteeringBlock())).toBe(false);
	});

	test("a rendered artifact stays valid JSON through the redactor", async () => {
		const artifact = JSON.parse(renderArtifact(await makeRanArtifact(), []));
		expect(artifact.spend.reserved).toBeGreaterThan(0);
		expect(artifact.server.auth).toBe("***");
	});
});

describe("parseArgs", () => {
	test("defaults to the pinned fixture per §6.2", () => {
		const a = parseArgs([]);
		expect(a.fixtureHead).toBe("290ceaff0723dd32836c9f8797a2c956b6ffad6c");
		expect(a.tokenCap).toBe(200_000);
		expect(a.wallCapMs).toBe(45 * 60_000);
	});

	test("overrides pair up; unknown flags throw", () => {
		expect(parseArgs(["--fixture-head", "abc", "--port", "1234"]).port).toBe(1234);
		expect(() => parseArgs(["--nope", "x"])).toThrow("unknown argument");
	});
});
