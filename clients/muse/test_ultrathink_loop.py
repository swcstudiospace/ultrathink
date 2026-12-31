#!/usr/bin/env python3
"""Offline tests for ultrathink-loop.py's file-first modes.

Stubs the driver's `call()` with a fake planning server - no SSH, no
VPS. Run: python3 bin/test_ultrathink_loop.py (exit 0 = all pass).
"""

import argparse
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("ultrathink_loop", HERE / "ultrathink-loop.py")
loop = importlib.util.module_from_spec(spec)
spec.loader.exec_module(loop)

MARKER = "PAYLOAD-MARKER-9f3c"  # stands in for dense stage/plan text


def result_of(text=None, sc=None):
    out = {"content": [], "structuredContent": sc or {}}
    if text is not None:
        out["content"] = [{"type": "text", "text": text}]
    return out


class FakeServer:
    """One uplift key pending until answered, then protocol-complete.

    The result payload mirrors the real server's shape: structured
    content carrying the server's own final plan verdict in `status`
    ("planned" unless a test sets `verdict` otherwise)."""

    def __init__(self):
        self.answered = []
        self.key = "key-1"
        self.verdict = "planned"

    def __call__(self, name, arguments):
        if name == "ultrathink_plan":
            return result_of(sc={"sessionId": "test-session-1"})
        if name == "ultrathink_pending":
            if self.answered:
                return result_of(text="planned", sc={"pending": []})
            return result_of(sc={"pending": [{
                "key": self.key, "stage": "uplift", "nodeId": None,
                "nodeKind": None, "nodeTitle": None}]})
        if name == "ultrathink_show":
            env = {"key": self.key, "stage": "uplift",
                   arguments["part"]: MARKER}
            return result_of(text=json.dumps(env))
        if name == "ultrathink_answer":
            self.answered.append(arguments["key"])
            return result_of(text="ok")
        if name == "ultrathink_result":
            return result_of(
                text=MARKER + " full text",
                sc={"sessionId": "test-session-1", "status": self.verdict,
                    "mode": "client", "text": MARKER + " full text"})
        if name == "ultrathink_graph":
            return result_of(text=MARKER + " full text")
        raise AssertionError(f"unexpected call {name}")


class LoopTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self.tmp.name)
        self._old_state_dir = loop.STATE_DIR
        loop.STATE_DIR = self.state_dir
        self.server = FakeServer()
        self._old_call = loop.call
        loop.call = self.server
        # Review F-13: a test that swaps loop._mcp (the real-call
        # metrics test) must not leak the fake into later tests.
        self._old_mcp = loop._mcp

    def tearDown(self):
        loop.STATE_DIR = self._old_state_dir
        loop.call = self._old_call
        loop._mcp = self._old_mcp
        loop._RPC_STATS = {"total": 0, "byTool": {}, "errors": 0}
        self.tmp.cleanup()

    def capture(self, fn, *a, **kw):
        buf = io.StringIO()
        with redirect_stdout(buf):
            fn(*a, **kw)
        return buf.getvalue()

    def runlog_events(self, state):
        path = loop.runlog_path(state)
        if not path.exists():
            return []
        return [json.loads(line)
                for line in path.read_text().splitlines() if line.strip()]


class TestDrive(LoopTestCase):
    def _answerer(self):
        script = self.state_dir / "fake_answerer.py"
        script.write_text(
            "import argparse, json\n"
            "from pathlib import Path\n"
            "p = argparse.ArgumentParser()\n"
            "p.add_argument('--bundle'); p.add_argument('--answers')\n"
            "a = p.parse_args()\n"
            "ans = json.loads(Path(a.answers).read_text())\n"
            "Path(a.answers).write_text(json.dumps({k: 'ok' for k in ans}))\n")
        return f"{sys.executable} {script}"

    def test_drive_reaches_planned_with_compact_stdout(self):
        args = argparse.Namespace(
            session=None, prompt="tidy a note", prompt_file=None,
            answerer=self._answerer(), max_stages=5, answer_timeout=30)
        out = self.capture(loop.cmd_drive, args)
        self.assertNotIn(MARKER, out)
        summary = json.loads(out)
        self.assertEqual(summary["status"], "planned")
        self.assertEqual(summary["protocolStatus"], "complete")
        self.assertEqual(summary["sessionId"], "test-session-1")
        self.assertEqual(summary["questionsAnswered"], 1)
        self.assertEqual(summary["stages"],
                         [{"stages": ["uplift"], "keys": 1}])
        plan = json.loads(Path(summary["planFile"]).read_text())
        self.assertIn(MARKER, plan["result"]["text"])
        self.assertEqual(plan["result"]["status"], "planned")
        runlog = Path(summary["runLogFile"]).read_text()
        self.assertIn('"event": "planned"', runlog)
        self.assertIn('"serverStatus": "planned"', runlog)

    def test_drive_without_answerer_stops_at_needs_model(self):
        args = argparse.Namespace(
            session=None, prompt="tidy a note", prompt_file=None,
            answerer=None, max_stages=5, answer_timeout=30)
        out = self.capture(loop.cmd_drive, args)
        summary = json.loads(out)
        self.assertEqual(summary["status"], "needs-model")
        self.assertEqual(summary["pendingKeys"], ["key-1"])
        # Per-key file exists and carries the stage metadata.
        key_file = Path(summary["keysDir"]) / "key-1.json"
        record = json.loads(key_file.read_text())
        self.assertEqual(record["stage"], "uplift")
        self.assertIn(MARKER, record["system"])


class TestQuiet(LoopTestCase):
    def test_emit_planned_quiet_hides_payload(self):
        state = {"sessionId": "s1", "prompt": "x"}
        out = self.capture(loop.emit_planned, state, quiet=True)
        self.assertNotIn(MARKER, out)
        summary = json.loads(out)
        self.assertEqual(summary["status"], "planned")
        self.assertEqual(summary["protocolStatus"], "complete")
        self.assertGreater(summary["resultChars"], 0)

    def test_emit_planned_default_keeps_full_text(self):
        state = {"sessionId": "s1", "prompt": "x"}
        out = self.capture(loop.emit_planned, state)
        self.assertIn(MARKER, out)  # interactive behaviour unchanged


