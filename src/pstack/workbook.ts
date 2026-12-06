// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Bound executable workbook (E1): the content-addressed artifact a dispatched
 * phase unit runs under. A workbook freezes, for one graph node, the playbook
 * identity (name + version + content digest), the ordered steps with their
 * required tools/skills, per-step checks and evidence slots, and the graph
 * context (position, dependencies, acceptance criteria) into a single JSON
 * document whose `digest` is a sha256 over its canonical JSON. Same node +
 * same playbook version + same inputs compile to the same digest, so any
 * consumer can verify a cited workbook by digest alone; no trust in the
 * transport. A changed plan compiles a NEW workbook; the new digest supersedes
 * the old one and the chain is recorded via `predecessor`.
 *
 * Pure: no I/O, no clocks, no randomness inside compilation. The
 * {@link WorkbookRegistry} is the only stateful piece, and the dispatcher
 * never touches it (it only compiles and cites the `wb:<digest>` handle).
 */
import { createHash } from "node:crypto";

/** Workbook JSON schema version compiled by this module. */
export const WORKBOOK_SCHEMA_VERSION = 1;

/** Playbook identity a workbook is bound to: name, version, and content digest. */
interface WorkbookPlaybookRef {
	name: string;
	version: string;
	/** sha256 hex over the playbook content (or its `<name>@<version>` identity when content is unavailable). */
	digest: string;
}

/** The graph node a workbook is compiled for. */
interface WorkbookNode {
	graphId: string;
	nodeId: string;
	phase: string;
	correlationId?: string;
}

/**
 * Per-step check: either a command that must pass, or a manual check whose
 * outcome is recorded as evidence. `manual` carries no command; `command`
 * requires one.
 */
type WorkbookCheck = { kind: "command"; command: string } | { kind: "manual" };

/** Where a step's evidence lands and which field carries its digest. */
interface WorkbookEvidenceSlot {
	artifact: string;
	digestField: string;
}

/** One executable step of a workbook. */
interface WorkbookStep {
	id: string;
	instructionRef: string;
	requiredTools: string[];
	requiredSkills: string[];
	/**
	 * F1 guard catalogue names this step cites (UT-6): the shared guards
	 * the step runs under, cited by catalogue name so a consumer can
	 * evaluate them at step time. Absent when the step cites none; an
	 * absent field never enters the canonical JSON, so an uncited step
	 * compiles to the same digest it did before citations existed.
	 */
	guards?: string[];
	check: WorkbookCheck;
	evidenceSlot: WorkbookEvidenceSlot;
	exitCriteria: string;
}

/** Position of the node inside its graph. */
interface WorkbookGraphPosition {
	phase: string;
	nodeId: string;
	wave?: number;
	index?: number;
}

/** Graph context frozen into the workbook: where the node sits, what it depends on, what "done" means. */
interface WorkbookContext {
	graphPosition: WorkbookGraphPosition;
	dependencies: string[];
	acceptanceCriteria: string[];
}

/**
 * Bound executable workbook, schema v1 (JSON). `digest` is the sha256 hex
 * over the canonical JSON of `{playbook, node, steps, context}` (plus
 * `predecessor` when set); `id` is the stable node identity
 * `<graphId>/<nodeId>` and survives supersession; the digest is what
 * changes. `predecessor` is the digest of the workbook this one supersedes.
 */
export interface Workbook {
	schemaVersion: 1;
	id: string;
	digest: string;
	playbook: WorkbookPlaybookRef;
	node: WorkbookNode;
	steps: WorkbookStep[];
	context: WorkbookContext;
	predecessor?: string;
}

/** Input to {@link compileWorkbook}: everything the digest covers, plus an optional superseded digest and allowlists for validation. */
export interface CompileWorkbookInput {
	playbook: WorkbookPlaybookRef;
	node: WorkbookNode;
	steps: WorkbookStep[];
	context: WorkbookContext;
	/** Digest of the workbook this compilation supersedes (changed plan → new digest + predecessor chain). */
	predecessor?: string;
	/** When provided, every `requiredSkills` entry must appear here or compilation fails. */
	knownSkills?: readonly string[];
	/** When provided, every `requiredTools` entry must appear here or compilation fails. */
	knownTools?: readonly string[];
	/** When provided, every guard a step cites must appear here or compilation fails. */
	knownGuards?: readonly string[];
}

