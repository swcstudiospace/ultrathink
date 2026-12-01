// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig, userConfigPath } from "../config.ts";
import {
	BUNDLED_TASK_GRAPH_TEMPLATE_PATH,
	initTaskGraphDatabase,
	loadTaskGraphTemplate,
	notionPageId,
	parseTaskGraphTemplate,
	taskGraphDdl,
	taskGraphRelationStatements,
	taskGraphTemplate,
	type TaskGraphTemplate,
	writeNotionConfig,
} from "./notion-db.ts";
import { makeTempDir } from "../../services/ultrathink/test.helpers.ts";

const PAGE = "0123456789abcdef0123456789abcdef";
const PAGE_ID = "01234567-89ab-cdef-0123-456789abcdef";
const DS = "0f2c6a1e-3b4d-4c5e-8f90-a1b2c3d4e5f6";
const DB_URL = "https://www.notion.so/9a8b7c6d5e4f40312a1b2c3d4e5f6a7b";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	return makeTempDir("ut-notion-db-", dirs);
}

function fakeNotion(reply: (name: string) => unknown) {
	const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
	const client = {
		async call(name: string, args: Record<string, unknown>): Promise<unknown> {
			calls.push({ name, args });
			return reply(name);
		},
	};
	return { calls, client };
}

describe("taskGraphDdl", () => {
	test("declares exactly the properties the planner and ultrathink-sync write, each with its Notion type", () => {
		const columns: Record<string, string> = {
			Item: "TITLE",
			Level: "SELECT('Task':blue, 'Issue':purple, 'Sub-Issue':gray)",
			Status:
				"SELECT('Planning':gray, 'Implementing':blue, 'Blocked':orange, 'Failed':red, 'Done':green, 'Merged':purple)",
			"Linear State":
				"SELECT('Backlog':gray, 'Todo':blue, 'In Progress':yellow, 'In Review':orange, 'Done':green, 'Canceled':red)",
			"Graph ID": "RICH_TEXT",
			Description: "RICH_TEXT",
			"Uplifted Prompt": "RICH_TEXT",
			Agent: "RICH_TEXT",
			Thought: "RICH_TEXT",
			Step: "NUMBER",
			"Linear URL": "URL",
			"Issue ID": "RICH_TEXT",
			Repo: "RICH_TEXT",
			Branch: "RICH_TEXT",
			"PR URL": "URL",
			"PR #": "NUMBER",
			"PR State": "SELECT('Open':blue, 'Approved':green, 'Merged':purple)",
			Checks: "SELECT('Pending':gray, 'Passing':green, 'Failing':red, 'Blocked':orange)",
			Reviewers: "RICH_TEXT",
			Completed: "DATE",
		};
		const ddl = taskGraphDdl();
		expect(ddl).toStartWith("CREATE TABLE (");
		expect(ddl).toEndWith(")");
		for (const [name, type] of Object.entries(columns)) expect(ddl).toContain(`"${name}" ${type}`);
		const declared = [...ddl.matchAll(/"([^"]+)" [A-Z_]+/g)].map((match) => match[1]);
		expect(declared.sort()).toEqual(Object.keys(columns).sort());
	});
});

