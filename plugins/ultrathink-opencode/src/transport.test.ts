// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remoteCall, StdioMcp } from "./transport.ts";

// --- Loopback HTTP stub for remoteCall ---

let mode: "ok" | "http500" | "nonjsonrpc" = "ok";
interface LoopbackStub {
	port: number | undefined;
	stop: (closeActiveConnections?: boolean) => void;
}
let httpServer: LoopbackStub | null = null;
let baseUrl = "";

beforeAll(() => {
	httpServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			if (mode === "http500") return new Response("boom", { status: 500 });
			if (mode === "nonjsonrpc") return Response.json({ hello: "not-jsonrpc" });
			const body = (await req.json()) as { id?: unknown; params?: unknown; method?: unknown };
			return Response.json({ jsonrpc: "2.0", id: body.id ?? 1, result: { echo: body.params ?? null } });
		},
	});
	baseUrl = `http://127.0.0.1:${httpServer!.port}/mcp`;
});

afterAll(() => {
	httpServer?.stop(true);
	httpServer = null;
});

describe("remoteCall", () => {
	test("round-trips a JSON-RPC payload over loopback HTTP", async () => {
		mode = "ok";
		const res = await remoteCall(
			{ kind: "remote", url: baseUrl },
			{ jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "t", arguments: { a: 1 } } },
		);
		expect(res.jsonrpc).toBe("2.0");
		expect(res.id).toBe(42);
		expect(res.result).toEqual({ echo: { name: "t", arguments: { a: 1 } } });
	});

	test("refuses HTTP error statuses", async () => {
		mode = "http500";
		try {
			await expect(
				remoteCall(
					{ kind: "remote", url: baseUrl },
					{ jsonrpc: "2.0", id: 1, method: "tools/list" },
				),
			).rejects.toThrow(/HTTP 500/);
		} finally {
			mode = "ok";
		}
	});

	test("refuses non-JSON-RPC replies", async () => {
		mode = "nonjsonrpc";
		try {
			await expect(
				remoteCall(
					{ kind: "remote", url: baseUrl },
					{ jsonrpc: "2.0", id: 1, method: "tools/list" },
				),
			).rejects.toThrow(/outside JSON-RPC/);
		} finally {
			mode = "ok";
		}
	});
});

