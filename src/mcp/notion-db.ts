// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * `ultrathink-mcp notion init`: creates the "Agent Task Graph" database that tracking writes to
 * (src/track/create.ts) and the ultrathink-kickoff/-sync skills update, through the Notion MCP
 * DDL tools, and records its data source in the user config. Never creates rows.
 */
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AtomicWriteOptions, writeFileAtomic } from "../claude/atomic.ts";
import { isRecord } from "../shared.ts";
import type { ToolCaller } from "../track/create.ts";

export const DEFAULT_TASK_GRAPH_TITLE = "Agent Task Graph";

type OptionColor =
	| "default"
	| "gray"
	| "brown"
	| "orange"
	| "yellow"
	| "green"
	| "blue"
	| "purple"
	| "pink"
	| "red";

interface TaskGraphColumn {
	name: string;
	type: "TITLE" | "RICH_TEXT" | "SELECT" | "NUMBER" | "URL" | "DATE";
	/** SELECT options in display order. */
	options?: ReadonlyArray<readonly [name: string, color: OptionColor]>;
}

/**
 * Every property ultrathink writes: the planner's Task/Issue/Sub-Issue rows and the PR/status fields
 * ultrathink-sync sets. `Status` is a SELECT because DDL cannot define STATUS options and Notion
 * rejects a status value that is not already an option. `Reviewers` holds GitHub logins, so it is text.
 * The self-relation `Parent Item` (synced as `Sub-Items`) needs the new data source id, so
 * initTaskGraphDatabase adds it after the create.
 */
const TASK_GRAPH_COLUMNS: readonly TaskGraphColumn[] = [
	{ name: "Item", type: "TITLE" },
	{
		name: "Level",
		type: "SELECT",
		options: [
			["Task", "blue"],
			["Issue", "purple"],
			["Sub-Issue", "gray"],
		],
	},
	{
		name: "Status",
		type: "SELECT",
		options: [
			["Planning", "gray"],
			["Implementing", "blue"],
			["Blocked", "orange"],
			["Failed", "red"],
			["Done", "green"],
			["Merged", "purple"],
		],
	},
	{
		name: "Linear State",
		type: "SELECT",
		options: [
			["Backlog", "gray"],
			["Todo", "blue"],
			["In Progress", "yellow"],
			["In Review", "orange"],
			["Done", "green"],
			["Canceled", "red"],
		],
	},
	{ name: "Graph ID", type: "RICH_TEXT" },
	{ name: "Description", type: "RICH_TEXT" },
	{ name: "Uplifted Prompt", type: "RICH_TEXT" },
	{ name: "Agent", type: "RICH_TEXT" },
	{ name: "Thought", type: "RICH_TEXT" },
	{ name: "Step", type: "NUMBER" },
	{ name: "Linear URL", type: "URL" },
	{ name: "Issue ID", type: "RICH_TEXT" },
	{ name: "Repo", type: "RICH_TEXT" },
	{ name: "Branch", type: "RICH_TEXT" },
	{ name: "PR URL", type: "URL" },
	{ name: "PR #", type: "NUMBER" },
	{
		name: "PR State",
		type: "SELECT",
		options: [
			["Open", "blue"],
			["Approved", "green"],
			["Merged", "purple"],
		],
	},
	{
		name: "Checks",
		type: "SELECT",
		options: [
			["Pending", "gray"],
			["Passing", "green"],
			["Failing", "red"],
			["Blocked", "orange"],
		],
	},
	{ name: "Reviewers", type: "RICH_TEXT" },
	{ name: "Completed", type: "DATE" },
];

/** Properties without which ultrathink cannot write rows (see docs/how-to/set-up-notion.md). */
const REQUIRED_TASK_GRAPH_PROPERTIES: readonly string[] = ["Item", "Level", "Graph ID"];

const OPTION_COLORS: readonly OptionColor[] = [
	"default",
	"gray",
	"brown",
	"orange",
	"yellow",
	"green",
	"blue",
	"purple",
	"pink",
	"red",
];

const COLUMN_TYPES: readonly TaskGraphColumn["type"][] = [
	"TITLE",
	"RICH_TEXT",
	"SELECT",
	"NUMBER",
	"URL",
	"DATE",
];

export interface TaskGraphTemplateOption {
	name: string;
	color: OptionColor;
}

export interface TaskGraphTemplateProperty {
	name: string;
	type: TaskGraphColumn["type"];
	required: boolean;
	options?: TaskGraphTemplateOption[];
}

