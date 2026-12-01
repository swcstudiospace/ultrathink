// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import {
	mkdtempSync,
	writeFileSync,
	mkdirSync,
	readFileSync,
	rmSync,
	chmodSync,
	readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { remoteCall, StdioMcp } from "./transport.ts";
import { buildToolsCall, buildToolsList, parseToolsList } from "./tools.ts";

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, "..");
const packageScript = readFileSync(join(pluginRoot, "package.sh"), "utf8");

const FIXTURE_VERSION = "9.9.9-fixture.1";

// The six slash commands the plugin ships. Fixture commands use these names
// so the install check can resolve every one of them against the stubs.
const COMMANDS_SIX = [
	"ultrathink",
	"ultrathink-last",
	"ultrathink-plan",
	"ultrathink-quick",
	"ultrathink-status",
	"ultrathink-think",
];

// The MCP tools the stubs advertise. SKILL.md documents these as the native
// tools, so install verification requires them from both transports.
const MCP_TOOLS = [
	"ultrathink_uplift",
	"ultrathink_cancel",
	"ultrathink_plan",
	"ultrathink_pending",
	"ultrathink_show",
	"ultrathink_answer",
	"ultrathink_result",
	"ultrathink_graph",
	"ultrathink_sessions",
	"ultrathink_status",
	"ultrathink_command",
];

const STUB_TOOLS = MCP_TOOLS.map((name) => ({
	name,
	description: `${name} stub`,
	inputSchema: { type: "object" },
}));

// Shapes that must never ship in the archive. Each has a fixture-safe
// spelling (no live credential), and the install check fails on a match.
const SECRET_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
	{ label: "private-key", pattern: /-----BEGIN (?:RSA )?PRIVATE KEY-----/ },
	{ label: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
	{ label: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{8,}\b/ },
	{ label: "github-token", pattern: /\bghp_[A-Za-z0-9]{8,}\b/ },
	{ label: "slack-token", pattern: /\bxox[bpas]-[A-Za-z0-9-]{8,}\b/ },
];

function writeFixture(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content, "utf8");
}

function hasPython3(): boolean {
	return Bun.spawnSync(["python3", "--version"]).exitCode === 0;
}

function listZip(archive: string): string[] {
	// Prefer unzip when present; otherwise fall back to python3 stdlib.
	const probe = Bun.spawnSync(["unzip", "-Z1", archive]);
	if (probe.exitCode === 0) {
		return probe.stdout
			.toString()
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0)
			.sort();
	}
	const py = Bun.spawnSync([
		"python3",
		"-c",
		"import sys, zipfile; print('\\n'.join(sorted(zipfile.ZipFile(sys.argv[1]).namelist())))",
		archive,
	]);
	if (py.exitCode !== 0) throw new Error(`cannot list zip ${archive}: ${py.stderr.toString()}`);
	return py.stdout
		.toString()
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.sort();
}

function readZipEntry(archive: string, name: string): string {
	const probe = Bun.spawnSync(["unzip", "-p", archive, name]);
	if (probe.exitCode === 0) return probe.stdout.toString();
	const py = Bun.spawnSync([
		"python3",
		"-c",
		"import sys, zipfile; sys.stdout.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]).decode())",
		archive,
		name,
	]);
	if (py.exitCode !== 0) throw new Error(`cannot read ${name} from ${archive}`);
	return py.stdout.toString();
}

function unzipTo(archive: string, dest: string): void {
	mkdirSync(dest, { recursive: true });
	const probe = Bun.spawnSync(["unzip", "-q", archive, "-d", dest]);
	if (probe.exitCode === 0) return;
	const py = Bun.spawnSync([
		"python3",
		"-c",
		"import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])",
		archive,
		dest,
	]);
	if (py.exitCode !== 0) throw new Error(`cannot unzip ${archive}: ${py.stderr.toString()}`);
}

function walkFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkFiles(path));
		else if (entry.isFile()) out.push(path);
	}
	return out.sort();
}

