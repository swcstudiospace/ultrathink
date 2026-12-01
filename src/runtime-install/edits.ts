// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Keyed edits: small reversible changes to a config file the installer does not own. A JSON edit sets one key path;
 * a JSON-append edit appends one value to the array at a key path only when an entry for it is absent, so existing
 * entries are never clobbered; a block edit owns the lines between a BEGIN and an END marker comment (TOML and
 * other `#` comment formats). All are pure text transforms. `applyEdit` returns the new text plus a record with
 * what undoing needs; `revertEdit` undoes exactly that and gives up (undefined) when the user has changed the
 * edit since, so a revert never overwrites their work.
 */
import { isRecord } from "../shared.ts";

export type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| { readonly [key: string]: JsonValue };

export type KeyedEdit =
	| {
			readonly kind: "json";
			/** Path relative to the config root. */
			readonly file: string;
			readonly key: readonly string[];
			readonly value: JsonValue;
	  }
	| {
			readonly kind: "json-append";
			/** Path relative to the config root. */
			readonly file: string;
			/** Key path of the array to append to; the array and its parents are created when absent. */
			readonly key: readonly string[];
			readonly value: JsonValue;
			/**
			 * Object entries are the same entry when their values at this key are equal, and a string entry is
			 * the same as an object entry whose value at this key is that string (a plugin's `package`, say).
			 * Without it, entries match only by structural equality.
			 */
			readonly matchKey?: string;
	  }
	| {
			readonly kind: "block";
			readonly file: string;
			/** Kebab-case id naming the block. */
			readonly id: string;
			readonly body: string;
	  }
	| {
			readonly kind: "hook";
			readonly file: string;
			/** Hook event name, e.g. "UserPromptSubmit". */
			readonly event: string;
			/** Absolute command the hook runs. */
			readonly command: string;
			/** Active execution timeout in seconds. */
			readonly timeout: number;
	  };

/** What applying an edit changed, kept in the manifest so the edit can be undone exactly. */
export type EditRecord =
	| {
			readonly kind: "json";
			readonly file: string;
			readonly key: readonly string[];
			/** The value the edit wrote. */
			readonly value: JsonValue;
			/** The value the key held before; absent when the key did not exist. */
			readonly previous?: JsonValue;
			/** How many leading key segments existed before the edit (the key length when the key itself did). */
			readonly existing: number;
	  }
	| {
			readonly kind: "json-append";
			readonly file: string;
			readonly key: readonly string[];
			/** The value the edit appended (or would have appended, when it was already there). */
			readonly value: JsonValue;
			readonly matchKey?: string;
			/** Whether applying added the value; false when an entry for it was already present, so a revert leaves it. */
			readonly added: boolean;
			/** How many leading key segments existed before the edit (the key length when the array itself did). */
			readonly existing: number;
	  }
	| { readonly kind: "block"; readonly file: string; readonly id: string }
	| {
			readonly kind: "hook";
			readonly file: string;
			readonly event: string;
			readonly command: string;
			readonly timeout: number;
			/** How many leading segments of `hooks.<event>` existed before the edit. */
			readonly existing: number;
			/** True when apply added the command; false when it was already registered. */
			readonly added: boolean;
	  };

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function applyEdit(
	text: string | undefined,
	edit: KeyedEdit,
): { readonly text: string; readonly record: EditRecord } {
	if (edit.kind === "json") return applyJson(text, edit);
	if (edit.kind === "json-append") return applyJsonAppend(text, edit);
	if (edit.kind === "hook") return applyHook(text, edit);
	return applyBlock(text, edit);
}

/** The text with the edit undone, or undefined when the edit is gone or its value was changed since. */
export function revertEdit(text: string, record: EditRecord): string | undefined {
	if (record.kind === "json") return revertJson(text, record);
	if (record.kind === "json-append") return revertJsonAppend(text, record);
	if (record.kind === "hook") return revertHook(text, record);
	return revertBlock(text, record);
}

/** True for text with nothing left in it: a created config file whose last edit was undone. */
export function isEmptyConfig(text: string): boolean {
	const trimmed = text.trim();
	return trimmed === "" || trimmed === "{}";
}

function parseObject(text: string | undefined, file: string): Record<string, unknown> {
	if (text === undefined || text.trim() === "") return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(`${file} is not plain JSON (comments are not supported): ${reason}`);
	}
	if (!isRecord(parsed)) throw new Error(`${file} does not hold a JSON object`);
	assertExactNumbers(parsed, file);
	return parsed;
}

