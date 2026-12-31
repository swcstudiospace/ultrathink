#!/usr/bin/env python3
"""Minimal reference answerer for ultrathink-loop.py's `drive` mode.

Answers every pending key in a bundle file with short, format-valid,
template answers derived from the stage payloads themselves (original
request, node question, branch lens). It exists so the loop plumbing can
be driven end to end in ONE process - smoke tests, connector proofs and
trivial prompts - without any stage payload crossing an agent tool
channel. It is NOT a substitute for a model answering a real programme
prompt: its specs and branch answers are deliberately thin. The drive
mode's --answerer slot is where a sanctioned model answerer plugs in
later; this script is the reference implementation of that contract.

Contract (shared with ultrathink-loop.py drive):
  ultrathink-answer-minimal.py --bundle <bundle.json> --answers <answers.json>
Reads {key: {"system": ..., "user": ...}}, writes {key: answer} with
every value non-empty. Exit 0 on success.
"""

import argparse
import json
import re
from pathlib import Path
from xml.sax.saxutils import escape as xml_escape


def envelope(text):
    """Bundle system/user values are JSON envelopes; fall back to raw."""
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except (ValueError, TypeError):
        pass
    return {}


def stage_of(entry):
    env = envelope(entry.get("system", ""))
    return env.get("stage") or "unknown"


def user_text(entry):
    env = envelope(entry.get("user", ""))
    return env.get("user") or entry.get("user", "")


def original_of(user):
    m = re.search(r"<original>(.*?)</original>", user, re.S)
    if m:
        return m.group(1).strip()
    m = re.search(r"<user_request>(.*?)</user_request>", user, re.S)
    if m:
        return m.group(1).strip()
    return user.strip()[:400]


def short(text, limit=220):
    text = re.sub(r"\s+", " ", text).strip()
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def answer_uplift(user):
    orig = original_of(user)
    return (
        "<UPLIFTED_PROMPT>\n"
        f"  <ORIGINAL>{xml_escape(orig)}</ORIGINAL>\n"
        "  <SYSTEM_ROLE>You are a careful senior agent making the smallest "
        "change that fully satisfies the request, with evidence for every "
        "claim of completion.</SYSTEM_ROLE>\n"
        f"  <CONTEXT>The request as given: {xml_escape(short(orig, 300))}</CONTEXT>\n"
        "  <SCOPE>Deliver exactly what the original request asks for, no "
        "more and no less, in one pass.</SCOPE>\n"
        "  <CONSTRAINTS>Smallest change that meets the goal. Do not invent "
        "repository-specific facts (paths, versions, names) that the "
        "request does not state. Verify the result against the real "
        "artifact before claiming completion.</CONSTRAINTS>\n"
        "  <ACCEPTANCE_CRITERIA>The deliverable named in the request "
        "exists and matches its stated shape and limits; nothing outside "
        "the request's scope was changed.</ACCEPTANCE_CRITERIA>\n"
        "  <OUT_OF_SCOPE>Adjacent cleanup, refactors or features a junior "
        "might start by accident.</OUT_OF_SCOPE>\n"
        "  <ASSUMPTIONS>Where the request is silent, the least surprising "
        "convention for the artifact type applies.</ASSUMPTIONS>\n"
        "  <AMBIGUITIES>Any ambiguity that would materially change the "
        "deliverable is raised as a clarifying question rather than "
        "guessed.</AMBIGUITIES>\n"
        "</UPLIFTED_PROMPT>"
    )


def answer_graph(user):
    orig = short(original_of(user), 200)
    nodes = [
        ("n1", "Confirm the deliverable", "understand",
         f"What exactly does this request require, and what are its hard limits? Request: {orig}", []),
        ("n2", "Break the work into parts", "decompose",
         "What are the component parts of the deliverable, and which of them are independent?", ["n1"]),
        ("n3", "Draft the deliverable", "generate",
         "What should the deliverable contain, part by part, to satisfy the request as written?", ["n2"]),
        ("n4", "Check shape against the request", "compare",
         "Does the drafted shape match the request's stated format and limits better than the obvious alternatives?", ["n1"]),
        ("n5", "Missing information and ambiguities", "critique",
         "What information is missing or ambiguous (target location, format, existing state) that would materially change the implementation?", ["n1", "n2"]),
        ("n6", "Execution plan", "synthesize",
         "What is the ordered execution plan, grouped into waves of file-disjoint units, each naming the files it owns, the change, and the verification commands?", ["n3", "n4", "n5"]),
    ]
    payload = {
        "goal": f"Deliver: {orig}",
        "nodes": [
            {"id": i, "title": t, "kind": k, "question": q, "depends_on": d}
            for (i, t, k, q, d) in nodes
        ],
    }
    return json.dumps(payload, indent=2)