/**
 * Registry citation of one bound workbook: the content-addressed handle
 * `wb:<digest>` plus the digest itself. Distinct from the file-workbook
 * `WorkbookRef` in `./outcome.ts` (a path + digest of a workbook *file*);
 * this one cites a compiled *artifact*. Exported under the alias
 * `WorkbookRef` below for the dispatch record's `workbook` field.
 */
export interface BoundWorkbookRef {
	handle: string;
	digest: string;
	predecessor?: string;
}

/** §E1 name for the bound-artifact citation (see {@link BoundWorkbookRef}). */
export type WorkbookRef = BoundWorkbookRef;

/** Registry handle for a workbook digest: `wb:<digest>`. */
export function workbookHandle(digest: string): string {
	return `wb:${digest}`;
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Canonical JSON: object keys sorted lexicographically (recursively),
 * `undefined` members omitted, arrays in order. The single serialization the
 * digest is computed over, so key insertion order never changes a digest.
 */
function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, entry]) => entry !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

/** sha256 hex over the canonical JSON of the digest payload `{playbook, node, steps, context[, predecessor]}`. */
function computeWorkbookDigest(payload: {
	playbook: WorkbookPlaybookRef;
	node: WorkbookNode;
	steps: WorkbookStep[];
	context: WorkbookContext;
	predecessor?: string;
}): string {
	return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(isNonEmptyString);
}

/** Result of {@link validateWorkbook}: the typed workbook, or every structural problem found. */
export type WorkbookValidationResult =
	| { ok: true; workbook: Workbook }
	| { ok: false; errors: string[] };

/**
 * Validates an unknown value against workbook schema v1: shape, per-step
 * checks and evidence slots, digest format and digest match, and; when the
 * allowlists are supplied; that every required skill/tool is known. Never
 * throws; reports all problems found.
 */
