import { describe, expect, test } from "bun:test";
import { parseSegments } from "./shell.ts";

const ctx = { cwd: "/w", home: "/h", env: { HOME: "/ignored", D: "/not-trusted" } };
const texts = (command: string) =>
	parseSegments(command, ctx).map((s) => s.argv.map((w) => w.text).join(" "));
const dest = (command: string) =>
	parseSegments(command, ctx).map((s) => s.redirects.map((w) => w.text));

describe("parseSegments", () => {
	test("splits on separators and tracks cd per segment", () => {
		const segs = parseSegments("cp a b && cd /x && rm y; cd ../z\nls", ctx);
		expect(segs.map((s) => s.base)).toEqual(["/w", "/w", "/x", "/x", "/z"]);
		expect(texts("cp a b | tee c || rm d & ls")).toEqual(["cp a b", "tee c", "rm d", "ls"]);
	});

	test("cd in a pipeline or a subshell does not leak", () => {
		expect(parseSegments("cd /x | cat; rm y", ctx).map((s) => s.base)).toEqual(["/w", "/w", "/w"]);
		expect(parseSegments("(cd /x; ls); rm y", ctx).map((s) => s.base)).toEqual(["/w", "/x", "/w"]);
	});

	test("a dynamic cd makes later bases unknown until an absolute cd", () => {
		expect(parseSegments("cd $X && rm y && cd /k && rm z", ctx).map((s) => s.base)).toEqual([
			"/w",
			null,
			null,
			"/k",
		]);
		expect(parseSegments("cd $(pwd)/x && rm y", ctx).map((s) => s.base)).toEqual([
			"/w",
			"/w",
			null,
		]);
	});

	test("only same-line assignments, HOME and PWD expand; everything else is dynamic", () => {
		const w = (c: string) => parseSegments(c, ctx).at(-1)?.argv.at(-1);
		expect(w("D=/tmp/q; cp a $D/b")).toEqual({ text: "/tmp/q/b", dynamic: false });
		expect(w("cp a $D/b")?.dynamic).toBe(true);
		expect(w("cp a $HOME/b")).toEqual({ text: "/h/b", dynamic: false });
		expect(w("cd /x && cp a $PWD/b")).toEqual({ text: "/x/b", dynamic: false });
		expect(w("HOME=/tmp/e; cp a ~/b")).toEqual({ text: "/h/b", dynamic: false });
		expect(w("HOME=/tmp/e; cp a $HOME/b")).toEqual({ text: "/tmp/e/b", dynamic: false });
		expect(w("D=/tmp/q cp a $D/b")?.dynamic).toBe(true);
		expect(w("cp a ${HOME:-/tmp}/b")).toEqual({ text: "/h/b", dynamic: false });
		expect(w("cp a ${NOPE:-/tmp}/b")?.dynamic).toBe(true);
		expect(w("cp a $(cat /tmp/df)/b")?.dynamic).toBe(true);
		expect(w("cp a `cat /tmp/df`/b")?.dynamic).toBe(true);
		expect(w("cp a $((1+1))")?.dynamic).toBe(true);
		expect(w("cp a '$(x)'")).toEqual({ text: "$(x)", dynamic: false });
		expect(w("cp a $1")?.dynamic).toBe(true);
	});

	test("substitution bodies are emitted before their command", () => {
		expect(texts("cp a $(cat /tmp/df)/b")).toEqual(["cat /tmp/df", "cp a /b"]);
	});

	test("output redirections are listed, input ones and fd dups are not", () => {
		expect(dest("echo hi >out.txt")).toEqual([["out.txt"]]);
		expect(dest("echo hi > out.txt 2>>err")).toEqual([["out.txt", "err"]]);
		expect(dest("cmd &>all 2>&1 </in")).toEqual([["all"]]);
		expect(dest("cmd >|f >&g")).toEqual([["f", "g"]]);
		expect(dest("> only.txt")).toEqual([["only.txt"]]);
		expect(texts("cat <<EOF\nrm -rf /\nEOF\nls")).toEqual(["cat", "ls"]);
	});

	test("wrappers and prefix assignments are stripped", () => {
		expect(texts("sudo -u root env X=1 cp a b")).toEqual(["cp a b"]);
		expect(texts("nohup nice -n 5 time cp a b")).toEqual(["cp a b"]);
	});

	test("sh -c and eval strings are parsed as commands too", () => {
		expect(texts("bash -c 'cd /x; cp a b'")).toEqual(["bash -c cd /x; cp a b", "cd /x", "cp a b"]);
		expect(parseSegments("bash -c 'cd /x; cp a b'", ctx).map((s) => s.base)).toEqual([
			"/w",
			"/w",
			"/x",
		]);
		expect(texts("eval 'rm y'")).toEqual(["eval rm y", "rm y"]);
		expect(texts('sh -c "$X"')).toEqual(["sh -c $X"]);
	});

	test("malformed input never throws", () => {
		for (const c of [
			"",
			'"',
			"'",
			"$",
			"$(",
			"`",
			"${",
			"<<",
			">",
			"cd",
			"a && ",
			"\\",
			"(((",
			")))",
			"bash -c",
		]) {
			expect(() => parseSegments(c, ctx)).not.toThrow();
		}
	});
});