/**
 * Throws when a number would not survive JSON.parse then JSON.stringify unchanged: NaN and the infinities serialize as
 * null, and an integer past the safe range keeps only some of its digits. Decimals with more than 17 significant digits
 * are still rounded silently; catching those needs a check of the source text.
 */
function assertExactNumbers(value: unknown, file: string): void {
	if (typeof value === "number") {
		if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
			throw new Error(
				`${file}: refusing to rewrite the number ${value}, which JSON cannot round-trip exactly`,
			);
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) assertExactNumbers(item, file);
	} else if (isRecord(value)) {
		for (const item of Object.values(value)) assertExactNumbers(item, file);
	}
}

function serialize(root: Record<string, unknown>, original: string | undefined): string {
	const indent = /^([ \t]+)\S/m.exec(original ?? "")?.[1];
	const space = indent === undefined ? 2 : indent.startsWith("\t") ? "\t" : indent.length;
	const newline = original === undefined || original.endsWith("\n") ? "\n" : "";
	return `${JSON.stringify(root, null, space)}${newline}`;
}

function applyJson(
	text: string | undefined,
	edit: Extract<KeyedEdit, { kind: "json" }>,
): { readonly text: string; readonly record: EditRecord } {
	const { key, file } = edit;
	const leaf = key[key.length - 1];
	if (leaf === undefined || key.includes("__proto__")) {
		throw new Error(`${file}: the JSON edit key must be a non-empty path without __proto__`);
	}
	const root = parseObject(text, file);
	assertExactNumbers(edit.value, file);
	let node = root;
	let creating = false;
	let existing = 0;
	for (const segment of key.slice(0, -1)) {
		const child = node[segment];
		if (!creating && child !== undefined) {
			if (!isRecord(child)) throw new Error(`${file}: ${key.join(".")} runs through a non-object`);
			node = child;
			existing += 1;
			continue;
		}
		creating = true;
		const created: Record<string, unknown> = {};
		node[segment] = created;
		node = created;
	}
	const had = !creating && Object.hasOwn(node, leaf);
	const previous = had ? (node[leaf] as JsonValue) : undefined;
	node[leaf] = edit.value;
	const record: EditRecord = {
		kind: "json",
		file,
		key,
		value: edit.value,
		...(had ? { previous } : {}),
		existing: had ? key.length : existing,
	};
	return { text: serialize(root, text), record };
}

function revertJson(
	text: string,
	record: Extract<EditRecord, { kind: "json" }>,
): string | undefined {
	let root: Record<string, unknown>;
	try {
		root = parseObject(text, record.file);
	} catch {
		return undefined;
	}
	const { key, existing } = record;
	const chain: Record<string, unknown>[] = [root];
	for (const segment of key.slice(0, -1)) {
		const child = chain[chain.length - 1]?.[segment];
		if (!isRecord(child)) return undefined;
		chain.push(child);
	}
	const leaf = key[key.length - 1];
	const holder = chain[chain.length - 1];
	if (leaf === undefined || holder === undefined || !Object.hasOwn(holder, leaf)) return undefined;
	if (!sameJson(holder[leaf], record.value)) return undefined;
	if (existing === key.length) {
		holder[leaf] = record.previous;
	} else {
		Reflect.deleteProperty(holder, leaf);
		for (let depth = key.length - 1; depth > existing; depth--) {
			const container = chain[depth];
			const parent = chain[depth - 1];
			const name = key[depth - 1];
			if (container === undefined || parent === undefined || name === undefined) break;
			if (Object.keys(container).length > 0) break;
			Reflect.deleteProperty(parent, name);
		}
	}
	return serialize(root, text);
}
function applyJsonAppend(
	text: string | undefined,
	edit: Extract<KeyedEdit, { kind: "json-append" }>,
): { readonly text: string; readonly record: EditRecord } {
	const { key, file } = edit;
	const leaf = key[key.length - 1];
	if (leaf === undefined || key.includes("__proto__")) {
		throw new Error(`${file}: the JSON edit key must be a non-empty path without __proto__`);
	}
	const root = parseObject(text, file);
	assertExactNumbers(edit.value, file);
	let node = root;
	let creating = false;
	let existing = 0;
	for (const segment of key.slice(0, -1)) {
		const child = node[segment];
		if (!creating && child !== undefined) {
			if (!isRecord(child)) throw new Error(`${file}: ${key.join(".")} runs through a non-object`);
			node = child;
			existing += 1;
			continue;
		}
		creating = true;
		const created: Record<string, unknown> = {};
		node[segment] = created;
		node = created;
	}
	const common = {
		kind: "json-append" as const,
		file,
		key,
		value: edit.value,
		...(edit.matchKey === undefined ? {} : { matchKey: edit.matchKey }),
	};
	const had = !creating && Object.hasOwn(node, leaf);
	if (had) {
		const current = node[leaf];
		if (!Array.isArray(current)) throw new Error(`${file}: ${key.join(".")} is not an array`);
		if (current.some((entry) => entryMatches(entry, edit.value, edit.matchKey))) {
			return {
				text: text ?? serialize(root, text),
				record: { ...common, added: false, existing: key.length },
			};
		}
		node[leaf] = [...current, edit.value];
		return {
			text: serialize(root, text),
			record: { ...common, added: true, existing: key.length },
		};
	}
	node[leaf] = [edit.value];
	return { text: serialize(root, text), record: { ...common, added: true, existing } };
}