class TestSubmit(LoopTestCase):
    def test_submit_intersects_with_pending(self):
        state = {"sessionId": "s1", "prompt": "x"}
        skipped = loop.submit_and_replan(state, {"key-1": "a", "ghost": "b"})
        self.assertEqual(self.server.answered, ["key-1"])
        self.assertEqual(skipped, ["ghost"])

    def test_pending_meta_normalises_strings(self):
        loop.call = lambda name, arguments: result_of(
            sc={"pending": ["abc", {"key": "def", "stage": "tot"}]})
        meta = loop.pending_meta({"sessionId": "s"})
        self.assertEqual(meta, [{"key": "abc"},
                                {"key": "def", "stage": "tot"}])


HOST_LABEL = "test-host-model-7f2a"


class Recorder:
    """Wraps a fake server and records every (name, arguments) call."""

    def __init__(self, inner):
        self.inner = inner
        self.calls = []

    def __call__(self, name, arguments):
        self.calls.append((name, copy.deepcopy(arguments)))
        return self.inner(name, arguments)


def deep_strings(obj):
    if isinstance(obj, str):
        yield obj
    elif isinstance(obj, dict):
        for k, v in obj.items():
            yield k
            yield from deep_strings(v)
    elif isinstance(obj, (list, tuple)):
        for v in obj:
            yield from deep_strings(v)


def deep_keys(obj):
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield k
            yield from deep_keys(v)
    elif isinstance(obj, (list, tuple)):
        for v in obj:
            yield from deep_keys(v)


# The exact argument shapes the server contract allows, per tool. The
# host-model label must never add a field anywhere (DIAGNOSIS.md (a)).
WIRE_KEYS = {
    "ultrathink_plan": ({"prompt"}, {"prompt", "sessionId"}),
    "ultrathink_pending": ({"sessionId"},),
    "ultrathink_show": ({"sessionId", "key", "part"},),
    "ultrathink_answer": ({"sessionId", "key", "answer"},),
    "ultrathink_result": ({"sessionId", "detail"},),
    "ultrathink_graph": ({"sessionId", "detail"},),
}


def assert_wire_clean(test, calls, label=HOST_LABEL):
    for name, arguments in calls:
        test.assertIn(name, WIRE_KEYS)
        test.assertIn(set(arguments), WIRE_KEYS[name])
        for text in deep_strings(arguments):
            test.assertNotIn(label, text)
        for key in deep_keys(arguments):
            test.assertNotIn(key.lower(),
                             ("model", "hostmodel", "host_model"))


class HostEnvCase(LoopTestCase):
    """Keeps ULTRATHINK_HOST_MODEL from leaking between tests."""

    def setUp(self):
        super().setUp()
        self.recorder = Recorder(self.server)
        loop.call = self.recorder
        self._old_env = os.environ.pop(loop.HOST_MODEL_ENV, None)

    def tearDown(self):
        if self._old_env is not None:
            os.environ[loop.HOST_MODEL_ENV] = self._old_env
        super().tearDown()

    def read_state(self, session_id):
        return json.loads(
            (self.state_dir / f"{session_id}.json").read_text())


class TestHostModelIdentity(HostEnvCase):
    def start_args(self, **kw):
        base = dict(prompt="tidy a note", prompt_file=None, quiet=True,
                    wiki_repo=None, host_model=None)
        base.update(kw)
        return argparse.Namespace(**base)

    def test_flag_label_recorded_in_state_never_on_wire(self):
        self.capture(loop.cmd_start, self.start_args(host_model=HOST_LABEL))
        state = self.read_state("test-session-1")
        self.assertEqual(state["hostModel"], HOST_LABEL)
        assert_wire_clean(self, self.recorder.calls)

    def test_env_label_used_when_no_flag(self):
        os.environ[loop.HOST_MODEL_ENV] = "env-model-1"
        self.capture(loop.cmd_start, self.start_args())
        state = self.read_state("test-session-1")
        self.assertEqual(state["hostModel"], "env-model-1")
        assert_wire_clean(self, self.recorder.calls, label="env-model-1")

    def test_flag_beats_env(self):
        os.environ[loop.HOST_MODEL_ENV] = "env-model-1"
        self.capture(loop.cmd_start,
                     self.start_args(host_model=HOST_LABEL))
        state = self.read_state("test-session-1")
        self.assertEqual(state["hostModel"], HOST_LABEL)

    def test_no_label_no_state_key(self):
        self.capture(loop.cmd_start, self.start_args())
        state = self.read_state("test-session-1")
        self.assertNotIn("hostModel", state)

    def test_drive_summary_carries_label(self):
        script = self.state_dir / "fake_answerer.py"
        script.write_text(
            "import argparse, json\n"
            "from pathlib import Path\n"
            "p = argparse.ArgumentParser()\n"
            "p.add_argument('--bundle'); p.add_argument('--answers')\n"
            "a = p.parse_args()\n"
            "ans = json.loads(Path(a.answers).read_text())\n"
            "Path(a.answers).write_text(json.dumps({k: 'ok' for k in ans}))\n")
        args = argparse.Namespace(
            session=None, prompt="tidy a note", prompt_file=None,
            wiki_repo=None, answerer=f"{sys.executable} {script}",
            host=False, host_model=HOST_LABEL, host_timeout=30,
            max_stages=5, answer_timeout=30)
        out = self.capture(loop.cmd_drive, args)
        summary = json.loads(out)
        self.assertEqual(summary["status"], "planned")
        self.assertEqual(summary["hostModel"], HOST_LABEL)
        self.assertEqual(self.read_state("test-session-1")["hostModel"],
                         HOST_LABEL)
        assert_wire_clean(self, self.recorder.calls)