export function validateWorkbook(
	value: unknown,
	options?: {
		knownSkills?: readonly string[];
		knownTools?: readonly string[];
		knownGuards?: readonly string[];
	},
): WorkbookValidationResult {
	const errors: string[] = [];
	if (!isRecord(value)) return { ok: false, errors: ["workbook must be a JSON object"] };

	if (value.schemaVersion !== WORKBOOK_SCHEMA_VERSION) {
		errors.push(`schemaVersion must be ${WORKBOOK_SCHEMA_VERSION}`);
	}
	if (!isNonEmptyString(value.id)) errors.push("id must be a non-empty string");
	if (!isNonEmptyString(value.digest) || !HEX64.test(value.digest)) {
		errors.push("digest must be a sha256 hex string");
	}
	if (
		value.predecessor !== undefined &&
		(!isNonEmptyString(value.predecessor) || !HEX64.test(value.predecessor))
	) {
		errors.push("predecessor must be a sha256 hex string");
	}

	const playbook = value.playbook;
	if (!isRecord(playbook)) {
		errors.push("playbook must be an object");
	} else {
		if (!isNonEmptyString(playbook.name)) errors.push("playbook.name must be a non-empty string");
		if (!isNonEmptyString(playbook.version))
			errors.push("playbook.version must be a non-empty string");
		if (!isNonEmptyString(playbook.digest) || !HEX64.test(playbook.digest)) {
			errors.push("playbook.digest must be a sha256 hex string");
		}
	}

	const node = value.node;
	if (!isRecord(node)) {
		errors.push("node must be an object");
	} else {
		if (!isNonEmptyString(node.graphId)) errors.push("node.graphId must be a non-empty string");
		if (!isNonEmptyString(node.nodeId)) errors.push("node.nodeId must be a non-empty string");
		if (!isNonEmptyString(node.phase)) errors.push("node.phase must be a non-empty string");
		if (node.correlationId !== undefined && typeof node.correlationId !== "string") {
			errors.push("node.correlationId must be a string");
		}
	}

	const steps = value.steps;
	if (!Array.isArray(steps) || steps.length === 0) {
		errors.push("steps must be a non-empty array");
	} else {
		const seen = new Set<string>();
		steps.forEach((step, index) => {
			const at = `steps[${index}]`;
			if (!isRecord(step)) {
				errors.push(`${at} must be an object`);
				return;
			}
			if (!isNonEmptyString(step.id)) {
				errors.push(`${at}.id must be a non-empty string`);
			} else if (seen.has(step.id)) {
				errors.push(`${at}.id ${JSON.stringify(step.id)} is duplicated`);
			} else {
				seen.add(step.id);
			}
			if (!isNonEmptyString(step.instructionRef)) {
				errors.push(`${at}.instructionRef must be a non-empty string`);
			}
			if (!isStringArray(step.requiredTools)) {
				errors.push(`${at}.requiredTools must be an array of non-empty strings`);
			} else if (options?.knownTools) {
				for (const tool of step.requiredTools) {
					if (!options.knownTools.includes(tool))
						errors.push(`${at}: unknown tool ${JSON.stringify(tool)}`);
				}
			}
			if (!isStringArray(step.requiredSkills)) {
				errors.push(`${at}.requiredSkills must be an array of non-empty strings`);
			} else if (options?.knownSkills) {
				for (const skill of step.requiredSkills) {
					if (!options.knownSkills.includes(skill))
						errors.push(`${at}: unknown skill ${JSON.stringify(skill)}`);
				}
			}
			if (step.guards !== undefined) {
				if (!isStringArray(step.guards)) {
					errors.push(`${at}.guards must be an array of non-empty strings`);
				} else if (options?.knownGuards) {
					for (const guard of step.guards) {
						if (!options.knownGuards.includes(guard))
							errors.push(`${at}: unknown guard ${JSON.stringify(guard)}`);
					}
				}
			}
			const check = step.check;
			if (!isRecord(check) || (check.kind !== "command" && check.kind !== "manual")) {
				errors.push(`${at}.check.kind must be "command" or "manual"`);
			} else if (check.kind === "command" && !isNonEmptyString(check.command)) {
				errors.push(`${at}.check.command must be a non-empty string for a command check`);
			}
			const evidenceSlot = step.evidenceSlot;
			if (!isRecord(evidenceSlot)) {
				errors.push(`${at}.evidenceSlot is required`);
			} else {
				if (!isNonEmptyString(evidenceSlot.artifact))
					errors.push(`${at}.evidenceSlot.artifact must be a non-empty string`);
				if (!isNonEmptyString(evidenceSlot.digestField))
					errors.push(`${at}.evidenceSlot.digestField must be a non-empty string`);
			}
			if (!isNonEmptyString(step.exitCriteria)) {
				errors.push(`${at}.exitCriteria must be a non-empty string`);
			}
		});
	}

	const context = value.context;
	if (!isRecord(context)) {
		errors.push("context must be an object");
	} else {
		const position = context.graphPosition;
		if (!isRecord(position)) {
			errors.push("context.graphPosition must be an object");
		} else {
			if (!isNonEmptyString(position.phase))
				errors.push("context.graphPosition.phase must be a non-empty string");
			if (!isNonEmptyString(position.nodeId))
				errors.push("context.graphPosition.nodeId must be a non-empty string");
		}
		if (!isStringArray(context.dependencies)) {
			errors.push("context.dependencies must be an array of non-empty strings");
		}
		if (!isStringArray(context.acceptanceCriteria)) {
			errors.push("context.acceptanceCriteria must be an array of non-empty strings");
		}
	}

	if (
		errors.length === 0 &&
		isNonEmptyString(value.digest) &&
		isRecord(playbook) &&
		isRecord(node) &&
		Array.isArray(steps) &&
		isRecord(context)
	) {
		const expected = computeWorkbookDigest({
			playbook: playbook as unknown as WorkbookPlaybookRef,
			node: node as unknown as WorkbookNode,
			steps: steps as unknown as WorkbookStep[],
			context: context as unknown as WorkbookContext,
			...(typeof value.predecessor === "string" ? { predecessor: value.predecessor } : {}),
		});
		if (expected !== value.digest) errors.push("digest does not match the workbook content");
	}

	return errors.length === 0
		? { ok: true, workbook: value as unknown as Workbook }
		: { ok: false, errors };
}

