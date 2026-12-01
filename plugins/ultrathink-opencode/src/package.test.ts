// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, "..");
const packageScript = readFileSync(join(pluginRoot, "package.sh"), "utf8");

function writeFixture(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content, "utf8");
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

describe("package.sh fixture", () => {
	test("packs exactly the allowlist with manifest at root", () => {
		const dir = mkdtempSync(join(tmpdir(), "ultrathink-pack-"));
		try {
			writeFixture(join(dir, "package.json"), `{"name":"ultrathink-opencode","version":"9.9.9-fixture.1"}\n`);
			writeFixture(join(dir, "opencode.example.json"), `{}\n`);
			writeFixture(join(dir, "README.md"), `# fixture\n`);
			writeFixture(join(dir, "src", "server.ts"), `export const x = 1;\n`);
			writeFixture(join(dir, "src", "nested", "deep.ts"), `export const y = 2;\n`);
			writeFixture(join(dir, "src", "skip.test.ts"), `import { test } from "bun:test";\n`);
			writeFixture(join(dir, "src", ".hidden"), `nope\n`);
			writeFixture(join(dir, "commands", "one.md"), `---\ndescription: one\n---\n\nOne.\n`);
			writeFixture(join(dir, "commands", "two.md"), `---\ndescription: two\n---\n\nTwo.\n`);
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
			expect(run.exitCode).toBe(0);

			const archive = join(dir, "dist", "ultrathink-opencode-9.9.9-fixture.1.zip");
			const names = listZip(archive);
			const expected = [
				"README.md",
				"commands/one.md",
				"commands/two.md",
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
});