class TwoStageServer:
    """uplift key, then a graph key, then protocol-complete. The
    result payload carries the server's plan verdict in `status`,
    like the real server ("planned" unless a test sets `verdict`)."""

    STAGES = (("key-1", "uplift"), ("key-2", "graph"))

    def __init__(self):
        self.answered = []
        self.verdict = "planned"

    def __call__(self, name, arguments):
        if name == "ultrathink_plan":
            return result_of(sc={"sessionId": "test-session-2"})
        if name == "ultrathink_pending":
            for key, stage in self.STAGES:
                if key not in self.answered:
                    return result_of(sc={"pending": [{
                        "key": key, "stage": stage, "nodeId": None,
                        "nodeKind": None, "nodeTitle": None}]})
            return result_of(text="planned", sc={"pending": []})
        if name == "ultrathink_show":
            stage = dict(self.STAGES)[arguments["key"]]
            env = {"key": arguments["key"], "stage": stage,
                   arguments["part"]: MARKER}
            return result_of(text=json.dumps(env))
        if name == "ultrathink_answer":
            self.answered.append(arguments["key"])
            return result_of(text="ok")
        if name == "ultrathink_result":
            return result_of(
                text=MARKER + " full text",
                sc={"sessionId": "test-session-2", "status": self.verdict,
                    "mode": "client", "text": MARKER + " full text"})
        if name == "ultrathink_graph":
            return result_of(text=MARKER + " full text")
        raise AssertionError(f"unexpected call {name}")


class TestHostDrive(HostEnvCase):
    def setUp(self):
        super().setUp()
        self.server = TwoStageServer()
        self.recorder = Recorder(self.server)
        loop.call = self.recorder
        self._old_poll = loop.HOST_POLL_S
        loop.HOST_POLL_S = 0.05

    def tearDown(self):
        loop.HOST_POLL_S = self._old_poll
        super().tearDown()

    def host_args(self, **kw):
        base = dict(session=None, host_timeout=30, max_stages=5)
        base.update(kw)
        return argparse.Namespace(**base)

    def play_seat(self, state, thread, timeout=25):
        """The hosting seat's half of the protocol: watch the request
        file, fill the answers file, then write the seq signal."""
        sid = state["sessionId"]
        request_path = self.state_dir / f"{sid}.host-request.json"
        signal_path = self.state_dir / f"{sid}.host-answers.json"
        answered = set()
        deadline = time.monotonic() + timeout
        while thread.is_alive() and time.monotonic() < deadline:
            if request_path.exists():
                try:
                    record = json.loads(request_path.read_text())
                except ValueError:
                    record = None
                if (record
                        and record.get("status") == "awaiting-host-answers"
                        and record["seq"] not in answered):
                    answers = json.loads(
                        Path(record["answersFile"]).read_text())
                    filled = {k: f"host answer for {k}" for k in answers}
                    Path(record["answersFile"]).write_text(
                        json.dumps(filled))
                    tmp = signal_path.with_name(signal_path.name + ".tmp")
                    tmp.write_text(json.dumps({"seq": record["seq"]}))
                    os.replace(tmp, signal_path)
                    answered.add(record["seq"])
            time.sleep(0.02)

    def run_host_drive(self, state, args, seat=True):
        box = {}

        def target():
            try:
                box["summary"], box["code"] = loop.host_drive(state, args)
            except BaseException as exc:  # surfaced by the assertions
                box["error"] = exc

        thread = threading.Thread(target=target)
        thread.start()
        if seat:
            self.play_seat(state, thread)
        thread.join(timeout=30)
        self.assertFalse(thread.is_alive(), "host drive did not finish")
        if "error" in box:
            raise box["error"]
        return box["summary"], box["code"]

    def test_host_drive_carries_all_stages_to_planned(self):
        state = loop.start_session("tidy a note", host_model=HOST_LABEL)
        summary, code = self.run_host_drive(state, self.host_args())
        self.assertEqual(code, 0)
        self.assertEqual(summary["status"], "planned")
        self.assertEqual(summary["mode"], "host")
        self.assertEqual(summary["hostModel"], HOST_LABEL)
        self.assertEqual(summary["questionsAnswered"], 2)
        self.assertEqual(summary["stages"],
                         [{"stages": ["uplift"], "keys": 1},
                          {"stages": ["graph"], "keys": 1}])
        # Payloads stayed in files: the summary carries none, the plan
        # file carries the plan.
        self.assertNotIn(MARKER, json.dumps(summary))
        plan = json.loads(Path(summary["planFile"]).read_text())
        self.assertIn(MARKER, plan["result"]["text"])
        self.assertEqual(plan["result"]["status"], "planned")
        # The request file ends in its terminal state: the server's
        # verdict as headline, protocol completion as its own fact.
        request = json.loads(
            Path(summary["hostRequestFile"]).read_text())
        self.assertEqual(request["status"], "planned")
        self.assertEqual(request["protocolStatus"], "complete")
        self.assertEqual(request["seq"], 2)
        # Run log shows the whole exchange.
        events = [json.loads(ln)["event"] for ln in
                  Path(summary["runLogFile"]).read_text().splitlines()]
        self.assertEqual(events.count("host-stage"), 2)
        self.assertEqual(events.count("answered"), 2)
        self.assertIn("host-drive-start", events)
        self.assertIn("planned", events)
        # The wire saw only the contract's shapes, label nowhere.
        assert_wire_clean(self, self.recorder.calls)

    def test_host_drive_timeout_then_resume(self):
        state = loop.start_session("tidy a note", host_model=HOST_LABEL)
        summary, code = self.run_host_drive(
            state, self.host_args(host_timeout=1), seat=False)
        self.assertEqual(code, 4)
        self.assertEqual(summary["status"], "host-timeout")
        self.assertEqual(summary["seq"], 1)
        request = json.loads(
            Path(summary["hostRequestFile"]).read_text())
        self.assertEqual(request["status"], "host-timeout")
        # Resume: the same session is driven again and the seat answers;
        # seq must advance past the timed-out stage's seq.
        summary, code = self.run_host_drive(state, self.host_args())
        self.assertEqual(code, 0)
        self.assertEqual(summary["status"], "planned")
        self.assertEqual(summary["questionsAnswered"], 2)
        request = json.loads(
            Path(summary["hostRequestFile"]).read_text())
        self.assertEqual(request["seq"], 3)
        assert_wire_clean(self, self.recorder.calls)

    def test_host_and_answerer_are_alternatives(self):
        args = argparse.Namespace(
            session=None, prompt="tidy a note", prompt_file=None,
            wiki_repo=None, answerer="some-answerer", host=True,
            host_model=None, host_timeout=5, max_stages=5,
            answer_timeout=5)
        with self.assertRaises(SystemExit):
            loop.cmd_drive(args)
        self.assertEqual(self.recorder.calls, [])


