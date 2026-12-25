// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * SCA stage of the security trio (Greptile-Parity Phase 4, SPE-46293):
 * deterministic dependency / CVE scanning of the PR's dependency changes.
 * When the diff touches a dependency manifest or lockfile, the stage runs
 * the ecosystem-native audit tool (`bun audit` for a bun.lock tree,
 * `npm audit` for a package-lock.json tree) against the base tree and the
 * head tree, and reports the advisories the head has that the base does
 * not - the vulnerabilities this PR introduces. An advisory that already
 * applied to the base is not the PR's finding, however serious it is.
 *
 * This generalises the estate's audit-gate precedent (the security-scan
 * workflow's scripts/security-gate.ts: strict bun-audit parsing, advisory
 * ids as citations, an accepted-risk allow list with reasons and expiry)
 * from a release gate into the review loop's findings model. Accepted
 * risks are read from the reviewed repo's own registry,
 * .github/audit-accepted-risk.json at the base (origin/<base>), never the PR head (the substrate
 * precedent's shape: id, package, version, severity, reason, owner,
 * review_by): a matching introduction is still recorded as a finding,
 * then waived with the registry's reason - never silently skipped.
 *
 * Severity mapping (advisory severity to rubric severity, recorded in
 * docs/security-review.md): critical -> blocker, high -> major,
 * moderate -> minor, low -> nit. Findings carry provenance
 * "sca:<GHSA id>", kind "security", and the lockfile as their location.
 * The stage is a pure function of the two audit outputs at its core
 * (scaFindingsFromAudits), so the calibration harness certifies the same
 * code the driver runs; the shell-out wrapper only collects the inputs.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	findingMatchKey,
	type FindingLedger,
	type FindingSeverity,
	type RawFinding,
	type StageRun,
} from "./findings.ts";
import { defaultRun } from "./run.ts";
import type { Run } from "./types.ts";

/** Stage name used in StageRun records and the verdict's stage line. */
export const SCA_STAGE = "sca";

/** One advisory from an audit tool, normalised across bun and npm output shapes. */
export interface ScaAdvisory {
	/** npm package name the advisory applies to. */
	package: string;
	/** GHSA id, e.g. "GHSA-35jh-r3h4-6jhm"; the finding's provenance citation. */
	ghsaId: string;
	title: string;
	/** Advisory severity as the database states it: critical | high | moderate | low. */
	severity: string;
	url: string;
	vulnerableVersions: string;
	cwe: string[];
}

const ADVISORY_SEVERITIES: ReadonlyMap<string, FindingSeverity> = new Map([
	["critical", "blocker"],
	["high", "major"],
	["moderate", "minor"],
	["low", "nit"],
]);

/** Advisory severity to rubric severity; an unknown advisory severity reads as major (the rubric's conservative default posture). */
export function advisorySeverityToFinding(severity: string): FindingSeverity {
	return ADVISORY_SEVERITIES.get(severity.toLowerCase()) ?? "major";
}

