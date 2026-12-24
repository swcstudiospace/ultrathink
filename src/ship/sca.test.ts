// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createLedger, reconcileRound } from "./findings.ts";
import {
	advisorySeverityToFinding,
	applyScaWaivers,
	bunInstalledVersions,
	matchAcceptedRisk,
	npmInstalledVersions,
	parseAcceptedRisk,
	parseBunAudit,
	parseNpmAudit,
	runScaStage,
	scaFindingsFromAudits,
	touchesDependencyFiles,
	type ScaAdvisory,
} from "./sca.ts";
import type { Run } from "./types.ts";

/** Verbatim `bun audit --json` capture (lodash 4.17.20, VPS probe 2026-12-08), trimmed to two advisories. */
const BUN_AUDIT_JSON = JSON.stringify({
	lodash: [
		{
			id: 1106913,
			url: "https://github.com/advisories/GHSA-35jh-r3h4-6jhm",
			title: "Command Injection in lodash",
			severity: "high",
			vulnerable_versions: "<4.17.21",
			cwe: ["CWE-77", "CWE-94"],
		},
		{
			id: 1108258,
			url: "https://github.com/advisories/GHSA-29mw-wpgm-hmr9",
			title: "Regular Expression Denial of Service (ReDoS) in lodash",
			severity: "moderate",
			vulnerable_versions: ">=4.0.0 <4.17.21",
			cwe: ["CWE-400", "CWE-1333"],
		},
	],
});

const NPM_AUDIT_JSON = JSON.stringify({
	vulnerabilities: {
		lodash: {
			name: "lodash",
			severity: "high",
			via: [
				{
					source: 1106913,
					name: "lodash",
					dependency: "lodash",
					title: "Command Injection in lodash",
					url: "https://github.com/advisories/GHSA-35jh-r3h4-6jhm",
					severity: "high",
					range: "<4.17.21",
				},
				"some-other-package",
			],
			range: "<4.17.21",
		},
	},
	metadata: { vulnerabilities: { total: 1, high: 1 } },
});

describe("parseBunAudit", () => {
	test("parses the real capture into normalised advisories", () => {
		const advisories = parseBunAudit(BUN_AUDIT_JSON);
		expect(advisories).toHaveLength(2);
		expect(advisories[0]).toMatchObject({
			package: "lodash",
			ghsaId: "GHSA-35jh-r3h4-6jhm",
			severity: "high",
			vulnerableVersions: "<4.17.21",
			cwe: ["CWE-77", "CWE-94"],
		});
		expect(advisories[1]?.severity).toBe("moderate");
	});

	test("empty output is a clean tree", () => {
		expect(parseBunAudit("")).toEqual([]);
		expect(parseBunAudit("{}")).toEqual([]);
	});

	test("a malformed shape throws rather than guessing", () => {
		expect(() => parseBunAudit("[1,2]")).toThrow();
		expect(() => parseBunAudit('{"lodash": {}}')).toThrow();
		expect(() => parseBunAudit('{"lodash": [{"url": "https://example.com/x"}]}')).toThrow();
	});
});

describe("parseNpmAudit", () => {
	test("extracts advisories from via objects and skips string via entries", () => {
		const advisories = parseNpmAudit(NPM_AUDIT_JSON);
		expect(advisories).toHaveLength(1);
		expect(advisories[0]).toMatchObject({
			package: "lodash",
			ghsaId: "GHSA-35jh-r3h4-6jhm",
			severity: "high",
			vulnerableVersions: "<4.17.21",
		});
	});

	test("empty output is a clean tree; a shapeless one throws", () => {
		expect(parseNpmAudit("")).toEqual([]);
		expect(() => parseNpmAudit('{"auditReportVersion": 2}')).toThrow();
	});
});

describe("advisorySeverityToFinding", () => {
	test("maps the advisory scale onto the rubric scale", () => {
		expect(advisorySeverityToFinding("critical")).toBe("blocker");
		expect(advisorySeverityToFinding("high")).toBe("major");
		expect(advisorySeverityToFinding("moderate")).toBe("minor");
		expect(advisorySeverityToFinding("low")).toBe("nit");
		expect(advisorySeverityToFinding("unknown-scale")).toBe("major");
	});
});