class TestServerVerdict(LoopTestCase):
    """W5: the completion summary's headline status is the SERVER's
    final plan verdict, never the driver's own protocol completion.
    W4 evidence: both host-driven sessions were summarised "planned"
    while the server's plan check had judged them invalid - the plan
    file carried the verdict verbatim, the summary overstated it."""

    def _answerer(self):
        script = self.state_dir / "fake_answerer.py"
        script.write_text(
            "import argparse, json\n"
            "from pathlib import Path\n"
            "p = argparse.ArgumentParser()\n"
            "p.add_argument('--bundle'); p.add_argument('--answers')\n"
            "a = p.parse_args()\n"
            "ans = json.loads(Path(a.answers).read_text())\n"
            "Path(a.answers).write_text(json.dumps({k: 'ok' for k in ans}))\n")
        return f"{sys.executable} {script}"

    def test_drive_summary_reports_invalid_verdict(self):
        self.server.verdict = "invalid"
        args = argparse.Namespace(
            session=None, prompt="tidy a note", prompt_file=None,
            answerer=self._answerer(), max_stages=5, answer_timeout=30)
        buf = io.StringIO()
        with redirect_stdout(buf):
            with self.assertRaises(SystemExit) as cm:
                loop.cmd_drive(args)
        # Exit 5: protocol completed, server verdict not "planned"
        # (review F-3/F-7/F-8, PR #700 round 2) - an exit-code-only
        # consumer cannot mistake the rejected plan for success.
        self.assertEqual(cm.exception.code, 5)
        summary = json.loads(buf.getvalue())
        self.assertEqual(summary["status"], "invalid")
        self.assertEqual(summary["protocolStatus"], "complete")
        self.assertEqual(summary["questionsAnswered"], 1)
        plan = json.loads(Path(summary["planFile"]).read_text())
        self.assertEqual(plan["result"]["status"], "invalid")

    def test_cmd_answer_exits_5_on_invalid_verdict(self):
        self.server.verdict = "invalid"
        loop.save_state({"sessionId": "test-session-1", "prompt": "x"})
        answers = self.state_dir / "answers.json"
        answers.write_text(json.dumps({"key-1": "the answer"}))
        args = argparse.Namespace(session="test-session-1",
                                  answers_file=str(answers), quiet=True)
        buf = io.StringIO()
        with redirect_stdout(buf):
            with self.assertRaises(SystemExit) as cm:
                loop.cmd_answer(args)
        self.assertEqual(cm.exception.code, 5)
        self.assertEqual(json.loads(buf.getvalue())["status"],
                         "invalid")

    def test_emit_summary_reports_invalid_verdict(self):
        self.server.verdict = "invalid"
        state = {"sessionId": "s1", "prompt": "x"}
        out = self.capture(loop.emit_planned, state, quiet=True)
        summary = json.loads(out)
        self.assertEqual(summary["status"], "invalid")
        self.assertEqual(summary["protocolStatus"], "complete")

    def test_advance_return_stays_protocol_token(self):
        # Review F-1/F-2 (PR #700): the verdict is confined to the
        # emitted summaries - advance() keeps its documented return
        # domain ("needs-model" / "planned") whatever the verdict,
        # and emit_planned() returns nothing.
        self.server.verdict = "invalid"
        state = {"sessionId": "s1", "prompt": "x"}
        out = self.capture(loop.advance, state, quiet=True)
        self.assertIn('"status": "needs-model"', out)
        self.server.answered.append("key-1")  # nothing pends now
        buf = io.StringIO()
        with redirect_stdout(buf):
            token = loop.advance(state, quiet=True)
        self.assertEqual(token, "planned")
        summary = json.loads(buf.getvalue())
        self.assertEqual(summary["status"], "invalid")
        self.assertEqual(summary["protocolStatus"], "complete")
        buf = io.StringIO()
        with redirect_stdout(buf):
            ret = loop.emit_planned(state, quiet=True)
        self.assertIsNone(ret)

    def test_verdict_read_from_json_text_when_no_structured(self):
        # A result carried only as JSON text still has its verdict
        # honoured - the headline never defaults to "planned".
        def call(name, arguments):
            if name == "ultrathink_result":
                return result_of(text=json.dumps(
                    {"sessionId": "s1", "status": "invalid"}))
            return self.server(name, arguments)
        loop.call = call
        state = {"sessionId": "s1", "prompt": "x"}
        out = self.capture(loop.emit_planned, state, quiet=True)
        self.assertEqual(json.loads(out)["status"], "invalid")

    def test_prefixed_json_text_is_not_mined_for_a_verdict(self):
        # Review F-4 (PR #700): the text fallback accepts only a bare
        # JSON object (the result contract shape). A verdict-shaped
        # object embedded in prefixed/mixed text is NOT picked up -
        # the headline reports "unknown", never a guessed verdict.
        def call(name, arguments):
            if name == "ultrathink_result":
                return result_of(text="planner note: " + json.dumps(
                    {"sessionId": "s1", "status": "invalid"}))
            return self.server(name, arguments)
        loop.call = call
        state = {"sessionId": "s1", "prompt": "x"}
        out = self.capture(loop.emit_planned, state, quiet=True)
        self.assertEqual(json.loads(out)["status"], "unknown")

    def test_foreign_session_json_text_is_not_a_verdict(self):
        # Review F-4 (PR #700): a bare-JSON text body whose sessionId
        # names another session is not this session's verdict.
        def call(name, arguments):
            if name == "ultrathink_result":
                return result_of(text=json.dumps(
                    {"sessionId": "someone-else", "status": "planned"}))
            return self.server(name, arguments)
        loop.call = call
        state = {"sessionId": "s1", "prompt": "x"}
        out = self.capture(loop.emit_planned, state, quiet=True)
        self.assertEqual(json.loads(out)["status"], "unknown")

    def test_no_verdict_recorded_reports_unknown_not_planned(self):
        def call(name, arguments):
            if name in ("ultrathink_result", "ultrathink_graph"):
                return result_of(text=MARKER + " full text")
            return self.server(name, arguments)
        loop.call = call
        state = {"sessionId": "s1", "prompt": "x"}
        out = self.capture(loop.emit_planned, state, quiet=True)
        summary = json.loads(out)
        self.assertEqual(summary["status"], "unknown")
        self.assertEqual(summary["protocolStatus"], "complete")