// Builds the synthetic plugin tree, runs package.sh inside it, and returns
// the scratch dir and the archive path. The caller removes the dir.
function buildFixtureArchive(): { dir: string; archive: string; manifest: string } {
	const dir = mkdtempSync(join(tmpdir(), "ultrathink-pack-"));
	const manifest = `{"name":"ultrathink-opencode","version":"${FIXTURE_VERSION}"}\n`;
	writeFixture(join(dir, "package.json"), manifest);
	writeFixture(join(dir, "opencode.example.json"), `{}\n`);
	writeFixture(join(dir, "README.md"), `# fixture\n`);
	writeFixture(join(dir, "src", "server.ts"), `export const x = 1;\n`);
	writeFixture(join(dir, "src", "nested", "deep.ts"), `export const y = 2;\n`);
	writeFixture(join(dir, "src", "skip.test.ts"), `import { test } from "bun:test";\n`);
	writeFixture(join(dir, "src", ".hidden"), `nope\n`);
	for (const name of COMMANDS_SIX) {
		writeFixture(
			join(dir, "commands", `${name}.md`),
			`---\ndescription: ${name} command\n---\n\n${name}.\n`,
		);
	}
	writeFixture(join(dir, "commands", ".hidden.md"), `---\ndescription: hidden\n---\n`);
	writeFixture(join(dir, "commands", "skip.test.md"), `---\ndescription: skip\n---\n`);
	writeFixture(join(dir, "commands", "notes.txt"), `not a command\n`);
	writeFixture(join(dir, "skills", "ultrathink-opencode", "SKILL.md"), `---\nname: x\ndescription: y\n---\n`);
	writeFixture(join(dir, "skills", "extra.md"), `extra\n`);
	writeFixture(join(dir, "skills", "ultrathink-opencode", "skip.test.md"), `skip\n`);
	writeFixture(join(dir, "skills", ".hidden"), `skip\n`);
	// Stray secrets and editor droppings that must never reach the archive.
	writeFixture(join(dir, ".env"), `SECRET=1\n`);
	writeFixture(join(dir, "secret.key"), `key\n`);
	writeFixture(join(dir, "notes.bak"), `bak\n`);
	writeFixture(join(dir, "id_rsa"), `rsa\n`);

	const scriptPath = join(dir, "package.sh");
	writeFileSync(scriptPath, packageScript, "utf8");
	chmodSync(scriptPath, 0o755);

	const run = Bun.spawnSync(["sh", scriptPath], { cwd: dir });
	if (run.exitCode !== 0) throw new Error(`package.sh failed: ${run.stderr.toString()}`);

	const archive = join(dir, "dist", `ultrathink-opencode-${FIXTURE_VERSION}.zip`);
	return { dir, archive, manifest };
}

