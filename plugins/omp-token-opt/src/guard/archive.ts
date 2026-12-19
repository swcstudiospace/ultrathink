import { readFileSync, statSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { ArchiveLink } from "./types.ts";

const MAX_TAR = 64 * 1024 * 1024;
const MAX_FILE = 128 * 1024 * 1024;
const text = new TextDecoder();

/** NUL-terminated string field. */
function cstr(b: Uint8Array, off: number, len: number): string {
	const stop = Math.min(off + len, b.length);
	let end = off;
	while (end < stop && b[end] !== 0) end++;
	return text.decode(b.subarray(off, end));
}

/** Numeric tar field: octal text, or base-256 when the high bit of the first byte is set. */
function num(b: Uint8Array, off: number, len: number): number | null {
	if (((b[off] ?? 0) & 0x80) !== 0) {
		let v = (b[off] ?? 0) & 0x7f;
		for (let k = 1; k < len; k++) v = v * 256 + (b[off + k] ?? 0);
		return Number.isSafeInteger(v) ? v : null;
	}
	const s = cstr(b, off, len).trim();
	if (s === "") return 0;
	return /^[0-7]+$/.test(s) ? Number.parseInt(s, 8) : null;
}

function pax(data: Uint8Array): Record<string, string> {
	const out: Record<string, string> = {};
	let pos = 0;
	while (pos < data.length) {
		const space = data.indexOf(0x20, pos);
		const len =
			space < 0 ? Number.NaN : Number.parseInt(text.decode(data.subarray(pos, space)), 10);
		if (!(len > 0)) break;
		const record = text.decode(data.subarray(space + 1, pos + len - 1));
		const eq = record.indexOf("=");
		if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
		pos += len;
	}
	return out;
}

function tarLinks(b: Uint8Array): ArchiveLink[] | null {
	const links: ArchiveLink[] = [];
	let headers = 0;
	let longName: string | null = null;
	let longLink: string | null = null;
	let ext: Record<string, string> = {};
	for (let off = 0; off + 512 <= b.length; ) {
		const h = b.subarray(off, off + 512);
		if (h.every((x) => x === 0)) break;
		const stored = num(h, 148, 8);
		let sum = 0;
		for (let k = 0; k < 512; k++) sum += k >= 148 && k < 156 ? 32 : (h[k] ?? 0);
		if (stored === null || sum !== stored) return null;
		const size = num(h, 124, 12);
		if (size === null || off + 512 + size > b.length) return null;
		headers++;
		const type = String.fromCharCode(h[156] || 0x30);
		const data = b.subarray(off + 512, off + 512 + size);
		if (type === "L") longName = cstr(data, 0, data.length);
		else if (type === "K") longLink = cstr(data, 0, data.length);
		else if (type === "x") ext = pax(data);
		else if (type !== "g") {
			if (type === "1" || type === "2") {
				const prefix = cstr(h, 257, 5) === "ustar" ? cstr(h, 345, 155) : "";
				const own = cstr(h, 0, 100);
				links.push({
					member: ext.path ?? longName ?? (prefix ? `${prefix}/${own}` : own),
					kind: type === "2" ? "symlink" : "hardlink",
					target: ext.linkpath ?? longLink ?? cstr(h, 157, 100),
				});
			}
			longName = longLink = null;
			ext = {};
		}
		off += 512 + Math.ceil(size / 512) * 512;
	}
	return headers > 0 ? links : null;
}

function zipLinks(b: Uint8Array): ArchiveLink[] | null {
	const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
	let eocd = -1;
	for (let k = b.length - 22; k >= Math.max(0, b.length - 22 - 65535); k--) {
		if (v.getUint32(k, true) === 0x06054b50) {
			eocd = k;
			break;
		}
	}
	if (eocd < 0) return null;
	const count = v.getUint16(eocd + 10, true);
	let at = v.getUint32(eocd + 16, true);
	if (count === 0xffff || at === 0xffffffff) return null;
	const links: ArchiveLink[] = [];
	for (let n = 0; n < count; n++) {
		if (at + 46 > b.length || v.getUint32(at, true) !== 0x02014b50) return null;
		const madeBy = v.getUint16(at + 4, true) >> 8;
		const method = v.getUint16(at + 10, true);
		const size = v.getUint32(at + 24, true);
		const nameLen = v.getUint16(at + 28, true);
		const skip = nameLen + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
		const attrs = v.getUint32(at + 38, true);
		const local = v.getUint32(at + 42, true);
		if (size === 0xffffffff || local === 0xffffffff) return null;
		const member = text.decode(b.subarray(at + 46, at + 46 + nameLen));
		if (madeBy === 3 && ((attrs >>> 16) & 0o170000) === 0o120000) {
			let target = "";
			if (method === 0 && local + 30 <= b.length && v.getUint32(local, true) === 0x04034b50) {
				const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
				if (start + size > b.length) return null;
				target = text.decode(b.subarray(start, start + size));
			}
			links.push({ member, kind: "symlink", target });
		}
		at += 46 + skip;
	}
	return links;
}

/**
 * Symlink and hardlink members of a tar, gzip-wrapped tar or zip, read in-process: no extractor runs. `null` when the format is unrecognised,
 * truncated, over the size cap or malformed. A symlink zip member that cannot be read (compressed) has target `""`.
 */
export function listLinks(bytes: Uint8Array): ArchiveLink[] | null {
	try {
		let b = bytes;
		if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b)
			b = gunzipSync(b, { maxOutputLength: MAX_TAR });
		if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b) return zipLinks(b);
		return tarLinks(b);
	} catch {
		return null;
	}
}

/** `listLinks` of the file at `path`; `null` when it is missing, unreadable or larger than 128 MiB. */
export function readArchiveLinks(path: string): ArchiveLink[] | null {
	try {
		if (statSync(path).size > MAX_FILE) return null;
		return listLinks(readFileSync(path));
	} catch {
		return null;
	}
}