export interface TaskGraphTemplateRelation {
	name: "Parent Item";
	type: "RELATION";
	target: "self";
	slug: "parentitem";
	syncedProperty: { name: "Sub-Items"; slug: "subitems" };
}

/**
 * Machine-readable form of the database `notion init` creates: the bundled copy at
 * docs/templates/agent-task-graph.template.json is the exportable template teams duplicate,
 * and a test asserts it equals this function's result so file and DDL cannot drift.
 */
export interface TaskGraphTemplate {
	version: 1;
	title: string;
	requiredProperties: string[];
	properties: TaskGraphTemplateProperty[];
	relations: [TaskGraphTemplateRelation];
}

const TASK_GRAPH_RELATION: TaskGraphTemplateRelation = {
	name: "Parent Item",
	type: "RELATION",
	target: "self",
	slug: "parentitem",
	syncedProperty: { name: "Sub-Items", slug: "subitems" },
};

/** The bundled template `notion init --from-template` uses when no path is given. */
export const BUNDLED_TASK_GRAPH_TEMPLATE_PATH = join(
	import.meta.dir,
	"..",
	"..",
	"docs",
	"templates",
	"agent-task-graph.template.json",
);

/** The canonical template, built from the same columns `taskGraphDdl` renders. */
export function taskGraphTemplate(): TaskGraphTemplate {
	return {
		version: 1,
		title: DEFAULT_TASK_GRAPH_TITLE,
		requiredProperties: [...REQUIRED_TASK_GRAPH_PROPERTIES],
		properties: TASK_GRAPH_COLUMNS.map(({ name, type, options }) => ({
			name,
			type,
			required: REQUIRED_TASK_GRAPH_PROPERTIES.includes(name),
			...(options === undefined
				? {}
				: { options: options.map(([optionName, color]) => ({ name: optionName, color })) }),
		})),
		relations: [
			{ ...TASK_GRAPH_RELATION, syncedProperty: { ...TASK_GRAPH_RELATION.syncedProperty } },
		],
	};
}

/**
 * Validates a parsed template and returns it normalized (only known fields, in file order).
 * Rejects anything `notion init` could not faithfully create: no unique TITLE `Item`, no
 * `Level` select covering Task/Issue/Sub-Issue, no text `Graph ID`, inconsistent required
 * flags, or a relation other than the `Parent Item` self-relation synced as `Sub-Items`.
 */