class TestServerVerdictHostDrive(TestHostDrive):
    """The host-drive completion surfaces - stdout summary AND the
    terminal host-request record - carry the server's verdict."""

    def test_host_drive_summary_reports_invalid_verdict(self):
        self.server.verdict = "invalid"
        state = loop.start_session("tidy a note", host_model=HOST_LABEL)
        summary, code = self.run_host_drive(state, self.host_args())
        # Exit 5 (review F-3/F-7/F-8, PR #700 round 2): a protocol-
        # complete run whose server verdict is not "planned" exits
        # non-zero, so an exit-code-only consumer cannot mistake the
        # rejected plan for success. The verdict itself stays data
        # in the summary; advance()'s token stays "planned" (F-1).
        self.assertEqual(code, 5)
        self.assertEqual(summary["status"], "invalid")
        self.assertEqual(summary["protocolStatus"], "complete")
        self.assertEqual(summary["questionsAnswered"], 2)
        request = json.loads(
            Path(summary["hostRequestFile"]).read_text())
        self.assertEqual(request["status"], "invalid")
        self.assertEqual(request["protocolStatus"], "complete")
        plan = json.loads(Path(summary["planFile"]).read_text())
        self.assertEqual(plan["result"]["status"], "invalid")
        assert_wire_clean(self, self.recorder.calls)


class TraversalSessionServer(FakeServer):
    """Plan returns a sessionId carrying a path traversal."""

    def __call__(self, name, args):
        if name == "ultrathink_plan" and "sessionId" not in args:
            return result_of(sc={"sessionId": "../evil-session"})
        return super().__call__(name, args)


class TraversalKeyServer(FakeServer):
    """Pending returns a key carrying a path traversal."""

    def __call__(self, name, args):
        if name == "ultrathink_pending":
            return result_of(sc={"pending": [{
                "key": "../evil-key", "stage": "uplift", "nodeId": "n1",
                "nodeKind": "understand", "nodeTitle": "Evil"}]})
        if name == "ultrathink_show":
            env = {"key": "../evil-key", "stage": "uplift",
                   args["part"]: MARKER}
            return result_of(text=json.dumps(env))
        return super().__call__(name, args)


class TestPathTraversal(HostEnvCase):
    """Review F-4/F-7/F-15: server-controlled ids/keys never escape
    the state dir; the driver refuses them loudly."""

    def test_traversal_session_id_refused(self):
        loop.call = TraversalSessionServer()
        with self.assertRaises(SystemExit):
            loop.start_session("a prompt")
        # Pre-fix, "../evil-session" resolved to STATE_DIR's parent.
        escaped = (self.state_dir / ".." / "evil-session.json").resolve()
        self.assertFalse(escaped.exists())

    def test_traversal_pending_key_refused(self):
        loop.call = TraversalKeyServer()
        with self.assertRaises(SystemExit):
            state = loop.start_session("a prompt")
            loop.advance(state)
        # Pre-fix, "../evil-key" resolved to STATE_DIR itself.
        escaped = self.state_dir / "evil-key.json"
        self.assertFalse(escaped.exists())


class TestHostDriveReviewFixes(HostEnvCase):
    """Regression tests for the PR #697 review findings on host mode."""

    def setUp(self):
        super().setUp()
        self.server = TwoStageServer()
        self.recorder = Recorder(self.server)
        loop.call = self.recorder
        loop.HOST_POLL_S = 0.05

    def test_wrong_keys_rejected_then_exact_coverage_accepted(self):
        # F-2: a signal whose answers do not exactly cover the pending
        # keys is rejected (logged) and the wait continues; the seat
        # corrects and re-signals, and the run completes.
        state = loop.start_session("Plan the thing",
                                   host_model="test-host-model")
        request_path = loop.host_request_path(state)
        signal_path = loop.host_signal_path(state)

        def seat():
            deadline = time.monotonic() + 10
            sent_bad = False
            while time.monotonic() < deadline:
                if request_path.exists():
                    record = json.loads(request_path.read_text())
                    if record.get("status") == "planned":
                        return
                    if record.get("status") == "awaiting-host-answers":
                        seq = record["seq"]
                        if seq == 1 and not sent_bad:
                            sent_bad = True
                            tmp = signal_path.with_name(
                                signal_path.name + ".tmp")
                            tmp.write_text(json.dumps(
                                {"seq": 1, "answers": {"bogus": "x"}}))
                            os.replace(tmp, signal_path)
                            time.sleep(0.4)  # let the driver reject it
                        answers_path = Path(record["answersFile"])
                        answers = json.loads(answers_path.read_text())
                        for key in answers:
                            answers[key] = f"answer for {key} {MARKER}"
                        answers_path.write_text(json.dumps(answers))
                        tmp = signal_path.with_name(
                            signal_path.name + ".tmp")
                        tmp.write_text(json.dumps({"seq": seq}))
                        os.replace(tmp, signal_path)
                time.sleep(0.02)

        t = threading.Thread(target=seat, daemon=True)
        t.start()
        args = argparse.Namespace(session="test-session-2", host=True,
                                  host_timeout=10, max_stages=10)
        summary, code = loop.host_drive(state, args)
        t.join(timeout=12)
        self.assertEqual(code, 0)
        self.assertEqual(summary["questionsAnswered"], 2)
        events = self.runlog_events(state)
        invalid = [e for e in events
                   if e.get("event") == "host-answers-invalid"]
        self.assertEqual(len(invalid), 1)
        self.assertIn("key mismatch", invalid[0]["problem"])
        # F-1: accepted signals are consumed by the waiter; none lingers.
        self.assertFalse(signal_path.exists())
        assert_wire_clean(self, self.recorder.calls)

    def test_max_stages_marks_request_terminal(self):
        # F-3: exhausting max_stages leaves a terminal request record,
        # not a stale awaiting-host-answers.
        state = loop.start_session("Plan the thing",
                                   host_model="test-host-model")
        request_path = loop.host_request_path(state)
        signal_path = loop.host_signal_path(state)

        def seat():
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if request_path.exists():
                    record = json.loads(request_path.read_text())
                    if record.get("status") != "awaiting-host-answers":
                        return
                    answers_path = Path(record["answersFile"])
                    answers = json.loads(answers_path.read_text())
                    for key in answers:
                        answers[key] = f"answer for {key}"
                    answers_path.write_text(json.dumps(answers))
                    tmp = signal_path.with_name(signal_path.name + ".tmp")
                    tmp.write_text(json.dumps({"seq": record["seq"]}))
                    os.replace(tmp, signal_path)
                    return
                time.sleep(0.02)

        t = threading.Thread(target=seat, daemon=True)
        t.start()
        args = argparse.Namespace(session="test-session-2", host=True,
                                  host_timeout=10, max_stages=1)
        summary, code = loop.host_drive(state, args)
        t.join(timeout=12)
        self.assertEqual(code, 2)
        self.assertEqual(summary["status"], "max-stages")
        record = json.loads(request_path.read_text())
        self.assertEqual(record["status"], "max-stages")