function revertJsonAppend(
	text: string,
	record: Extract<EditRecord, { kind: "json-append" }>,
): string | undefined {
	if (!record.added) return text;
	let root: Record<string, unknown>;
	try {
		root = parseObject(text, record.file);
	} catch {
		return undefined;
	}
	const { key, existing } = record;
	const chain: Record<string, unknown>[] = [root];
	for (const segment of key.slice(0, -1)) {
		const child = chain[chain.length - 1]?.[segment];
		if (!isRecord(child)) return undefined;
		chain.push(child);
	}
	const leaf = key[key.length - 1];
	const holder = chain[chain.length - 1];
	if (leaf === undefined || holder === undefined || !Object.hasOwn(holder, leaf)) return undefined;
	const current = holder[leaf];
	if (!Array.isArray(current)) return undefined;
	const index = current.findIndex((entry) => sameJson(entry, record.value));
	if (index < 0) return undefined;
	if (existing === key.length) {
		holder[leaf] = current.filter((_, at) => at !== index);
	} else {
		Reflect.deleteProperty(holder, leaf);
		for (let depth = key.length - 1; depth > existing; depth--) {
			const container = chain[depth];
			const parent = chain[depth - 1];
			const name = key[depth - 1];
			if (container === undefined || parent === undefined || name === undefined) break;
			if (Object.keys(container).length > 0) break;
			Reflect.deleteProperty(parent, name);
		}
	}
	return serialize(root, text);
}

/** An array entry for `value`: structurally equal, or the same `matchKey` identity (a string names an object's key). */
function entryMatches(entry: unknown, value: JsonValue, matchKey: string | undefined): boolean {
	if (sameJson(entry, value)) return true;
	if (matchKey === undefined) return false;
	const identity = (item: unknown): string | undefined => {
		if (typeof item === "string") return item;
		if (isRecord(item) && typeof item[matchKey] === "string") return item[matchKey];
		return undefined;
	};
	const left = identity(entry);
	return left !== undefined && left === identity(value);
}

function sameJson(left: unknown, right: unknown): boolean {
	if (Array.isArray(left) && Array.isArray(right)) {
		return (
			left.length === right.length && left.every((item, index) => sameJson(item, right[index]))
		);
	}
	if (isRecord(left) && isRecord(right)) {
		const keys = Object.keys(left);
		return (
			keys.length === Object.keys(right).length &&
			keys.every((name) => Object.hasOwn(right, name) && sameJson(left[name], right[name]))
		);
	}
	return left === right;
}

/** Groups under `hooks.<event>`: an array of `{ hooks: [...] }` entries (the Codex hooks.json shape). */
function hookGroups(
	root: Record<string, unknown>,
	edit: { file: string; event: string },
): unknown[] | undefined {
	const hooks = root.hooks;
	if (hooks === undefined) return undefined;
	if (!isRecord(hooks)) throw new Error(`${edit.file}: hooks must be an object`);
	const groups = hooks[edit.event];
	if (groups === undefined) return undefined;
	if (!Array.isArray(groups)) throw new Error(`${edit.file}: hooks.${edit.event} must be an array`);
	return groups;
}

function groupHasCommand(groups: readonly unknown[], command: string): boolean {
	return groups.some(
		(group) =>
			isRecord(group) &&
			Array.isArray(group.hooks) &&
			group.hooks.some((hook) => isRecord(hook) && hook.command === command),
	);
}