export function parseTaskGraphTemplate(
	value: unknown,
	source = "task graph template",
): TaskGraphTemplate {
	const fail = (reason: string): never => {
		throw new Error(`${source}: ${reason}`);
	};
	if (!isRecord(value)) return fail("must be a JSON object");
	if (value.version !== 1) return fail("version must be 1");
	if (typeof value.title !== "string" || !value.title.trim())
		return fail("title must be a non-empty string");
	if (!Array.isArray(value.requiredProperties) || value.requiredProperties.length === 0)
		return fail("requiredProperties must be a non-empty array");
	const requiredProperties: string[] = [];
	for (const entry of value.requiredProperties) {
		if (typeof entry !== "string" || !entry) return fail("requiredProperties must name properties");
		if (requiredProperties.includes(entry)) return fail(`duplicate required property "${entry}"`);
		requiredProperties.push(entry);
	}
	for (const name of REQUIRED_TASK_GRAPH_PROPERTIES)
		if (!requiredProperties.includes(name))
			return fail(`requiredProperties must include "${name}"`);
	if (!Array.isArray(value.properties) || value.properties.length === 0)
		return fail("properties must be a non-empty array");
	const properties: TaskGraphTemplateProperty[] = [];
	for (const entry of value.properties) {
		if (!isRecord(entry)) return fail("each property must be an object");
		const { name, type, required } = entry;
		if (typeof name !== "string" || !name) return fail("each property needs a name");
		if (properties.some((property) => property.name === name))
			return fail(`duplicate property "${name}"`);
		if (typeof type !== "string" || !(COLUMN_TYPES as readonly string[]).includes(type))
			return fail(`property "${name}" has an unsupported type`);
		if (typeof required !== "boolean") return fail(`property "${name}" needs a boolean "required"`);
		if (required !== requiredProperties.includes(name))
			return fail(`property "${name}" required flag disagrees with requiredProperties`);
		let options: TaskGraphTemplateOption[] | undefined;
		if (entry.options !== undefined) {
			if (!Array.isArray(entry.options) || entry.options.length === 0)
				return fail(`property "${name}" options must be a non-empty array`);
			options = [];
			for (const option of entry.options) {
				if (!isRecord(option) || typeof option.name !== "string" || !option.name)
					return fail(`property "${name}" has an option without a name`);
				if (
					typeof option.color !== "string" ||
					!(OPTION_COLORS as readonly string[]).includes(option.color)
				)
					return fail(`property "${name}" option "${option.name}" has an unsupported color`);
				if (options.some((existing) => existing.name === option.name))
					return fail(`property "${name}" has duplicate option "${option.name}"`);
				options.push({ name: option.name, color: option.color as OptionColor });
			}
		}
		if (type === "SELECT" && options === undefined)
			return fail(`SELECT property "${name}" needs options`);
		if (type !== "SELECT" && options !== undefined)
			return fail(`property "${name}" may only have options when it is a SELECT`);
		properties.push({
			name,
			type: type as TaskGraphColumn["type"],
			required,
			...(options === undefined ? {} : { options }),
		});
	}
	for (const name of requiredProperties)
		if (!properties.some((property) => property.name === name))
			return fail(`required property "${name}" is not in properties`);
	const titles = properties.filter((property) => property.type === "TITLE");
	if (titles.length !== 1 || titles[0]?.name !== "Item")
		return fail('properties must have exactly one TITLE property, named "Item"');
	const level = properties.find((property) => property.name === "Level");
	if (level?.type !== "SELECT") return fail('"Level" must be a SELECT property');
	for (const option of ["Task", "Issue", "Sub-Issue"])
		if (!level.options?.some((entry) => entry.name === option))
			return fail(`"Level" must have a "${option}" option`);
	if (properties.find((property) => property.name === "Graph ID")?.type !== "RICH_TEXT")
		return fail('"Graph ID" must be a RICH_TEXT property');
	if (!Array.isArray(value.relations) || value.relations.length !== 1)
		return fail("relations must hold exactly the Parent Item self-relation");
	const relation = value.relations[0];
	if (
		!isRecord(relation) ||
		relation.name !== TASK_GRAPH_RELATION.name ||
		relation.type !== "RELATION" ||
		relation.target !== "self" ||
		relation.slug !== TASK_GRAPH_RELATION.slug ||
		!isRecord(relation.syncedProperty) ||
		relation.syncedProperty.name !== TASK_GRAPH_RELATION.syncedProperty.name ||
		relation.syncedProperty.slug !== TASK_GRAPH_RELATION.syncedProperty.slug
	)
		return fail('relations must be the "Parent Item" RELATION to self, synced as "Sub-Items"');
	return {
		version: 1,
		title: value.title,
		requiredProperties,
		properties,
		relations: [
			{ ...TASK_GRAPH_RELATION, syncedProperty: { ...TASK_GRAPH_RELATION.syncedProperty } },
		],
	};
}

