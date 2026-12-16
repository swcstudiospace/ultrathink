/** Entry for Muse hook processes: reads the hook payload on stdin, prints the reply on stdout, always exits 0. */
import { runMuseHook } from "./muse.ts";

try {
	const raw = await Bun.stdin.text();
	const out = await runMuseHook(JSON.parse(raw) as Record<string, unknown>);
	if (out !== null) process.stdout.write(JSON.stringify(out));
} catch {
	// A hook must never block the turn.
}
process.exit(0);
