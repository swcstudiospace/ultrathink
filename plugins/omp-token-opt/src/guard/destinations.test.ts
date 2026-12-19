import { describe, expect, test } from "bun:test";
import { extraction, writeDestinations } from "./destinations.ts";
import type { Segment, Word } from "./types.ts";

/** `seg('cp -t /d a b')`; a word spelled `?name` is dynamic; `>file` words become redirects. */
function seg(line: string): Segment {
	const argv: Word[] = [];
	const redirects: Word[] = [];
	for (const t of line.split(" ")) {
		const w = { text: t.replace(/^[>?]/, ""), dynamic: t.startsWith("?") };
		(t.startsWith(">") ? redirects : argv).push(w);
	}
	return { argv, redirects, base: "/w" };
}
const dest = (line: string) =>
	writeDestinations(seg(line)).map((d) => (d.word.dynamic ? `?${d.word.text}` : d.word.text));

describe("writeDestinations", () => {
	test("cp/install/ln write the last operand or the -t directory; mv also removes its sources", () => {
		expect(dest("cp a b")).toEqual(["b"]);
		expect(dest("cp -r a b c")).toEqual(["c"]);
		expect(dest("cp -t /d a b")).toEqual(["/d"]);
		expect(dest("cp --target-directory=/d a b")).toEqual(["/d"]);
		expect(dest("install -m 755 a /d/b")).toEqual(["/d/b"]);
		expect(dest("ln -sf a link")).toEqual(["link"]);
		expect(dest("mv a b")).toEqual(["a", "b"]);
		expect(dest("cp a ?x")).toEqual(["?x"]);
	});

	test("tee, rm, touch and friends: every operand; chmod and chown skip the mode/owner", () => {
		expect(dest("tee -a f1 f2")).toEqual(["f1", "f2"]);
		expect(dest("rm -rf d1 d2")).toEqual(["d1", "d2"]);
		expect(dest("chmod +x f")).toEqual(["f"]);
		expect(dest("chown root:root f g")).toEqual(["f", "g"]);
		expect(dest("truncate -s 0 f")).toEqual(["f"]);
	});

	test("redirects always count, dd reads of=", () => {
		expect(dest("echo hi >x")).toEqual(["x"]);
		expect(dest("dd if=a of=b")).toEqual(["b"]);
		expect(dest("ls -la")).toEqual([]);
		expect(dest("cat file")).toEqual([]);
	});

	test("in-place editors: files only, and only with -i", () => {
		expect(dest("sed -i s/a/b/ f")).toEqual(["f"]);
		expect(dest("sed -i.bak s/a/b/ f g")).toEqual(["f", "g"]);
		expect(dest("sed -i -e s/a/b/ f")).toEqual(["f"]);
		expect(dest("sed -ni s/a/b/p f")).toEqual(["f"]);
		expect(dest("sed s/a/b/ f")).toEqual([]);
		expect(dest("perl -pi -e s/a/b/ f")).toEqual(["f"]);
		expect(dest("perl -e print")).toEqual([]);
	});

	test("patch names its file, the base directory when the body names it, and -o", () => {
		expect(dest("patch f")).toEqual(["f"]);
		expect(dest("patch -p1")).toEqual(["."]);
		expect(dest("patch -d /d f")).toEqual(["/d/f"]);
		expect(dest("patch -o out f")).toEqual(["out", "f"]);
	});

	test("download tools write -o / -O / -P, or the base directory", () => {
		expect(dest("curl -o out url")).toEqual(["out"]);
		expect(dest("curl -sSL url")).toEqual([]);
		expect(dest("curl -O url")).toEqual(["."]);
		expect(dest("curl -o - url")).toEqual([]);
		expect(dest("wget -O out url")).toEqual(["out"]);
		expect(dest("wget -O - url")).toEqual([]);
		expect(dest("wget -P /d url")).toEqual(["/d"]);
		expect(dest("wget url")).toEqual(["."]);
	});

	test("find writes under its roots only with -delete or a writing -exec", () => {
		expect(dest("find /r -name x")).toEqual([]);
		expect(dest("find /r -name x -delete")).toEqual(["/r"]);
		expect(dest("find /r /s -exec rm {} ;")).toEqual(["/r", "/s"]);
		expect(dest("find /r -exec grep x {} ;")).toEqual([]);
		expect(dest("find -fprint out")).toEqual(["out"]);
	});

	test("xargs feeding a write command has unknowable destinations; a reading one is fine", () => {
		expect(dest("xargs cp -t /d")).toEqual(["?<unknown>"]);
		expect(dest("xargs -a list rm")).toEqual(["?<unknown>"]);
		expect(dest("xargs -n1 grep x")).toEqual([]);
		expect(dest("xargs")).toEqual([]);
	});
});

describe("extraction", () => {
	const ex = (line: string) => {
		const e = extraction(seg(line));
		return e && { archive: e.archive?.text ?? null, dest: e.dest?.text ?? null };
	};
	test("tar in old and new style, with and without -C", () => {
		expect(ex("tar xzf a.tgz -C /d")).toEqual({ archive: "a.tgz", dest: "/d" });
		expect(ex("tar -xf a.tar")).toEqual({ archive: "a.tar", dest: null });
		expect(ex("tar --extract --file=a.tar --directory=/d")).toEqual({
			archive: "a.tar",
			dest: "/d",
		});
		expect(ex("tar xf -")).toEqual({ archive: null, dest: null });
		expect(ex("tar czf a.tgz dir")).toBeNull();
		expect(ex("tar tf a.tar")).toBeNull();
	});
	test("unzip, 7z and cpio", () => {
		expect(ex("unzip -d out a.zip")).toEqual({ archive: "a.zip", dest: "out" });
		expect(ex("unzip -l a.zip")).toBeNull();
		expect(ex("7z x a.7z -o/d")).toEqual({ archive: "a.7z", dest: "/d" });
		expect(ex("7z l a.7z")).toBeNull();
		expect(ex("cpio -i -I a.cpio")).toEqual({ archive: "a.cpio", dest: null });
		expect(ex("ls")).toBeNull();
	});
});