describe("taskGraphTemplate", () => {
	test("the bundled template file matches the schema notion init builds, so they cannot drift", () => {
		const bundled = JSON.parse(readFileSync(BUNDLED_TASK_GRAPH_TEMPLATE_PATH, "utf8")) as unknown;
		expect(bundled).toEqual(taskGraphTemplate());
		expect(loadTaskGraphTemplate()).toEqual(taskGraphTemplate());
		expect(loadTaskGraphTemplate(BUNDLED_TASK_GRAPH_TEMPLATE_PATH)).toEqual(taskGraphTemplate());
		expect(taskGraphDdl(loadTaskGraphTemplate())).toBe(taskGraphDdl());
		expect(taskGraphRelationStatements(DS, loadTaskGraphTemplate())).toBe(
			taskGraphRelationStatements(DS),
		);
		expect(taskGraphRelationStatements(DS)).toBe(
			`ADD COLUMN "Parent Item" RELATION('${DS}', DUAL 'Sub-Items' 'subitems'); ADD COLUMN "Sub-Items" RELATION('${DS}', DUAL 'Parent Item' 'parentitem')`,
		);
	});

	test("captures the Parent Item self-relation and the required Item/Level/Graph ID fields", () => {
		const template = taskGraphTemplate();
		expect(template.title).toBe("Agent Task Graph");
		expect(template.requiredProperties).toEqual(["Item", "Level", "Graph ID"]);
		expect(template.relations).toEqual([
			{
				name: "Parent Item",
				type: "RELATION",
				target: "self",
				slug: "parentitem",
				syncedProperty: { name: "Sub-Items", slug: "subitems" },
			},
		]);
		const byName = new Map(template.properties.map((property) => [property.name, property]));
		expect(byName.get("Item")).toEqual({ name: "Item", type: "TITLE", required: true });
		expect(byName.get("Level")?.type).toBe("SELECT");
		expect(byName.get("Level")?.options?.map((option) => option.name)).toEqual([
			"Task",
			"Issue",
			"Sub-Issue",
		]);
		expect(byName.get("Graph ID")).toEqual({ name: "Graph ID", type: "RICH_TEXT", required: true });
	});

	test.each([
		[
			"Graph ID is not required",
			(template: TaskGraphTemplate) => {
				template.requiredProperties = ["Item", "Level"];
				for (const property of template.properties)
					property.required = property.name !== "Graph ID";
			},
			'must include "Graph ID"',
		],
		[
			"Level lacks Sub-Issue",
			(template: TaskGraphTemplate) => {
				const level = template.properties.find((property) => property.name === "Level");
				if (level?.options)
					level.options = level.options.filter((option) => option.name !== "Sub-Issue");
			},
			'"Level" must have a "Sub-Issue" option',
		],
		[
			"the relation is not to self",
			(template: TaskGraphTemplate) => {
				const relation: { target: string } = template.relations[0];
				relation.target = "another database";
			},
			'"Parent Item" RELATION to self',
		],
		[
			"a required flag disagrees with requiredProperties",
			(template: TaskGraphTemplate) => {
				const item = template.properties.find((property) => property.name === "Item");
				if (item) item.required = false;
			},
			"required flag disagrees",
		],
	])("parseTaskGraphTemplate rejects a template where %s", (_label, mutate, message) => {
		const template = taskGraphTemplate();
		mutate(template);
		expect(() => parseTaskGraphTemplate(template)).toThrow(message);
	});

	test("loadTaskGraphTemplate names a missing or malformed file", () => {
		const dir = tempDir();
		expect(() => loadTaskGraphTemplate(join(dir, "missing.json"))).toThrow(
			"task graph template not found:",
		);
		const bad = join(dir, "bad.json");
		writeFileSync(bad, "{not json");
		expect(() => loadTaskGraphTemplate(bad)).toThrow("not valid JSON");
	});
});

describe("notionPageId", () => {
	test.each([
		[`https://www.notion.so/acme/Agent-Command-Center-${PAGE}?pvs=4`, PAGE_ID],
		[`https://www.notion.so/${PAGE}#${"f".repeat(32)}`, PAGE_ID],
		[`https://app.notion.com/p/${PAGE}`, PAGE_ID],
		[`https://acme.notion.site/Home-${PAGE.toUpperCase()}/`, PAGE_ID],
		[`www.notion.so/${PAGE}`, PAGE_ID],
		[` ${PAGE_ID} `, PAGE_ID],
		[PAGE, PAGE_ID],
	])("%s", (input, expected) => {
		expect(notionPageId(input)).toBe(expected);
	});

	test.each(["https://www.notion.so/acme", "Home", `${PAGE}0`, `Home-${PAGE.slice(1)}`, ""])(
		"%p has no page id",
		(input) => {
			expect(notionPageId(input)).toBeUndefined();
		},
	);
});