/** Reads and validates a template file; defaults to the bundled template. */
export function loadTaskGraphTemplate(
	path: string = BUNDLED_TASK_GRAPH_TEMPLATE_PATH,
): TaskGraphTemplate {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		// reason: the path alone tells the caller which template to restore or pass instead.
		throw new Error(`task graph template not found: ${path}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error(`task graph template ${path}: not valid JSON`);
	}
	return parseTaskGraphTemplate(parsed, `task graph template ${path}`);
}

/** The `schema` for notion-create-database; the title travels in its own argument. */
export function taskGraphDdl(template: TaskGraphTemplate = taskGraphTemplate()): string {
	const { properties } = parseTaskGraphTemplate(template);
	const columns = properties.map(({ name, type, options }) => {
		const values = options?.map(({ name: option, color }) => `'${option}':${color}`).join(", ");
		return `"${name}" ${type}${values === undefined ? "" : `(${values})`}`;
	});
	return `CREATE TABLE (${columns.join(", ")})`;
}

/** The statements adding the template's `Parent Item` ⇄ `Sub-Items` self-relation. */
export function taskGraphRelationStatements(
	dataSourceId: string,
	template: TaskGraphTemplate = taskGraphTemplate(),
): string {
	const [relation] = parseTaskGraphTemplate(template).relations;
	return `ADD COLUMN "${relation.name}" RELATION('${dataSourceId}', DUAL '${relation.syncedProperty.name}' '${relation.syncedProperty.slug}'); ADD COLUMN "${relation.syncedProperty.name}" RELATION('${dataSourceId}', DUAL '${relation.name}' '${relation.slug}')`;
}

const HEX_ID = "[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** A page id closes the last path segment, alone or after the title slug. */
const PAGE_ID_RE = new RegExp(`(?:^|-)(${HEX_ID})$`, "i");
const DATA_SOURCE_RE = new RegExp(`collection://(${HEX_ID})`, "i");
const DATABASE_URL_RE = /<database\b[^>]*?(https:\/\/[^\s"'<>{}\\]+)/i;

function dashed(id: string): string {
	const hex = id.replaceAll("-", "").toLowerCase();
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The dashed page id in a Notion page URL (notion.so, notion.site, app.notion.com) or bare id; undefined when there is none. */
export function notionPageId(input: string): string | undefined {
	const segment =
		input
			.trim()
			.replace(/[?#].*$/, "")
			.split("/")
			.filter(Boolean)
			.at(-1) ?? "";
	const id = segment.match(PAGE_ID_RE)?.[1];
	return id === undefined ? undefined : dashed(id);
}

export interface TaskGraphDatabase {
	/** `collection://<id>`: the value for `notion.dataSourceUrl`. */
	dataSourceUrl: string;
	/** The database page, when the reply names it. */
	url?: string;
	/** Set when the database exists but its `Parent Item` self-relation could not be added. */
	relationError?: string;
}

/**
 * Creates the database under `parent` (page URL or id) from `template` (or the template file
 * `fromTemplate` names; the bundled template by default), then adds its two-way `Parent Item` ⇄
 * `Sub-Items` self-relation in the tool's documented form: both sides in one call, each naming the other.
 * `title` defaults to the template's title.
 */
export async function initTaskGraphDatabase(
	client: ToolCaller,
	input: {
		parent: string;
		title?: string;
		template?: TaskGraphTemplate;
		fromTemplate?: string;
	},
): Promise<TaskGraphDatabase> {
	const pageId = notionPageId(input.parent);
	if (pageId === undefined) throw new Error(`not a Notion page url or id: ${input.parent}`);
	if (input.template !== undefined && input.fromTemplate !== undefined)
		throw new Error("task graph template: pass either template or fromTemplate, not both");
	const template =
		input.template === undefined
			? loadTaskGraphTemplate(input.fromTemplate)
			: parseTaskGraphTemplate(input.template);
	const reply = await client.call("notion-create-database", {
		parent: { page_id: pageId },
		title: input.title ?? template.title,
		schema: taskGraphDdl(template),
	});
	// The reply is Markdown (or JSON wrapping it) naming the new data source as `<data-source url="{{collection://…}}">`.
	const text = typeof reply === "string" ? reply : (JSON.stringify(reply) ?? "");
	const top = typeof reply === "object" && reply !== null && "url" in reply ? reply.url : undefined;
	const url =
		typeof top === "string" && top.startsWith("https://") ? top : text.match(DATABASE_URL_RE)?.[1];
	const found = text.match(DATA_SOURCE_RE)?.[1];
	if (found === undefined) {
		throw new Error(
			`notion-create-database: the reply names no collection:// data source${url ? ` (database ${url})` : ""}`,
		);
	}
	const id = dashed(found);
	let relationError: string | undefined;
	try {
		await client.call("notion-update-data-source", {
			data_source_id: id,
			statements: taskGraphRelationStatements(id, template),
		});
	} catch (error) {
		// reason: the failure is kept in relationError and returned to the caller; the relation is optional.
		relationError = error instanceof Error ? error.message : String(error);
	}
	return { dataSourceUrl: `collection://${id}`, url, relationError };
}

/**
 * Sets `notion.dataSourceUrl` in the JSON config at `path`, keeping every other key, as 2-space JSON;
 * creates the file and its directory. Throws, leaving the file untouched, when it is not a JSON object.
 */
export function writeNotionConfig(
	path: string,
	dataSourceUrl: string,
	fs?: AtomicWriteOptions["fs"],
): void {
	const text = existsSync(path) ? readFileSync(path, "utf8") : "";
	let config: unknown = {};
	if (text.trim()) {
		try {
			config = JSON.parse(text);
		} catch {
			// reason: unparsable text is not an object; the throw below reports the file, not the parse error text.
			config = undefined;
		}
	}
	if (typeof config !== "object" || config === null || Array.isArray(config)) {
		throw new Error(`cannot update ${path}: it is not a JSON object`);
	}
	const { notion } = config as { notion?: unknown };
	const next = {
		...config,
		notion: {
			...(typeof notion === "object" && notion !== null && !Array.isArray(notion) ? notion : {}),
			dataSourceUrl,
		},
	};
	mkdirSync(dirname(path), { recursive: true });
	// The config can hold tokens: keep an existing file's mode, and create a new one owner-only.
	const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
	writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`, { mode, fs });
}