function applyHook(
	text: string | undefined,
	edit: Extract<KeyedEdit, { kind: "hook" }>,
): { readonly text: string; readonly record: EditRecord } {
	if (!edit.command || !Number.isFinite(edit.timeout) || edit.timeout <= 0) {
		throw new Error(`${edit.file}: a hook edit needs a command and a positive timeout`);
	}
	const root = parseObject(text, edit.file);
	const hooksExisted = isRecord(root.hooks);
	let groups = hookGroups(root, edit);
	const existing = groups !== undefined ? 2 : hooksExisted ? 1 : 0;
	const base: Extract<EditRecord, { kind: "hook" }> = {
		kind: "hook",
		file: edit.file,
		event: edit.event,
		command: edit.command,
		timeout: edit.timeout,
		existing,
		added: false,
	};
	if (groups !== undefined && groupHasCommand(groups, edit.command)) {
		return { text: text ?? serialize(root, text), record: base };
	}
	if (!isRecord(root.hooks)) root.hooks = {};
	const hooksObj = root.hooks as Record<string, unknown>;
	if (groups === undefined) {
		groups = [];
		hooksObj[edit.event] = groups;
	}
	groups.push({ hooks: [{ type: "command", command: edit.command, timeout: edit.timeout }] });
	return { text: serialize(root, text), record: { ...base, added: true } };
}

function revertHook(
	text: string,
	record: Extract<EditRecord, { kind: "hook" }>,
): string | undefined {
	if (!record.added) return text;
	let root: Record<string, unknown>;
	try {
		root = parseObject(text, record.file);
	} catch {
		return undefined;
	}
	let groups: unknown[] | undefined;
	try {
		groups = hookGroups(root, record);
	} catch {
		return undefined;
	}
	if (groups === undefined) return undefined;
	const index = groups.findIndex(
		(group) =>
			isRecord(group) &&
			Array.isArray(group.hooks) &&
			group.hooks.some((hook) => isRecord(hook) && hook.command === record.command),
	);
	const group = groups[index];
	if (index < 0 || !isRecord(group) || !Array.isArray(group.hooks)) return undefined;
	const kept = group.hooks.filter((hook) => !(isRecord(hook) && hook.command === record.command));
	if (
		kept.length === 0 &&
		Object.keys(group).every((key) => key === "hooks" || key === "matcher")
	) {
		groups.splice(index, 1);
	} else {
		group.hooks = kept;
	}
	if (groups.length === 0) {
		const hooksObj = root.hooks as Record<string, unknown>;
		Reflect.deleteProperty(hooksObj, record.event);
		if (Object.keys(hooksObj).length === 0 && record.existing === 0)
			Reflect.deleteProperty(root, "hooks");
	}
	return serialize(root, text);
}

function applyBlock(
	text: string | undefined,
	edit: Extract<KeyedEdit, { kind: "block" }>,
): { readonly text: string; readonly record: EditRecord } {
	if (!ID_PATTERN.test(edit.id)) {
		throw new Error(`${edit.file}: "${edit.id}" is not a kebab-case id`);
	}
	const original = text ?? "";
	const body = edit.body.replace(/\n+$/, "");
	const block = `${beginMarker(edit.id)}\n${body}\n${endMarker(edit.id)}\n`;
	const found = locateBlock(original, edit.id, edit.file);
	const next = found
		? `${original.slice(0, found.start)}${block}${original.slice(found.end)}`
		: `${original}${original === "" || original.endsWith("\n") ? "" : "\n"}${block}`;
	return { text: next, record: { kind: "block", file: edit.file, id: edit.id } };
}

function revertBlock(
	text: string,
	record: Extract<EditRecord, { kind: "block" }>,
): string | undefined {
	let found: { readonly start: number; readonly end: number } | undefined;
	try {
		found = locateBlock(text, record.id, record.file);
	} catch {
		return undefined;
	}
	return found ? `${text.slice(0, found.start)}${text.slice(found.end)}` : undefined;
}

const beginMarker = (id: string) => `# BEGIN ultrathink-managed:${id}`;
const endMarker = (id: string) => `# END ultrathink-managed:${id}`;

/** Character range of the block, from its BEGIN line through the newline of its END line. */
function locateBlock(
	text: string,
	id: string,
	file: string,
): { readonly start: number; readonly end: number } | undefined {
	let offset = 0;
	let start: number | undefined;
	for (const line of text.split("\n")) {
		const next = offset + line.length + 1;
		const trimmed = line.trimEnd();
		if (start === undefined && trimmed === beginMarker(id)) {
			start = offset;
		} else if (start !== undefined && trimmed === endMarker(id)) {
			return { start, end: Math.min(next, text.length) };
		}
		offset = next;
	}
	if (start !== undefined) throw new Error(`${file}: block "${id}" has no END marker`);
	return undefined;
}