LENS_STEPS = {
    "direct": [
        "Restate the node's question in concrete deliverable terms.",
        "Identify the smallest set of actions that fully answers it.",
        "Name the exact artifact or decision the answer produces.",
        "Check that answer against the original request's stated limits.",
        "Conclude with the minimal sufficient answer, nothing extra.",
    ],
    "robust": [
        "Restate the node's question, then list how a careless answer fails.",
        "Name the edge cases and failure modes the answer must survive.",
        "Choose the answer that stays correct under those edge cases.",
        "State how the result is verified against the real artifact.",
        "Conclude with the risk-checked answer and its verification.",
    ],
    "complete": [
        "Restate the node's question and enumerate everything it touches.",
        "Cover each touched part explicitly, leaving no implicit step.",
        "Order the parts so dependencies resolve before they are needed.",
        "Cross-check the full answer against the specification sections.",
        "Conclude with the complete answer, parts enumerated.",
    ],
    "contrarian": [
        "Restate the node's question and surface its hidden assumptions.",
        "Challenge the most load-bearing assumption with a counterexample.",
        "Ask what the opposite approach would do differently and why.",
        "Keep only the parts of the obvious answer that survive the challenge.",
        "Conclude with the assumption-tested answer.",
    ],
    "evidence": [
        "Restate the node's question as a set of checkable claims.",
        "For each claim, name the file read or command output that settles it.",
        "Discard any part of the answer no named check can settle.",
        "Assemble the answer only from the settled claims.",
        "Conclude with the evidence-backed answer and its checks.",
    ],
}


def answer_tot(user):
    node = re.search(
        r'<current_node id="(n\d+)" kind="(\w+)" title="([^"]*)">\s*(.*?)</current_node>',
        user, re.S)
    branch = re.search(r'<branch index="(\d+)" of="(\d+)" lens="(\w+)"', user)
    lens = branch.group(3) if branch else "direct"
    question = node.group(4).strip() if node else "the node's question"
    title = node.group(3) if node else "the node"
    steps = LENS_STEPS.get(lens, LENS_STEPS["direct"])
    rationale = "\n".join(
        f"    {i}. {s}" for i, s in enumerate(steps, start=1))
    conclusion = (
        f"On \"{xml_escape(title)}\": {xml_escape(short(question, 160))} "
        f"Answered through the {lens} lens: the deliverable is produced "
        "exactly as the specification scopes it, within its stated limits, "
        "and verified against the real artifact before completion is "
        "claimed."
    )
    kind = node.group(2) if node else ""
    if kind == "synthesize":
        # Server validation (observed live, format quoted from the stage
        # system text): the conclusion MUST contain a WORKFLOW section
        # written as plain lines - a bare "WORKFLOW" header line, one
        # unit per line as "Wave N: <unit> - files: <paths> - done
        # when: <check>" ("(parallel)" only on multi-unit waves), and
        # exactly one final "Verify:" line.
        conclusion += (
            "\nWORKFLOW\n"
            "Wave 1: Produce the deliverable exactly as scoped - files: "
            "the deliverable named in the specification - done when: the "
            "deliverable exists with the scoped content\n"
            "Wave 2: Check the deliverable against the acceptance "
            "criteria and correct any mismatch - files: the deliverable "
            "named in the specification - done when: a re-read confirms "
            "the stated shape and limits\n"
            "Verify: re-read the finished deliverable and confirm it "
            "matches the specification's acceptance criteria"
        )
    if kind == "critique":
        # Server validation (observed live): a critique node's conclusion
        # must END with an "Open questions:" list.
        conclusion += (
            "\n    Open questions:\n"
            "    - Where exactly should the deliverable be created?\n"
            "    - Does the target already exist, and if so should it be "
            "updated in place or left untouched?\n"
            "    - Is the assumed format of the deliverable the expected one?"
        )
    return (
        "<node>\n  <rationale>\n" + rationale + "\n  </rationale>\n"
        f"  <conclusion>\n    {conclusion}\n  </conclusion>\n</node>"
    )


def answer_tot_select(user):
    return (
        "<selection><selected>1</selected><reason>The first branch is the "
        "most direct faithful reading of the node against the original "
        "request and the specification, and it is the most directly "
        "actionable for the executing agent.</reason></selection>"
    )


def answer_clarify(user):
    payload = {
        "questions": [
            {
                "id": "q1",
                "question": "Where exactly should the deliverable be created, and if the target already exists, should it be updated in place or left untouched?",
                "header": "Target",
                "why": "The request does not name an exact path; creating in the wrong place or overwriting existing work changes the change entirely.",
                "options": [
                    {"label": "As described in the request",
                     "description": "Proceed on the least surprising reading of the request's own wording."},
                    {"label": "Stop and report",
                     "description": "Make no change until the owner names the exact target."},
                ],
                "default": "As described in the request",
                "blocking": False,
            }
        ]
    }
    return json.dumps(payload, indent=2)


ANSWERERS = {
    "uplift": answer_uplift,
    "graph": answer_graph,
    "tot": answer_tot,
    "tot-select": answer_tot_select,
    "clarify": answer_clarify,
}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bundle", required=True)
    parser.add_argument("--answers", required=True)
    args = parser.parse_args()
    bundle = json.loads(Path(args.bundle).read_text())
    answers = {}
    for key, entry in bundle.items():
        stage = stage_of(entry)
        fn = ANSWERERS.get(stage)
        if fn is None:
            raise SystemExit(f"minimal answerer has no template for stage {stage!r} (key {key})")
        answers[key] = fn(user_text(entry))
    Path(args.answers).write_text(json.dumps(answers, indent=2))
    print(json.dumps({"answered": len(answers),
                      "stages": sorted({stage_of(e) for e in bundle.values()})}))


if __name__ == "__main__":
    main()
