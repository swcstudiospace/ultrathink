/** Entry for Muse hook processes: reads the hook payload on stdin, prints the reply on stdout, always exits 0. */
import { runMuseHook } from "./muse.ts";

/** Resolves only once the chunk is flushed, so process.exit cannot truncate a large payload on a pipe. */
function writeStdout(text: string): Promise<void> {
	return new Promise((resolve, reject) => {
		process.stdout.write(text, (error) => (error ? reject(error) : resolve()));
	});
}

try {
	const raw = await Bun.stdin.text();
	const out = await runMuseHook(JSON.parse(raw) as Record<string, unknown>);
	if (out !== null) await writeStdout(JSON.stringify(out));
} catch {
	// A hook must never block the turn.
}
process.exit(0);
