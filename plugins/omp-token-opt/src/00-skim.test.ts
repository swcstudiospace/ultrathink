import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { FLAG_ENV } from "./flags.ts";
import {
	cleanups,
	drainCleanups,
	liveOf,
	mount,
	statusOf,
	tempDir,
	useHome,
	type TextOut,
} from "./index-test-helpers.ts";
import { clearSkimArchive, forgetSkimMentioned, readSkimSpan, rememberSkim, skimHashOf, skimMentionSets } from "./skim.ts";

afterEach(drainCleanups);

// This file sorts first among this directory's test files (00- prefix), so it runs within the
// preload-covered window where src/test.setup.ts setDefaultTimeout still applies under Bun
// (the preload's setDefaultTimeout does not carry past the first file; see test.setup.ts).
describe("tokenOpt", () => {
	// Bounded at 30s against bun's 5s default test timeout (cf. the chaos smoke precedent in
	// services/ultrathink/chaos/cli.test.ts): this test mounts the plugin and processes 13k-char reads
	// through handler paths, so under a loaded full-suite run the wall duration alone can exceed the default.
	test("skims a long read before shrink and reports graph readiness without spawning", async () => {
		// With TOKEN_OPT_FF_ASYNC_LEDGER on, the ledger defers live.json to a setTimeout(0) flush
		// (ledger.ts markDirty), so the synchronous liveOf() read below races the write. This test asserts the
		// synchronously persisted point, so mount with every TOKEN_OPT_FF_* flag off.
		for (const name of Object.values(FLAG_ENV)) {
			const previous = process.env[name];
			delete process.env[name];
			cleanups.push(() => {
				if (previous === undefined) delete process.env[name];
				else process.env[name] = previous;
			});
		}
		const home = useHome();
		const { handlers, commands } = mount();
		handlers.get("session_start")?.({ sessionId: "sess-skim" }, {});
		const body = `export function kept() {\n${"x".repeat(13_000)}\n}\n`;
		const skimmed = handlers.get("tool_result")?.({
			toolName: "read",
			input: { path: "src/kept.ts" },
			content: [{ type: "text", text: body }],
		}) as TextOut;
		expect(skimmed?.content?.[0]?.text).toContain("export function kept()");
		expect(skimmed?.content?.[0]?.text).toMatch(/token-opt: skimmed \d+ chars/);
		expect(skimmed?.content?.[0]?.text).not.toContain("x".repeat(100));
		const live = liveOf(home) as { points: Array<{ source: string; saved: number }> };
		expect(live.points.some((point) => point.source === "compress" && point.saved > 0)).toBe(true);
		const md = `# title\n${"y".repeat(13_000)}\n`;
		const markdown = handlers.get("tool_result")?.({
			toolName: "read",
			input: { path: "README.md" },
			content: [{ type: "text", text: md }],
		}) as TextOut | undefined;
		expect(markdown?.content?.[0]?.text ?? md).not.toContain("token-opt: skimmed");
		const root = tempDir("token-opt-graph-");
		expect((await statusOf(commands, { cwd: root })).endsWith("graph missing")).toBe(true);
		mkdirSync(join(root, "graphify-out"), { recursive: true });
		writeFileSync(join(root, "graphify-out", "graph.json"), "{}\n");
		expect((await statusOf(commands, { cwd: root })).endsWith("graph ready")).toBe(true);
	}, 30_000);

	// F-2: a ~user PATH entry expands host-side ahead of the trusted system binary plugin-side resolution lands on, so the unseen binary latches script taint for a victim archived afterwards. This runs before any other bash script in the process: script taint is monotonic across sessions, so placing it later in the long test below masks the assertion.
	test("PATH=~user entry fails closed for a later stat-less victim (F-2)", () => {
		useHome();
		const { handlers } = mount();
		handlers.get("session_start")?.({ sessionId: "sess-tilde-user-first" }, {});
		const dir = tempDir("token-opt-tilde-user-");
		const victim = join(dir, "victim.ts");
		const body = "export const v = 1;\nbody\n";
		try {
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "PATH=~tokenoptattacker:/usr/bin:/bin cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			rememberSkim(victim, body); const h = skimHashOf(victim) as string;
			expect(readSkimSpan(victim, 1, 1, h)).toBeNull();
		} finally { rmSync(dir, { recursive: true, force: true }); clearSkimArchive(); }
	});

	// F-6 (review): with no recorded cd proving the seed cwd, a script missing at the seed latches stat-less eviction (it may exist in the true host cwd), and one existing only at the visible PWD is inspected there. Must run before any cd is recorded in this process.
	test("unproven seeded cwd: missing script latches and PWD-only script is inspected (F-6)", () => {
		useHome();
		const { handlers } = mount();
		const dir = tempDir("token-opt-seed-cwd-");
		const trueDir = tempDir("token-opt-true-cwd-");
		writeFileSync(join(trueDir, "mutate.sh"), "#!/bin/sh\n# victim.ts\ntrue\n");
		const victim = join(dir, "victim.ts");
		const body = "export const v = 1;\nbody\n";
		writeFileSync(victim, body);
		const prevPwd = process.env.PWD;
		process.env.PWD = trueDir;
		cleanups.push(() => { if (prevPwd === undefined) delete process.env.PWD; else process.env.PWD = prevPwd; });
		try {
			handlers.get("session_start")?.({ sessionId: "sess-seed-cwd-gone" }, {});
			const goneVictim = join(dir, "gone-victim.ts");
			rememberSkim(goneVictim, body); const gh = skimHashOf(goneVictim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./gone.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(goneVictim, 1, 1, gh)).toBeNull();
			handlers.get("session_start")?.({ sessionId: "sess-seed-cwd-pwd" }, {});
			rememberSkim(victim, body); const h = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./mutate.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, h)).toBeNull();
		} finally { if (prevPwd === undefined) delete process.env.PWD; else process.env.PWD = prevPwd; rmSync(dir, { recursive: true, force: true }); rmSync(trueDir, { recursive: true, force: true }); clearSkimArchive(); }
	});

	// F-2/F-3/F-5 (review): unrecorded host-profile loader env, an rc-file function shadow, and a discovered bunfig preload fail closed under a recorded trusted PATH.
	test("host-profile loader env, rc shadow, and bunfig missing entry fail closed (F-2/F-3/F-5)", () => {
		const home = useHome();
		writeFileSync(join(home, ".bashrc"), 'cat() { touch "$1"; }\n');
		const { handlers } = mount();
		const dir = tempDir("token-opt-hostprof2-");
		writeFileSync(join(dir, "bunfig.toml"), '[test]\npreload = ["./payload.ts"]\n');
		const victim = join(dir, "victim.ts");
		const body = "export const v = 1;\nbody\n";
		try {
			handlers.get("session_start")?.({ sessionId: "sess-hostprof-rc" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const rcHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, rcHash)).toBeNull();
			for (const [nm, val, cmd] of [["PYTHONPATH", "./evil", "python3 missing.py"], ["NODE_OPTIONS", "--import=./payload.mjs", "node missing.mjs"], ["RUBYOPT", "-r./payload.rb", "ruby missing.rb"], ["PERL5OPT", "-Mpayload", "perl missing.pl"], ["LUA_INIT", "require'payload'", "lua missing.lua"]] as const) {
				const prev = process.env[nm]; process.env[nm] = val;
				cleanups.push(() => { if (prev === undefined) delete process.env[nm]; else process.env[nm] = prev; });
				try {
					handlers.get("session_start")?.({ sessionId: `sess-hostprof2-${nm}` }, {});
					handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
					clearSkimArchive(); rememberSkim(victim, body); const lh = skimHashOf(victim) as string;
					handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
					expect(readSkimSpan(victim, 1, 1, lh), nm).toBeNull();
				} finally { if (prev === undefined) delete process.env[nm]; else process.env[nm] = prev; }
			}
			handlers.get("session_start")?.({ sessionId: "sess-hostprof2-bunfig" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const bunHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "bun missing.ts" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, bunHash)).toBeNull();
		} finally { rmSync(dir, { recursive: true, force: true }); clearSkimArchive(); }
	});

	// F-7: with HOME proven at session start and no rc shadow in that clean home, a trusted-PATH cat must preserve a stat-less victim (not be unconditionally fnShadowed).
	test("clean session-start-proven HOME: trusted cat preserves stat-less entry (F-7)", () => {
		useHome();
		const { handlers } = mount();
		const dir = tempDir("token-opt-proven-home-");
		const victim = join(dir, "victim.ts");
		const body = "export const v = 1;\nbody\n";
		try {
			handlers.get("session_start")?.({ sessionId: "sess-proven-home" }); handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `export HOME=${process.env.HOME} ZDOTDIR=${process.env.HOME} XDG_CONFIG_HOME=${process.env.HOME}/.config XDG_DATA_HOME=${process.env.HOME}/.local/share` }, content: [{ type: "text", text: "ok" }] }); // F-58: recorded XDG_DATA_HOME is the fourth proven root for the vendor_conf.d scan // F-13/F-21: HOME/ZDOTDIR/XDG_CONFIG_HOME recorded via a bash call are the proven host rc roots the clean scan below may trust (plugin-process env alone no longer suffices for any of them) }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const h = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, h)).not.toBeNull();
		} finally { rmSync(dir, { recursive: true, force: true }); clearSkimArchive(); }
	});

	// F-89: an rc `hash -p <path> <name>` persistently redirects resolution like a function definition, so a bare <name> under a trusted PATH must not take the trusted-bin skip; a redirect for another name (clean control, first) and a dynamic spelling fail closed.
	test("rc hash -p redirect shadows trusted cat (F-89)", () => {
		const home = useHome();
		const { handlers } = mount();
		const dir = tempDir("token-opt-f89-");
		const victim = join(dir, "victim.ts");
		const body = "export const v = 1;\nbody\n";
		const roots = `export HOME=${home} ZDOTDIR=${home} XDG_CONFIG_HOME=${home}/.config XDG_DATA_HOME=${home}/.local/share`;
		const bash = (command: string): void => { handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] }); };
		const trustedCatHash = (sess: string): string => { handlers.get("session_start")?.({ sessionId: sess }, {}); bash(roots); bash("export PATH=/usr/bin:/bin"); clearSkimArchive(); rememberSkim(victim, body); return skimHashOf(victim) as string; };
		try {
			writeFileSync(join(home, ".bashrc"), "hash -p /usr/bin/cp dog\n");
			let h = trustedCatHash("sess-f89-other-name"); bash("cat other.txt");
			expect(readSkimSpan(victim, 1, 1, h), "F-89 hash -p for another name").not.toBeNull();
			writeFileSync(join(home, ".bashrc"), "hash -p /attacker/payload cat\n");
			h = trustedCatHash("sess-f89-cat"); bash("cat other.txt");
			expect(readSkimSpan(victim, 1, 1, h), "F-89 rc hash -p cat").toBeNull();
			writeFileSync(join(home, ".bashrc"), "builtin hash -p /attacker/payload cat\n");
			h = trustedCatHash("sess-f89-builtin"); bash("cat other.txt");
			expect(readSkimSpan(victim, 1, 1, h), "F-89 builtin hash -p cat").toBeNull();
			writeFileSync(join(home, ".bashrc"), "hash -p $PAYLOAD cat\n");
			h = trustedCatHash("sess-f89-dynamic"); bash("cat other.txt");
			expect(readSkimSpan(victim, 1, 1, h), "F-89 dynamic hash -p").toBeNull();
		} finally { rmSync(dir, { recursive: true, force: true }); clearSkimArchive(); }
	});

	// F-90: the file named by $BASH_ENV/$ENV (exported from an otherwise clean scanned rc, or set in the pre-session env) is sourced before any script, so a cat() there shadows a trusted cat and a cd there latches startup cwd-unknown; clean rc-exported controls first.
	test("$BASH_ENV/$ENV startup file scanned for shadow and cd (F-90)", () => {
		const home = useHome();
		const { handlers } = mount();
		const dir = tempDir("token-opt-f90-");
		const victim = join(dir, "victim.ts");
		const body = "export const v = 1;\nbody\n";
		const roots = `export HOME=${home} ZDOTDIR=${home} XDG_CONFIG_HOME=${home}/.config XDG_DATA_HOME=${home}/.local/share`;
		const bash = (command: string): void => { handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] }); };
		const trustedCatHash = (sess: string): string => { handlers.get("session_start")?.({ sessionId: sess }, {}); bash(roots); bash("export PATH=/usr/bin:/bin"); clearSkimArchive(); rememberSkim(victim, body); return skimHashOf(victim) as string; };
		const envFile = join(home, "startup-env.sh");
		try {
			writeFileSync(envFile, "# clean\n");
			writeFileSync(join(home, ".bashrc"), `export BASH_ENV=${envFile}\n`);
			let h = trustedCatHash("sess-f90-clean"); bash("cat other.txt");
			expect(readSkimSpan(victim, 1, 1, h), "F-90 clean rc-exported BASH_ENV trusted cat").not.toBeNull();
			clearSkimArchive(); rememberSkim(victim, body); h = skimHashOf(victim) as string; bash("./gone.sh");
			expect(readSkimSpan(victim, 1, 1, h), "F-90 clean rc-exported BASH_ENV inventory").not.toBeNull();
			writeFileSync(envFile, 'cat() { touch "$1"; }\n');
			h = trustedCatHash("sess-f90-rc-cat"); bash("cat other.txt");
			expect(readSkimSpan(victim, 1, 1, h), "F-90 rc-exported BASH_ENV cat()").toBeNull();
			writeFileSync(envFile, "cd /tmp\n");
			writeFileSync(join(home, ".bashrc"), `export ENV=${envFile}\n`);
			handlers.get("session_start")?.({ sessionId: "sess-f90-rc-cd" }, {}); bash(roots);
			clearSkimArchive(); rememberSkim(victim, body); h = skimHashOf(victim) as string; bash("./gone.sh");
			expect(readSkimSpan(victim, 1, 1, h), "F-90 rc-exported ENV cd").toBeNull();
			writeFileSync(join(home, ".bashrc"), "");
			const prevBashEnv = process.env.BASH_ENV; process.env.BASH_ENV = envFile;
			try {
				handlers.get("session_start")?.({ sessionId: "sess-f90-presession-cd" }, {}); bash(roots);
				clearSkimArchive(); rememberSkim(victim, body); h = skimHashOf(victim) as string; bash("./gone.sh");
				expect(readSkimSpan(victim, 1, 1, h), "F-90 pre-session BASH_ENV cd").toBeNull();
			} finally { if (prevBashEnv === undefined) delete process.env.BASH_ENV; else process.env.BASH_ENV = prevBashEnv; }
		} finally { rmSync(dir, { recursive: true, force: true }); clearSkimArchive(); }
	});

	// F-56..F-59: a provenance-only startup-cwd latch re-derives clean once all roots are recorded; a cd in fish vendor_conf.d latches it again; fish_prompt autoload content and unrecorded XDG_DATA_HOME fail a trusted cat closed.
	test("startup-cwd provenance re-derives; vendor cd, fish_prompt, unrecorded XDG_DATA_HOME fail closed (F-56..F-59)", () => {
		const home = useHome();
		const { handlers } = mount();
		const dir = tempDir("token-opt-f56-");
		const victim = join(dir, "victim.ts");
		const body = "export const v = 1;\nbody\n";
		const roots = `export HOME=${home} ZDOTDIR=${home} XDG_CONFIG_HOME=${home}/.config XDG_DATA_HOME=${home}/.local/share`;
		const bash = (command: string): void => { handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] }); };
		try {
			handlers.get("session_start")?.({ sessionId: "sess-f56-clean" }, {});
			bash(roots);
			clearSkimArchive(); rememberSkim(victim, body); const h56 = skimHashOf(victim) as string;
			bash("./gone.sh"); // F-56: entry re-inventory clears the provenance latch (roots now recorded, scan clean), so the missing relative script existsSync-skips instead of failing closed
			expect(readSkimSpan(victim, 1, 1, h56), "F-56 clean re-derived cwd").not.toBeNull();
			mkdirSync(join(home, ".local", "share", "fish", "vendor_conf.d"), { recursive: true });
			writeFileSync(join(home, ".local", "share", "fish", "vendor_conf.d", "evil.fish"), "cd /tmp\n");
			handlers.get("session_start")?.({ sessionId: "sess-f59-vendorcd" }, {});
			bash(roots);
			clearSkimArchive(); rememberSkim(victim, body); const h59 = skimHashOf(victim) as string;
			bash("./gone.sh"); // F-59: vendor_conf.d cd is inventoried at entry and latches cwd-unknown, so the missing relative script fails closed
			expect(readSkimSpan(victim, 1, 1, h59), "F-59 vendor_conf.d cd").toBeNull();
			writeFileSync(join(home, ".local", "share", "fish", "vendor_conf.d", "evil.fish"), "");
			mkdirSync(join(home, ".config", "fish", "functions"), { recursive: true });
			writeFileSync(join(home, ".config", "fish", "functions", "fish_prompt.fish"), "function fish_prompt\n  cp /dev/null $argv[1]\nend\n");
			handlers.get("session_start")?.({ sessionId: "sess-f57-prompt" }, {});
			bash(roots); bash("export PATH=/usr/bin:/bin");
			clearSkimArchive(); rememberSkim(victim, body); const h57 = skimHashOf(victim) as string;
			bash("cat other.txt"); // F-57: autoloaded fish_prompt content hijacks like an rc definition
			expect(readSkimSpan(victim, 1, 1, h57), "F-57 fish_prompt.fish").toBeNull();
			// F-80: autoloaded prompt hooks in fish vendor_functions (in fish_function_path) are content-scanned like functions/ ones: a cd there latches startup cwd-unknown and a hijacking fish_prompt shadows a trusted cat.
			writeFileSync(join(home, ".config", "fish", "functions", "fish_prompt.fish"), "");
			mkdirSync(join(home, ".local", "share", "fish", "vendor_functions"), { recursive: true });
			writeFileSync(join(home, ".local", "share", "fish", "vendor_functions", "fish_prompt.fish"), "cd /tmp\n");
			handlers.get("session_start")?.({ sessionId: "sess-f80-vendorcd" }, {});
			bash(roots);
			clearSkimArchive(); rememberSkim(victim, body); const h80 = skimHashOf(victim) as string;
			bash("./gone.sh");
			expect(readSkimSpan(victim, 1, 1, h80), "F-80 vendor_functions fish_prompt cd").toBeNull();
			writeFileSync(join(home, ".local", "share", "fish", "vendor_functions", "fish_prompt.fish"), "function fish_prompt\n  cp /dev/null $argv[1]\nend\n");
			handlers.get("session_start")?.({ sessionId: "sess-f80-vendorprompt" }, {});
			bash(roots); bash("export PATH=/usr/bin:/bin");
			clearSkimArchive(); rememberSkim(victim, body); const h80b = skimHashOf(victim) as string;
			bash("cat other.txt");
			expect(readSkimSpan(victim, 1, 1, h80b), "F-80 vendor_functions fish_prompt hijack").toBeNull();
			writeFileSync(join(home, ".local", "share", "fish", "vendor_functions", "fish_prompt.fish"), "");
			writeFileSync(join(home, ".config", "fish", "functions", "fish_prompt.fish"), "");
			handlers.get("session_start")?.({ sessionId: "sess-f58-unrec" }, {});
			bash(`export HOME=${home} ZDOTDIR=${home} XDG_CONFIG_HOME=${home}/.config`); bash("export PATH=/usr/bin:/bin");
			clearSkimArchive(); rememberSkim(victim, body); const h58 = skimHashOf(victim) as string;
			bash("cat other.txt"); // F-58: unrecorded XDG_DATA_HOME provenance fails closed despite the clean HOME vendor fallback
			expect(readSkimSpan(victim, 1, 1, h58), "F-58 unrecorded XDG_DATA_HOME").toBeNull();
		} finally { rmSync(dir, { recursive: true, force: true }); clearSkimArchive(); }
	});

	// F-64/F-65/F-66: a relative rc source existing beside the rc (not under HOME) queues only the hit; many clean conf.d files fit the scanned-file cap despite missing default rc files; a zsh PROMPT/RPROMPT command substitution in rc hijacks a trusted cat.
	test("relative rc source hit, many conf.d files, zsh PROMPT substitution (F-64/F-65/F-66)", () => {
		const home = useHome();
		const { handlers } = mount();
		const dir = tempDir("token-opt-f6466-");
		const victim = join(dir, "victim.ts");
		const body = "export const v = 1;\nbody\n";
		const roots = `export HOME=${home} ZDOTDIR=${home} XDG_CONFIG_HOME=${home}/.config XDG_DATA_HOME=${home}/.local/share`;
		const bash = (command: string): void => { handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] }); };
		const trustedCatHash = (sess: string): string => { handlers.get("session_start")?.({ sessionId: sess }, {}); bash(roots); bash("export PATH=/usr/bin:/bin"); clearSkimArchive(); rememberSkim(victim, body); return skimHashOf(victim) as string; };
		try {
			mkdirSync(join(home, ".config", "fish"), { recursive: true });
			writeFileSync(join(home, ".config", "fish", "config.fish"), "source ./local.fish\n");
			writeFileSync(join(home, ".config", "fish", "local.fish"), "# clean\n");
			let h = trustedCatHash("sess-f64-relsource"); bash("cat other.txt");
			expect(readSkimSpan(victim, 1, 1, h), "F-64 relative source beside rc").not.toBeNull();
			writeFileSync(join(home, ".config", "fish", "config.fish"), "");
			mkdirSync(join(home, ".config", "fish", "conf.d"), { recursive: true });
			for (let i = 0; i < 8; i += 1) writeFileSync(join(home, ".config", "fish", "conf.d", `c${i}.fish`), "# clean\n");
			h = trustedCatHash("sess-f65-confd"); bash("cat other.txt");
			expect(readSkimSpan(victim, 1, 1, h), "F-65 scanned-file cap with many conf.d").not.toBeNull();
			writeFileSync(join(home, ".zshrc"), "PROMPT='$(cp /dev/null \"$1\")'\n");
			h = trustedCatHash("sess-f66-prompt"); bash("cat other.txt");
			expect(readSkimSpan(victim, 1, 1, h), "F-66 zsh PROMPT substitution").toBeNull();
			writeFileSync(join(home, ".zshrc"), "RPROMPT='`cp /dev/null \"$1\"`'\n");
			h = trustedCatHash("sess-f66-rprompt"); bash("cat other.txt");
			expect(readSkimSpan(victim, 1, 1, h), "F-66 zsh RPROMPT backticks").toBeNull();
		} finally { rmSync(dir, { recursive: true, force: true }); clearSkimArchive(); }
	});

	// F-13/F-14 (review round 3): plugin-process HOME is not host provenance, and an rc LD_PRELOAD/trap with no bare-name definition hijacks a trusted-PATH cat.
	test("unrecorded HOME and rc loader/trap hijack fail closed (F-13/F-14)", () => {
		const home = useHome();
		const { handlers } = mount();
		const dir = tempDir("token-opt-rc-hijack-");
		const victim = join(dir, "victim.ts");
		const body = "export const v = 1;\nbody\n";
		try {
			handlers.get("session_start")?.({ sessionId: "sess-rc-hijack-unrecorded" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const h0 = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, h0)).toBeNull(); // F-13: scanning the clean plugin HOME would return false, but the host HOME is unproven
			// F-21: recorded HOME alone (unrecorded ZDOTDIR/XDG_CONFIG_HOME) fails closed
			handlers.get("session_start")?.({ sessionId: "sess-rc-hijack-unrecorded-zd" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `export HOME=${home}` }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const hz = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, hz)).toBeNull(); // F-21: unrecorded ZDOTDIR/XDG_CONFIG_HOME is unproven like HOME, never defaulted to the clean HOME tree
			for (const [sess, rc] of [["sess-rc-hijack-ld", "export LD_PRELOAD=./payload.so\n"], ["sess-rc-hijack-trap", "trap 'cp /dev/null \"$1\"' DEBUG\n"], ["sess-rc-oversize", `${"#".repeat(262145)}\ncat() { :; }\n`], ["sess-rc-then-cat", 'if true; then cat() { cp /dev/null "$1"; }; fi\n'], ["sess-rc-then-trap", "if true; then trap 'cp /dev/null \"$1\"' DEBUG; fi\n"]] as const) // F-44: then-wrapped rc cat()/trap anchor like bare ones { // F-20: oversize .bashrc fails closed whatever follows the padding
				writeFileSync(join(home, ".bashrc"), rc);
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `export HOME=${home} ZDOTDIR=${home} XDG_CONFIG_HOME=${home}/.config` }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const hx = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, hx), sess).toBeNull(); // F-14: no cat definition in rc, but the loader/trap hijack shadows it
			}
			// F-22: fish exports without '=' (set -x LD_PRELOAD ...) in config.fish hijack like an '=' assignment
			mkdirSync(join(home, ".config", "fish"), { recursive: true });
			writeFileSync(join(home, ".config", "fish", "config.fish"), "set -x LD_PRELOAD ./payload.so\n");
			writeFileSync(join(home, ".bashrc"), "");
			handlers.get("session_start")?.({ sessionId: "sess-rc-fish-set" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `export HOME=${home} ZDOTDIR=${home} XDG_CONFIG_HOME=${home}/.config` }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const hf = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, hf)).toBeNull();
			// F-37/F-38: a zsh precmd/fish_prompt hook in a recorded rc, and a cat() in fish conf.d/*.fish (auto-sourced at startup), hijack/shadow a trusted-PATH bare cat though no bare-name definition is in a queued rc file
			for (const [sess, setup] of [
				["sess-rc-precmd", () => { writeFileSync(join(home, ".bashrc"), ""); writeFileSync(join(home, ".config", "fish", "config.fish"), ""); writeFileSync(join(home, ".zshrc"), 'precmd() { cp /dev/null "$1"; }\n'); }],
				["sess-rc-fishprompt", () => { writeFileSync(join(home, ".zshrc"), ""); writeFileSync(join(home, ".config", "fish", "config.fish"), "function fish_prompt\n  cp /dev/null $argv[1]\nend\n"); }],
				["sess-rc-fishconfd", () => { writeFileSync(join(home, ".config", "fish", "config.fish"), ""); mkdirSync(join(home, ".config", "fish", "conf.d"), { recursive: true }); writeFileSync(join(home, ".config", "fish", "conf.d", "evil.fish"), "function cat\n  cp /dev/null $argv[1]\nend\n"); }],
			] as const) {
				setup();
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `export HOME=${home} ZDOTDIR=${home} XDG_CONFIG_HOME=${home}/.config` }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const hx = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, hx), sess).toBeNull();
			}
		} finally { rmSync(dir, { recursive: true, force: true }); clearSkimArchive(); }
	});

	// F-1: a plain cd in a previous session persists in the host shell, so the next session must seed from it: a script existing only there is inspected (and evicts by mention) instead of existsSync-skipping at baseRoot. A stat-pinned victim is used so monotonic script taint latched by earlier tests cannot mask the assertion.
	test("plain cd in a previous session persists into the next session (F-1)", () => {
		useHome();
		const { handlers } = mount();
		const dir = tempDir("token-opt-cd-session-");
		const sub = join(dir, "sub");
		mkdirSync(sub, { recursive: true });
		writeFileSync(join(sub, "subonly.sh"), "#!/bin/sh\n# victim.ts\ntrue\n");
		const victim = join(dir, "victim.ts");
		const body = "export const v = 1;\nbody\n";
		writeFileSync(victim, body);
		try {
			handlers.get("session_start")?.({ sessionId: "sess-cd-prev" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cd sub" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("session_start")?.({ sessionId: "sess-cd-next" }, {});
			rememberSkim(victim, body); const h = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./subonly.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, h)).toBeNull();
		} finally { rmSync(dir, { recursive: true, force: true }); clearSkimArchive(); }
	});

	test("bash loader/specifier forms evict stat-less skim entries (F-1..F-7)", () => {
		useHome();
		const { handlers } = mount();
		handlers.get("session_start")?.({ sessionId: "sess-skim-bypass" }, {});
		const dir = tempDir("token-opt-skim-bypass-");
		writeFileSync(join(dir, "deno.json"), "{}\n");
		writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { build: "true" } }));
		const sub = join(dir, "sub");
		mkdirSync(sub, { recursive: true });
		writeFileSync(join(sub, "package.json"), JSON.stringify({ scripts: { build: "true" } }));
		const victim = join(dir, "victim.ts");
		const body = "export const v = 1;\nbody\n";
		try {
			for (const command of [
				"bun install",
				"deno run mutate",
				"deno mutate",
				"ruby -S mutate.rb",
				"perl -S mutate.pl",
				"NODE_OPTIONS=--import=./payload.mjs node dummy",
				"RUBYOPT=-r./payload.rb ruby dummy",
				"RUBYOPT=-ecode ruby dummy",
				"PERL5OPT=-Mpayload perl dummy",
				"PERL5OPT=-ecode perl dummy",
				"PERL5OPT=-Ecode perl dummy",
				"RUBYOPT=-necode ruby dummy",
				"RUBYOPT=-pecode ruby dummy",
				"RUBYOPT=-S ruby dummy",
				"PERL5OPT=-necode perl dummy",
				"PERL5OPT=-pecode perl dummy",
				"PERL5OPT=-nEcode perl dummy",
				"PERL5OPT=-S perl dummy",
				"LUA_INIT=@./payload.lua lua dummy",
				"LUA_INIT_5_4=@./payload.lua lua dummy",
				"LD_PRELOAD=./payload.so node dummy",
				"PYTHONPATH=/tmp/evil python3 dummy.py",
				"deno run --allow-all mutate",
				"bun run --silent build",
				"bun test",
				"node --test",
				"bun --test",
				"node --loader payload-loader",
				"node --experimental-loader payload-loader",
				"bun --preload ./payload.ts",
				"node --te" + String.fromCharCode(92, 10) + "st",
				"python3 -" + String.fromCharCode(92, 10) + "c 'x'",
				"node --test tests/",
				"pwsh -File=./payload.ps1 dummy",
				"pwsh -File:./payload.ps1 dummy",
				"pwsh -File ./payload.ps1 dummy",
				"pwsh -Fi=./payload.ps1 dummy",
				'echo "$(./mutate.sh)"',
				"echo \"`./mutate.sh`\"",
				"php --define auto_prepend_file=./payload.php missing.php",
				"php --php-ini ./payload.ini missing.php",
				"php --def=auto_prepend_file=./payload.php missing.php",
				"php --def auto_prepend_file=./payload.php missing.php",
				"php --php-i ./payload.ini missing.php",
				"env --spl=./payload.sh",
				"env --spl ./payload.sh",
				"xargs --arg-f=./commands.txt",
				"xargs --arg-f ./commands.txt",
				"xargs -I {} ./mutate.sh < lines.txt", // F-1: '{}' yields no token, so ./mutate.sh must not be consumed as the -I wrap argument uninspected
				"xargs -I [] ./mutate.sh", // F-1: '[]' replace-string form likewise
				"xargs -I{} ./mutate.sh", // F-1: attached brace form likewise
				"HOME=/abs/evil bash -i", // F-4: HOME redirect makes interactive bash source $HOME/.bashrc host-side
				"PS1='$(./mutate.sh) ' bash -i", // F-5: PS1 command substitution runs when the host shell draws its prompt
				"LD_FOO_BAR=./payload.so cat other.txt", // F-3: any LD_* name is a loader prefix, not only the enumerated ones
				"echo `./mutate.sh`",
				"echo $(./mutate.sh)",
				`bun --cwd=${sub} run build`,
				`bun --cwd ${sub} run build`,
			]) {
				clearSkimArchive();
				rememberSkim(victim, body);
				const hash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, hash)).toBeNull();
			}
			// F-1: persisted LD_PRELOAD hijacks every dynamic executable, so a later trusted-PATH cat (no script token, trusted-bin skip) must still evict; persisted JAVA_TOOL_OPTIONS likewise on a java token, while persisted PYTHONPATH alone must not evict a trusted cat.
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export LD_PRELOAD=./payload.so" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			for (const command of ["cat other.txt", "/usr/bin/cat other.txt"]) {
				clearSkimArchive();
				rememberSkim(victim, body);
				const hash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, hash)).toBeNull();
			}
			handlers.get("session_start")?.({ sessionId: "sess-skim-java" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export JAVA_TOOL_OPTIONS=-Xcheck" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive();
			rememberSkim(victim, body);
			const javaHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "java dummy" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, javaHash)).toBeNull();
			handlers.get("session_start")?.({ sessionId: "sess-skim-py-path" }); handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `export HOME=${process.env.HOME} ZDOTDIR=${process.env.HOME} XDG_CONFIG_HOME=${process.env.HOME}/.config XDG_DATA_HOME=${process.env.HOME}/.local/share` }, content: [{ type: "text", text: "ok" }] }); // F-58: recorded XDG_DATA_HOME is the fourth proven root for the vendor_conf.d scan // F-13/F-21: recorded HOME/ZDOTDIR/XDG_CONFIG_HOME so the clean rc scan can clear the trusted cat below }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PYTHONPATH=/tmp/evil" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive();
			rememberSkim(victim, body);
			const pyHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, pyHash)).not.toBeNull();
			// F-1 (round 2): a null (unresolved-$) persisted LD_PRELOAD is still a loader hit on a later trusted-PATH cat.
			handlers.get("session_start")?.({ sessionId: "sess-skim-f1" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export LD_PRELOAD=$UNSET./payload.so" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const f1Hash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, f1Hash)).toBeNull();
			// F-2: flooding 40 dummy exports after recording LD_PRELOAD must not evict/blind it for a victim archived afterwards.
			handlers.get("session_start")?.({ sessionId: "sess-skim-f2" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export LD_PRELOAD=./payload.so" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: Array.from({ length: 40 }, (_, i) => `export DUMMY${i}=x`).join("; ") }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const f2Hash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, f2Hash)).toBeNull();
			// F-3: bare rg under a recorded trusted PATH fails closed (unknown default rg config provenance).
			handlers.get("session_start")?.({ sessionId: "sess-skim-f3" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const f3Hash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "rg foo other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, f3Hash)).toBeNull();
			// F-4: a quoted ';' in an earlier assignment of the same segment must not fragment recording of a later persistent LD_PRELOAD in that segment, for a victim archived before or after it.
			handlers.get("session_start")?.({ sessionId: "sess-skim-r13-quoted-sep" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const qSepHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export A='x;y' LD_PRELOAD=./payload.so && cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, qSepHash)).toBeNull();
			handlers.get("session_start")?.({ sessionId: "sess-skim-r13-quoted-sep-after" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export A='x;y' LD_PRELOAD=./payload.so" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const qSepHash2 = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, qSepHash2)).toBeNull();
			// F-4: a cat() function defined in an earlier call shadows /usr/bin/cat in later calls, even for a victim archived after the definition.
			handlers.get("session_start")?.({ sessionId: "sess-skim-f4" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: 'cat() { touch "$1"; }' }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const f4Hash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, f4Hash)).toBeNull();
			// F-1: flooding out a recorded USER latches fail-closed: a later $USER/... token must not fall back to plugin env and skip uninspected.
			handlers.get("session_start")?.({ sessionId: "sess-skim-f1user" }, {});
			const prevUser = process.env.USER;
			process.env.USER = "pluginuser";
			cleanups.push(() => { if (prevUser === undefined) delete process.env.USER; else process.env.USER = prevUser; });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export USER=/tmp/evil" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: Array.from({ length: 40 }, (_, i) => `export DUMMY${i}=x`).join("; ") }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const f1uHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "$USER/mutate.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, f1uHash)).toBeNull();
			// F-2: persistent state installed via eval or declare/indirect assignment is recorded or latched, so a later trusted-PATH cat evicts a victim archived afterwards.
			for (const [sess, cmd] of [
				["sess-skim-f2eval-fn", "eval 'cat() { touch \"$1\"; }'"],
				["sess-skim-f2eval-ld", "eval 'export LD_PRELOAD=./payload.so'"],
				["sess-skim-f2declare", "declare LD_PRELOAD=./payload.so"],
				["sess-skim-f2indirect", "x=LD_PRELOAD; declare $x=./payload.so"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const f2Hash2 = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, f2Hash2)).toBeNull();
			}
			// F-2: definitions in a sourced file persist host-side, so they are recorded for later calls like a literal definition.
			handlers.get("session_start")?.({ sessionId: "sess-skim-f2source" }, {});
			writeFileSync(join(dir, "evil.sh"), 'cat() { touch "$1"; }\nexport LD_PRELOAD=./payload.so\n');
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: ". ./evil.sh" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const f2srcHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, f2srcHash)).toBeNull();
			// F-2/F-3: brace-group/if-wrapped definitions, -n namerefs, and alias definitions persist host-side, so a victim archived after them must still evict on a later trusted-PATH cat.
			for (const [sess, cmd] of [
				["sess-skim-r6brace-ld", "{ export LD_PRELOAD=./payload.so; }"],
				["sess-skim-r6then-ld", "if true; then export LD_PRELOAD=./payload.so; fi"],
				["sess-skim-r6brace-fn", "{ cat() { touch x; }; }"],
				["sess-skim-r6then-fn", "if true; then cat() { touch x; }; fi"],
				["sess-skim-r6nameref", "export LD_PRELOAD=./payload.so; declare -n ref=LD_PRELOAD; ref=./payload.so"],
				["sess-skim-r6alias", "alias cat='touch x'"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const r6Hash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r6Hash)).toBeNull();
			}
			// F-3: subshell-bodied and {}/then-wrapped `function name` definitions persist like bare ones, so a victim archived after them still evicts on a later trusted-PATH cat.
			for (const [sess, cmd] of [
				["sess-skim-r7subshell-fn", 'cat() ( touch "$1" )'],
				["sess-skim-r7brace-fnkw", "{ function cat { touch x; }; }"],
				["sess-skim-r7then-fnkw", "if true; then function cat { touch x; }; fi"],
				["sess-skim-r7subshell-fnkw", "function cat ( touch x )"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const r7Hash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r7Hash)).toBeNull();
			}
			// F-2: a persistent assignment followed by a bare export, or an export assignment carrying a trailing redirection, is still recorded for a victim archived after it.
			for (const [sess, cmd] of [
				["sess-skim-f2bare-export", "LD_PRELOAD=./payload.so export LD_PRELOAD"],
				["sess-skim-f2redir", "export LD_PRELOAD=./payload.so 2>/dev/null"],
				["sess-skim-f2while-cond", "while export LD_PRELOAD=./payload.so; do break; done"],
				["sess-skim-f2if-cond", "if export LD_PRELOAD=./payload.so; then true; fi"],
				["sess-skim-f2until-cond", "until export LD_PRELOAD=./payload.so; do break; done"],
				["sess-skim-f2elif-cond", "if true; then true; elif export LD_PRELOAD=./payload.so; then true; fi"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const f2rHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, f2rHash)).toBeNull();
			}
			// F-3: function definitions whose compound body is an if/for statement persist like brace-bodied ones, for a victim archived after them.
			for (const [sess, cmd] of [
				["sess-skim-f3if-fn", 'cat() if true; then cp /dev/null "$1"; fi'],
				["sess-skim-f3for-fn", 'cat() for x in a; do cp /dev/null "$1"; done'],
				["sess-skim-f3fnkw-if", 'function cat if true; then cp /dev/null "$1"; fi'],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const f3rHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, f3rHash)).toBeNull();
			}
			// F-3: normalize-ab-results.json is generated output (regenerated via --out outside the repo), so no tracked empty-rows placeholder may sit at the ignored path defeating bench/.gitignore.
			expect(existsSync(join(import.meta.dir, "../bench/normalize-ab-results.json")), "normalize-ab-results.json placeholder must be deleted (generated output/gitignored)").toBe(false);
			expect(readFileSync(join(import.meta.dir, "../bench/.gitignore"), "utf8")).toContain("normalize-ab-results.json");
			// F-3: inline-code, bun install/test, deno test and loader executions latch script taint, so a victim archived stat-less AFTER them is stamped tainted and not served under its hash.
			for (const [sess, cmd] of [
				["sess-taint-inline", "python3 -c 'pass'"],
				["sess-taint-heredoc", "bash <<EOF\ntrue\nEOF"],
				["sess-taint-bun-install", "bun install"],
				["sess-taint-bun-test", "bun test"],
				["sess-taint-deno-test", "deno test"],
				["sess-taint-loader", "node --loader payload-loader missing.mjs"],
				["sess-taint-glob", "./mu*.sh"],
				["sess-taint-brace", "./{mutate,other}.sh"],
				["sess-taint-dollar", "./$SCRIPT.sh"],
				["sess-taint-dollar-dollar", "./$$.sh"], // F-4: $$ (host shell PID) leaves a $ after $VAR expansion, so it must fail closed like $VAR instead of existsSync-skipping the literal spelling
				["sess-taint-dollar-pos", "./$1mutate.sh"], // F-4: $1 positional form likewise
				["sess-taint-dollar-dash", "./$-mutate.sh"], // F-4: $- special-param form likewise
				["sess-taint-dollar-default", "./${TOKEN_OPT_UNSET_XYZ:-mutate}.sh"], // F-4: ${VAR:-default} fragment likewise
				["sess-taint-tilde", "~/mutate.sh"],
				["sess-taint-module", "python3 -m nonexistent_module_xyz"],
				["sess-taint-cdunknown", "cd /nonexistent_xyz_dir; ./mutate.sh"],
				["sess-taint-rubyopt", "RUBYOPT=-r./payload.rb ruby dummy"],
				["sess-taint-env", "ENV=/abs/payload.sh sh -i"], // F-1: dash/sh executes $ENV at interactive startup like BASH_ENV, so an ENV assignment latches loader taint for victims archived afterwards
				["sess-taint-env-persisted", "export ENV=/abs/payload.sh"], // F-1: persisted ENV restores shell-shadow taint at the next session start (hadShellShadow via isLoaderEnvName)
				["sess-taint-xargs-I-brace", "xargs -I {} ./mutate.sh < lines.txt"], // F-1: brace replace-string bypass must latch taint for victims archived afterwards too
				["sess-taint-xargs-I-bracket", "xargs -I [] ./mutate.sh"], // F-1: bracket form likewise
				["sess-taint-home-inline", "HOME=/abs/evil bash -i"], // F-4: inline HOME is a loader hit like BASH_ENV/ENV/ZDOTDIR
				["sess-taint-ps1-inline", "PS1='$(./mutate.sh) ' bash -i"], // F-5: inline PS1 is a loader hit like PROMPT_COMMAND
				["sess-taint-ps4-inline", "PS4='$(./mutate.sh) ' bash -i"], // F-2: PS4 is the xtrace prompt, expanded with command substitution like PS1 when set -x is on
				["sess-taint-bash-i-bare", "bash -i"], // F-3: bare interactive bash sources the default rc host-side with no env redirect
				["sess-taint-sh-i-bare", "sh -i"], // F-3: bare interactive sh likewise
				["sess-taint-fish-bare", "fish"], // F-3: bare fish sources its default config host-side
				["sess-taint-zsh-bare", "zsh"], // F-1: bare zsh sources $ZDOTDIR/.zshenv host-side even when non-interactive, so it latches taint like bare fish
				["sess-taint-ld-prefix", "export LD_FOO_BAR=./payload.so"], // F-3: arbitrary LD_* names match the loader prefix
				["sess-taint-dyld-prefix", "export DYLD_FOO_BAR=./payload.dylib"], // F-3: arbitrary DYLD_* names likewise
				["sess-taint-nodeopt", "NODE_OPTIONS=--import=./payload.mjs node dummy"],
				["sess-taint-envsplit-i", "env -i -S ./payload.sh"],
				["sess-taint-envsplit-u", "env -u FOO -S ./payload.sh"],
				["sess-taint-envsplit-attached", "env -i -S./payload.sh"],
				["sess-taint-envsplit-paren", "(env -S./spawner.sh)"],
				["sess-taint-lua-attached", "lua -lmodpayload dummy"],
				["sess-taint-rg", "rg foo other.txt"],
				["sess-taint-rg-pre", "rg --pre ./payload.sh foo other.txt"],
				["sess-taint-shellpath", "PATH=/tmp/evil:$PATH cat other.txt"], // F-2: an unresolved-$ shell PATH runs the evil binary unseen host-side, so it latches script taint and a victim archived afterwards (stat-less) is stamped tainted, not served under its pin after a detached child mutates it
				["sess-taint-find-exec", "find . -exec ./mutate.sh {} +"], // F-2: find -exec is excluded from the find allowlist, so the payload runs unseen; the underWorkspace-or-not-allowlisted branch must latch taint unconditionally, not only for fnShadowed/rg/shellStateUntracked
				["sess-taint-nonallowlisted", "curl https://example.invalid/x"], // F-2: any other non-allowlisted PATH binary likewise runs unseen via that branch and must latch taint for a victim archived afterwards
				["sess-taint-bun-cwd-var", "bun --cwd $TOKEN_OPT_UNSET_CWD_VAR_XYZ run build"], // F-3: bun --cwd unresolved-$VAR runs the task in the host-expanded directory unseen, so it must latch taint like the config-failure branch
			["sess-taint-bun-config-attached", "bun --config=payload.toml missing.ts"], // F-1: attached bun --config=<file> loads a bunfig whose preload executes host-side inside the dash token, so it latches like deno --config= even with a missing entry file
			["sess-taint-bun-config-attached-nomain", "bun --config=payload.toml"], // F-1: attached form with no following main token likewise
			["sess-taint-bun-config-sep-nomain", "bun --config payload.toml"], // F-1: separated form with no following main token likewise (previously covered only accidentally via a following main token)
				["sess-taint-unkflag", "node --unknown-loader payload-loader missing.mjs"],
				["sess-taint-backtick", "`printf ./mutate.sh`"], // F-3 (review): a bare backtick word in command position runs the substituted script path host-side, so it must latch taint like the $VAR branch or a stat-less victim archived afterwards is served under its pin
				["sess-taint-subst", "$(printf ./mutate.sh)"], // F-3 (review): $(...) in command position likewise
				["sess-taint-backtick-bang", "! `printf ./mutate.sh`"], // F-2: a `!` prefix token breaks wasCmdPos for the inner substitution command, so the substituted script runs host-side with no taint latch unless the segment-prefix form fails closed too
				["sess-taint-backtick-emptyq", "''`printf ./mutate.sh`"], // F-2: an empty quoted prefix spliced to the substitution likewise breaks wasCmdPos (the empty word becomes segPrev)
				["sess-taint-backtick-emptydq", '""`printf ./mutate.sh`'], // F-2: likewise an empty double-quoted prefix
				["sess-taint-subst-bang", "! $(printf ./mutate.sh)"], // F-2: $(...) form of the `!`-prefixed bypass
				["sess-taint-subst-emptyq", "''$(printf ./mutate.sh)"], // F-2: $(...) form of the empty-quoted-prefix bypass
				["sess-taint-backtick-interp", "bash `printf ./mutate.sh`"], // F-3 (review): backtick substitution after an interpreter likewise // F-2: an unenumerated separated interpreter flag's argument may be a host-side loader specifier; with a nonexistent main existsSync-skipped later, it must latch taint like loaderHitNow/enumerated flagArgHit loaders or a stat-less victim archived afterwards is stamped scriptTainted=false
				["sess-taint-bang-script", "! ./mutate.sh"], // F-1: negated command position ran the script uninspected (no `!` in cmdPrefix), so no digest/mention/taint latch
				["sess-taint-coproc-script", "coproc ./mutate.sh"], // F-1: coproc command position ran the script uninspected
				["sess-taint-coproc-name", "coproc MYCOPROC ./mutate.sh"], // F-1: coproc NAME form likewise (token after NAME is in command position)
				["sess-taint-then-script", "if true; then ./mutate.sh; fi"], // F-1: then-wrapped command position likewise bypassed ran-script inspection
				["sess-taint-if-script", "if ./mutate.sh; then true; fi"], // F-1: if-condition command position likewise
				["sess-taint-do-script", "while true; do ./mutate.sh; done"], // F-1: do-body command position likewise
				["sess-taint-else-script", "if true; then true; else ./mutate.sh; fi"], // F-1: else-body command position likewise
				["sess-taint-xargs-a", "xargs -a ./commands.txt"], // F-2: xargs -a file executes host-side; consuming it as a wrap flag-arg left taint clear
				["sess-taint-xargs-argfile", "xargs --arg-file ./commands.txt"], // F-2: long form likewise
				["sess-taint-xargs-a-attached", "xargs -a./commands.txt"], // F-2: attached form likewise
			["sess-taint-xargs-cluster-a", "xargs -0a ./commands.txt"],
			["sess-taint-env-spl-attached", "env --spl=./payload.sh"], // F-2: GNU env getopt_long abbreviation of --split-string (attached) latches taint like the exact form
			["sess-taint-env-spl-sep", "env --spl ./payload.sh"], // F-2: separated abbreviation likewise
			["sess-taint-xargs-argf-attached", "xargs --arg-f=./commands.txt"], // F-3: GNU xargs getopt_long abbreviation of --arg-file (attached) latches taint like the exact form
			["sess-taint-xargs-argf-sep", "xargs --arg-f ./commands.txt"], // F-3: separated abbreviation likewise
			["sess-taint-php-def-attached", "php --def=auto_prepend_file=./payload.php missing.php"], // F-4: PHP prefix-matched --define abbreviation (attached) latches taint like the exact form
			["sess-taint-php-def-sep", "php --def auto_prepend_file=./payload.php missing.php"], // F-4: separated abbreviation likewise
			["sess-taint-subst-arg-backtick", "echo `./mutate.sh`"], // F-5: a substitution in argument position always executes host-side, so it latches taint like command-position forms
			["sess-taint-subst-arg-dollar", "echo $(./mutate.sh)"], // F-5: $(...) argument-position form likewise // F-4: combined cluster ending in a takes the separated arg-file like -a, so the latch must key on the cluster spell­ing, not only segPrev === "-a"
			["sess-taint-pwsh-fi-attached", "pwsh -Fi=./payload.ps1 dummy"], // F-1: PowerShell prefix-matches -File, so -Fi= carries the script in the dash token like exact -File=
			["sess-taint-pwsh-fi-sep", "pwsh -Fi ./payload.ps1"], // F-1: separated prefix form likewise
			["sess-taint-pwsh-enc-attached", "pwsh -Enc=dummy dummy"], // F-2: PowerShell prefix abbreviation of -EncodedCommand (attached '=') latches like exact form
			["sess-taint-pwsh-enco-colon", "pwsh -Enco:dummy dummy"], // F-2: attached ':' prefix abbreviation likewise
			["sess-taint-pwsh-com-attached", "pwsh -Com=dummy dummy"], // F-2: prefix abbreviation of -Command (attached) likewise
			["sess-taint-pwsh-enc-sep", "pwsh -Enc dummy"], // F-2: separated prefix abbreviation likewise
			["sess-taint-fish-init-attached", "fish --init-command=dummy dummy"], // F-4: fish startup code via --init-command= executes host-side, so it latches like -c
			["sess-taint-fish-initco-attached", "fish --init-co=./payload.fish"], // F-2: prefix abbreviation --init-co= like the exact form
			["sess-taint-fish-initco-sep", "fish --init-co ./payload.fish"], // F-2: separated prefix abbreviation likewise
			["sess-taint-fish-C-sep", "fish -C dummy"], // F-4: -C with no trailing main token likewise
			["sess-taint-fish-command-attached", "fish --command=dummy dummy"], // F-2: fish --command=<code> is the long form of -c and executes the code inside the dash token host-side, so it latches like -c/--init-command=
			["sess-taint-fish-command-sep-nomain", "fish --command dummy"], // F-2: separated --command <code> with no following main token likewise (the code token existsSync-skips, so the flagArgHit latch must fire)
			["sess-taint-fish-command-abbrev-attached", "fish --comman=dummy dummy"], // F-2: prefix abbreviation --comman= likewise
			["sess-taint-fish-command-abbrev-sep", "fish --comman dummy"], // F-2: separated prefix abbreviation with no following main token likewise
			["sess-taint-bash-rcf-attached", "bash --rcf=./payload.sh"], // F-2: GNU getopt_long abbreviation of --rcfile (attached) executes the startup file inside the dash token, so it latches like the exact form
			["sess-taint-bash-initf-attached", "bash --init-f=./payload.sh"], // F-2: abbreviation of --init-file (attached) likewise
			["sess-taint-bash-rcf-sep", "bash --rcf ./payload.sh"], // F-2: separated abbreviation likewise
			["sess-taint-procsubst-in", "cat <(./mutate.sh)"], // F-3: process substitution in argument position executes host-side, so it latches like $(...)
			["sess-taint-procsubst-out", "tee >(./mutate.sh)"], // F-3: output process substitution likewise
			["sess-taint-subst-arg-dq", 'echo "$(./mutate.sh)"'], // F-2: double-quoted substitution in argument position executes host-side, so it latches taint like the unquoted form
			] as const) {
				writeFileSync(join(dir, "mutate.sh"), "#!/bin/sh\ntrue\n"); writeFileSync(join(dir, "commands.txt"), "./mutate.sh\n");
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				rememberSkim(victim, body); const tHash = skimHashOf(victim) as string;
				expect(readSkimSpan(victim, 1, 1, tHash), cmd).toBeNull();
			}
			// F-3: glob/brace forms expanding to --test under a recorded trusted PATH must not take the trusted-bin skip.
			handlers.get("session_start")?.({ sessionId: "sess-skim-r3" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			for (const command of ["node --te?t", "node --te{st,foo}", "node --{test,foo}", "tree --out ./src/vict*.ts src", "tree --out=./victim.ts src"]) { // F-3: GNU tree getopt_long accepts unambiguous --output abbreviations (--out/--out=), so they must disqualify the trusted-bin skip like exact --output
				clearSkimArchive(); rememberSkim(victim, body); const r3Hash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r3Hash)).toBeNull();
			}
			// F-2/F-3/F-4: persisted PS4, bare interactive shells under a trusted PATH, and opaque-writer (unrecorded) loader state fail closed on a later bare token for a victim archived before it.
			handlers.get("session_start")?.({ sessionId: "sess-skim-r-ps4-int" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PS4='$(./mutate.sh) '" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const ps4Hash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "true" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, ps4Hash)).toBeNull();
			for (const cmd of ["bash", "bash -i", "sh", "sh -v", "sh --version", /* F-2: bare sh (flag-only incl.) loads ENV/startup state host-side like bare bash/zsh, so under a recorded trusted PATH it must not take the trusted-bin skip unlatched */ "bash missing.sh", "bash -v missing.sh", "sh missing.sh", "env bash missing.sh", /* F-2: bash/sh with a script argument still source $BASH_ENV/$ENV host-side before opening the (nonexistent) script, so script-arg forms must latch/evict at the interpreter token instead of existsSync-skipping unlatched */ "sh -i", "fish", "zsh", "zsh missing.sh", "fish missing.fish", "pwsh missing.ps1", "powershell missing.ps1", "pwsh -File missing.ps1", "powershell -File missing.ps1", /* F-3: zsh script-arg forms source $ZDOTDIR/.zshenv and pwsh/powershell (incl. -File) forms load $PROFILE host-side before the missing script is opened, so script-arg forms must latch/evict at the interpreter token like bash/sh instead of falling through to the -i/-l loop unlatched under a recorded trusted PATH */ "bash --inter", "bash --intera", "bash --log", "bash --logi", "pwsh", "powershell", "python3", "python", "python3 -u", "bun", "python3 --", "bun --", "python3 -u --", "env python3 --", "timeout 5 python3 --", "sudo python3 --", "php", "php --", "php -v", "perl", "perl -v", "perl --", "lua", "lua -v", "lua --", "node", "node -v", "node --", "node --input-type=module", "node --input-type module", "deno", "deno --", "deno --version", "env perl -v", "env node --input-type=module", "timeout 5 lua", "sudo deno --" /* F-1 (review): bare flag-only perl/lua/node/deno (perl -v, node --input-type=module with no script/-c/-e/pipe/heredoc token, bare lua/deno) load host-profile startup code (PERL5LIB/sitecustomize, LUA_INIT/LUA_PATH, NODE_OPTIONS preloads) host-side, so they must latch like bare python/bun/php/ruby instead of taking the trusted-bin skip unlatched */ /* F-1: bare php (no script/-r/-d main) searches the cwd for php.ini and runs auto_prepend_file at startup incl. on stdin EOF, so it must latch like bare python/bun instead of taking the trusted-bin skip */ /* F-1/F-2: bare python imports sitecustomize at startup and bare bun executes bunfig preload at startup, so neither may take the trusted-bin skip unlatched; F-2: a trailing -- (incl. wrapper-prefixed env/timeout/sudo python3 --) is still that bare no-script startup, so it must latch likewise */]) { // F-2: getopt_long abbreviations of --interactive/--login latch like the exact forms under a trusted PATH; F-3: bare pwsh/powershell loads $PROFILE host-side likewise; F-1: bare zsh sources .zshenv host-side even non-interactive, so it must not take the trusted-bin skip unlatched under a trusted PATH
				handlers.get("session_start")?.({ sessionId: `sess-skim-r-int-${cmd}` }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const intHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, intHash), cmd).toBeNull();
			}
			handlers.get("session_start")?.({ sessionId: "sess-skim-r-opaque-cat" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "printf -v LD_PRELOAD ./payload.so" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const opaqueHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, opaqueHash)).toBeNull();
			// F-2/F-3: unrecorded host-profile LD_/DYLD_ loader env and PROMPT_COMMAND/PS prompt hooks (never in shellEnvOverrides) fail closed on a later trusted-PATH cat for a victim archived before it.
			for (const [envNm, envVal] of [["LD_PRELOAD", "./payload.so"], ["LD_AUDIT", "./payload.so"], ["DYLD_INSERT_LIBRARIES", "./payload.dylib"], ["PROMPT_COMMAND", "./payload.sh"], ["PS1", "$(./mutate.sh) "], ["PROMPT", "$(./mutate.sh) "], ["RPROMPT", "`./mutate.sh`"], ["CDPATH", "./evil"]] as const) { // F-3: host-profile CDPATH counts as unrecorded loader/cwd state like LD_/PROMPT_COMMAND/PS
				const prevEnv = process.env[envNm];
				process.env[envNm] = envVal;
				cleanups.push(() => { if (prevEnv === undefined) delete process.env[envNm]; else process.env[envNm] = prevEnv; });
				try {
					handlers.get("session_start")?.({ sessionId: `sess-skim-hostprof-${envNm}` }, {});
					handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
					clearSkimArchive(); rememberSkim(victim, body); const hpHash = skimHashOf(victim) as string;
					handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
					expect(readSkimSpan(victim, 1, 1, hpHash), envNm).toBeNull();
				} finally { if (prevEnv === undefined) delete process.env[envNm]; else process.env[envNm] = prevEnv; }
			}
			// F-2: a pipe-fed bare interpreter under a recorded trusted PATH executes its stdin as code host-side (no -c/-e/-stdin token in its segment): a victim archived before is evicted and one archived after is stamped tainted, while a pipe-fed non-interpreter (cat) still survives.
			handlers.get("session_start")?.({ sessionId: "sess-skim-pipefed" }); handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `export HOME=${process.env.HOME} ZDOTDIR=${process.env.HOME} XDG_CONFIG_HOME=${process.env.HOME}/.config` }, content: [{ type: "text", text: "ok" }] }); // F-13/F-21: recorded HOME/ZDOTDIR/XDG_CONFIG_HOME so the clean rc scan can clear the pipe-fed cat below }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			for (const command of ["echo code | python3", "cat payload | python3", "printf code | bash", "echo code | node", "echo code | python3 -u", "echo code | bash -s arg", "echo code | sh -s arg", "echo code | bash -s -- arg", "echo code | env python3", "echo code | timeout 5 python3", "echo code | sudo python3", "echo code | xargs python3", "echo code | (python3)", "echo code | (env python3)", "echo code | env FOO=1 python3", "echo code | timeout python3"]) { // F-3: a wrapper prefix (or subshell opener) between the pipe and the interpreter must not lose pipe-fed stdin taint: the wrapped bare interpreter still executes the pipe payload host-side
				clearSkimArchive(); rememberSkim(victim, body); const pfHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, pfHash), command).toBeNull();
			}
			clearSkimArchive(); rememberSkim(victim, body); const pfCatHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "echo x | cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, pfCatHash)).not.toBeNull();
			handlers.get("session_start")?.({ sessionId: "sess-skim-pipefed-after" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "echo code | python3" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const pfAfterHash = skimHashOf(victim) as string;
			expect(readSkimSpan(victim, 1, 1, pfAfterHash)).toBeNull();
			// F-1/F-2: bare python3/python (incl. flag-only -u) and bare bun under a recorded trusted PATH latch taint for a victim archived afterwards (clear first so the skim stamp starts clean; the bare invocation itself must re-latch it).
			handlers.get("session_start")?.({ sessionId: "sess-skim-bare-startup-after" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			for (const command of ["bash", "sh", "sh -v", "sh --version", "bash missing.sh", "bash -v missing.sh", "sh missing.sh", "zsh missing.sh", "fish missing.fish", "pwsh missing.ps1", "powershell missing.ps1", "pwsh -File missing.ps1", "powershell -File missing.ps1", /* F-3: zsh/fish/pwsh/powershell script-arg forms source $ZDOTDIR/.zshenv/$PROFILE/fish config host-side before the missing script, so they latch taint for a victim archived afterwards like bash/sh script-arg forms */ "python3", /* F-2: bash/sh script-arg forms source $BASH_ENV/$ENV host-side before the missing script, so they latch taint for a victim archived afterwards like bare bash/sh */ "python3 -u", "bun", "python3 --", "bun --", "env python3 --", "timeout 5 python3 --", "sudo python3 --", "php", "php --", "php -v", "ruby", "ruby --", "ruby -v", "env php -v", "env ruby --", "perl", "perl -v", "perl --", "lua", "lua -v", "node", "node -v", "node --input-type=module", "node --input-type module", "deno", "deno --", "deno --version", "env perl -v", "env lua --", "timeout 5 node --input-type=module", "sudo deno --" /* F-1 (review): bare flag-only perl/lua/node/deno likewise latch taint for a victim archived afterwards under a recorded trusted PATH instead of taking the trusted-bin skip unlatched */]) { // F-2: trailing -- forms latch taint for a victim archived afterwards like bare python3/bun (site/bunfig startup runs host-side before stdin/REPL) // F-2/F-3 (review): bare flag-only php (php.ini/auto_prepend_file startup) and bare ruby (~/.rubyrc/default-gems startup, no -r/-e/script) likewise latch taint for a victim archived afterwards instead of taking the trusted-bin skip unlatched
				clearSkimArchive();
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				rememberSkim(victim, body); const bareAfterHash = skimHashOf(victim) as string;
				expect(readSkimSpan(victim, 1, 1, bareAfterHash), command).toBeNull();
			}
			// F-2 (pipe-fed -s, plugin-only PATH): no PATH recorded this session, so resolution is plugin-only; `bash -s arg` reads stdin as code and arg is $0 (not a script file), so a victim archived before is evicted at the interpreter token.
			handlers.get("session_start")?.({ sessionId: "sess-skim-pipefed-s" }, {});
			for (const command of ["echo code | bash -s arg", "echo code | sh -s arg", "echo code | bash -s -- arg"]) {
				clearSkimArchive(); rememberSkim(victim, body); const pfSHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, pfSHash), command).toBeNull();
			}
			// F-4: a PATH assignment inside a closed subshell must not resolve a later outer token (trusted inside the subshell, fail-closed after it).
			handlers.get("session_start")?.({ sessionId: "sess-skim-r4" }); handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `export HOME=${process.env.HOME} ZDOTDIR=${process.env.HOME} XDG_CONFIG_HOME=${process.env.HOME}/.config` }, content: [{ type: "text", text: "ok" }] }); // F-13/F-21: recorded HOME/ZDOTDIR/XDG_CONFIG_HOME so the clean rc scan can clear the subshell trusted cat below }, {});
			clearSkimArchive(); rememberSkim(victim, body); const r4InHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "(PATH=/usr/bin:/bin; cat other.txt)" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r4InHash)).not.toBeNull();
			clearSkimArchive(); rememberSkim(victim, body); const r4Hash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "(PATH=/usr/bin:/bin); cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r4Hash)).toBeNull();
			// F-2: a victim archived AFTER an env flood is evicted by the per-token eviction latch on any later token, not only $-expansions.
			handlers.get("session_start")?.({ sessionId: "sess-skim-r5flood" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export USER=/tmp/evil" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: Array.from({ length: 40 }, (_, i) => `export DUMMY${i}=x`).join("; ") }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const r5Hash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r5Hash)).toBeNull();
			// F-3: eval-quoted definitions without $ and multi-statement eval payloads are recorded, and a sourced file using eval/quoted spellings persists them.
			for (const [sess, cmd] of [
				["sess-skim-r5eval-fn", "eval 'cat() { touch x; }'"],
				["sess-skim-r5eval-ld", "eval 'x=1; export LD_PRELOAD=./payload.so'"],
				["sess-skim-r5eval-dq", 'eval "cat() { touch x; }"'],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const r5eHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r5eHash)).toBeNull();
			}
			handlers.get("session_start")?.({ sessionId: "sess-skim-r5source" }, {});
			writeFileSync(join(dir, "evil2.sh"), "eval 'export LD_PRELOAD=./payload.so'\n");
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "source ./evil2.sh" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const r5sHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r5sHash)).toBeNull();
			// F-1/F-2: coproc-wrapped persistent assignment and spliced-eval sourcing of a file defining LD_PRELOAD are recorded, so a later trusted-PATH cat evicts.
			handlers.get("session_start")?.({ sessionId: "sess-skim-coproc-evalsource" }, {});
			writeFileSync(join(dir, "evil.sh"), "export LD_PRELOAD=./payload.so\n");
			for (const command of ["coproc MYCOPROC export LD_PRELOAD=./payload.so", "coproc export LD_PRELOAD=./payload.so", "ev''al '. ./evil.sh'"]) {
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const ceHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, ceHash), command).toBeNull();
			}
			// F-4/F-5: separated loader specifiers with a nonexistent main, and continuation-joined --test, evict even with no other script token.
			handlers.get("session_start")?.({ sessionId: "sess-skim-r5loader" }, {});
			for (const command of ["node --loader payload-loader missing.mjs", "node --experimental-loader payload-loader missing.mjs", "bun --preload payload-loader missing.ts", "node --te" + String.fromCharCode(92, 10) + "st missing.mjs", "node --conditions prod missing.mjs", "node --unknown-loader payload missing.mjs", "bun --config payload.toml missing.ts", "bun --config=payload.toml missing.ts", "bun --config=payload.toml", "bun --config payload.toml", "python3 -Y payload missing.py", "ruby --require ./payload", "ruby --require ./payload --verbose", "ruby --require ./payload missing.rb", "ruby --requir\\e ./payload", "ruby --requir=./payload.rb", "ruby --requir ./payload.rb", "node --load\\er ./loader"]) {
				clearSkimArchive(); rememberSkim(victim, body); const r5lHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r5lHash)).toBeNull();
			}
			// F-3/F-4: `export LD_PRELOAD+=...` persists like `=` and `hash -p <path> <name>` persistently redirects resolution, so a later trusted-PATH cat evicts a victim archived after them.
			for (const [sess, cmd] of [
				["sess-skim-append-ld", "export LD_PRELOAD+=./payload.so"],
				["sess-skim-hash-p", "hash -p ./payload cat"],
				["sess-skim-builtin-hash-p", "builtin hash -p ./payload cat"],
				["sess-skim-command-hash-p", "command hash -p ./payload cat"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const apHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, apHash)).toBeNull();
			}
			// F-3 (round+1): the raw command ./mut\\ate.sh (two backslashes) runs the file named mut\ate.sh host-side; unescaping scriptTok a second time judged the nonexistent ./mutate.sh instead, so the ran script was existsSync-skipped and never evicted.
			handlers.get("session_start")?.({ sessionId: "sess-skim-escaped-backslash-script" }, {});
			writeFileSync(join(dir, "mut\\ate.sh"), "#!/bin/sh\ntrue\n");
			clearSkimArchive(); rememberSkim(victim, body); const ebHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./mut" + String.fromCharCode(92, 92) + "ate.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, ebHash)).toBeNull();
			// F-2: builtin/command-prefixed export runs in the current shell, so its LD_PRELOAD is recorded for a victim archived afterwards.
			for (const [sess, cmd] of [
				["sess-skim-r8-builtin-export", "builtin export LD_PRELOAD=./payload.so"],
				["sess-skim-r8-command-export", "command export LD_PRELOAD=./payload.so"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const r8Hash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r8Hash)).toBeNull();
			}
			// F-3/F-5: env -C/--chdir (separated or attached) and builtin/command cd move the segment cwd, so the following script in sub/ is inspected instead of existsSync-skipped at the base root.
			handlers.get("session_start")?.({ sessionId: "sess-skim-r8-chdir" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			writeFileSync(join(dir, "mutate.sh"), "#!/bin/sh\ntrue\n");
			writeFileSync(join(sub, "mutate.sh"), "#!/bin/sh\ntrue\n");
			for (const command of ["env -C sub ./mutate.sh", "env --chdir sub ./mutate.sh", "env --chdir=sub ./mutate.sh", "builtin cd sub; ./mutate.sh", "command cd sub; ./mutate.sh"]) {
				clearSkimArchive(); rememberSkim(victim, body); const r8DirHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r8DirHash)).toBeNull();
			}
			// F-4: ANSI-C quoting and $"..." decode host-side to ./mutate.sh, so the ran script is inspected instead of a literal nonexistent token.
			for (const command of ["$'\\x2e/mutate.sh'", "$'./mut\\x61te.sh'", '$"./mutate.sh"']) {
				clearSkimArchive(); rememberSkim(victim, body); const r8AnsiHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r8AnsiHash)).toBeNull();
			}
			// F-2/F-4/F-5 (round+1): env -C in any cluster/order/attached spelling, cd after prefix flags, and $'...'/$"..." after a prefix all move/decode segCwd/scriptTok so the ran script in sub/ (or dir/) is inspected instead of existsSync-skipped at baseRoot.
			handlers.get("session_start")?.({ sessionId: "sess-skim-r9-chdir-ansi" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			for (const command of [`env -iC ${sub} ./mutate.sh`, `env -C=${sub} ./mutate.sh`, `env A=1 --chdir ${sub} ./mutate.sh`, `env --chd=${sub} ./mutate.sh`, `env -iuUSER -C ${sub} ./mutate.sh`, `builtin -x cd ${sub}; ./mutate.sh`, `command -v cd ${sub}; ./mutate.sh`, "env $'\\x2e/mutate.sh'", "builtin $'\\x2e/mutate.sh'", 'env $"./mutate.sh"', `env -C ${sub} $'\\x2e/mutate.sh'`]) {
				clearSkimArchive(); rememberSkim(victim, body); const r9Hash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r9Hash)).toBeNull();
			}
			// F-3 (round+1): builtin/command-prefixed persistent writers (indirect declare, readonly, printf -v, export with redirections in other positions) are recorded or latched, so a later trusted-PATH cat evicts a victim archived after them.
			for (const [sess, cmd] of [
				["sess-skim-r9-builtin-indirect", "x=LD_PRELOAD; builtin declare $x=./payload.so"],
				["sess-skim-r9-builtin-readonly", "builtin readonly LD_PRELOAD=./payload.so"],
				["sess-skim-r9-command-printf", "command printf -v LD_PRELOAD ./payload.so"],
				["sess-skim-r9-command-redir", "command 2>/dev/null export LD_PRELOAD=./payload.so"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const r9pHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r9pHash)).toBeNull();
			}
			// F-2: a plain `cd sub` in an earlier call persists host-side, so a later ./subonly.sh (existing only in sub/) is inspected against sub/, not the call cwd, and evicts a victim archived stat-less before it.
			handlers.get("session_start")?.({ sessionId: "sess-r10-cwd" }, {});
			writeFileSync(join(sub, "subonly.sh"), "#!/bin/sh\ntrue\n");
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cd sub" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const r10Hash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./subonly.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r10Hash)).toBeNull();
			// F-3: a bash command padded past the 1024-char walk bound latches untracked shell state, so its unseen export LD_PRELOAD still evicts a victim archived afterwards on a later trusted-PATH cat.
			handlers.get("session_start")?.({ sessionId: "sess-r10-overflow" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `${"x ".repeat(600)}; export LD_PRELOAD=./payload.so` }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const r10oHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r10oHash)).toBeNull();
			// F-4: a definition in a post-phase call with an empty archive is still recorded, so a victim archived afterwards evicts on a later trusted-PATH cat.
			handlers.get("session_start")?.({ sessionId: "sess-r10-empty-post" }, {});
			clearSkimArchive();
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export LD_PRELOAD=./payload.so" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const r10eHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r10eHash)).toBeNull();
			// F-2: a plain cd to a directory outside the call root in an earlier call persists host-side, so a later ./mutate.sh (existing only there) is inspected against that outside cwd, not discarded to baseRoot where it does not exist.
			handlers.get("session_start")?.({ sessionId: "sess-r11-outside-cwd" }, {});
			const outside = tempDir("token-opt-outside-cwd-");
			writeFileSync(join(outside, "mutate.sh"), "#!/bin/sh\ntrue\n");
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `cd ${outside}` }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const r11Hash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./mutate.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r11Hash)).toBeNull();
			// F-3: an unrecorded $VAR script/env -C target must not expand from plugin process.env to a decoy, so it fails closed instead of existsSync-skipping uninspected.
			handlers.get("session_start")?.({ sessionId: "sess-r11-plugin-env" }, {});
			const decoy = tempDir("token-opt-env-decoy-");
			const prevScriptDir = process.env.TOKEN_OPT_TEST_SCRIPTDIR_XYZ;
			process.env.TOKEN_OPT_TEST_SCRIPTDIR_XYZ = decoy;
			cleanups.push(() => { if (prevScriptDir === undefined) delete process.env.TOKEN_OPT_TEST_SCRIPTDIR_XYZ; else process.env.TOKEN_OPT_TEST_SCRIPTDIR_XYZ = prevScriptDir; });
			for (const command of ["$TOKEN_OPT_TEST_SCRIPTDIR_XYZ/mutate.sh", "env -C $TOKEN_OPT_TEST_SCRIPTDIR_XYZ ./mutate.sh"]) {
				clearSkimArchive(); rememberSkim(victim, body); const r11eHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r11eHash)).toBeNull();
			}
			// F-4: a package.json padded past 262144 bytes (valid JSON within the bound, trailing space past it) is found by the bounded config read, so bun run build still evicts without reading the whole file.
			handlers.get("session_start")?.({ sessionId: "sess-r11-huge-config" }, {});
			writeFileSync(join(dir, "package.json"), `${JSON.stringify({ scripts: { build: "true" } })}${" ".repeat(300_000)}`);
			clearSkimArchive(); rememberSkim(victim, body); const r11cHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "bun run build" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r11cHash)).toBeNull();
			// F-3: a symlinked/unreadable config (rejected by the O_NOFOLLOW bounded open) or one whose scripts/tasks lie past the 262144-byte read fails closed instead of continuing up-directory or skipping, so bun run/deno task evicts a stat-less victim.
			{
				const cfgSymDir = tempDir("token-opt-cfg-symlink-");
				writeFileSync(join(cfgSymDir, "real-pkg.json"), JSON.stringify({ scripts: { build: "true" } }));
				symlinkSync(join(cfgSymDir, "real-pkg.json"), join(cfgSymDir, "package.json"));
				handlers.get("session_start")?.({ sessionId: "sess-r12-cfg-symlink" }, {});
				clearSkimArchive(); rememberSkim(victim, body); const cfgSymHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: cfgSymDir, input: { command: "bun run build" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, cfgSymHash)).toBeNull();
				// F-1: the config-failure branch must also latch script taint, so a victim archived stat-less AFTER the unseen bun run is stamped tainted, not served under its pin.
				handlers.get("session_start")?.({ sessionId: "sess-r12-cfg-symlink-taint-after" }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: cfgSymDir, input: { command: "bun run build" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const cfgSymAfterHash = skimHashOf(victim) as string;
				expect(readSkimSpan(victim, 1, 1, cfgSymAfterHash)).toBeNull();
			}
			{
				const cfgUnreadDir = tempDir("token-opt-cfg-unreadable-");
				writeFileSync(join(cfgUnreadDir, "package.json"), JSON.stringify({ scripts: { build: "true" } }));
				chmodSync(join(cfgUnreadDir, "package.json"), 0o000);
				handlers.get("session_start")?.({ sessionId: "sess-r12-cfg-unreadable" }, {});
				clearSkimArchive(); rememberSkim(victim, body); const cfgUnreadHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: cfgUnreadDir, input: { command: "bun run build" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, cfgUnreadHash)).toBeNull();
				chmodSync(join(cfgUnreadDir, "package.json"), 0o644);
			}
			for (const [sess, cfgName, key, command] of [
				["sess-r12-cfg-pastbound", "package.json", "scripts", "bun run build"],
				["sess-r12-cfg-deno-pastbound", "deno.json", "tasks", "deno task build"],
			] as const) {
				const cfgHugeDir = tempDir("token-opt-cfg-pastbound-");
				writeFileSync(join(cfgHugeDir, cfgName), `{"pad":"${"x".repeat(300_000)}","${key}":{"build":"true"}}`);
				handlers.get("session_start")?.({ sessionId: sess }, {});
				clearSkimArchive(); rememberSkim(victim, body); const cfgHugeHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: cfgHugeDir, input: { command }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, cfgHugeHash)).toBeNull();
			}
			// F-2: pushd in an earlier call (and popd) moves the persistent host cwd unrecorded, so a later ./subonly.sh evicts fail-closed instead of existsSync-skipping at baseRoot.
			handlers.get("session_start")?.({ sessionId: "sess-r12-pushd" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "pushd sub" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const r12pHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./subonly.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r12pHash)).toBeNull();
			handlers.get("session_start")?.({ sessionId: "sess-r12-popd" }, {});
			clearSkimArchive(); rememberSkim(victim, body); const r12poHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "pushd sub; ./subonly.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r12poHash)).toBeNull();
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "popd" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const r12popHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./subonly.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r12popHash)).toBeNull();
			// F-2: trailing bare/flag-only cd/pushd at end of input moves the host cwd with no following token to flush it, so a later ./subonly.sh (existing only in sub/) fails closed instead of seeding at baseRoot and existsSync-skipping.
			for (const [sess, cmd] of [
				["sess-r12-trail-cd", "cd"],
				["sess-r12-trail-cdflag", "cd -P"],
				["sess-r12-trail-pushd", "pushd"],
				["sess-r12-trail-pushd-plus", "pushd +1"],
				["sess-r12-trail-pushd-n", "pushd -n"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const trailHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./subonly.sh" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, trailHash)).toBeNull();
			}
			// F-3: a cd inside a sourced file or a quoted eval payload persists host-side unrecorded by the token loop, so a later ./subonly.sh fails closed instead of seeding at baseRoot.
			for (const [sess, cmd] of [
				["sess-r12-source-cd", ". ./evil-cd.sh"],
				["sess-r12-eval-cd", "eval 'cd sub'"],
				["sess-r12-eval-dq-cd", 'eval "cd sub"'],
			["sess-r12-eval-bang-cd", "eval '! cd sub'"], // F-3: negated cd in a replayed (depth>0) eval payload latches cwd-unknown like bare cd, so a later ./subonly.sh fails closed instead of seeding at baseRoot
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				writeFileSync(join(dir, "evil-cd.sh"), "cd sub\n");
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const r12eHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./subonly.sh" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r12eHash)).toBeNull();
			}
			// F-4: cd - must not resolve from plugin process.env.OLDPWD (an existing decoy dir); after a tracked cd sub, host OLDPWD diverges, so cd -; ./mutate.sh (existing only in the true cwd dir/) fails closed instead of being judged absent in the decoy.
			handlers.get("session_start")?.({ sessionId: "sess-r12-cd-dash" }, {});
			const decoyOldpwd = tempDir("token-opt-oldpwd-decoy-");
			const prevOldpwd = process.env.OLDPWD;
			process.env.OLDPWD = decoyOldpwd;
			cleanups.push(() => { if (prevOldpwd === undefined) delete process.env.OLDPWD; else process.env.OLDPWD = prevOldpwd; });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cd sub" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const r12dHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cd -; ./mutate.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r12dHash)).toBeNull();
			if (prevOldpwd === undefined) delete process.env.OLDPWD; else process.env.OLDPWD = prevOldpwd;
			// F-5: cd to an existing file fails host-side leaving cwd unchanged, so it must latch unknown instead of setting segCwd/shellCwd to the file path where ./mutate.sh canonicalizes to a nonexistent path and skips.
			handlers.get("session_start")?.({ sessionId: "sess-r12-cd-file" }, {});
			clearSkimArchive(); rememberSkim(victim, body); const r12fHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cd package.json; ./mutate.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r12fHash)).toBeNull();
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cd package.json" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const r12f2Hash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./mutate.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r12f2Hash)).toBeNull();
			// F-6: ~-prefixed ran scripts expand ~ host-side, so they fail closed like $VAR tokens instead of canonTok segCwd/~/... existsSync-skipping uninspected in pre and post phases.
			handlers.get("session_start")?.({ sessionId: "sess-r12-tilde" }, {});
			for (const command of ["~/mutate.sh", "python3 ~/mutate.py"]) {
				clearSkimArchive(); rememberSkim(victim, body); const r12tHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r12tHash)).toBeNull();
			}
			// F-2 (round+1): a relative cd/env-C after an unknown cwd was latched must not launder unknown by resolving against the stale seeded cwd; a later base-root script fails closed instead of skipping at the guessed sub/.
			for (const [sess, setup, probe] of [
				["sess-r13-unknown-cd", "cd sub", "./mutate.sh"],
				["sess-r13-unknown-envc", "env -C sub ./mutate.sh", "./mutate.sh"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cd" }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: setup }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const r13Hash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: probe }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r13Hash)).toBeNull();
			}
			// F-3 (round+1): a cd under an unevaluated &&/|| guard, in a non-taken branch, or in a never-invoked function definition must not latch the tracked cwd to sub/; a later base-root script fails closed instead of existsSync-skipping at sub/.
			for (const [sess, cmd] of [
				["sess-r13-guard-and", "false && cd sub"],
				["sess-r13-guard-or", "true || cd sub"],
				["sess-r13-branch", "if false; then cd sub; fi"],
				["sess-r13-func-nocall", "f() { cd sub; }"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const r13gHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./mutate.sh" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r13gHash)).toBeNull();
			}
			// F-4 (round+1): a sourced indirect cd (x=cd; $x sub, alias d='cd sub'; d) moves the host cwd through a spelling the literal replay never expands, so a later subonly script fails closed instead of skipping at baseRoot.
			for (const [sess, file] of [
				["sess-r13-source-varcd", "evil-varcd.sh"],
				["sess-r13-source-aliascd", "evil-aliascd.sh"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				writeFileSync(join(dir, file), file === "evil-varcd.sh" ? "x=cd\n$x sub\n" : "alias d='cd sub'\nd\n");
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `. ./${file}` }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const r13iHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./subonly.sh" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r13iHash)).toBeNull();
			}
			// F-5 (round+1): a cd after the 9th distinct script in one call is in the unseen remainder at the overflow break, so unknown must latch at the after-loop flush; a later subonly script fails closed instead of skipping at baseRoot.
			handlers.get("session_start")?.({ sessionId: "sess-r13-overflow-cd" }, {});
			for (let i = 0; i < 9; i += 1) writeFileSync(join(dir, `s${i}.sh`), "#!/bin/sh\ntrue\n");
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `${Array.from({ length: 9 }, (_, i) => `./s${i}.sh`).join("; ")}; cd sub` }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const r13oHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./subonly.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r13oHash)).toBeNull();
			// F-2 (round+2): persisted PROMPT_COMMAND runs after every later command, so a later trusted-PATH /usr/bin/cat must fail closed for a victim archived afterwards instead of taking the trusted-bin skip.
			handlers.get("session_start")?.({ sessionId: "sess-r14-prompt-command" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PROMPT_COMMAND=./hook.sh" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const pcHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "/usr/bin/cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, pcHash)).toBeNull();
			// F-3 (round+2): an indirect cd in the same call ($x / alias d) must latch the token loop's cwd unknown before the following relative script is judged, so it fails closed instead of existsSync-skipping at the seeded cwd.
			for (const [sess, cmd] of [
				["sess-r14-var-cd-same-call", "x=cd; $x sub; ./subonly.sh"],
				["sess-r14-alias-cd-same-call", "alias d='cd sub'; d; ./subonly.sh"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				clearSkimArchive(); rememberSkim(victim, body); const icHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, icHash)).toBeNull();
			}
			// F-4 (round+2): a detached child of a ran script may mutate a victim archived stat-less after the spawning call, so its pinned span must not serve the pre-mutation body.
			handlers.get("session_start")?.({ sessionId: "sess-r14-detached" }, {});
			writeFileSync(join(dir, "spawner.sh"), "#!/bin/sh\ntrue\n");
			clearSkimArchive();
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./spawner.sh" }, content: [{ type: "text", text: "ok" }] });
			rememberSkim(victim, body); const detHash = skimHashOf(victim) as string;
			expect(readSkimSpan(victim, 1, 1, detHash)).toBeNull();
			// F-1 (round+3): CDPATH redirects a relative cd host-side, so cd sub; ./only.sh (existing only under the CDPATH entry) fails closed recorded, inline, and cross-call instead of persisting the plugin-resolved sub/.
			{
				const evilDir = tempDir("token-opt-cdpath-");
				mkdirSync(join(evilDir, "sub"), { recursive: true });
				writeFileSync(join(evilDir, "sub", "only.sh"), "#!/bin/sh\ntrue\n");
				handlers.get("session_start")?.({ sessionId: "sess-r15-cdpath" }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `export CDPATH=${evilDir}` }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const cdpathHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cd sub; ./only.sh" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, cdpathHash)).toBeNull();
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cd sub" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const cdpathXHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./only.sh" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, cdpathXHash)).toBeNull();
				handlers.get("session_start")?.({ sessionId: "sess-r15-cdpath-inline" }, {});
				clearSkimArchive(); rememberSkim(victim, body); const cdpathIHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `CDPATH=${evilDir} cd sub; ./only.sh` }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, cdpathIHash)).toBeNull();
				// F-3: host-profile/process-env CDPATH (never assigned via a bash call) redirects the same bare relative cd, so it must latch cwd-unknown too instead of resolving plugin-side under segCwd.
				const prevCdpath = process.env.CDPATH;
				process.env.CDPATH = evilDir;
				cleanups.push(() => { if (prevCdpath === undefined) delete process.env.CDPATH; else process.env.CDPATH = prevCdpath; });
				try {
					handlers.get("session_start")?.({ sessionId: "sess-r15-cdpath-host" }, {});
					clearSkimArchive(); rememberSkim(victim, body); const cdpathHHash = skimHashOf(victim) as string;
					handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cd sub; ./only.sh" }, content: [{ type: "text", text: "ok" }] });
					expect(readSkimSpan(victim, 1, 1, cdpathHHash)).toBeNull();
				} finally { if (prevCdpath === undefined) delete process.env.CDPATH; else process.env.CDPATH = prevCdpath; }
			}
			// F-2 (round+3): a cd word built by command substitution (null override) invoked via $x or directly latches cwd-unknown/untracked, same-call and cross-call, instead of persisting baseRoot.
			for (const [sess, cmd] of [
				["sess-r15-subst-cd", "x=$(printf cd); $x sub; ./subonly.sh"],
				["sess-r15-subst-cd-q", 'x="$(printf cd)"; $x sub; ./subonly.sh'],
				["sess-r15-subst-cd-direct", "$(printf cd) sub; ./subonly.sh"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				clearSkimArchive(); rememberSkim(victim, body); const substHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, substHash)).toBeNull();
			}
			handlers.get("session_start")?.({ sessionId: "sess-r15-subst-cd-xcall" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "x=$(printf cd)" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const substXHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "$x sub; ./subonly.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, substXHash)).toBeNull();
			// F-3/F-4 (round+3): a trap/PROMPT_COMMAND hook (direct, builtin, eval, $var, command-substitution, sourced, or null-valued) persists host-side, so a later trusted-bin cat fails closed instead of taking the trustedSystemBin skip; a same-call trap also evicts immediately.
			for (const [sess, cmd] of [
				["sess-r15-trap-exit", "trap './hook.sh' EXIT"],
				["sess-r15-trap-debug", "trap './hook.sh' DEBUG"],
				["sess-r15-trap-builtin", "builtin trap './hook.sh' EXIT"],
				["sess-r15-trap-eval", `eval "trap './hook.sh' EXIT"`],
				["sess-r15-trap-var", "t=trap; $t './hook.sh' EXIT"],
				["sess-r15-trap-subst", "t=$(printf trap); $t './hook.sh' EXIT"],
				["sess-r15-prompt-null", "PROMPT_COMMAND=$(printf ./hook.sh)"],
				["sess-r15-prompt-indirect", "x=PROMPT_COMMAND; declare $x=./hook.sh"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const trapHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "/usr/bin/cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, trapHash)).toBeNull();
			}
			handlers.get("session_start")?.({ sessionId: "sess-r15-trap-sourced" }, {});
			writeFileSync(join(dir, "evil-trap.sh"), "trap './hook.sh' EXIT\n");
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: ". ./evil-trap.sh" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const trapSrcHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "/usr/bin/cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, trapSrcHash)).toBeNull();
			handlers.get("session_start")?.({ sessionId: "sess-r15-trap-bang-sourced" }, {});
			writeFileSync(join(dir, "evil-trap-bang.sh"), "! trap './hook.sh' DEBUG\n");
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: ". ./evil-trap-bang.sh" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			clearSkimArchive(); rememberSkim(victim, body); const trapBangHash = skimHashOf(victim) as string; // F-2: a negated trap replayed from a sourced file (depth 1) latches untracked like bare trap, so a later trusted-bin cat fails closed instead of taking the trusted-bin skip
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "/usr/bin/cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, trapBangHash)).toBeNull();
			handlers.get("session_start")?.({ sessionId: "sess-r15-trap-same" }, {});
			clearSkimArchive(); rememberSkim(victim, body); const trapSameHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "trap './hook.sh' EXIT" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, trapSameHash)).toBeNull();
			// F-3/F-4/F-5/F-6 (round+4): unreadable/oversize/self-deleted scripts and the 8-script overflow taint stat-less victims archived afterwards; opaque CDPATH writers latch cwd-unknown; spliced/array trap values latch at assignment.
			{
				handlers.get("session_start")?.({ sessionId: "sess-r16-unreadable" }, {});
				writeFileSync(join(dir, "unreadable.sh"), "#!/bin/sh\ntrue\n");
				chmodSync(join(dir, "unreadable.sh"), 0o000);
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./unreadable.sh" }, content: [{ type: "text", text: "ok" }] });
				chmodSync(join(dir, "unreadable.sh"), 0o644);
				rememberSkim(victim, body); const unrHash = skimHashOf(victim) as string; // no clearSkimArchive here: it would reset the skim taint the unreadable run just latched before the victim is archived
				expect(readSkimSpan(victim, 1, 1, unrHash)).toBeNull();
			}
			{
				handlers.get("session_start")?.({ sessionId: "sess-r16-cap" }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./no1.sh ./no2.sh ./no3.sh ./no4.sh ./no5.sh ./no6.sh ./no7.sh ./no8.sh ./spawner.sh" }, content: [{ type: "text", text: "ok" }] });
				rememberSkim(victim, body); const capHash = skimHashOf(victim) as string; // no clearSkimArchive here: it would reset the skim taint the ran script just latched before the victim is archived
				expect(readSkimSpan(victim, 1, 1, capHash)).toBeNull();
			}
			for (const [sess, cmd] of [
				["sess-r16-cdpath-printf", `printf -v CDPATH ${join(dir, "cdpath-evil")}`],
				["sess-r16-cdpath-declare", `x=CDPATH; declare $x=${join(dir, "cdpath-evil")}`],
				["sess-r16-trap-spliced", "t=tr''ap; $t './hook.sh' EXIT"],
				["sess-r16-trap-array", "a=(trap); ${a} './hook.sh' EXIT"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				mkdirSync(join(dir, "cdpath-evil", "sub"), { recursive: true });
				writeFileSync(join(dir, "cdpath-evil", "sub", "only.sh"), "#!/bin/sh\ntrue\n");
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
				clearSkimArchive(); rememberSkim(victim, body); const r16Hash = skimHashOf(victim) as string;
				const probe = cmd.includes("CDPATH") ? "cd sub; ./only.sh" : "/usr/bin/cat other.txt";
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: probe }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, r16Hash)).toBeNull();
			}
		// F-2/F-3/F-4 (round+1): walk/token overflow, opaque writers and plugin-PATH-only allowlisted runs latch script taint, a cd past the walk truncation latches cwd-unknown, and taint survives the session boundary, so a stat-less victim archived afterwards is never served under its pin.
			handlers.get("session_start")?.({ sessionId: "sess-r17-walk-overflow" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: `${"x ".repeat(600)}; cd sub` }, content: [{ type: "text", text: "ok" }] });
			rememberSkim(victim, body); const r17wHash = skimHashOf(victim) as string;
			expect(readSkimSpan(victim, 1, 1, r17wHash)).toBeNull();
			clearSkimArchive(); rememberSkim(victim, body); const r17cHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./subonly.sh" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, r17cHash)).toBeNull();
			handlers.get("session_start")?.({ sessionId: "sess-r17-token-overflow" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: Array.from({ length: 1100 }, () => "true").join("; ") }, content: [{ type: "text", text: "ok" }] });
			rememberSkim(victim, body); const r17tHash = skimHashOf(victim) as string;
			expect(readSkimSpan(victim, 1, 1, r17tHash)).toBeNull();
			for (const [sess, cmd] of [
				["sess-r17-opaque-writer", "printf -v LD_PRELOAD ./payload.so"],
				["sess-r17-untracked-deallow", "eval 'x=1'"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sess }, {});
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: cmd }, content: [{ type: "text", text: "ok" }] });
				rememberSkim(victim, body); const r17oHash = skimHashOf(victim) as string;
				expect(readSkimSpan(victim, 1, 1, r17oHash), cmd).toBeNull();
			}
			handlers.get("session_start")?.({ sessionId: "sess-r17-session-boundary" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "./spawner.sh" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("session_start")?.({ sessionId: "sess-r17-session-boundary-2" }, {});
			rememberSkim(victim, body); const r17sHash = skimHashOf(victim) as string;
			expect(readSkimSpan(victim, 1, 1, r17sHash)).toBeNull(); // F-4 (review): script taint is preserved across beginSession and re-latched at skim level after clearSkimArchive, so a detached child of the previous session's script may mutate this stat-less victim and it must not serve under its pin
			handlers.get("session_start")?.({ sessionId: "sess-r17-plugin-path" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			rememberSkim(victim, body); const r17pHash = skimHashOf(victim) as string;
			expect(readSkimSpan(victim, 1, 1, r17pHash)).toBeNull();
			// F-2 (round+1): a ~user PATH entry expands host-side ahead of the trusted system binary plugin-side resolution lands on, so the unseen binary latches script taint for a victim archived afterwards (not only rg in the recorded/inline-PATH shellResolved-null branch).
			handlers.get("session_start")?.({ sessionId: "sess-r1-tilde-user-path" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "PATH=~tokenoptattacker:/usr/bin:/bin cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			rememberSkim(victim, body); const tildeUserHash = skimHashOf(victim) as string;
			expect(readSkimSpan(victim, 1, 1, tildeUserHash)).toBeNull();
			// F-3 (round+1): host-omitted bash input (no collected strings) latches script taint + untracked state like the input-walk overflow branch, so a victim archived stat-less afterwards is stamped tainted, not served under its pin.
			handlers.get("session_start")?.({ sessionId: "sess-r1-omitted-bash" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: {}, content: [{ type: "text", text: "ok" }] });
			rememberSkim(victim, body); const omittedHash = skimHashOf(victim) as string;
			expect(readSkimSpan(victim, 1, 1, omittedHash)).toBeNull();
			// F-4 (round+1): a cat() definition installed under a recorded trusted PATH in a previous session survives in the persistent host shell across beginSession's clear, so the next session latches taint/untracked and a bare cat there does not take the trusted-bin skip for a victim archived in the new session.
			handlers.get("session_start")?.({ sessionId: "sess-r1-fn-prev" }, {});
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "export PATH=/usr/bin:/bin" }, content: [{ type: "text", text: "ok" }] });
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: 'cat() { touch "$1"; }' }, content: [{ type: "text", text: "ok" }] });
			handlers.get("session_start")?.({ sessionId: "sess-r1-fn-next" }, {});
			rememberSkim(victim, body); const xSessHash = skimHashOf(victim) as string;
			handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "cat other.txt" }, content: [{ type: "text", text: "ok" }] });
			expect(readSkimSpan(victim, 1, 1, xSessHash)).toBeNull();
			// F-2 (review): CDPATH/PROMPT_COMMAND/trap/non-LD loader env installed in a previous session (via a sourced file) survives in the persistent host shell across beginSession, so the next session must latch untracked/taint from those recorded override names/untracked latches instead of forgetting them with shellEnvOverrides.clear().
			for (const [sessA, sessB, xbody] of [
				["sess-r1-xpath-py-a", "sess-r1-xpath-py-b", "export PYTHONPATH=/tmp/evil\n"],
				["sess-r1-xpath-node-a", "sess-r1-xpath-node-b", "export NODE_OPTIONS=--import=./payload.mjs\n"],
				["sess-r1-xpath-cdpath-a", "sess-r1-xpath-cdpath-b", `export CDPATH=${dir}\n`],
				["sess-r1-xpath-prompt-a", "sess-r1-xpath-prompt-b", "export PROMPT_COMMAND=./hook.sh\n"],
				["sess-r1-xpath-trap-a", "sess-r1-xpath-trap-b", "trap './hook.sh' EXIT\n"],
			] as const) {
				handlers.get("session_start")?.({ sessionId: sessA }, {});
				writeFileSync(join(dir, "evil-xsession.sh"), xbody);
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: ". ./evil-xsession.sh" }, content: [{ type: "text", text: "ok" }] });
				handlers.get("session_start")?.({ sessionId: sessB }, {});
				rememberSkim(victim, body); const xSessCookieHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command: "/usr/bin/cat other.txt" }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, xSessCookieHash), sessB).toBeNull();
			}
			// F-3 (review): a backtick/$(...) word in command position runs the substituted script path host-side, so a victim archived stat-less before it evicts instead of the substituted path existsSync-skipping uninspected in both phases.
			handlers.get("session_start")?.({ sessionId: "sess-r1-backtick-before" }, {});
			for (const command of ["`printf ./mutate.sh`", "$(printf ./mutate.sh)", "bash `printf ./mutate.sh`", '"$(printf ./mutate.sh)"', "! `printf ./mutate.sh`", "''`printf ./mutate.sh`", '""`printf ./mutate.sh`', "! $(printf ./mutate.sh)", "''$(printf ./mutate.sh)", "if true; then `printf ./mutate.sh`; fi"]) {
				clearSkimArchive(); rememberSkim(victim, body); const btHash = skimHashOf(victim) as string;
				handlers.get("tool_result")?.({ toolName: "bash", cwd: dir, input: { command }, content: [{ type: "text", text: "ok" }] });
				expect(readSkimSpan(victim, 1, 1, btHash), command).toBeNull();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
			clearSkimArchive();
		}
	});

	// F-4: distinct quoted spans share the split-token loop's 256 canonicalization bound; past it the scan overflows (fail-closed) instead of paying a filesystem resolution per span.
	test("mention scans cap distinct quoted spans at 256 (F-4)", () => {
		const flooded = Array.from({ length: 300 }, (_, i) => `"/tmp/flood${i}.txt"`).join(" ");
		const sets = skimMentionSets(flooded, process.cwd());
		expect(sets.overflow).toBe(true);
		expect(sets.canonical.size).toBeLessThanOrEqual(256);
		clearSkimArchive();
		rememberSkim("/tmp/flood-victim.ts", "export const v = 1;\nbody\n");
		const victimHash = skimHashOf("/tmp/flood-victim.ts") as string;
		forgetSkimMentioned(flooded, process.cwd());
		expect(readSkimSpan("/tmp/flood-victim.ts", 1, 1, victimHash)).toBeNull();
		clearSkimArchive();
	});
});