class TestSafeComponent(LoopTestCase):
    """Review F-20: safe_component refuses traversal, dotfiles and
    control characters; ordinary ids (incl. embedded dots) pass."""

    def test_accepts_ordinary_ids(self):
        self.assertEqual(loop.safe_component("key-1", "key"), "key-1")
        self.assertEqual(loop.safe_component("a..b", "key"), "a..b")
        self.assertEqual(
            loop.safe_component("da97c48d-2900-4234-a4f5", "sessionId"),
            "da97c48d-2900-4234-a4f5")

    def test_refuses_unsafe_values(self):
        for bad in ("../x", "a/b", "a\\b", "", ".", "..", ".hidden",
                    "a\nb", "a\x00b", "a\x7fb"):
            with self.assertRaises(SystemExit, msg=repr(bad)):
                loop.safe_component(bad, "key")


class SkippingServer:
    """Pending shows key-1 at fetch time, then nothing at submit time:
    the server dropped the key between the two reads."""

    def __init__(self):
        self.pending_calls = 0

    def __call__(self, name, args):
        if name == "ultrathink_plan":
            return result_of(sc={"sessionId": "test-session-3"})
        if name == "ultrathink_pending":
            self.pending_calls += 1
            if self.pending_calls == 1:
                return result_of(sc={"pending": [{
                    "key": "key-1", "stage": "uplift", "nodeId": None,
                    "nodeKind": None, "nodeTitle": None}]})
            return result_of(text="planned", sc={"pending": []})
        if name == "ultrathink_show":
            env = {"key": "key-1", "stage": "uplift", args["part"]: MARKER}
            return result_of(text=json.dumps(env))
        if name == "ultrathink_answer":
            return result_of(text="ok")
        if name in ("ultrathink_result", "ultrathink_graph"):
            return result_of(text=MARKER + " full text")
        raise AssertionError(f"unexpected call {name}")


class TestHostDriveRound3(HostEnvCase):
    def setUp(self):
        super().setUp()
        loop.HOST_POLL_S = 0.05

    def _one_shot_seat(self, state):
        request_path = loop.host_request_path(state)
        signal_path = loop.host_signal_path(state)

        def seat():
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if request_path.exists():
                    record = json.loads(request_path.read_text())
                    if record.get("status") != "awaiting-host-answers":
                        return
                    answers_path = Path(record["answersFile"])
                    answers = json.loads(answers_path.read_text())
                    for key in answers:
                        answers[key] = f"answer for {key}"
                    answers_path.write_text(json.dumps(answers))
                    tmp = signal_path.with_name(signal_path.name + ".tmp")
                    tmp.write_text(json.dumps({"seq": record["seq"]}))
                    os.replace(tmp, signal_path)
                    return
                time.sleep(0.02)

        t = threading.Thread(target=seat, daemon=True)
        t.start()
        return t

    def test_submit_skipped_fails_loudly(self):
        # F-22: every key skipped at submit -> terminal submit-skipped,
        # exit 3, no spin to max_stages.
        loop.call = SkippingServer()
        state = loop.start_session("Plan the thing",
                                   host_model="test-host-model")
        t = self._one_shot_seat(state)
        args = argparse.Namespace(session="test-session-3", host=True,
                                  host_timeout=10, max_stages=10)
        summary, code = loop.host_drive(state, args)
        t.join(timeout=12)
        self.assertEqual(code, 3)
        self.assertEqual(summary["status"], "submit-skipped")
        record = json.loads(loop.host_request_path(state).read_text())
        self.assertEqual(record["status"], "submit-skipped")

    def test_stale_signal_ignored_by_seq(self):
        # F-19: a stale signal from an earlier run is never consumed;
        # the seq check alone guards acceptance (no driver unlink).
        self.server = TwoStageServer()
        self.recorder = Recorder(self.server)
        loop.call = self.recorder
        state = loop.start_session("Plan the thing",
                                   host_model="test-host-model")
        signal_path = loop.host_signal_path(state)
        signal_path.write_text(json.dumps(
            {"seq": 99, "answers": {"key-1": "stale", "key-2": "stale"}}))
        args = argparse.Namespace(session="test-session-2", host=True,
                                  host_timeout=10, max_stages=10)
        box = {}

        def target():
            try:
                box["summary"], box["code"] = loop.host_drive(state, args)
            except BaseException as exc:  # surfaced by the assertions
                box["error"] = exc

        thread = threading.Thread(target=target)
        thread.start()
        TestHostDrive.play_seat(self, state, thread)
        thread.join(timeout=30)
        self.assertFalse(thread.is_alive(), "host drive did not finish")
        if "error" in box:
            raise box["error"]
        self.assertEqual(box["code"], 0)
        self.assertEqual(box["summary"]["status"], "planned")
        self.assertEqual(box["summary"]["questionsAnswered"], 2)


class TestAnswererBadJson(HostEnvCase):
    """Review F-11: an answerer that writes invalid JSON gets the
    handled answerer-failed summary (exit 3), not a traceback."""

    def test_invalid_answers_json_is_answerer_failed(self):
        script = Path(self.tmp.name) / "bad_answerer.py"
        script.write_text(
            "import sys\n"
            "answers = sys.argv[sys.argv.index('--answers') + 1]\n"
            "open(answers, 'w').write('not json{')\n")
        args = argparse.Namespace(
            session=None, prompt="Plan the thing", prompt_file=None,
            wiki_repo=None, quiet=True, host=False, host_model=None,
            answerer=f"{sys.executable} {script}",
            answer_timeout=30, max_stages=5)
        buf = io.StringIO()
        with redirect_stdout(buf):
            with self.assertRaises(SystemExit) as ctx:
                loop.cmd_drive(args)
        self.assertEqual(ctx.exception.code, 3)
        self.assertIn('"answerer-failed"', buf.getvalue())


