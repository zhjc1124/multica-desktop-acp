import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "agents"))
import gemini_acp


class GeminiAcpTests(unittest.TestCase):
    def setUp(self):
        self.messages = []
        self.stdout_patch = patch.object(gemini_acp, "send", self.messages.append)
        self.stdout_patch.start()
        self.addCleanup(self.stdout_patch.stop)
        with gemini_acp.LOCK:
            gemini_acp.SESSIONS.clear()
            gemini_acp.ACTIVE.clear()

    def test_text_prompt_concatenates_text_resources(self):
        self.assertEqual(gemini_acp.text_from_prompt([
            {"type": "text", "text": "first"},
            {"type": "resource", "resource": {"text": "second"}},
        ]), "first\nsecond")

    def test_rejects_empty_and_non_text_prompt_blocks(self):
        for content in ([], [{"type": "image", "data": "x"}], [{"type": "text", "text": "  "}]):
            with self.subTest(content=content), self.assertRaises(ValueError):
                gemini_acp.text_from_prompt(content)

    def test_initialize_and_new_session_report_acp_options(self):
        gemini_acp.handle({"id": 1, "method": "initialize", "params": {}})
        gemini_acp.handle({"id": 2, "method": "session/new", "params": {"cwd": "C:/work"}})
        self.assertEqual(self.messages[0]["result"]["protocolVersion"], 1)
        result = self.messages[1]["result"]
        self.assertTrue(result["sessionId"].startswith("gemini-"))
        self.assertEqual({option["id"] for option in result["configOptions"]}, {"model", "effort"})

    def test_set_model_updates_the_session_and_rejects_unknown_models(self):
        session_id = "model-session"
        with gemini_acp.LOCK:
            gemini_acp.SESSIONS[session_id] = {"cwd": "", "model": "auto", "effort": "auto"}

        gemini_acp.handle({"id": 7, "method": "session/set_model", "params": {
            "sessionId": session_id, "modelId": "neon"}})
        self.assertEqual(gemini_acp.SESSIONS[session_id]["model"], "neon")
        self.assertEqual(self.messages[0]["result"], {})
        self.assertEqual(self.messages[1]["params"]["update"]["configOptions"][0]["currentValue"], "neon")

        gemini_acp.handle({"id": 8, "method": "session/set_model", "params": {
            "sessionId": session_id, "modelId": "unknown"}})
        self.assertIn("error", self.messages[2])

    def test_prompt_forwards_completed_answer(self):
        session_id = "test-session"
        with gemini_acp.LOCK:
            gemini_acp.SESSIONS[session_id] = {"cwd": "C:/work", "model": "neon", "effort": "deep"}
        states = iter([
            {"job_id": "gd-test", "status": "running"},
            {"job_id": "gd-test", "status": "completed", "answer": "direct answer"},
        ])
        prompts = []
        calls = []
        def fake_bridge(*args, **kwargs):
            calls.append(args)
            if args[0] == "task":
                prompt_path = Path(args[args.index("--prompt-file") + 1])
                prompts.append(prompt_path.read_text(encoding="utf-8"))
            return next(states)
        root = Path(__file__).resolve().parents[1]
        cwd = str(root / "work")
        with gemini_acp.LOCK:
            gemini_acp.SESSIONS[session_id] = {"cwd": cwd, "model": "neon", "effort": "deep"}
        with patch.object(gemini_acp, "bridge", side_effect=fake_bridge), patch.object(gemini_acp, "ROOT", root):
            gemini_acp.handle({"id": 3, "method": "session/prompt", "params": {
                "sessionId": session_id, "prompt": [{"type": "text", "text": "task"}]}})
            with gemini_acp.LOCK:
                thread = gemini_acp.ACTIVE[session_id]["thread"]
            thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertIn(f"Use this local workspace folder for file operations: {cwd}", prompts[0])
        self.assertTrue(prompts[0].endswith("task"))
        self.assertEqual(calls[0][calls[0].index("--folder") + 1], cwd)
        self.assertEqual(calls[0][calls[0].index("--model") + 1], "neon")
        self.assertEqual(calls[0][calls[0].index("--reasoning-effort") + 1], "deep")
        updates = [message for message in self.messages if message.get("method") == "session/update"]
        self.assertEqual(updates[0]["params"]["update"]["content"]["text"], "direct answer")
        response = next(message for message in self.messages if message.get("id") == 3)
        self.assertEqual(response["result"]["stopReason"], "end_turn")

    def test_prompt_rejects_relative_cwd(self):
        session_id = "rel-session"
        with gemini_acp.LOCK:
            gemini_acp.SESSIONS[session_id] = {"cwd": "relative/path", "model": "auto", "effort": "auto"}
        with patch.object(gemini_acp, "bridge") as fake_bridge:
            gemini_acp.handle({"id": 9, "method": "session/prompt", "params": {
                "sessionId": session_id, "prompt": [{"type": "text", "text": "task"}]}})
            with gemini_acp.LOCK:
                thread = gemini_acp.ACTIVE[session_id]["thread"]
            thread.join(5)
        fake_bridge.assert_not_called()
        response = next(message for message in self.messages if message.get("id") == 9)
        self.assertIn("absolute workspace folder", response["error"]["message"])

    def test_cancel_before_job_id_is_retained_and_stops_job(self):
        session_id = "cancel-session"
        with gemini_acp.LOCK:
            gemini_acp.SESSIONS[session_id] = {"cwd": "", "model": "auto", "effort": "auto"}
        accepted = threading.Event()
        release = threading.Event()
        calls = []
        def fake_bridge(*args, **kwargs):
            calls.append(args)
            calls.append(args)
            if args[0] == "task":
                accepted.set()
                release.wait(3)
                return {"job_id": "gd-cancel", "status": "running"}
            if args[0] == "stop":
                return {"job_id": "gd-cancel", "status": "cancelled"}
            self.fail(f"unexpected bridge call: {args}")
        with patch.object(gemini_acp, "bridge", side_effect=fake_bridge):
            gemini_acp.handle({"id": 4, "method": "session/prompt", "params": {
                "sessionId": session_id, "prompt": [{"type": "text", "text": "task"}]}})
            self.assertTrue(accepted.wait(3))
            gemini_acp.handle({"id": 5, "method": "session/cancel", "params": {"sessionId": session_id}})
            release.set()
            with gemini_acp.LOCK:
                thread = gemini_acp.ACTIVE[session_id]["thread"]
            thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertIn(("stop", "gd-cancel"), calls)
        response = next(message for message in self.messages if message.get("id") == 4)
        self.assertEqual(response["result"]["stopReason"], "cancelled")

    def test_task_onboarding_confirmation_returns_an_actionable_error(self):
        session_id = "confirmation-session"
        with gemini_acp.LOCK:
            gemini_acp.SESSIONS[session_id] = {"cwd": "", "model": "auto", "effort": "auto"}
        with patch.object(gemini_acp, "bridge", return_value={
            "job_id": "gd-confirm", "status": "needs_confirmation",
        }):
            gemini_acp.handle({"id": 6, "method": "session/prompt", "params": {
                "sessionId": session_id, "prompt": [{"type": "text", "text": "task"}]}})
            with gemini_acp.LOCK:
                thread = gemini_acp.ACTIVE[session_id]["thread"]
            thread.join(5)
        self.assertFalse(thread.is_alive())
        response = next(message for message in self.messages if message.get("id") == 6)
        self.assertIn("confirm-task-onboarding gd-confirm", response["error"]["message"])


if __name__ == "__main__":
    unittest.main()

