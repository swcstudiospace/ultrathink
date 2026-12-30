// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Muse fires UserPromptSubmit for headless `muse exec` runs too. A run limited to one model step is a plain
 * completion that another program asked for: it gets one reply and cannot act on a plan, so planning it only costs
 * model calls and writes the plan text into that program's request. The hook payload carries nothing that tells the
 * two apart, so the answer is read from the Muse process that started the hook.
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";

interface ProcessInfo {
	argv: string[];
	ppid: number;
}

/** Reads one process's command line and parent; undefined where the platform does not expose them. */
type ProcessReader = (pid: number) => ProcessInfo | undefined;

/** The shell and launcher processes between Muse and the hook entry are few; a longer walk is not this chain. */
const MAX_ANCESTORS = 8;
const MUSE_BINARY = /^muse(-bin(-[\w.-]+)?)?$/;

const readProc: ProcessReader = (pid) => {
	try {
		const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
		// `pid (comm) state ppid …`; comm may itself hold spaces and parentheses, so read after the last ")".
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
		return { argv, ppid: Number.isInteger(ppid) ? ppid : 0 };
	} catch {
		// reason: fail-open: no /proc (macOS) or an exited process means the prompt is planned as before
		return undefined;
	}
};

function isOneStepExec(argv: readonly string[]): boolean {
	// Muse reads nothing after `--` as an option.
	const end = argv.indexOf("--");
	const options = argv.slice(1, end === -1 ? undefined : end);
	const exec = options.indexOf("exec");
	if (exec === -1) return false;
	const args = options.slice(exec + 1);
	return args.some(
		(arg, i) =>
			arg === "--max-model-steps=1" || (arg === "--max-model-steps" && args[i + 1] === "1"),
	);
}

/** True when the nearest Muse ancestor is a one-step `muse exec`. Unknown ancestry answers false. */
export function isHeadlessCompletion(
	read: ProcessReader = readProc,
	start: number = process.ppid,
): boolean {
	let pid = start;
	for (let depth = 0; depth < MAX_ANCESTORS && pid > 1; depth++) {
		const info = read(pid);
		if (!info) return false;
		if (MUSE_BINARY.test(basename(info.argv[0] ?? ""))) return isOneStepExec(info.argv);
		pid = info.ppid;
	}
	return false;
}