describe("accepted-risk registry", () => {
	const risks = parseAcceptedRisk(
		JSON.stringify({
			accepted: [
				{
					id: "GHSA-35jh-r3h4-6jhm",
					package: "lodash",
					version: "4.17.20",
					severity: "high",
					reason: "Not reachable in this tree.",
					owner: "someone",
					review_by: "2027-01-19",
				},
				{
					id: "GHSA-xxxx-yyyy-zzzz",
					package: "other",
					reason: "Expired acceptance.",
					review_by: "2025-01-01",
				},
				{ package: "no-id", reason: "Dropped: no id." },
			],
		}),
	);
	const advisory: ScaAdvisory = {
		package: "lodash",
		ghsaId: "GHSA-35jh-r3h4-6jhm",
		title: "Command Injection in lodash",
		severity: "high",
		url: "https://github.com/advisories/GHSA-35jh-r3h4-6jhm",
		vulnerableVersions: "<4.17.21",
		cwe: [],
	};

	test("parses the substrate shape and drops unusable entries", () => {
		expect(risks).toHaveLength(2);
		expect(risks[0]).toMatchObject({
			id: "GHSA-35jh-r3h4-6jhm",
			owner: "someone",
			reviewBy: "2027-01-19",
		});
	});

	test("a malformed registry yields no acceptances, never a throw", () => {
		expect(parseAcceptedRisk("not json")).toEqual([]);
		expect(parseAcceptedRisk("{}")).toEqual([]);
	});

	test("matches on id + package + version while the acceptance is current", () => {
		expect(matchAcceptedRisk(advisory, "4.17.20", risks, "2026-12-08")?.reason).toContain(
			"Not reachable",
		);
		expect(matchAcceptedRisk(advisory, "4.17.21", risks, "2026-12-08")).toBeUndefined();
		expect(matchAcceptedRisk(advisory, "4.17.20", risks, "2027-02-01")).toBeUndefined();
	});

	test("an expired acceptance covers nothing", () => {
		const expired: ScaAdvisory = { ...advisory, package: "other", ghsaId: "GHSA-xxxx-yyyy-zzzz" };
		expect(matchAcceptedRisk(expired, undefined, risks, "2026-12-08")).toBeUndefined();
	});
});

describe("scaFindingsFromAudits", () => {
	const head = parseBunAudit(BUN_AUDIT_JSON);

	test("raises only the advisories the base does not carry", () => {
		const core = scaFindingsFromAudits({
			base: [],
			head,
			lockfile: "bun.lock",
			installedVersions: new Map([["lodash", "4.17.20"]]),
			today: "2026-12-08",
		});
		expect(core.introduced).toBe(2);
		expect(core.raws.map((r) => r.severity)).toEqual(["major", "minor"]);
		expect(core.raws[0]?.provenance).toBe("sca:GHSA-35jh-r3h4-6jhm");
		expect(core.raws[0]?.path).toBe("bun.lock");
		expect(core.raws[0]?.body).toContain("lodash 4.17.20");
		const none = scaFindingsFromAudits({
			base: head,
			head,
			lockfile: "bun.lock",
			today: "2026-12-08",
		});
		expect(none.raws).toEqual([]);
	});

	test("an accepted introduction still raises, and its waiver resolves it on the ledger", () => {
		const core = scaFindingsFromAudits({
			base: [],
			head: head.slice(0, 1),
			lockfile: "bun.lock",
			installedVersions: new Map([["lodash", "4.17.20"]]),
			acceptedRisks: parseAcceptedRisk(
				JSON.stringify({
					accepted: [
						{
							id: "GHSA-35jh-r3h4-6jhm",
							package: "lodash",
							version: "4.17.20",
							reason: "Not reachable in this tree.",
							owner: "someone",
							review_by: "2027-01-19",
						},
					],
				}),
			),
			today: "2026-12-08",
		});
		expect(core.raws).toHaveLength(1);
		expect(core.waivers).toHaveLength(1);
		const ledger = createLedger("owner/repo", 7);
		reconcileRound(ledger, core.raws, { round: 1, headSha: "abc" });
		applyScaWaivers(ledger, core.waivers, 1);
		expect(ledger.findings[0]?.disposition).toMatchObject({ status: "waived", by: "someone" });
		expect(ledger.findings[0]?.disposition.reason).toContain("Not reachable in this tree.");
	});
});

describe("installed version extraction", () => {
	test("npm lockfile versions come from the packages map", () => {
		const versions = npmInstalledVersions(
			JSON.stringify({
				packages: {
					"": { name: "root" },
					"node_modules/lodash": { version: "4.17.20" },
					"node_modules/a/node_modules/lodash": { version: "3.10.1" },
				},
			}),
		);
		expect(versions.get("lodash")).toBe("4.17.20");
	});

	test("bun.lock versions come from the packages entries", () => {
		const versions = bunInstalledVersions(
			[
				"{",
				'  "packages": {',
				'    "lodash": ["lodash@4.17.20", "", {}, "sha512-x"],',
				'    "@scope/pkg": ["@scope/pkg@1.2.3", "", {}]',
				"  }",
				"}",
			].join("\n"),
		);
		expect(versions.get("lodash")).toBe("4.17.20");
		expect(versions.get("@scope/pkg")).toBe("1.2.3");
	});
});