describe("package.sh fixture", () => {
	test("packs exactly the allowlist with manifest at root", () => {
		const { dir, archive, manifest } = buildFixtureArchive();
		try {
			const names = listZip(archive);
			const expected = [
				"README.md",
				...COMMANDS_SIX.map((name) => `commands/${name}.md`),
				"opencode.example.json",
				"package.json",
				"skills/extra.md",
				"skills/ultrathink-opencode/SKILL.md",
				"src/nested/deep.ts",
				"src/server.ts",
			].sort();
			expect(names).toEqual(expected);

			// Manifest sits at the archive root, not nested or prefixed.
			expect(names).toContain("package.json");
			for (const name of names) {
				expect(name.startsWith("./")).toBe(false);
				expect(name.startsWith("/")).toBe(false);
				expect(name.startsWith("dist/")).toBe(false);
			}

			// The archived manifest is the fixture manifest verbatim.
			expect(readZipEntry(archive, "package.json")).toBe(manifest);

			// No dotfiles, no tests, no secrets anywhere in the archive.
			for (const name of names) {
				const segments = name.split("/");
				for (const segment of segments) {
					expect(segment.startsWith(".")).toBe(false);
				}
				expect(name.includes(".test.")).toBe(false);
			}
			expect(names.some((n) => n === ".env" || n.endsWith("/.env"))).toBe(false);
			expect(names.some((n) => n.endsWith(".key") || n.endsWith(".bak") || n.endsWith("id_rsa"))).toBe(
				false,
			);
			expect(names.some((n) => n.endsWith(".txt"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test.skipIf(!hasPython3())("rebuilds byte-identical archives", () => {
		const { dir, archive } = buildFixtureArchive();
		try {
			const first = readFileSync(archive);
			const rerun = Bun.spawnSync(["sh", join(dir, "package.sh")], { cwd: dir });
			expect(rerun.exitCode).toBe(0);
			expect(readFileSync(archive).equals(first)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// The install check below unpacks the archive into a clean dir and proves
// the result works: manifest, commands and skill present, no secret-shaped
// strings, and every command resolves over both MCP transports.

function toolNames(response: { result?: unknown; error?: unknown }, label: string): string[] {
	if (response.error !== undefined && response.error !== null) {
		throw new Error(`install check: ${label} tools/list failed: ${JSON.stringify(response.error)}`);
	}
	const result = response.result;
	const tools =
		result !== null && typeof result === "object" && "tools" in result ? result.tools : result;
	return parseToolsList(tools).map((def) => def.name);
}

function assertResolved(
	response: { result?: unknown; error?: unknown },
	label: string,
	command: string,
): void {
	if (response.error !== undefined && response.error !== null) {
		throw new Error(
			`install check: ${label} cannot resolve /${command}: ${JSON.stringify(response.error)}`,
		);
	}
	const text = JSON.stringify(response.result ?? null);
	if (!text.includes(command)) {
		throw new Error(`install check: ${label} resolved /${command} without naming it`);
	}
}

async function verifyRemote(url: string): Promise<void> {
	const list = await remoteCall({ kind: "remote", url }, buildToolsList("install-remote-list"));
	const names = toolNames(list, "remote");
	for (const tool of MCP_TOOLS) {
		if (!names.includes(tool)) throw new Error(`install check: remote hides MCP tool ${tool}`);
	}
	for (const command of COMMANDS_SIX) {
		const reply = await remoteCall(
			{ kind: "remote", url },
			buildToolsCall(`install-remote-${command}`, "ultrathink_command", { command, args: "" }),
		);
		assertResolved(reply, "remote", command);
	}
}

async function verifyLocal(command: string[]): Promise<void> {
	const mcp = StdioMcp.launch(command);
	try {
		const list = await mcp.request(buildToolsList("install-local-list"));
		const names = toolNames(list, "local");
		for (const tool of MCP_TOOLS) {
			if (!names.includes(tool)) throw new Error(`install check: local hides MCP tool ${tool}`);
		}
		for (const name of COMMANDS_SIX) {
			const reply = await mcp.request(
				buildToolsCall(`install-local-${name}`, "ultrathink_command", { command: name, args: "" }),
			);
			assertResolved(reply, "local", name);
		}
	} finally {
		mcp.close();
	}
	}

function readManifestName(dir: string): string {
	let manifest: unknown;
	try {
		manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	} catch {
		throw new Error("install check: missing or unreadable manifest package.json");
	}
	if (typeof manifest !== "object" || manifest === null) {
		throw new Error("install check: manifest package.json is not an object");
	}
	if (!("name" in manifest) || typeof manifest.name !== "string") {
		throw new Error("install check: manifest package.json has no name");
	}
	return manifest.name;
}

async function verifyInstall(dir: string, remoteUrl: string, localCommand: string[]): Promise<void> {
	readManifestName(dir);

	for (const name of COMMANDS_SIX) {
		let text: string;
		try {
			text = readFileSync(join(dir, "commands", `${name}.md`), "utf8");
		} catch {
			throw new Error(`install check: missing command ${name}`);
		}
		if (!/^description:\s*\S/m.test(text)) {
			throw new Error(`install check: command ${name} has no description`);
		}
	}

	let skill: string;
	try {
		skill = readFileSync(join(dir, "skills", "ultrathink-opencode", "SKILL.md"), "utf8");
	} catch {
		throw new Error("install check: missing skill skills/ultrathink-opencode/SKILL.md");
	}
	if (!/^name:\s*\S/m.test(skill)) throw new Error("install check: skill has no name");
	if (!/^description:\s*\S/m.test(skill)) throw new Error("install check: skill has no description");

	for (const file of walkFiles(dir)) {
		const text = readFileSync(file, "utf8");
		for (const { label, pattern } of SECRET_PATTERNS) {
			if (pattern.test(text)) {
				throw new Error(`install check: secret-shaped string (${label}) in ${relative(dir, file)}`);
			}
		}
	}

	await verifyRemote(remoteUrl);
	await verifyLocal(localCommand);
}

function localStubSource(): string {
	const header = `const tools = ${JSON.stringify(STUB_TOOLS)};\nconst commands = ${JSON.stringify(COMMANDS_SIX)};\n`;
	return (
		header +
		`let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString();
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg === null || typeof msg !== "object" || !("id" in msg)) continue;
    const reply = handle(msg);
    if (reply !== undefined) process.stdout.write(JSON.stringify(reply) + "\\n");
  }
});
function handle(msg) {
  if (msg.method === "tools/list") return { jsonrpc: "2.0", id: msg.id, result: { tools } };
  if (msg.method === "tools/call") {
    const params = msg.params ?? {};
    if (params.name === "ultrathink_command") {
      const cmd = params.arguments === null || typeof params.arguments !== "object" ? undefined : params.arguments.command;
      if (typeof cmd === "string" && commands.indexOf(cmd) >= 0) {
        return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "resolved:" + cmd }] } };
      }
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown command " + String(cmd) } };
    }
    return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown tool " + String(params.name) } };
  }
  return { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32601, message: "unknown method" } };
}
`
	);
}

interface InstallStubServer {
	readonly port: number | undefined;
	stop: (closeActiveConnections?: boolean) => void;
}

describe("install verification", () => {
	let httpServer: InstallStubServer | null = null;
	let remoteUrl = "";
	let stubDir = "";
	let localCommand: string[] = [];

	beforeAll(() => {
		httpServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const body = (await req.json()) as { id?: unknown; method?: unknown; params?: unknown };
				if (body.method === "tools/list") {
					return Response.json({ jsonrpc: "2.0", id: body.id ?? null, result: { tools: STUB_TOOLS } });
				}
				if (body.method === "tools/call") {
					const params = (body.params ?? {}) as { name?: unknown; arguments?: unknown };
					if (params.name === "ultrathink_command") {
						const args = (params.arguments ?? {}) as { command?: unknown };
						if (typeof args.command === "string" && COMMANDS_SIX.includes(args.command)) {
							return Response.json({
								jsonrpc: "2.0",
								id: body.id ?? null,
								result: { content: [{ type: "text", text: `resolved:${args.command}` }] },
							});
						}
						return Response.json({
							jsonrpc: "2.0",
							id: body.id ?? null,
							error: { code: -32602, message: `unknown command ${String(args.command)}` },
						});
					}
					return Response.json({
						jsonrpc: "2.0",
						id: body.id ?? null,
						error: { code: -32601, message: `unknown tool ${String(params.name)}` },
					});
				}
				return Response.json({
					jsonrpc: "2.0",
					id: body.id ?? null,
					error: { code: -32601, message: "unknown method" },
				});
			},
		});
		remoteUrl = `http://127.0.0.1:${httpServer!.port}/mcp`;
		stubDir = mkdtempSync(join(tmpdir(), "ultrathink-install-stub-"));
		const stubPath = join(stubDir, "mcp-stub.mjs");
		writeFixture(stubPath, localStubSource());
		localCommand = [process.execPath, stubPath];
	});

	afterAll(() => {
		httpServer?.stop(true);
		httpServer = null;
		rmSync(stubDir, { recursive: true, force: true });
	});

	function freshInstall(): { dir: string; installDir: string } {
		const { dir, archive } = buildFixtureArchive();
		const installDir = join(dir, "install");
		unzipTo(archive, installDir);
		return { dir, installDir };
	}

	test("clean install resolves all six commands on both MCP modes", async () => {
		const { dir, installDir } = freshInstall();
		try {
			await verifyInstall(installDir, remoteUrl, localCommand);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("missing manifest fails install verification", async () => {
		const { dir, installDir } = freshInstall();
		try {
			rmSync(join(installDir, "package.json"), { force: true });
			await expect(verifyInstall(installDir, remoteUrl, localCommand)).rejects.toThrow(/manifest/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("missing command fails install verification", async () => {
		const { dir, installDir } = freshInstall();
		try {
			rmSync(join(installDir, "commands", "ultrathink-status.md"), { force: true });
			await expect(verifyInstall(installDir, remoteUrl, localCommand)).rejects.toThrow(
				/command ultrathink-status/,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("missing skill fails install verification", async () => {
		const { dir, installDir } = freshInstall();
		try {
			rmSync(join(installDir, "skills", "ultrathink-opencode", "SKILL.md"), { force: true });
			await expect(verifyInstall(installDir, remoteUrl, localCommand)).rejects.toThrow(/skill/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("secret-shaped string fails install verification", async () => {
		const { dir, installDir } = freshInstall();
		try {
			const target = join(installDir, "commands", "ultrathink.md");
			writeFileSync(target, `${readFileSync(target, "utf8")}\nkey = "sk-ant-fixture-0123456789abcdef"\n`, "utf8");
			await expect(verifyInstall(installDir, remoteUrl, localCommand)).rejects.toThrow(/secret/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