describe("initTaskGraphDatabase", () => {
	const created = `Created the database.\n<database url="{{${DB_URL}}}">\n<data-source url="{{collection://${DS}}}">\n<sqlite-table>CREATE TABLE IF NOT EXISTS "collection://${DS}" (url TEXT UNIQUE)</sqlite-table>\n</data-source>\n</database>`;

	test("creates the database under the parent page, then adds the Parent Item ⇄ Sub-Items self-relation", async () => {
		const { calls, client } = fakeNotion((name) =>
			name === "notion-create-database" ? { result: created } : "Updated the data source.",
		);
		const result = await initTaskGraphDatabase(client, {
			parent: `https://www.notion.so/acme/Agent-Command-Center-${PAGE}?pvs=4`,
			title: "Agent Task Graph",
		});
		expect(calls).toEqual([
			{
				name: "notion-create-database",
				args: { parent: { page_id: PAGE_ID }, title: "Agent Task Graph", schema: taskGraphDdl() },
			},
			{
				name: "notion-update-data-source",
				args: {
					data_source_id: DS,
					statements: `ADD COLUMN "Parent Item" RELATION('${DS}', DUAL 'Sub-Items' 'subitems'); ADD COLUMN "Sub-Items" RELATION('${DS}', DUAL 'Parent Item' 'parentitem')`,
				},
			},
		]);
		expect(result).toEqual({ dataSourceUrl: `collection://${DS}`, url: DB_URL });
	});

	test.each([
		["plain Markdown", created],
		["JSON with a url field", { text: `<data-source url="{{collection://${DS}}}">`, url: DB_URL }],
		["structured content", { dataSources: [{ url: `collection://${DS}` }] }],
		[
			"an undashed upper-case id",
			`<data-source url="collection://${DS.replaceAll("-", "").toUpperCase()}">`,
		],
	])("reads the data source from %s", async (_shape, reply) => {
		const { client } = fakeNotion((name) => (name === "notion-create-database" ? reply : "ok"));
		expect((await initTaskGraphDatabase(client, { parent: PAGE, title: "T" })).dataSourceUrl).toBe(
			`collection://${DS}`,
		);
	});

	test("a reply without a data source fails after the create, naming the database, and adds no relation", async () => {
		const { calls, client } = fakeNotion(() => ({
			result: `Created <database url="{{${DB_URL}}}">`,
		}));
		await expect(initTaskGraphDatabase(client, { parent: PAGE, title: "T" })).rejects.toThrow(
			`(database ${DB_URL})`,
		);
		expect(calls.map((call) => call.name)).toEqual(["notion-create-database"]);
	});

	test("a failed self-relation still returns the created data source, with the error", async () => {
		const { client } = fakeNotion((name) => {
			if (name === "notion-update-data-source")
				throw new Error("notion-update-data-source: relation rejected");
			return `<data-source url="{{collection://${DS}}}">`;
		});
		expect(await initTaskGraphDatabase(client, { parent: PAGE, title: "T" })).toEqual({
			dataSourceUrl: `collection://${DS}`,
			relationError: "notion-update-data-source: relation rejected",
		});
	});

	test("a parent without a page id fails before calling Notion", async () => {
		const { calls, client } = fakeNotion(() => "");
		await expect(
			initTaskGraphDatabase(client, { parent: "https://www.notion.so/acme", title: "T" }),
		).rejects.toThrow("not a Notion page url or id");
		expect(calls).toEqual([]);
	});

	test("creates from a --from-template file, defaulting the title to the template's", async () => {
		const template = taskGraphTemplate();
		template.title = "Org Task Graph";
		template.properties.push({ name: "Team", type: "RICH_TEXT", required: false });
		const path = join(tempDir(), "template.json");
		writeFileSync(path, JSON.stringify(template));
		const { calls, client } = fakeNotion((name) =>
			name === "notion-create-database" ? created : "Updated the data source.",
		);
		await initTaskGraphDatabase(client, { parent: PAGE, fromTemplate: path });
		expect(calls[0]?.args).toEqual({
			parent: { page_id: PAGE_ID },
			title: "Org Task Graph",
			schema: taskGraphDdl(loadTaskGraphTemplate(path)),
		});
		expect(calls[0]?.args.schema).toContain('"Team" RICH_TEXT');
		expect(calls[1]?.args.statements).toBe(taskGraphRelationStatements(DS, template));
	});

	test("a missing template file fails before calling Notion", async () => {
		const { calls, client } = fakeNotion(() => "");
		await expect(
			initTaskGraphDatabase(client, { parent: PAGE, fromTemplate: join(tempDir(), "nope.json") }),
		).rejects.toThrow("task graph template not found:");
		expect(calls).toEqual([]);
	});

	test("passing both a template and fromTemplate fails before calling Notion", async () => {
		const { calls, client } = fakeNotion(() => "");
		await expect(
			initTaskGraphDatabase(client, {
				parent: PAGE,
				template: taskGraphTemplate(),
				fromTemplate: "x.json",
			}),
		).rejects.toThrow("pass either template or fromTemplate, not both");
		expect(calls).toEqual([]);
	});
});