/** GHSA id out of an advisory URL ("https://github.com/advisories/GHSA-..."); undefined when the URL carries none. */
function ghsaFromUrl(url: string): string | undefined {
	const match = /GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/.exec(url);
	return match ? match[0] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses `bun audit --json`: `{ "<package>": [advisory, ...] }` where each
 * advisory carries id (numeric), url (the GHSA link), title, severity,
 * vulnerable_versions and cwe. Empty output (a clean tree prints nothing
 * on some versions) parses to no advisories. A malformed shape throws -
 * the stage records a failure rather than guessing at a security input.
 */
export function parseBunAudit(stdout: string): ScaAdvisory[] {
	const text = stdout.trim();
	if (!text) return [];
	const value: unknown = JSON.parse(text);
	if (!isRecord(value)) throw new Error("bun audit output is not a JSON object");
	const advisories: ScaAdvisory[] = [];
	for (const [pkg, entries] of Object.entries(value)) {
		if (!Array.isArray(entries))
			throw new Error(`bun audit output: "${pkg}" is not an array of advisories`);
		for (const entry of entries) {
			if (!isRecord(entry))
				throw new Error(`bun audit output: advisory for "${pkg}" is not an object`);
			const url = typeof entry.url === "string" ? entry.url : "";
			const ghsaId = ghsaFromUrl(url);
			if (!ghsaId) throw new Error(`bun audit output: advisory for "${pkg}" carries no GHSA id`);
			advisories.push({
				package: pkg,
				ghsaId,
				title: typeof entry.title === "string" ? entry.title : "untitled advisory",
				severity: typeof entry.severity === "string" ? entry.severity : "",
				url,
				vulnerableVersions:
					typeof entry.vulnerable_versions === "string" ? entry.vulnerable_versions : "",
				cwe: Array.isArray(entry.cwe)
					? entry.cwe.filter((c): c is string => typeof c === "string")
					: [],
			});
		}
	}
	return advisories;
}

/**
 * Parses `npm audit --json` (npm v7+ shape): advisories nest under
 * vulnerabilities.<package>.via[] as objects carrying source (numeric id),
 * url (the GHSA link), title, severity and range; string via entries are
 * dependency names, not advisories, and are skipped. Empty output parses
 * to no advisories; a malformed shape throws, as in parseBunAudit.
 */
export function parseNpmAudit(stdout: string): ScaAdvisory[] {
	const text = stdout.trim();
	if (!text) return [];
	const value: unknown = JSON.parse(text);
	if (!isRecord(value) || !isRecord(value.vulnerabilities))
		throw new Error("npm audit output carries no vulnerabilities object");
	const advisories: ScaAdvisory[] = [];
	const seen = new Set<string>();
	for (const [pkg, vuln] of Object.entries(value.vulnerabilities)) {
		if (!isRecord(vuln) || !Array.isArray(vuln.via)) continue;
		for (const via of vuln.via) {
			if (!isRecord(via)) continue;
			const url = typeof via.url === "string" ? via.url : "";
			const ghsaId = ghsaFromUrl(url);
			if (!ghsaId) continue;
			const key = `${pkg}|${ghsaId}`;
			if (seen.has(key)) continue;
			seen.add(key);
			advisories.push({
				package: pkg,
				ghsaId,
				title: typeof via.title === "string" ? via.title : "untitled advisory",
				severity: typeof via.severity === "string" ? via.severity : "",
				url,
				vulnerableVersions: typeof via.range === "string" ? via.range : "",
				cwe: [],
			});
		}
	}
	return advisories;
}

/** One entry of the reviewed repo's accepted-risk registry (.github/audit-accepted-risk.json). */
export interface AcceptedRisk {
	/** GHSA id the repo accepts. */
	id: string;
	/** Package the acceptance applies to. */
	package: string;
	/** Locked version the acceptance was recorded against, when the entry names one. */
	version?: string;
	/** Why the risk is accepted; becomes the finding's waiver reason. */
	reason: string;
	/** Who recorded the acceptance; becomes the waiver's author. */
	owner?: string;
	/** Date after which the acceptance lapses (YYYY-MM-DD), when the entry names one. */
	reviewBy?: string;
}

/**
 * Parses the accepted-risk registry: `{ "accepted": [ {id, package,
 * version?, severity?, reason, owner?, review_by?}, ... ] }`. Fail-open by
 * design: an absent or malformed registry yields no acceptances (the
 * findings stand), never a stage failure - the registry is the repo's own
 * annotation, not a security input the stage may choke on.
 */
export function parseAcceptedRisk(text: string): AcceptedRisk[] {
	try {
		const value: unknown = JSON.parse(text);
		if (!isRecord(value) || !Array.isArray(value.accepted)) return [];
		const risks: AcceptedRisk[] = [];
		for (const entry of value.accepted) {
			if (!isRecord(entry)) continue;
			if (typeof entry.id !== "string" || typeof entry.package !== "string") continue;
			if (typeof entry.reason !== "string" || !entry.reason.trim()) continue;
			risks.push({
				id: entry.id,
				package: entry.package,
				...(typeof entry.version === "string" ? { version: entry.version } : {}),
				reason: entry.reason,
				...(typeof entry.owner === "string" ? { owner: entry.owner } : {}),
				...(typeof entry.review_by === "string" ? { reviewBy: entry.review_by } : {}),
			});
		}
		return risks;
	} catch {
		return [];
	}
}

/**
 * The acceptance covering one advisory, when the registry holds one: same
 * GHSA id, same package, and - when the entry names a version and the
 * locked version is known - the same version. An entry whose review_by
 * date has passed no longer covers anything (the audit-gate precedent's
 * expiry semantics); `today` is injected so the harness stays
 * deterministic.
 */
export function matchAcceptedRisk(
	advisory: ScaAdvisory,
	installedVersion: string | undefined,
	risks: readonly AcceptedRisk[],
	today: string,
): AcceptedRisk | undefined {
	return risks.find((risk) => {
		if (risk.id !== advisory.ghsaId || risk.package !== advisory.package) return false;
		if (risk.version && installedVersion && risk.version !== installedVersion) return false;
		if (risk.reviewBy && risk.reviewBy < today) return false;
		return true;
	});
}

/** A finding the stage raises plus the accepted-risk waiver the driver applies to it after reconciliation. */
export interface ScaWaiver {
	raw: RawFinding;
	by: string;
	reason: string;
}

export interface ScaCoreResult {
	raws: RawFinding[];
	waivers: ScaWaiver[];
	/** Advisories present at head (before the introduced filter), for the stage detail line. */
	headAdvisories: number;
	/** Advisories the PR introduces (the findings raised, waivers included). */
	introduced: number;
}

/**
 * The stage's pure core: base and head audit outputs in, findings out.
 * Introduced = a (package, GHSA id) pair the head audit reports and the
 * base audit does not. The body text is a deterministic function of the
 * advisory and the locked version, so the same advisory re-raised on a
 * later round reconciles onto the same ledger record.
 */
export function scaFindingsFromAudits(input: {
	base: readonly ScaAdvisory[];
	head: readonly ScaAdvisory[];
	/** Lockfile the findings locate against ("bun.lock" or "package-lock.json"). */
	lockfile: string;
	/** Locked version per package at head, when the lockfile yielded one. */
	installedVersions?: ReadonlyMap<string, string>;
	acceptedRisks?: readonly AcceptedRisk[];
	/** YYYY-MM-DD, for accepted-risk expiry. */
	today: string;
}): ScaCoreResult {
	const baseKeys = new Set(input.base.map((a) => `${a.package}|${a.ghsaId}`));
	const raws: RawFinding[] = [];
	const waivers: ScaWaiver[] = [];
	const emitted = new Set<string>();
	for (const advisory of input.head) {
		const key = `${advisory.package}|${advisory.ghsaId}`;
		if (baseKeys.has(key) || emitted.has(key)) continue;
		emitted.add(key);
		const version = input.installedVersions?.get(advisory.package);
		const versionText = version ? ` ${version}` : "";
		const cweText = advisory.cwe.length > 0 ? ` (${advisory.cwe.join(", ")})` : "";
		const raw: RawFinding = {
			body:
				`Vulnerable dependency introduced: ${advisory.package}${versionText} in ${input.lockfile} ` +
				`is affected by ${advisory.ghsaId} - ${advisory.title} (advisory severity ${advisory.severity}${cweText}). ` +
				`Vulnerable versions: ${advisory.vulnerableVersions || "see advisory"}. ` +
				`Upgrade ${advisory.package} out of the vulnerable range or record an accepted risk.`,
			path: input.lockfile,
			severity: advisorySeverityToFinding(advisory.severity),
			kind: "security",
			provenance: `sca:${advisory.ghsaId}`,
			evidence: advisory.url,
		};
		raws.push(raw);
		const risk = matchAcceptedRisk(advisory, version, input.acceptedRisks ?? [], input.today);
		if (risk) {
			waivers.push({
				raw,
				by: risk.owner ?? "accepted-risk registry",
				reason: risk.reviewBy
					? `${risk.reason} (accepted risk ${risk.id} for ${risk.package}, review by ${risk.reviewBy})`
					: `${risk.reason} (accepted risk ${risk.id} for ${risk.package})`,
			});
		}
	}
	return { raws, waivers, headAdvisories: input.head.length, introduced: raws.length };
}

/**
 * Applies accepted-risk waivers to reconciled ledger records: the record
 * whose match key equals the waiver's raw finding, when it is still open,
 * becomes waived with the registry's author and reason. Only an open
 * record is waived - a human disposition (disputed, addressed) is never
 * overwritten by the registry. Shared by the CI driver and the
 * calibration harness so both apply waivers identically.
 */
export function applyScaWaivers(
	ledger: FindingLedger,
	waivers: readonly ScaWaiver[],
	round: number,
): void {
	for (const waiver of waivers) {
		const key = findingMatchKey({
			path: waiver.raw.path,
			kind: waiver.raw.kind,
			body: waiver.raw.body,
		});
		const finding = ledger.findings.find(
			(candidate) =>
				candidate.disposition.status === "open" &&
				findingMatchKey({
					path: candidate.location?.path,
					kind: candidate.kind,
					body: candidate.body,
				}) === key,
		);
		if (finding) {
			finding.disposition = { status: "waived", round, by: waiver.by, reason: waiver.reason };
		}
	}
}

/** Locked version per package from a package-lock.json (plain JSON: packages["node_modules/<name>"].version). */
export function npmInstalledVersions(lockfileText: string): Map<string, string> {
	const versions = new Map<string, string>();
	try {
		const value: unknown = JSON.parse(lockfileText);
		if (!isRecord(value) || !isRecord(value.packages)) return versions;
		for (const [path, entry] of Object.entries(value.packages)) {
			const prefix = "node_modules/";
			if (!path.startsWith(prefix) || !isRecord(entry)) continue;
			const name = path.slice(prefix.length);
			if (name.includes("node_modules/")) continue; // nested copy; the top-level entry governs
			if (typeof entry.version === "string") versions.set(name, entry.version);
		}
	} catch {
		return versions;
	}
	return versions;
}

/**
 * Locked version per package from a bun.lock. bun.lock is JSONC, so this
 * reads the "packages" entries textually ("<name>": ["<name>@<version>",
 * ...]) rather than parsing the document; a name it cannot read simply
 * has no known version (accepted-risk matching then rests on id+package).
 */
export function bunInstalledVersions(lockfileText: string): Map<string, string> {
	const versions = new Map<string, string>();
	const pattern = /"((?:@[^"]+?\/)?[^"]+?)":\s*\[\s*"(?:@[^"@]+?\/)?[^"@]+?@(\d[^"]*?)"/g;
	for (const match of lockfileText.matchAll(pattern)) {
		const name = match[1] as string;
		if (!versions.has(name)) versions.set(name, match[2] as string);
	}
	return versions;
}

