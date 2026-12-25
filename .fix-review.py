import pathlib
import re


def read(path: str) -> str:
    return pathlib.Path(path).read_text()


def write(path: str, text: str) -> None:
    pathlib.Path(path).write_text(text)


def edit(path: str, old: str, new: str) -> None:
    text = read(path)
    assert text.count(old) == 1, (path, old[:60], text.count(old))
    write(path, text.replace(old, new))


def cut(path: str, start: str, end: str) -> str:
    """Removes and returns the block from `start` up to (not including) `end`."""
    text = read(path)
    a = text.index(start)
    b = text.index(end, a)
    write(path, text[:a] + text[b:])
    return text[a:b]


loop = "src/ship/muse-fix-loop.ts"
rules = "src/ship/fix-loop-rules.ts"

# One-way imports: the shapes both files share live in their own module.
author = cut(loop, "/** Who a fix commit is authored as. */", "/** Which fixer transport applied")
fixer = cut(loop, "/** Which fixer transport applied", "export type MuseFixResult =")
result = cut(loop, "export type MuseFixResult =", "/** Directory the review driver writes")
fix_type = cut(loop, "/** Applies findings and commits; the loop's default", "/** One line of a failure message")
loop_types = read(loop)
start = loop_types.index("export interface MuseFixLoopInput {")
end = loop_types.index("/**\n * Runs the review->fix->review cycle to its end", start)
shapes = loop_types[start:end]
write(loop, loop_types[:start] + loop_types[end:])

write(
    "src/ship/fix-loop-types.ts",
    """// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/** The shapes the fix loop, its rules and its drivers share. Types only, so imports stay one-way. */
import type { CollapseMode, CollapseRecord } from "./fix-collapse.ts";
import type { ReviewComment, ReviewResult, Run, ShipAttempt } from "./types.ts";

"""
    + author
    + fixer
    + result
    + fix_type.replace("type MuseFix = (", "export type MuseFix = (")
    + shapes
    + """export interface FixRequest {
	findings: ReviewComment[];
	headSha: string;
	/** 1-based round, named in the fix commit. */
	round: number;
}

export type Settled = { done: MuseFixLoopOutcome };

export interface FixLoop {
	/** What follows the latest review. */
	next(): Settled | { fix: FixRequest };
	fix(request: FixRequest): Promise<MuseFixResult>;
	/** Whether the fixer's result is a new head worth reviewing. */
	accept(fixed: MuseFixResult): Settled | { review: string };
	/** Reviews a head and records the round. */
	review(headSha: string): Promise<void>;
}

export type FixLoopDriver = (loop: FixLoop) => Promise<MuseFixLoopOutcome>;
""",
)

edit(
    loop,
    'import type { CollapseMode, CollapseRecord } from "./fix-collapse.ts";\n'
    'import { createFixLoop, type FixLoopDriver, runLoop } from "./fix-loop-rules.ts";\n',
    'import { createFixLoop, runLoop } from "./fix-loop-rules.ts";\n'
    "import type {\n\tMuseFix,\n\tMuseFixAuthor,\n\tMuseFixLoopInput,\n\tMuseFixLoopOutcome,\n\tMuseFixResult,\n"
    '} from "./fix-loop-types.ts";\n',
)
edit(
    loop,
    'import { defaultRun } from "./run.ts";\nimport type { ReviewComment, ReviewResult, Run, ShipAttempt } from "./types.ts";\n',
    'import { defaultRun } from "./run.ts";\nimport type { ReviewComment, Run } from "./types.ts";\n\n'
    "export type {\n\tMuseFixAuthor,\n\tMuseFixLoopInput,\n\tMuseFixLoopOutcome,\n\tMuseFixResult,\n"
    '} from "./fix-loop-types.ts";\n',
)
text = read(loop)
match = re.search(r"type MuseFixer = .*\n", read("src/ship/fix-loop-types.ts"))
assert match
if "MuseFixer" in text:
    edit(loop, "\tMuseFix,\n\tMuseFixAuthor,\n", "\tMuseFix,\n\tMuseFixAuthor,\n\tMuseFixer,\n")
    edit("src/ship/fix-loop-types.ts", "type MuseFixer = ", "export type MuseFixer = ")

cut(rules, "export interface FixRequest {", "export const runLoop: FixLoopDriver")
edit(
    rules,
    'import type {\n\tMuseFixLoopInput,\n\tMuseFixLoopOutcome,\n\tMuseFixResult,\n} from "./muse-fix-loop.ts";\n',
    "import type {\n\tFixLoop,\n\tFixLoopDriver,\n\tMuseFixLoopInput,\n\tMuseFixLoopOutcome,\n\tMuseFixResult,\n\tSettled,\n"
    '} from "./fix-loop-types.ts";\n',
)