describe("writeNotionConfig", () => {
	test("merges into an existing user config, keeping every other key, as 2-space JSON", () => {
		const path = userConfigPath({ XDG_CONFIG_HOME: tempDir() });
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({
				linear: { team: "Acme" },
				notion: { dataSourceUrl: "collection://old", note: "kept" },
				hitl: { maxQuestions: 1 },
			}),
		);
		writeNotionConfig(path, `collection://${DS}`);
		const expected = {
			linear: { team: "Acme" },
			notion: { dataSourceUrl: `collection://${DS}`, note: "kept" },
			hitl: { maxQuestions: 1 },
		};
		expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify(expected, null, 2)}\n`);
		const config = loadConfig([path]);
		expect(config.notion.dataSourceUrl).toBe(`collection://${DS}`);
		expect(config.linear.team).toBe("Acme");
		expect(config.hitl.maxQuestions).toBe(1);
	});

	test("creates the config directory and file when missing", () => {
		const path = userConfigPath({ XDG_CONFIG_HOME: join(tempDir(), "fresh") });
		writeNotionConfig(path, `collection://${DS}`);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			notion: { dataSourceUrl: `collection://${DS}` },
		});
	});

	test.each(["{ not json", "[1, 2]", "null"])(
		"leaves a config that is not a JSON object untouched: %s",
		(content) => {
			const path = join(tempDir(), "config.json");
			writeFileSync(path, content);
			expect(() => writeNotionConfig(path, `collection://${DS}`)).toThrow("is not a JSON object");
			expect(readFileSync(path, "utf8")).toBe(content);
		},
	);

	test.each([0o600, 0o640])("keeps an existing config's mode of %o", (mode) => {
		const path = join(tempDir(), "config.json");
		writeFileSync(path, JSON.stringify({ linear: { team: "Acme" } }), { mode });
		chmodSync(path, mode);
		writeNotionConfig(path, `collection://${DS}`);
		expect(statSync(path).mode & 0o777).toBe(mode);
		const config = JSON.parse(readFileSync(path, "utf8"));
		expect(config.notion.dataSourceUrl).toBe(`collection://${DS}`);
	});

	test("creates a new config owner-only, since it can hold tokens", () => {
		const path = userConfigPath({ XDG_CONFIG_HOME: join(tempDir(), "fresh") });
		writeNotionConfig(path, `collection://${DS}`);
		expect(statSync(path).mode & 0o777).toBe(0o600);
	});

	test("a failed rename leaves no temp file in the config directory and the config as it was", () => {
		const dir = tempDir();
		const path = join(dir, "config.json");
		writeFileSync(path, JSON.stringify({ linear: { team: "Acme" } }));
		const fs = {
			renameSync: () => {
				throw new Error("rename refused");
			},
		};
		expect(() => writeNotionConfig(path, `collection://${DS}`, fs)).toThrow("rename refused");
		expect(readdirSync(dir)).toEqual(["config.json"]);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ linear: { team: "Acme" } });
	});
});