export interface ScaStageResult {
	run: StageRun;
	raws: RawFinding[];
	waivers: ScaWaiver[];
}

const DEPENDENCY_FILE = /(^|\/)(package\.json|bun\.lock|package-lock\.json)$/;

/** True when the PR's changed files include a dependency manifest or lockfile anywhere in the tree. */
export function touchesDependencyFiles(changedFiles: readonly string[]): boolean {
	return changedFiles.some((file) => DEPENDENCY_FILE.test(file));
}

/** `git show <ref>:<path>` content, or undefined when the path does not exist at that ref. */
function gitShow(
	run: Run,
	cwd: string,
	ref: string,
	path: string,
	timeoutMs: number,
): string | undefined {
	const shown = run(["git", "show", `${ref}:${path}`], { cwd, timeoutMs });
	return shown.exitCode === 0 ? shown.stdout : undefined;
}

interface AuditTree {
	ecosystem: "bun" | "npm";
	lockfile: string;
}

/**
 * Runs one audit tool in a scratch directory holding one ref's manifest
 * and lockfile. Exit 0 (clean) and 1 (findings) are both successes - the
 * JSON is the result; anything else, or exit 1 with no output, is a stage
 * failure with the tool's own words.
 */
function runAudit(input: {
	run: Run;
	ref: string;
	tree: AuditTree;
	manifest: string;
	lockfileText: string;
	timeoutMs: number;
}): ScaAdvisory[] {
	const dir = mkdtempSync(join(tmpdir(), "ultrathink-sca-"));
	try {
		writeFileSync(join(dir, "package.json"), input.manifest, "utf8");
		const lockBasename = input.tree.lockfile.slice(input.tree.lockfile.lastIndexOf("/") + 1);
		writeFileSync(join(dir, lockBasename), input.lockfileText, "utf8");
		const reply =
			input.tree.ecosystem === "bun"
				? input.run(["bun", "audit", "--json"], { cwd: dir, timeoutMs: input.timeoutMs })
				: input.run(["npm", "audit", "--json"], { cwd: dir, timeoutMs: input.timeoutMs });
		// `bun audit` also exits 1 when it cannot reach the registry; then there is no report on stdout.
		const noReport = reply.exitCode === 1 && !reply.stdout.trim();
		if ((reply.exitCode !== 0 && reply.exitCode !== 1) || noReport) {
			throw new Error(
				`${input.tree.ecosystem} audit at ${input.ref} exited ${reply.exitCode}: ${(reply.stderr || reply.stdout).replace(/\s+/g, " ").trim().slice(0, 160)}`,
			);
		}
		const advisories =
			input.tree.ecosystem === "bun" ? parseBunAudit(reply.stdout) : parseNpmAudit(reply.stdout);
		// Exit 1 means findings or failure; a parseable report with zero
		// advisories (an error-shaped or empty-object document from an
		// unreachable registry) is the latter, never a clean tree.
		if (reply.exitCode === 1 && advisories.length === 0) {
			throw new Error(
				`${input.tree.ecosystem} audit at ${input.ref} exited 1 with no advisories in its report: ${(reply.stderr || reply.stdout).replace(/\s+/g, " ").trim().slice(0, 160)}`,
			);
		}
		return advisories;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * The SCA stage, end to end: trigger check, per-ecosystem base/head
 * audits, introduced-only findings. Any tool or git failure becomes a
 * "failed" stage run with the reason - the review itself proceeds (a
 * degraded stage is disclosed on the verdict, never silently absent).
 */
export function runScaStage(input: {
	run?: Run;
	cwd: string;
	/** Base branch name (the PR's target); base refs read as origin/<base>. */
	base: string;
	headSha: string;
	changedFiles: readonly string[];
	timeoutMs: number;
	/** YYYY-MM-DD for accepted-risk expiry; defaults to today (UTC). */
	today?: string;
}): ScaStageResult {
	const run = input.run ?? defaultRun;
	const failed = (detail: string): ScaStageResult => ({
		run: { stage: SCA_STAGE, status: "failed", detail },
		raws: [],
		waivers: [],
	});
	if (!touchesDependencyFiles(input.changedFiles)) {
		return {
			run: {
				stage: SCA_STAGE,
				status: "ran",
				detail: "no dependency manifest or lockfile changes",
			},
			raws: [],
			waivers: [],
		};
	}
	const today = input.today ?? new Date().toISOString().slice(0, 10);
	try {
		const dirs = [
			...new Set(
				input.changedFiles
					.filter((f) => DEPENDENCY_FILE.test(f))
					.map((f) => {
						const slash = f.lastIndexOf("/");
						return slash === -1 ? "" : f.slice(0, slash);
					}),
			),
		];
		const at = (dir: string, file: string): string => (dir === "" ? file : `${dir}/${file}`);
		const trees: AuditTree[] = [];
		for (const dir of dirs) {
			if (
				gitShow(run, input.cwd, input.headSha, at(dir, "package.json"), input.timeoutMs) ===
				undefined
			)
				continue;
			if (
				gitShow(run, input.cwd, input.headSha, at(dir, "bun.lock"), input.timeoutMs) !== undefined
			)
				trees.push({ ecosystem: "bun", lockfile: at(dir, "bun.lock") });
			if (
				gitShow(run, input.cwd, input.headSha, at(dir, "package-lock.json"), input.timeoutMs) !==
				undefined
			)
				trees.push({ ecosystem: "npm", lockfile: at(dir, "package-lock.json") });
		}
		if (trees.length === 0) {
			return {
				run: {
					stage: SCA_STAGE,
					status: "ran",
					detail:
						"dependency files changed but no supported lockfile (bun.lock / package-lock.json) in the changed directories",
				},
				raws: [],
				waivers: [],
			};
		}
		const acceptedText = gitShow(
			run,
			input.cwd,
			`origin/${input.base}`,
			".github/audit-accepted-risk.json",
			input.timeoutMs,
		);
		const acceptedRisks = acceptedText ? parseAcceptedRisk(acceptedText) : [];
		const raws: RawFinding[] = [];
		const waivers: ScaWaiver[] = [];
		let headAdvisories = 0;
		for (const tree of trees) {
			const headLock = gitShow(run, input.cwd, input.headSha, tree.lockfile, input.timeoutMs);
			if (headLock === undefined) continue;
			const manifestPath =
				tree.lockfile.lastIndexOf("/") === -1
					? "package.json"
					: `${tree.lockfile.slice(0, tree.lockfile.lastIndexOf("/"))}/package.json`;
			const headManifest = gitShow(run, input.cwd, input.headSha, manifestPath, input.timeoutMs);
			if (headManifest === undefined) continue;
			const head = runAudit({
				run,
				ref: "head",
				tree,
				manifest: headManifest,
				lockfileText: headLock,
				timeoutMs: input.timeoutMs,
			});
			const baseManifest = gitShow(
				run,
				input.cwd,
				`origin/${input.base}`,
				manifestPath,
				input.timeoutMs,
			);
			const baseLock = gitShow(
				run,
				input.cwd,
				`origin/${input.base}`,
				tree.lockfile,
				input.timeoutMs,
			);
			const base =
				baseManifest !== undefined && baseLock !== undefined
					? runAudit({
							run,
							ref: `origin/${input.base}`,
							tree,
							manifest: baseManifest,
							lockfileText: baseLock,
							timeoutMs: input.timeoutMs,
						})
					: [];
			const core = scaFindingsFromAudits({
				base,
				head,
				lockfile: tree.lockfile,
				installedVersions:
					tree.ecosystem === "bun"
						? bunInstalledVersions(headLock)
						: npmInstalledVersions(headLock),
				acceptedRisks,
				today,
			});
			raws.push(...core.raws);
			waivers.push(...core.waivers);
			headAdvisories += core.headAdvisories;
		}
		return {
			run: {
				stage: SCA_STAGE,
				status: "ran",
				detail: `${raws.length} introduced advisor${raws.length === 1 ? "y" : "ies"} (${headAdvisories} at head across ${trees.length} lockfile(s))`,
			},
			raws,
			waivers,
		};
	} catch (error) {
		return failed(error instanceof Error ? error.message : String(error));
	}
}
