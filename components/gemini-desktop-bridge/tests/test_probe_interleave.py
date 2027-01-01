"""Offline cases for the interleave probe: refusals, the measurement gate, the
address source/delay observation, the quota observation and the report shape.
No desktop, window or real worker is touched; the worker's actions are answered
by a stand-in that keeps one visible conversation. The bridge's own
start/get_job/advance/job_action logic runs for real against a temporary state
directory, so the registration and submit guards are exercised, not mocked away.

The stand-in can expose the second turn's conversation address in the submit
reply, only in a later poll, or never, which is what the three measurement
outcomes hinge on."""

import contextlib
import importlib
import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
PLUGIN = ROOT / "plugins" / "gemini-desktop-bridge"


class FakeGemini:
    """One visible conversation at a time; every turn keeps generating.

    Navigation to another conversation is refused while the visible turn is
    still generating, which is the behaviour the probe is meant to observe.

    second_address controls when the short turn's address becomes visible:
      "submit" - the submit reply carries it;
      "poll"   - the submit reply omits it, the first poll carries it;
      "never"  - neither the submit reply nor any poll carries it.
    """

    def __init__(self, control_length=1000, a_length=950, refuse_second=False,
                 quota_status="ready", status="ready", second_address="submit"):
        self.control_length = control_length
        self.a_length = a_length
        self.refuse_second = refuse_second
        self.quota_status = quota_status
        self.status = status
        self.second_address = second_address
        self.visible = ""
        self.turns = {}
        self.submits = []
        self.polls = []
        self.long_submits = 0

    def __call__(self, action, **arguments):
        if action == "submit":
            return self._submit(arguments.get("prompt", ""))
        if action == "poll":
            return self._poll(arguments.get("conversation", ""))
        if action == "stop":
            return {"status": "cancelled"}
        if action == "quota":
            return {"status": self.quota_status}
        if action == "status":
            return {"status": self.status}
        return {"status": "error", "message": f"unexpected action {action}"}

    @staticmethod
    def _marker(prompt):
        found = re.search(r"(?:END-A|OK-B)-[0-9a-f]{8}", prompt)
        return found.group(0) if found else ""

    def _submit(self, prompt):
        marker = self._marker(prompt)
        long_turn = marker.startswith("END-A")
        if not long_turn and self.refuse_second:
            return {"status": "error", "message": "Gemini refused a second conversation."}
        index = len(self.submits)
        address = f"https://gemini.google.com/app/{index:02d}abababababab"
        self.turns[address] = {"remaining": 3 if long_turn else 1, "marker": marker, "long": long_turn}
        if long_turn:
            self.long_submits += 1
        self.submits.append(address)
        self.visible = address
        expose = long_turn or self.second_address == "submit"
        reply = {"status": "running"}
        if expose:
            reply["conversation"] = address
        return reply

    def _poll(self, conversation):
        self.polls.append(conversation)
        target = conversation or self.visible
        if target != self.visible:
            if self.turns[self.visible]["remaining"] > 0:
                return {"status": "detached", "reason": "session_changed",
                        "message": "The previous Gemini conversation could not be verified after retrying."}
            self.visible = target
        for turn in self.turns.values():
            if turn["remaining"] > 0:
                turn["remaining"] -= 1
        turn = self.turns[target]
        expose = turn["long"] or self.second_address != "never"
        reply = {"status": "running"} if turn["remaining"] > 0 else {
            "status": "completed", "answer": self._answer(turn)}
        if expose:
            reply["conversation"] = target
        return reply

    def _answer(self, turn):
        if not turn["long"]:
            return turn["marker"]
        length = self.control_length if self.long_submits <= 1 else self.a_length
        return "word " * (length // 5) + "\n" + turn["marker"]


@contextlib.contextmanager
def no_lock(*args, **kwargs):
    yield


@unittest.skipUnless(sys.platform == "win32", "The bridge requires Windows.")
class ProbeInterleaveTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        for candidate in (PLUGIN, SCRIPTS):
            if str(candidate) not in sys.path:
                sys.path.insert(0, str(candidate))
        cls.probe = importlib.import_module("probe_interleave")
        cls.server = importlib.import_module("server")
        cls.isolation = importlib.import_module("isolation")

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name) / "state"
        self.output = Path(self.tmp.name) / "probe-interleave.json"

    def run_probe(self, fake, extra_args=()):
        with patch.object(self.isolation, "input_desktop_name", return_value="Default"), \
             patch.object(self.isolation, "gemini_windows", return_value=[]), \
             patch.object(self.server, "STATE", self.state), \
             patch.object(self.server, "desktop_lock", no_lock), \
             patch.object(self.server, "desktop", fake):
            code = self.probe.main(["--output", str(self.output), "--poll-interval", "0", *extra_args])
        return code, json.loads(self.output.read_text(encoding="utf-8")) if self.output.exists() else None

    def test_refuses_the_visible_input_desktop_without_launching(self):
        with patch.object(self.isolation, "input_desktop_name",
                          return_value=self.isolation.DESKTOP_NAME), \
             patch.object(self.server, "desktop") as desktop:
            code = self.probe.main(["--output", str(self.output)])
        self.assertEqual(code, 2)
        desktop.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_refuses_gemini_on_the_main_desktop_without_launching(self):
        with patch.object(self.isolation, "input_desktop_name", return_value="Default"), \
             patch.object(self.isolation, "gemini_windows", return_value=[{"pid": 1}]), \
             patch.object(self.server, "desktop") as desktop:
            code = self.probe.main(["--output", str(self.output)])
        self.assertEqual(code, 2)
        desktop.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_refuses_an_unfinished_job_without_launching(self):
        with patch.object(self.isolation, "input_desktop_name", return_value="Default"), \
             patch.object(self.isolation, "gemini_windows", return_value=[]), \
             patch.object(self.server, "active_job",
                          return_value={"job_id": "gd-" + "0" * 32, "status": "running"}), \
             patch.object(self.server, "desktop") as desktop:
            code = self.probe.main(["--output", str(self.output)])
        self.assertEqual(code, 2)
        desktop.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_refuses_when_status_is_not_ready(self):
        fake = FakeGemini(status="not_ready")
        with patch.object(self.isolation, "input_desktop_name", return_value="Default"), \
             patch.object(self.isolation, "gemini_windows", return_value=[]), \
             patch.object(self.server, "STATE", self.state), \
             patch.object(self.server, "desktop_lock", no_lock), \
             patch.object(self.server, "desktop", fake):
            code = self.probe.main(["--output", str(self.output)])
        self.assertEqual(code, 2)
        self.assertEqual(fake.submits, [])
        self.assertFalse(self.output.exists())

    def test_address_from_submit_passes_the_gate(self):
        fake = FakeGemini(second_address="submit")
        code, report = self.run_probe(fake)
        self.assertEqual(code, 0)
        self.assertEqual(report["errors"], [])
        self.assertEqual(report["mode"], "task")
        self.assertTrue(report["submit_b_while_a_running"])
        self.assertEqual(report["b_address_source"], "submit")
        self.assertIsNotNone(report["b_address_delay_seconds"])
        self.assertLessEqual(report["b_address_delay_seconds"], 1.0)
        self.assertTrue(report["a_answer_complete"])
        self.assertTrue(report["gate_pass"])
        self.assertNotEqual(report["interleave"]["a_conversation_ref"],
                            report["interleave"]["b_conversation_ref"])

    def test_address_from_a_later_poll_passes_the_gate(self):
        fake = FakeGemini(second_address="poll")
        code, report = self.run_probe(fake)
        self.assertEqual(code, 0)
        self.assertEqual(report["interleave"]["b_address_at_submit"], "")
        self.assertTrue(report["submit_b_while_a_running"])
        self.assertEqual(report["b_address_source"], "poll")
        self.assertIsNotNone(report["b_address_delay_seconds"])
        self.assertTrue(report["a_answer_complete"])
        self.assertTrue(report["gate_pass"])

    def test_no_address_by_terminal_fails_the_gate(self):
        fake = FakeGemini(second_address="never")
        code, report = self.run_probe(fake)
        self.assertEqual(code, 0)
        self.assertEqual(report["interleave"]["b_final_status"], "completed")
        self.assertTrue(report["interleave"]["b_marker_present"])
        self.assertFalse(report["submit_b_while_a_running"])
        self.assertEqual(report["b_address_source"], "")
        self.assertIsNone(report["b_address_delay_seconds"])
        self.assertFalse(report["gate_pass"])
        self.assertIn("never exposed a conversation address", report["gate_reason"])

    def test_low_length_ratio_still_complete_when_marker_and_no_cross_talk(self):
        # The length ratio is advisory: a completed answer with its end marker and
        # no cross-talk is complete even well below 90% of the control length.
        fake = FakeGemini(control_length=1000, a_length=400)
        code, report = self.run_probe(fake)
        self.assertEqual(code, 0)
        self.assertLess(report["interleave"]["a_length_ratio"], 0.9)
        self.assertEqual(report["interleave"]["a_final_status"], "completed")
        self.assertTrue(report["interleave"]["a_marker_present"])
        self.assertTrue(report["interleave"]["no_cross_talk"])
        self.assertTrue(report["a_answer_complete"])
        self.assertTrue(report["gate_pass"])

    def test_poll_of_the_first_turn_while_the_second_generates_is_recorded_raw(self):
        fake = FakeGemini()
        code, report = self.run_probe(fake)
        self.assertEqual(code, 0)
        self.assertEqual(report["poll_a_while_b_busy"]["status"], "detached")
        self.assertEqual(report["poll_a_while_b_busy"]["reason"], "session_changed")

    def test_quota_read_while_a_running_is_recorded(self):
        fake = FakeGemini()
        code, report = self.run_probe(fake, extra_args=("--control-length", "1000"))
        self.assertEqual(code, 0)
        self.assertEqual(report["quota_read_while_a_running"]["status"], "ready")

    def test_quota_busy_is_recorded_without_failing_the_gate(self):
        fake = FakeGemini(quota_status="busy")
        code, report = self.run_probe(fake, extra_args=("--control-length", "1000"))
        self.assertEqual(code, 0)
        self.assertEqual(report["quota_read_while_a_running"]["status"], "busy")
        self.assertTrue(report["gate_pass"])

    def test_gate_fails_when_the_second_turn_is_refused(self):
        fake = FakeGemini(refuse_second=True)
        code, report = self.run_probe(fake)
        self.assertEqual(code, 0)
        self.assertFalse(report["submit_b_while_a_running"])
        self.assertFalse(report["gate_pass"])
        self.assertIn("task B was not accepted", report["gate_reason"])
        self.assertEqual(report["poll_a_while_b_busy"]["status"], "not_observed")
        self.assertEqual(len(fake.submits), 2)

    def test_a_provided_control_length_skips_the_control_turn(self):
        fake = FakeGemini()
        code, report = self.run_probe(fake, extra_args=("--control-length", "1000"))
        self.assertEqual(code, 0)
        self.assertEqual(report["control"]["measured"], False)
        self.assertEqual(report["control"]["provided_length"], 1000)
        self.assertEqual(len(fake.submits), 2)
        self.assertTrue(report["gate_pass"])

    def test_the_probe_removes_its_own_state_records_and_scope_mappings(self):
        fake = FakeGemini()
        code, report = self.run_probe(fake)
        self.assertEqual(code, 0)
        leftovers = [path.name for path in self.state.iterdir()
                     if path.name.startswith(("gd-", "pending-gd-", "send-gd-"))]
        self.assertEqual(leftovers, [])
        self.assertEqual(len(report["state_records_removed"]), len(fake.submits))
        scope_map = self.state / "scope-conversations.json"
        if scope_map.exists():
            data = json.loads(scope_map.read_text(encoding="utf-8"))
            self.assertFalse([key for key in data if key.startswith(("probe-control-", "probe-a-", "probe-b-"))])

    def test_an_unaccepted_first_turn_stops_the_measurement(self):
        class Refusing(FakeGemini):
            def _submit(self, prompt):
                return {"status": "error", "message": "Gemini requires Google sign-in."}

        code, report = self.run_probe(Refusing())
        self.assertEqual(code, 3)
        self.assertIn("control turn did not complete", report["errors"][0])
        self.assertFalse(report["gate_pass"])


if __name__ == "__main__":
    unittest.main()