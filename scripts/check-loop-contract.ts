// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * The Loop Contract drift check (UT-3): rebuilds the contract artefacts
 * (guard catalogue, loop contract and its README, conformance corpus,
 * program closeout)
 * from the FSM code and compares them byte for byte with the committed
 * files. On divergence it prints a readable line diff per artefact plus
 * the regeneration commands and exits 1; on agreement it prints the
 * artefact digests and exits 0. CI runs this as the named Loop contract
 * drift step; the unit drift tests in src/workflow ride the test suite.
 * Run: bun run check:loop-contract
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildConformanceCorpus } from "../src/workflow/conformance-corpus.ts";
import { buildGuardCatalogue } from "../src/workflow/guard-catalogue.ts";
import { buildLoopContract, renderLoopContractReadme } from "../src/workflow/loop-contract.ts";
import {
	buildProgramCloseoutArtefact,
	renderProgramCloseoutArtefact,
} from "../src/workflow/program-closeout.ts";

const dir = join(import.meta.dir, "..", "contracts", "loop-contract");

function serialise(value: unknown): string {
	return `${JSON.stringify(value, null, "\t")}\n`;
}

interface Artefact {
	readonly name: string;
	readonly content: string;
	readonly digest: string;
	readonly regenerate: string;
}

function expectedArtefacts(): Artefact[] {
	const catalogue = buildGuardCatalogue();
	const contract = buildLoopContract();
	const corpus = buildConformanceCorpus();
	const programCloseout = buildProgramCloseoutArtefact();
	const summary = {
		walks: corpus.walks.length,
		legal: corpus.walks.filter((walk) => walk.kind === "legal").length,
		illegal: corpus.walks.filter((walk) => walk.kind === "illegal").length,
	};
	return [
		{
			name: "guard-catalogue.json",
			content: serialise(catalogue),
			digest: catalogue.digest,
			regenerate: "bun run gen:guard-catalogue",
		},
		{
			name: "loop-contract.json",
			content: serialise(contract),
			digest: contract.digest,
			regenerate: "bun run gen:loop-contract",
		},
		{
			name: "README.md",
			content: renderLoopContractReadme(contract, summary),
			digest: contract.digest,
			regenerate: "bun run gen:loop-contract",
		},
		{
			name: "conformance-corpus.json",
			content: serialise(corpus),
			digest: corpus.digest,
			regenerate: "bun run gen:conformance-corpus",
		},
		{
			name: "program-closeout.json",
			content: renderProgramCloseoutArtefact(programCloseout),
			digest: programCloseout.digest,
			regenerate: "bun run gen:program-closeout",
		},
	];
}

type DiffOp = { readonly kind: "same" | "del" | "add"; readonly line: string };

/** Line diff via longest common subsequence: committed lines against regenerated lines. */
function diffOps(committed: readonly string[], fresh: readonly string[]): DiffOp[] {
	const n = committed.length;
	const m = fresh.length;
	const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
	for (let i = n - 1; i >= 0; i--) {
		const row = dp[i] as number[];
		const below = dp[i + 1] as number[];
		for (let j = m - 1; j >= 0; j--) {
			row[j] =
				committed[i] === fresh[j]
					? (below[j + 1] ?? 0) + 1
					: Math.max(below[j] ?? 0, row[j + 1] ?? 0);
		}
	}
	const ops: DiffOp[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (committed[i] === fresh[j]) {
			ops.push({ kind: "same", line: committed[i] as string });
			i++;
			j++;
		} else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
			ops.push({ kind: "del", line: committed[i] as string });
			i++;
		} else {
			ops.push({ kind: "add", line: fresh[j] as string });
			j++;
		}
	}
	while (i < n) {
		ops.push({ kind: "del", line: committed[i] as string });
		i++;
	}
	while (j < m) {
		ops.push({ kind: "add", line: fresh[j] as string });
		j++;
	}
	return ops;
}

/** Renders the diff with two lines of context around each change group, capped for readability. */
function renderDiff(name: string, committed: string, fresh: string): string {
	const ops = diffOps(committed.split("\n"), fresh.split("\n"));
	const CONTEXT = 2;
	const CAP = 160;
	const shown = new Set<number>();
	ops.forEach((op, index) => {
		if (op.kind === "same") return;
		for (
			let k = Math.max(0, index - CONTEXT);
			k <= Math.min(ops.length - 1, index + CONTEXT);
			k++
		) {
			shown.add(k);
		}
	});
	const out: string[] = [
		`--- committed contracts/loop-contract/${name}`,
		`+++ regenerated ${name}`,
	];
	let last = -2;
	let printed = 0;
	ops.forEach((op, index) => {
		if (!shown.has(index)) return;
		if (printed >= CAP) return;
		if (index > last + 1) out.push("...");
		const prefix = op.kind === "same" ? "  " : op.kind === "del" ? "- " : "+ ";
		out.push(`${prefix}${op.line}`);
		last = index;
		printed++;
	});
	if (printed >= CAP) out.push(`... (diff capped at ${CAP} lines)`);
	return out.join("\n");
}

let failed = false;
for (const artefact of expectedArtefacts()) {
	const path = join(dir, artefact.name);
	const committed = existsSync(path) ? readFileSync(path, "utf8") : "";
	if (committed === artefact.content) {
		console.log(`ok ${artefact.name} (digest ${artefact.digest})`);
		continue;
	}
	failed = true;
	console.error(`DRIFT ${artefact.name}: committed file diverges from the FSM code`);
	console.error(renderDiff(artefact.name, committed, artefact.content));
	console.error(`regenerate: ${artefact.regenerate}`);
}
if (failed) {
	console.error(
		"Loop contract drift: regenerate the artefacts with the commands above and commit the result.",
	);
	process.exit(1);
}
console.log("loop contract: all artefacts match the FSM code");