# The collapse is taken once, when a review is recorded, whatever the stop rule says later.
edit(
    rules,
    "	let head = input.headSha;\n	let current = input.initial;\n	const record = (result: ReviewResult): void => {\n		current = result;\n",
    """	let head = input.headSha;
	let current = input.initial;
	/** The collapse's reason to stop, set by the latest review and only when enforced. */
	let handOff: string | undefined;

	/** Weighs another fix round against a hand-off, for a review that leaves something to fix. */
	const collapseOn = (result: ReviewResult): string | undefined => {
		const mode = input.collapse?.mode ?? "off";
		const fixable =
			result.status === "completed" && !input.passes(result) && result.comments.length > 0;
		if (mode === "off" || !fixable) return undefined;
		const decision = decideNextRound({ history: signals, mode });
		input.collapse?.onCollapse?.(decision);
		return mode === "enforce" && decision.chosen === "hand_off"
			? `no meaningful progress: ${describeCollapse(decision)}`
			: undefined;
	};

	const record = (result: ReviewResult): void => {
		current = result;
""",
)
edit(
    rules,
    "			score: result.score,\n			...(detail === undefined ? {} : { detail }),\n		});\n	};\n",
    "			score: result.score,\n			...(detail === undefined ? {} : { detail }),\n		});\n		handOff = collapseOn(result);\n	};\n",
)
cut(rules, "	/** The progress collapse: a reason to stop only when it is enforced", "	return {\n		next() {")
edit(rules, "const stopped = input.stop?.() ?? handOff();", "const stopped = input.stop?.() ?? handOff;")

machine = "src/ship/muse-fix-machine.ts"
edit(
    machine,
    'import type { FixLoop, FixLoopDriver, FixRequest } from "./fix-loop-rules.ts";\n'
    'import type { MuseFixLoopOutcome, MuseFixResult } from "./muse-fix-loop.ts";\n',
    "import type {\n\tFixLoop,\n\tFixLoopDriver,\n\tFixRequest,\n\tMuseFixLoopOutcome,\n\tMuseFixResult,\n"
    '} from "./fix-loop-types.ts";\n',
)
test = "src/ship/muse-fix-machine.test.ts"
edit(test, 'import { type FixLoopDriver, runLoop } from "./fix-loop-rules.ts";\n',
     'import { runLoop } from "./fix-loop-rules.ts";\nimport type { FixLoopDriver } from "./fix-loop-types.ts";\n')

# Weights handed to accrue are checked like seeds are.
sup = "src/continuum/superposition.ts"
edit(
    sup,
    "/** Applies one batch of evidence and renormalises. Evidence for an unknown branch is refused. */",
    """/** Weights as `superpose` or `accrue` produce them: unique ids, whole shares, not all zero. */
function checked<Id extends string>(weights: readonly Weighted<Id>[]): readonly Weighted<Id>[] {
	if (new Set(weights.map((branch) => branch.id)).size !== weights.length) {
		throw new RangeError("branch ids must be unique");
	}
	if (weights.some((branch) => !Number.isSafeInteger(branch.weight) || branch.weight < 0)) {
		throw new RangeError("a weight must be a whole number of shares");
	}
	if (!weights.some((branch) => branch.weight > 0)) {
		throw new RangeError("every branch has zero weight");
	}
	return weights;
}

/** Applies one batch of evidence and renormalises. Evidence for an unknown branch is refused. */""",
)
edit(sup, "		weights.map((branch) => [branch.id, { num: BigInt(branch.weight), den: 1n }]),\n",
     "		checked(weights).map((branch) => [branch.id, { num: BigInt(branch.weight), den: 1n }]),\n")

# The two shares of an audit line always add to 100.
collapse = "src/ship/fix-collapse.ts"
text = read(collapse)
a = text.index("/** One audit line: the chosen branch")
write(
    collapse,
    text[:a]
    + """/** One audit line: the chosen branch, both weights as whole percentages, and what moved them. */
export function describeCollapse(record: CollapseRecord): string {
	const fixWeight = record.weights.find((branch) => branch.id === "fix")?.weight ?? 0;
	// The second share is the rest of 100, so two halves never print as 101%.
	const fix = Math.round((fixWeight * 100) / SCALE);
	const sources = record.evidence.map((item) => item.source).join(", ") || "no evidence yet";
	return `round ${record.round} collapsed to ${record.chosen} (fix ${fix}%, hand_off ${100 - fix}%; ${sources}; ${record.mode})`;
}
""",
)
edit(
    collapse,
    "/** The deterministic evidence: what the latest round did against the one before, and how long it has stalled. */",
    """/**
 * The deterministic evidence: what the latest round did against the one before, and how long it has
 * stalled. The signals are independent, so their factors multiply: a round that is both worse and long
 * stalled weighs far more towards a hand-off than either alone.
 */""",
)
