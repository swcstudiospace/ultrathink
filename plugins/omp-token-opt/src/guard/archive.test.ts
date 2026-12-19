import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { listLinks, readArchiveLinks } from "./archive.ts";

interface TarMember {
	name: string;
	type?: string;
	link?: string;
	data?: string;
	prefix?: string;
}

function put(b: Uint8Array, off: number, s: string): void {
	b.set(new TextEncoder().encode(s), off);
}

function tarBytes(members: TarMember[]): Uint8Array {
	const parts: Uint8Array[] = [];
	for (const m of members) {
		const data = new TextEncoder().encode(m.data ?? "");
		const h = new Uint8Array(512);
		put(h, 0, m.name);
		put(h, 100, "0000644\0");
		put(h, 124, `${data.length.toString(8).padStart(11, "0")}\0`);
		put(h, 156, m.type ?? "0");
		put(h, 157, m.link ?? "");
		put(h, 257, "ustar\0" + "00");
		put(h, 345, m.prefix ?? "");
		h.fill(32, 148, 156);
		put(
			h,
			148,
			`${h
				.reduce((a, x) => a + x, 0)
				.toString(8)
				.padStart(6, "0")}\0 `,
		);
		parts.push(h, data, new Uint8Array((512 - (data.length % 512)) % 512));
	}
	parts.push(new Uint8Array(1024));
	const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

interface ZipEntry {
	name: string;
	data?: string;
	symlink?: boolean;
	method?: number;
}

function zipBytes(entries: ZipEntry[]): Uint8Array {
	const enc = new TextEncoder();
	const local: number[] = [];
	const central: number[] = [];
	const u16 = (n: number) => [n & 255, (n >> 8) & 255];
	const u32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
	for (const e of entries) {
		const name = [...enc.encode(e.name)];
		const data = [...enc.encode(e.data ?? "")];
		const method = e.method ?? 0;
		const offset = local.length;
		local.push(
			...u32(0x04034b50),
			...u16(20),
			...u16(0),
			...u16(method),
			...u16(0),
			...u16(0),
			...u32(0),
			...u32(data.length),
			...u32(data.length),
			...u16(name.length),
			...u16(0),
			...name,
			...data,
		);
		const attrs = ((e.symlink ? 0o120777 : 0o100644) << 16) >>> 0;
		central.push(
			...u32(0x02014b50),
			...u16((3 << 8) | 20),
			...u16(20),
			...u16(0),
			...u16(method),
			...u16(0),
			...u16(0),
			...u32(0),
			...u32(data.length),
			...u32(data.length),
			...u16(name.length),
			...u16(0),
			...u16(0),
			...u16(0),
			...u16(0),
			...u32(attrs),
			...u32(offset),
			...name,
		);
	}
	const eocd = [
		...u32(0x06054b50),
		...u16(0),
		...u16(0),
		...u16(entries.length),
		...u16(entries.length),
		...u32(central.length),
		...u32(local.length),
		...u16(0),
	];
	return Uint8Array.from([...local, ...central, ...eocd]);
}

describe("listLinks: tar", () => {
	test("a symlink member and the file written through it are reported; plain members are not", () => {
		const links = listLinks(
			tarBytes([
				{ name: "l", type: "2", link: "/abs/target" },
				{ name: "l/x", data: "p" },
				{ name: "plain", data: "q" },
			]),
		);
		expect(links).toEqual([{ member: "l", kind: "symlink", target: "/abs/target" }]);
	});
	test("hardlinks, ustar prefix names and archives without links", () => {
		expect(listLinks(tarBytes([{ name: "h", type: "1", link: "x/y", prefix: "pre" }]))).toEqual([
			{ member: "pre/h", kind: "hardlink", target: "x/y" },
		]);
		expect(listLinks(tarBytes([{ name: "a", data: "1" }]))).toEqual([]);
	});
	test("GNU long names and links, and pax linkpath", () => {
		const long = "d/".repeat(70);
		expect(
			listLinks(
				tarBytes([
					{ name: "././@LongLink", type: "L", data: `${long}\0` },
					{ name: "short", type: "2", link: "t" },
				]),
			)?.[0]?.member,
		).toBe(long);
		expect(
			listLinks(
				tarBytes([
					{ name: "././@LongLink", type: "K", data: "/long/target\0" },
					{ name: "s", type: "2", link: "x" },
				]),
			)?.[0]?.target,
		).toBe("/long/target");
		const rec = " linkpath=/p/q\n";
		const body = `${String(rec.length + 2).padStart(2, "0")}${rec}`;
		expect(
			listLinks(
				tarBytes([
					{ name: "PaxHeader", type: "x", data: body },
					{ name: "s", type: "2", link: "x" },
				]),
			)?.[0]?.target,
		).toBe("/p/q");
	});
	test("gzip-wrapped tar", () => {
		expect(listLinks(gzipSync(tarBytes([{ name: "l", type: "2", link: "/t" }])))).toEqual([
			{ member: "l", kind: "symlink", target: "/t" },
		]);
	});
	test("a bad checksum, a truncated member, random bytes and empty input are unverifiable", () => {
		const bad = tarBytes([{ name: "l", type: "2", link: "/t" }]);
		bad[0] = 0x7a;
		expect(listLinks(bad)).toBeNull();
		expect(
			listLinks(tarBytes([{ name: "f", data: "x".repeat(2000) }]).subarray(0, 700)),
		).toBeNull();
		expect(listLinks(Uint8Array.from({ length: 2048 }, (_, i) => (i * 37) & 255))).toBeNull();
		expect(listLinks(new Uint8Array(0))).toBeNull();
	});
});

describe("listLinks: zip", () => {
	test("a stored Unix symlink member is read; regular files are not reported", () => {
		expect(
			listLinks(
				zipBytes([
					{ name: "l", data: "/abs/t", symlink: true },
					{ name: "f", data: "x" },
				]),
			),
		).toEqual([{ member: "l", kind: "symlink", target: "/abs/t" }]);
		expect(listLinks(zipBytes([{ name: "f", data: "x" }]))).toEqual([]);
	});
	test("a compressed symlink member has an unreadable (empty) target", () => {
		expect(listLinks(zipBytes([{ name: "l", data: "zz", symlink: true, method: 8 }]))).toEqual([
			{ member: "l", kind: "symlink", target: "" },
		]);
	});
	test("a truncated zip is unverifiable", () => {
		expect(listLinks(zipBytes([{ name: "f", data: "x" }]).subarray(0, 30))).toBeNull();
	});
});

describe("readArchiveLinks", () => {
	const dir = mkdtempSync(join(tmpdir(), "guard-archive-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	test("reads a file, and a missing path is unverifiable", () => {
		const path = join(dir, "a.tar");
		writeFileSync(path, tarBytes([{ name: "l", type: "2", link: "/t" }]));
		expect(readArchiveLinks(path)).toEqual([{ member: "l", kind: "symlink", target: "/t" }]);
		expect(readArchiveLinks(join(dir, "missing.tar"))).toBeNull();
	});
});