describe("touchesDependencyFiles", () => {
	test("matches manifests and lockfiles at any depth, nothing else", () => {
		expect(touchesDependencyFiles(["src/index.ts", "packages/a/package.json"])).toBe(true);
		expect(touchesDependencyFiles(["bun.lock"])).toBe(true);
		expect(touchesDependencyFiles(["docs/package-lock.json.md"])).toBe(false);
		expect(touchesDependencyFiles(["src/index.ts"])).toBe(false);
	});
});

describe("runScaStage", () => {
	const files: Record<string, string> = {
		"HEAD:package.json": JSON.stringify({ name: "fixture", version: "1.0.0" }),
		"HEAD:bun.lock": '{ "packages": { "lodash": ["lodash@4.17.20", "", {}] } }',
	};
	const fakeRun: Run = (argv) => {
		const [cmd, ...rest] = argv as string[];
		if (cmd === "git" && rest[0] === "show") {
			const ref = (rest[1] as string).split(":")[0] === "headsha" ? "HEAD" : "BASE";
			const path = (rest[1] as string).split(":").slice(1).join(":");
			const content = files[`${ref}:${path}`];
			return content !== undefined
				? { exitCode: 0, stdout: content, stderr: "" }
				: { exitCode: 128, stdout: "", stderr: "fatal: path does not exist" };
		}
		if (cmd === "bun" && rest[0] === "audit")
			return { exitCode: 1, stdout: BUN_AUDIT_JSON, stderr: "" };
		return { exitCode: 127, stdout: "", stderr: `unexpected argv: ${argv.join(" ")}` };
	};

	test("no dependency changes: ran, nothing raised, no git calls needed", () => {
		const result = runScaStage({
			run: () => ({ exitCode: 127, stdout: "", stderr: "must not be called" }),
			cwd: "/tmp",
			base: "main",
			headSha: "headsha",
			changedFiles: ["src/index.ts"],
			timeoutMs: 1000,
			today: "2026-12-08",
		});
		expect(result.run).toMatchObject({ stage: "sca", status: "ran" });
		expect(result.raws).toEqual([]);
	});

	test("audits base and head and raises the introduced advisories", () => {
		const result = runScaStage({
			run: fakeRun,
			cwd: "/tmp",
			base: "main",
			headSha: "headsha",
			changedFiles: ["bun.lock"],
			timeoutMs: 1000,
			today: "2026-12-08",
		});
		// Base has no lockfile in the fake, so the base audit is empty and
		// both head advisories count as introduced.
		expect(result.run.status).toBe("ran");
		expect(result.raws).toHaveLength(2);
		expect(result.raws.map((r) => r.severity)).toEqual(["major", "minor"]);
	});

	test("a tool failure is a failed stage, not a thrown review", () => {
		const failing: Run = (argv) => {
			const [cmd, ...rest] = argv as string[];
			if (cmd === "git" && rest[0] === "show") {
				const path = (rest[1] as string).split(":").slice(1).join(":");
				const content = files[`HEAD:${path}`] ?? files[`BASE:${path}`];
				return content !== undefined
					? { exitCode: 0, stdout: content, stderr: "" }
					: { exitCode: 128, stdout: "", stderr: "fatal" };
			}
			return { exitCode: 2, stdout: "", stderr: "registry exploded" };
		};
		const result = runScaStage({
			run: failing,
			cwd: "/tmp",
			base: "main",
			headSha: "headsha",
			changedFiles: ["bun.lock"],
			timeoutMs: 1000,
			today: "2026-12-08",
		});
		expect(result.run.status).toBe("failed");
		expect(result.run.detail).toContain("registry exploded");
		expect(result.raws).toEqual([]);
	});

	test("an audit that exits 1 with a parseable empty report is a failed stage, not zero advisories", () => {
		const emptyReport: Run = (argv) =>
			argv[0] === "git"
				? fakeRun(argv)
				: { exitCode: 1, stdout: "{}", stderr: "error: registry unreachable" };
		const result = runScaStage({
			run: emptyReport,
			cwd: "/tmp",
			base: "main",
			headSha: "headsha",
			changedFiles: ["bun.lock"],
			timeoutMs: 1000,
			today: "2026-12-08",
		});
		expect(result.run.status).toBe("failed");
	});

	test("an audit that exits 1 without a report is a failed stage, not zero advisories", () => {
		const unreachable: Run = (argv) =>
			argv[0] === "git"
				? fakeRun(argv)
				: { exitCode: 1, stdout: "", stderr: "error: ConnectionRefused" };
		const result = runScaStage({
			run: unreachable,
			cwd: "/tmp",
			base: "main",
			headSha: "headsha",
			changedFiles: ["bun.lock"],
			timeoutMs: 1000,
			today: "2026-12-08",
		});
		expect(result.run.status).toBe("failed");
		expect(result.run.detail).toContain("ConnectionRefused");
	});
});