class TestWave4JournalInstrumentation(LoopTestCase):
    """Smoothness Wave 4 (seams #1/#2): append-only stage journal,
    RPC/metric counters, rejection retry-once + event log, and
    predecessor linkage for duplicate starts."""

    META1 = [{"key": "k1", "stage": "uplift", "nodeId": None,
              "nodeKind": None, "nodeTitle": None}]

    def _state(self, sid="test-session-1"):
        return {"sessionId": sid, "prompt": "tidy a note"}

    def test_journal_rounds_are_append_only(self):
        state = self._state()
        bundle1 = {"k1": {"system": "sys-one", "user": "usr-one"}}
        loop.write_bundle_files(state, bundle1, self.META1)
        bundle2 = {"k1": {"system": "sys-two", "user": "usr-two"}}
        loop.write_bundle_files(state, bundle2, self.META1)
        jdir = Path(state["journalDir"])
        round1 = jdir / "round-0001"
        round2 = jdir / "round-0002"
        self.assertTrue(round1.is_dir())
        self.assertTrue(round2.is_dir())
        # The first round's copy still holds the FIRST bundle.
        self.assertEqual(
            json.loads((round1 / "bundle.json").read_text()), bundle1)
        self.assertEqual(
            json.loads((round2 / "bundle.json").read_text()), bundle2)
        meta = json.loads((round1 / "meta.json").read_text())
        self.assertEqual(meta["round"], 1)
        self.assertEqual(meta["stages"], ["uplift"])
        self.assertEqual([k["key"] for k in meta["keys"]], ["k1"])
        self.assertEqual(state["metrics"]["rounds"], 2)

    def test_journal_round_accepts_string_meta(self):
        # Review F-1: meta entries can be plain key strings.
        state = self._state()
        bundle = {"k1": {"system": "s", "user": "u"}}
        loop.write_bundle_files(state, bundle, ["k1"])
        meta = json.loads((Path(state["journalDir"]) / "round-0001"
                           / "meta.json").read_text())
        self.assertEqual([k["key"] for k in meta["keys"]], ["k1"])

    def test_symlinked_journal_dir_refused(self):
        # Review F-6: a pre-planted symlink as the journal dir is
        # refused, not followed.
        state = self._state()
        target = self.state_dir / "elsewhere"
        target.mkdir()
        (self.state_dir / "test-session-1.journal").symlink_to(
            target, target_is_directory=True)
        with self.assertRaises(SystemExit):
            loop.write_bundle_files(
                state, {"k1": {"system": "s", "user": "u"}}, self.META1)
        self.assertEqual(list(target.iterdir()), [])

    def test_dangling_symlink_submit_name_skipped(self):
        # Review F-15: a dangling symlink planted at submit.json
        # counts as occupied - the record lands in submit-2.json
        # and the link target is never created.
        state = self._state()
        loop.write_bundle_files(
            state, {"k1": {"system": "s", "user": "u"}}, self.META1)
        round_dir = Path(state["currentJournalRound"])
        victim = self.state_dir / "victim.json"
        (round_dir / "submit.json").symlink_to(victim)
        loop.call = self._flaky_call(fail_times=0)
        loop.submit_and_replan(state, {"k1": "the answer"})
        self.assertFalse(victim.exists())
        self.assertTrue((round_dir / "submit-2.json").exists())

    def test_symlinked_journal_dir_refused_on_submit(self):
        # Review F-14: the submit path applies the same symlinked
        # journal refusal as round creation.
        state = self._state()
        loop.write_bundle_files(
            state, {"k1": {"system": "s", "user": "u"}}, self.META1)
        jdir = Path(state["journalDir"])
        moved = self.state_dir / "journal-real"
        jdir.rename(moved)
        jdir.symlink_to(moved, target_is_directory=True)
        loop.call = self._flaky_call(fail_times=0)
        with self.assertRaises(SystemExit):
            loop.submit_and_replan(state, {"k1": "the answer"})

    def test_crafted_current_round_dir_not_trusted(self):
        # Review F-7: a state file pointing currentJournalRound
        # outside the session's journal dir is ignored - the
        # submission lands in a fresh round dir inside the journal.
        state = self._state()
        loop.write_bundle_files(
            state, {"k1": {"system": "s", "user": "u"}}, self.META1)
        outside = self.state_dir / "outside"
        outside.mkdir()
        state["currentJournalRound"] = str(outside)
        loop.call = self._flaky_call(fail_times=0)
        loop.submit_and_replan(state, {"k1": "the answer"})
        self.assertEqual(list(outside.iterdir()), [])
        round_dir = Path(state["currentJournalRound"])
        self.assertEqual(round_dir.parent, Path(state["journalDir"]))
        self.assertTrue((round_dir / "submit.json").exists())

    def test_recovered_rejection_durable_before_later_failure(self):
        # Review F-4: a recovered rejection is journaled at once;
        # a later key's non-SystemExit failure cannot lose it.
        state = self._state()
        loop.write_bundle_files(
            state,
            {"k1": {"system": "s", "user": "u"},
             "k2": {"system": "s", "user": "u"}},
            self.META1 + [{"key": "k2", "stage": "uplift",
                           "nodeId": None, "nodeKind": None,
                           "nodeTitle": None}])
        attempts = {"k1": 0}

        def fake(name, arguments):
            if name == "ultrathink_pending":
                return result_of(sc={"pending": [
                    {"key": "k1", "stage": "uplift", "nodeId": None,
                     "nodeKind": None, "nodeTitle": None},
                    {"key": "k2", "stage": "uplift", "nodeId": None,
                     "nodeKind": None, "nodeTitle": None}]})
            if name == "ultrathink_answer":
                if arguments["key"] == "k1":
                    attempts["k1"] += 1
                    if attempts["k1"] == 1:
                        raise SystemExit("rejected once")
                    return result_of(text="ok")
                raise RuntimeError("transport died")
            raise AssertionError(f"unexpected call {name}")
        loop.call = fake
        with self.assertRaises(RuntimeError):
            loop.submit_and_replan(state, {"k1": "a1", "k2": "a2"})
        round_dir = Path(state["currentJournalRound"])
        submit = json.loads((round_dir / "submit.json").read_text())
        self.assertEqual(submit["submitted"], ["k1"])
        self.assertEqual(submit["rejections"][0]["retryOutcome"],
                         "recovered")
        self.assertEqual(state["metrics"]["answersSubmitted"], 1)
        self.assertEqual(state["metrics"]["rejections"], 1)

    def _flaky_call(self, fail_times):
        attempts = {"n": 0}

        def fake(name, arguments):
            if name == "ultrathink_pending":
                return result_of(sc={"pending": [{
                    "key": "k1", "stage": "uplift", "nodeId": None,
                    "nodeKind": None, "nodeTitle": None}]})
            if name == "ultrathink_answer":
                attempts["n"] += 1
                if attempts["n"] <= fail_times:
                    raise SystemExit("ultrathink_answer returned "
                                     "isError: rejected by server")
                return result_of(text="ok")
            if name == "ultrathink_plan":
                return result_of(sc={})
            raise AssertionError(f"unexpected call {name}")
        return fake

    def test_rejection_retried_once_and_journaled(self):
        state = self._state()
        loop.write_bundle_files(
            state, {"k1": {"system": "s", "user": "u"}}, self.META1)
        loop.call = self._flaky_call(fail_times=1)
        skipped = loop.submit_and_replan(state, {"k1": "the answer"})
        self.assertEqual(skipped, [])
        round_dir = Path(state["currentJournalRound"])
        submit = json.loads((round_dir / "submit.json").read_text())
        self.assertEqual(submit["submitted"], ["k1"])
        self.assertEqual(len(submit["rejections"]), 1)
        self.assertEqual(submit["rejections"][0]["retryOutcome"],
                         "recovered")
        submitted_answers = json.loads(
            (round_dir / "answers-submitted.json").read_text())
        self.assertEqual(submitted_answers, {"k1": "the answer"})
        self.assertEqual(state["metrics"]["retries"], 1)
        self.assertEqual(state["metrics"]["rejections"], 1)
        self.assertEqual(state["metrics"]["answersSubmitted"], 1)
        events = [e for e in self.runlog_events(state)
                  if e["event"] == "answer-rejected"]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["retryOutcome"], "recovered")

    def test_second_rejection_propagates_and_is_journaled(self):
        state = self._state()
        loop.write_bundle_files(
            state, {"k1": {"system": "s", "user": "u"}}, self.META1)
        loop.call = self._flaky_call(fail_times=99)
        with self.assertRaises(SystemExit):
            loop.submit_and_replan(state, {"k1": "the answer"})
        round_dir = Path(state["currentJournalRound"])
        submit = json.loads((round_dir / "submit.json").read_text())
        self.assertEqual(submit["submitted"], [])
        self.assertEqual(submit["rejections"][0]["retryOutcome"],
                         "failed")
        self.assertEqual(state["metrics"]["rejections"], 1)
        self.assertEqual(state["metrics"]["retries"], 1)

    def test_predecessors_recorded_on_start(self):
        old = {"sessionId": "old-session-1", "prompt": "same prompt"}
        (self.state_dir / "old-session-1.json").write_text(
            json.dumps(old))
        other = {"sessionId": "other-session-9",
                 "prompt": "a different prompt"}
        (self.state_dir / "other-session-9.json").write_text(
            json.dumps(other))
        old_env = os.environ.get("OPENWIKI_CONSULT")
        os.environ["OPENWIKI_CONSULT"] = "0"
        try:
            state = loop.start_session("same prompt")
        finally:
            if old_env is None:
                os.environ.pop("OPENWIKI_CONSULT", None)
            else:
                os.environ["OPENWIKI_CONSULT"] = old_env
        self.assertEqual(state["predecessors"],
                         [{"sessionId": "old-session-1",
                           "planned": False}])
        self.assertIn("promptSha256", state)
        events = [e for e in self.runlog_events(state)
                  if e["event"] == "session-started"]
        self.assertEqual(events[0]["predecessors"], ["old-session-1"])

    def test_rpc_metrics_accumulate_through_real_call(self):
        server = FakeServer()
        loop.call = self._old_call  # the real call(), not the stub
        old_rpc = loop._mcp.rpc
        loop._mcp.rpc = lambda method, params: server(
            params["name"], params["arguments"])
        old_env = os.environ.get("OPENWIKI_CONSULT")
        os.environ["OPENWIKI_CONSULT"] = "0"
        try:
            script = self.state_dir / "fake_answerer.py"
            script.write_text(
                "import argparse, json\n"
                "from pathlib import Path\n"
                "p = argparse.ArgumentParser()\n"
                "p.add_argument('--bundle'); p.add_argument('--answers')\n"
                "a = p.parse_args()\n"
                "ans = json.loads(Path(a.answers).read_text())\n"
                "Path(a.answers).write_text("
                "json.dumps({k: 'ok' for k in ans}))\n")
            args = argparse.Namespace(
                session=None, prompt="tidy a note", prompt_file=None,
                wiki_repo=None, quiet=True, host=False, host_model=None,
                answerer=f"{sys.executable} {script}",
                answer_timeout=30, max_stages=5)
            self.capture(loop.cmd_drive, args)
        finally:
            loop._mcp.rpc = old_rpc
            if old_env is None:
                os.environ.pop("OPENWIKI_CONSULT", None)
            else:
                os.environ["OPENWIKI_CONSULT"] = old_env
        state = json.loads(
            (self.state_dir / "test-session-1.json").read_text())
        metrics = state["metrics"]
        self.assertGreater(metrics["rpcTotal"], 0)
        self.assertEqual(metrics["rpcByTool"]["ultrathink_answer"], 1)
        self.assertEqual(metrics["rpcByTool"]["ultrathink_result"], 1)
        self.assertEqual(metrics["rounds"], 1)
        self.assertEqual(metrics["answersSubmitted"], 1)
        self.assertIn("startedAt", metrics)
        journal = self.state_dir / "test-session-1.journal"
        self.assertTrue((journal / "round-0001" / "submit.json")
                        .exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