/**
 * Compiles a bound workbook deterministically: same node + same playbook
 * version + same inputs produce the same digest (sha256 hex over the
 * canonical JSON of `{playbook, node, steps, context}`, plus `predecessor`
 * when superseding). Throws when the input is not a valid workbook
 * (see {@link validateWorkbook}); callers that must never throw (the
 * dispatcher) catch and degrade.
 */
export function compileWorkbook(input: CompileWorkbookInput): Workbook {
	const digest = computeWorkbookDigest({
		playbook: input.playbook,
		node: input.node,
		steps: input.steps,
		context: input.context,
		...(input.predecessor ? { predecessor: input.predecessor } : {}),
	});
	const workbook: Workbook = {
		schemaVersion: WORKBOOK_SCHEMA_VERSION,
		id: `${input.node.graphId}/${input.node.nodeId}`,
		digest,
		playbook: { ...input.playbook },
		node: { ...input.node },
		steps: input.steps.map((step) => ({
			...step,
			requiredTools: [...step.requiredTools],
			requiredSkills: [...step.requiredSkills],
			...(step.guards ? { guards: [...step.guards] } : {}),
		})),
		context: {
			graphPosition: { ...input.context.graphPosition },
			dependencies: [...input.context.dependencies],
			acceptanceCriteria: [...input.context.acceptanceCriteria],
		},
		...(input.predecessor ? { predecessor: input.predecessor } : {}),
	};
	const result = validateWorkbook(workbook, {
		knownSkills: input.knownSkills,
		knownTools: input.knownTools,
		knownGuards: input.knownGuards,
	});
	if (!result.ok) throw new Error(`invalid workbook: ${result.errors.join("; ")}`);
	return workbook;
}

/**
 * Append-only registry of bound workbooks, keyed by content digest.
 *
 * Substrate contract: `put` stores a workbook under its digest handle
 * `wb:<digest>` and returns that handle; `get` retrieves by handle;
 * `listVersions(playbook)` enumerates the distinct versions of one playbook
 * present in the registry. Entries are immutable: re-`put` of the same
 * digest is a no-op and supersession never mutates the predecessor; a
 * changed plan is a new entry whose `predecessor` cites the old digest. A
 * persistent Substrate registry must preserve handle derivation, append-only
 * semantics, and version listing; {@link InMemoryWorkbookRegistry} is the
 * in-code reference implementation.
 */
export interface WorkbookRegistry {
	put(workbook: Workbook): { handle: string };
	get(handle: string): Workbook | undefined;
	listVersions(playbook: string): string[];
}

/** In-memory {@link WorkbookRegistry}: insertion-ordered, defensive copies in and out. */
export class InMemoryWorkbookRegistry implements WorkbookRegistry {
	private readonly byHandle = new Map<string, Workbook>();

	put(workbook: Workbook): { handle: string } {
		const result = validateWorkbook(workbook);
		if (!result.ok) throw new Error(`invalid workbook: ${result.errors.join("; ")}`);
		const handle = workbookHandle(workbook.digest);
		if (!this.byHandle.has(handle)) this.byHandle.set(handle, structuredClone(workbook));
		return { handle };
	}

	get(handle: string): Workbook | undefined {
		const found = this.byHandle.get(handle);
		return found ? structuredClone(found) : undefined;
	}

	listVersions(playbook: string): string[] {
		const versions: string[] = [];
		for (const workbook of this.byHandle.values()) {
			if (workbook.playbook.name === playbook && !versions.includes(workbook.playbook.version)) {
				versions.push(workbook.playbook.version);
			}
		}
		return versions;
	}
}