describe("StdioMcp", () => {
	test("request round-trip over stdio and close kills the child", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ultrathink-stdio-"));
		const stubPath = join(dir, "stub.mjs");
		const pidFile = join(dir, "child.pid");
		writeFileSync(
			stubPath,
			`import { writeFileSync } from "node:fs";
const pidFile = process.argv[2];
if (pidFile) writeFileSync(pidFile, String(process.pid), "utf8");
let buf = "";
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
    const reply = { jsonrpc: "2.0", id: msg.id, result: { method: msg.method, echo: msg.params ?? null } };
    process.stdout.write(JSON.stringify(reply) + "\\n");
  }
});
`,
			"utf8",
		);
		let mcp: StdioMcp | null = null;
		// Event-loop yields only (no wall-clock delay): the awaited conditions
		// are child readiness and exit, not time.
		async function waitForPid(path: string): Promise<number> {
			for (let i = 0; i < 5000; i++) {
				try {
					const text = await Bun.file(path).text();
					const pid = Number(text.trim());
					if (Number.isInteger(pid) && pid > 0) return pid;
				} catch {
					// not written yet; fall through to yield
				}
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
			}
			throw new Error(`timed out waiting for pid file ${path}`);
		}
		async function waitForExit(pid: number): Promise<boolean> {
			for (let i = 0; i < 5000; i++) {
				try {
					process.kill(pid, 0);
				} catch {
					return true;
				}
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
			}
			return false;
		}
		try {
			mcp = StdioMcp.launch([process.execPath, stubPath, pidFile]);
			expect(mcp.running).toBe(true);

			// Sequential round-trips with numeric and string ids. Awaiting the
			// request promise itself waits for child readiness: the stub only
			// replies after startup, so no guessed sleep is needed.
			const first = await mcp.request({ jsonrpc: "2.0", id: 1, method: "tools/list" });
			expect(first.id).toBe(1);
			expect(first.jsonrpc).toBe("2.0");

			// The stub writes its pid synchronously at startup, so by the time
			// the first reply arrives the pid file must exist.
			const pid = await waitForPid(pidFile);
			expect(pid).toBeGreaterThan(0);
			// Child answers kill-0 while alive.
			process.kill(pid, 0);

			const second = await mcp.request({
				jsonrpc: "2.0",
				id: "s-2",
				method: "tools/call",
				params: { name: "ultrathink_plan", arguments: { prompt: "hi" } },
			});
			expect(second.id).toBe("s-2");
			expect(second.result).toEqual({
				method: "tools/call",
				echo: { name: "ultrathink_plan", arguments: { prompt: "hi" } },
			});

			// Multiplexed concurrent calls resolve by id.
			const [a, b] = await Promise.all([
				mcp.request({ jsonrpc: "2.0", id: 11, method: "tools/list" }),
				mcp.request({ jsonrpc: "2.0", id: 12, method: "tools/list" }),
			]);
			expect(a.id).toBe(11);
			expect(b.id).toBe(12);

			mcp.close();
			expect(mcp.running).toBe(false);
			// Idempotent close.
			mcp.close();
			// Calls after close fail.
			await expect(
				mcp.request({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
			).rejects.toThrow(/closed/);

			// The child process is gone after close (kill-0 throws).
			expect(await waitForExit(pid)).toBe(true);
		} finally {
			try {
				mcp?.close();
			} catch {
				// ignore
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("empty spawn command is refused", () => {
		expect(() => StdioMcp.launch([])).toThrow(/empty command/);
	});

	test("a server that exits rejects its pending calls with what it said", async () => {
		const mcp = StdioMcp.launch([process.execPath, "-e", "console.error('startup failed'); process.exit(3)"]);
		await expect(mcp.request({ jsonrpc: "2.0", id: 1, method: "initialize" })).rejects.toThrow(
			/exited with code 3: startup failed/,
		);
		expect(mcp.running).toBe(false);
		await expect(mcp.request({ jsonrpc: "2.0", id: 2, method: "tools/list" })).rejects.toThrow(/closed/);
	}, 10_000);

	test("a reply written just before the server exits is still delivered", async () => {
		const reply = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "last words" });
		const mcp = StdioMcp.launch([
			process.execPath,
			"-e",
			`process.stdin.once("data", () => process.stdout.write(${JSON.stringify(`${reply}\n`)}, () => process.exit(0)))`,
		]);
		expect((await mcp.request({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result).toBe("last words");
	}, 10_000);

	test("close kills a server that ignores SIGTERM", async () => {
		const stub = `process.on("SIGTERM", () => {});
process.stdin.on("data", () => process.stdout.write('{"jsonrpc":"2.0","id":1,"result":"ready"}\\n'));`;
		const mcp = StdioMcp.launch([process.execPath, "-e", stub]);
		// The child is private; awaiting its exit is what proves it was killed.
		const spawned = mcp as unknown as { child: { exited: Promise<number> } };
		// The reply proves the SIGTERM handler is installed.
		await mcp.request({ jsonrpc: "2.0", id: 1, method: "tools/list" });
		mcp.close();
		await spawned.child.exited;
	}, 10_000);

	test("a request can shorten the server's deadline", async () => {
		const mcp = StdioMcp.launch([process.execPath, "-e", "process.stdin.resume()"]);
		await expect(mcp.request({ jsonrpc: "2.0", id: 1, method: "initialize" }, 200)).rejects.toThrow(
			/did not answer initialize within 200 ms/,
		);
		expect(mcp.running).toBe(false);
	}, 10_000);

	test("a failed write closes the server and says so", async () => {
		const mcp = StdioMcp.launch([process.execPath, "-e", "process.stdin.resume()"]);
		// The pipe itself cannot be made to throw on demand, so the child is stood in for.
		const holder = mcp as unknown as { child: { stdin: unknown; kill(): void } };
		const real = holder.child;
		const write = () => {
			throw new Error("EPIPE");
		};
		holder.child = { stdin: { write }, kill: () => real.kill() };
		await expect(mcp.request({ jsonrpc: "2.0", id: 1, method: "tools/list" })).rejects.toThrow(
			/could not be written to: EPIPE/,
		);
		expect(mcp.running).toBe(false);
	}, 10_000);

	test("a server that leaves a request unanswered is killed, closed and its late reply dropped", async () => {
		// Survives SIGTERM and would answer the first request long after its deadline.
		const stub = `process.on("SIGTERM", () => {});
process.stdin.on("data", () => setTimeout(() => process.stdout.write('{"jsonrpc":"2.0","id":1,"result":"late"}\\n'), 5_000));`;
		const mcp = StdioMcp.launch([process.execPath, "-e", stub], undefined, 1_000);
		// The child is private; its pid is what proves it was killed.
		const spawned = mcp as unknown as { child: { pid: number } };
		const { pid } = spawned.child;
		try {
			const first = mcp.request({ jsonrpc: "2.0", id: 1, method: "tools/list" });
			const second = mcp.request({ jsonrpc: "2.0", id: 2, method: "tools/call" });
			// Settled together: Bun 1.2's `rejects` blocks, which would leave the second rejection unhandled.
			const messages = [first, second].map((call) => call.catch((error: Error) => error.message));
			expect(await Promise.all(messages)).toEqual([
				"MCP stdio server did not answer tools/list within 1000 ms",
				"MCP stdio server closed after tools/list went unanswered",
			]);
			expect(mcp.running).toBe(false);
			await expect(mcp.request({ jsonrpc: "2.0", id: 1, method: "tools/list" })).rejects.toThrow(/closed/);
			const alive = () => {
				try {
					return process.kill(pid, 0);
				} catch {
					return false;
				}
			};
			// A real child's exit has no event here, so the platform is polled for it.
			while (alive()) await Bun.sleep(10);
		} finally {
			mcp.close();
		}
	}, 10_000);
});
