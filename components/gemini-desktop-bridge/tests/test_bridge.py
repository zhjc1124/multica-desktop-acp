import importlib
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugins" / "gemini-desktop-bridge"


class PackagingTests(unittest.TestCase):
    def test_marketplace_and_manifests(self):
        marketplace = json.loads((ROOT / ".agents" / "plugins" / "marketplace.json").read_text(encoding="utf-8"))
        plugin = json.loads((PLUGIN / "plugin.json").read_text(encoding="utf-8"))
        legacy = json.loads((PLUGIN / ".codex-plugin" / "plugin.json").read_text(encoding="utf-8"))
        self.assertEqual(marketplace["plugins"][0]["source"]["path"], "./plugins/gemini-desktop-bridge")
        self.assertEqual(plugin["name"], legacy["name"])
        self.assertEqual(plugin["version"], legacy["version"])
        version = plugin["version"]
        self.assertIn('VERSION = "' + version + '"', (PLUGIN / "server.py").read_text(encoding="utf-8"))
        self.assertIn(f"refs/tags/v{version}.zip", (ROOT / "README.md").read_text(encoding="utf-8"))
        notes = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
        overview, *releases = notes.split("\n## ")
        self.assertTrue(releases[0].startswith(f"v{version} — "))
        for section in releases:
            tag = section.split(" ", 1)[0]
            with self.subTest(release=tag):
                self.assertIn(f"/releases/tag/{tag})", overview)
                self.assertTrue("**解决的问题**" in section or "**最初需求**" in section)
                for field in ("触发场景", "处理方式", "验证与复现", "适用范围"):
                    self.assertIn(f"**{field}**", section)
                self.assertIn(f"/tree/{tag}/tests)", section)
        for name in ("mcp.json", ".mcp.json"):
            config = json.loads((PLUGIN / name).read_text(encoding="utf-8"))
            entry = config["mcpServers"]["gemini-desktop-bridge"]
            self.assertEqual(entry["cwd"], "${PLUGIN_ROOT}")
            self.assertEqual(entry["command"], "cmd.exe")


@unittest.skipUnless(sys.platform == "win32", "The bridge requires Windows.")
class BridgeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, str(PLUGIN))
        cls.bridge = importlib.import_module("server")

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name) / "state"
        self.patch_state = patch.object(self.bridge, "STATE", self.state)
        self.patch_state.start()
        self.addCleanup(self.patch_state.stop)

    def test_main_desktop_is_refused_before_launch(self):
        with patch.object(self.bridge, "gemini_windows", return_value=[{"pid": 1234, "window": 5}]), \
             patch.object(self.bridge, "IsolatedDesktop") as launch:
            result = self.bridge.desktop("submit", prompt="sample", mode="chat")
        self.assertEqual(result["status"], "error")
        launch.assert_not_called()

    def test_job_lifecycle_and_private_prompt(self):
        with patch.object(self.bridge, "desktop", side_effect=[{"status": "running"}, {"status": "completed", "answer": "12"}]) as api:
            submitted = self.bridge.start("chat", "sample prompt")
            self.assertNotIn("prompt", submitted)
            result = self.bridge.get_job(submitted["job_id"])
        self.assertEqual(result["answer"], "12")
        self.assertEqual(result["status"], "completed")
        self.assertEqual(api.call_args_list[0].args[0], "submit")
        self.assertEqual(api.call_args_list[1].args[0], "poll")
        self.assertNotIn("prompt", self.bridge.read_job(submitted["job_id"]))

    def test_model_presets_and_model_specific_queue(self):
        self.assertEqual(self.bridge.choose_model("neon", "high"), "neon")
        self.assertEqual(self.bridge.choose_model(None, "complex"), "carbon")
        with self.assertRaises(self.bridge.DesktopError):
            self.bridge.choose_model("helium", "deep")
        with patch.object(self.bridge, "desktop", side_effect=[
                {"status": "running", "selected_model": "helium"},
                {"status": "running", "conversation": "old-view"},
        ]) as api:
            first = self.bridge.start("chat", "same question", model="helium")
            second = self.bridge.start("chat", "same question", model="neon")
            self.assertNotEqual(first["job_id"], second["job_id"])
            self.assertEqual(first["selected_model"], "helium")
            self.assertEqual(first["reasoning_preset"], "everyday")
            self.assertEqual(second["requested_model"], "neon")
            self.assertEqual(api.call_args_list[0].kwargs["model"], "helium")

    def test_task_onboarding_is_explicit(self):
        with patch.object(self.bridge, "desktop", side_effect=[{"status": "needs_confirmation"}, {"status": "running"}]) as api:
            submitted = self.bridge.start("task", "sample task")
            self.assertEqual(submitted["status"], "needs_confirmation")
            self.assertEqual(api.call_count, 1)
            result = self.bridge.confirm_task_onboarding(submitted["job_id"])
        self.assertEqual(result["status"], "running")
        self.assertEqual(api.call_args_list[1].args[0], "confirm_task_onboarding")

    def test_task_folder_is_validated_forwarded_and_part_of_deduplication(self):
        first_folder = Path(self.tmp.name) / "first"
        second_folder = Path(self.tmp.name) / "second"
        first_folder.mkdir()
        second_folder.mkdir()
        with patch.object(self.bridge, "desktop", return_value={"status": "running"}) as api, \
                patch.object(self.bridge, "get_job", side_effect=lambda job_id: {"job_id": job_id, "status": "queued"}):
            first = self.bridge.start("task", "edit files", folder=str(first_folder))
            duplicate = self.bridge.start("task", "edit files", folder=str(first_folder))
            second = self.bridge.start("task", "edit files", folder=str(second_folder))
            queued = self.bridge.read_job(second["job_id"])
            submitted = self.bridge.job_action(self.bridge.read_job(first["job_id"]), "submit",
                                               mode="task", prompt="edit files")
        self.assertEqual(first["job_id"], duplicate["job_id"])
        self.assertNotEqual(first["job_id"], second["job_id"])
        self.assertEqual(queued["folder"], str(second_folder.resolve()))
        self.assertEqual(api.call_args.kwargs["folder"], str(first_folder.resolve()))
        self.assertEqual(submitted["status"], "running")
        self.assertFalse(self.bridge.read_job(first["job_id"]).get("prompt") is None)

    def test_get_quota_forwards_cycle_data_and_preserves_version(self):
        payload = {
            "status": "ready",
            "plan": "PRO",
            "five_hour": {"raw": "当前用量已使用 6%重置时间：2:20", "used_percent": 6, "reset_raw": "2:20"},
            "weekly": {"raw": "每周限额重置时间：12月29日15:20已使用 17%", "used_percent": 17, "reset_raw": "12月29日15:20"},
        }
        with patch.object(self.bridge, "desktop", return_value=dict(payload)) as api:
            result = self.bridge.get_quota()
        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["five_hour"]["used_percent"], 6)
        self.assertEqual(result["weekly"]["used_percent"], 17)
        self.assertEqual(result["version"], self.bridge.VERSION)
        api.assert_called_once_with("quota")

    def test_folder_bound_work_rejects_missing_relative_and_chat_folders(self):
        missing = Path(self.tmp.name) / "missing"
        with self.assertRaises(self.bridge.DesktopError):
            self.bridge.start("task", "edit", folder=str(missing))
        with self.assertRaises(self.bridge.DesktopError):
            self.bridge.start("task", "edit", folder="relative-folder")
        with self.assertRaises(self.bridge.DesktopError):
            self.bridge.start("chat", "edit", folder=str(Path(self.tmp.name).resolve()))

    def test_session_changed_poll_automatically_releases_tracking(self):
        with patch.object(self.bridge, "desktop", side_effect=[{"status": "running"}, {"status": "session_changed"}]) as api:
            old = self.bridge.start("task", "old task")
            result = self.bridge.get_job(old["job_id"])
        self.assertEqual(result["status"], "detached")
        self.assertEqual(result["reason"], "session_changed")
        self.assertIsNone(self.bridge.active_job())
        self.assertNotIn("prompt", self.bridge.read_job(old["job_id"]))
        self.assertEqual([call.args[0] for call in api.call_args_list], ["submit", "poll"])

    def test_identical_retry_returns_pending_or_just_completed_job(self):
        with patch.object(self.bridge, "desktop", side_effect=[
            {"status": "submission_unknown"}, {"status": "running", "conversation": "thread"},
            {"status": "completed", "answer": "ok", "conversation": "thread"},
        ]) as api:
            original = self.bridge.start("task", "same text")
            pending = self.bridge.start("task", "same text")
            finished = self.bridge.start("task", "same text")
        self.assertEqual(pending["job_id"], original["job_id"])
        self.assertEqual(finished["job_id"], original["job_id"])
        self.assertEqual(finished["answer"], "ok")
        self.assertNotIn("conversation", pending)
        self.assertEqual(api.call_args_list[-1].kwargs["conversation"], "thread")
        self.assertEqual([call.args[0] for call in api.call_args_list], ["submit", "poll", "poll"])

    def test_worker_matches_complete_query_and_retries_loading_view(self):
        subprocess.run(["pwsh.exe", "-NoProfile", "-NonInteractive", "-File",
                        str(ROOT / "tests" / "test_queries.ps1")], check=True, timeout=20)

    def test_new_prompt_recovers_a_legacy_session_changed_job(self):
        old_id = "gd-" + "a" * 32
        self.state.mkdir()
        self.bridge.save_job({"job_id": old_id, "mode": "task", "status": "session_changed", "prompt": "old task"})
        with patch.object(self.bridge, "desktop", side_effect=[{"status": "session_changed"}, {"status": "running"}]) as api:
            new = self.bridge.start("chat", "new question")
        self.assertNotEqual(new["job_id"], old_id)
        self.assertEqual(new["status"], "running")
        self.assertEqual(self.bridge.read_job(old_id)["status"], "detached")
        self.assertEqual([call.args[0] for call in api.call_args_list], ["poll", "submit"])

    def test_matching_prompt_is_not_resubmitted_during_recovery(self):
        with patch.object(self.bridge, "desktop", side_effect=[{"status": "submission_unknown"}, {"status": "session_changed"}]) as api:
            old = self.bridge.start("chat", "same prompt")
            result = self.bridge.start("chat", "same prompt")
        self.assertEqual(result["job_id"], old["job_id"])
        self.assertEqual(result["status"], "detached")
        self.assertEqual([call.args[0] for call in api.call_args_list], ["submit", "poll"])

    def test_worker_terminal_recovery_is_preserved(self):
        with patch.object(self.bridge, "desktop", side_effect=[{"status": "running"},
                {"status": "detached", "reason": "session_changed"}, {"status": "running"}]) as api:
            old = self.bridge.start("task", "old task")
            new = self.bridge.start("chat", "new question")
        self.assertEqual(self.bridge.read_job(old["job_id"])["reason"], "session_changed")
        self.assertEqual(new["status"], "running")
        self.assertEqual([call.args[0] for call in api.call_args_list], ["submit", "poll", "submit"])

    def test_active_job_or_confirmation_queues_without_sending(self):
        for observed in ("running", "needs_confirmation", "unavailable"):
            with self.subTest(status=observed):
                with patch.object(self.bridge, "desktop", side_effect=[{"status": "running"}, {"status": observed}]) as api:
                    old = self.bridge.start("task", "old task")
                    new = self.bridge.start("chat", "new question")
                    self.assertEqual(new["status"], "queued")
                    self.assertEqual(new["waiting_for"], observed)
                    self.assertNotEqual(new["job_id"], old["job_id"])
                    self.assertEqual(self.bridge.stop_job(new["job_id"])["status"], "cancelled")
                self.assertEqual([call.args[0] for call in api.call_args_list], ["submit", "poll"])
                job = self.bridge.read_job(old["job_id"])
                job["status"] = "detached"
                self.bridge.save_job(job)

    def test_windows_share_fifo_without_sharing_answers(self):
        calls = []

        def desktop(action, **args):
            calls.append((action, args["prompt"]))
            if action == "submit":
                return {"status": "running", "title": "private title"}
            return {"status": "completed", "answer": args["prompt"] + " reply"}

        with patch.object(self.bridge, "desktop", side_effect=desktop):
            with self.bridge.desktop_lock():
                first = self.bridge.start("chat", "first")
                second = self.bridge.start("task", "second")
                third = self.bridge.start("chat", "third")
                self.assertEqual([j["queue_position"] for j in [first, second, third]], [1, 2, 3])
                self.assertEqual(self.bridge.status()["queue_length"], 3)
                self.assertFalse(calls)
            for _ in range(2):
                queued = self.bridge.get_job(third["job_id"])
                self.assertEqual(queued["status"], "queued")
                self.assertNotIn("answer", queued)
                self.assertNotIn("title", queued)
            self.assertEqual(self.bridge.get_job(third["job_id"])["status"], "running")
            for job, expected in ((first, "first"), (second, "second"), (third, "third")):
                self.assertEqual(self.bridge.get_job(job["job_id"])["answer"], expected + " reply")
        self.assertEqual([p for a, p in calls if a == "submit"], ["first", "second", "third"])

    def test_slow_submission_does_not_block_another_window(self):
        entered = threading.Event()
        release = threading.Event()

        def slow_submit(*args, **kwargs):
            entered.set()
            self.assertTrue(release.wait(8))
            return {"status": "running"}

        with patch.object(self.bridge, "desktop", side_effect=slow_submit) as api, ThreadPoolExecutor(2) as pool:
            first = pool.submit(self.bridge.start, "chat", "alpha\r\nbeta")
            try:
                self.assertTrue(entered.wait(3))
                duplicate = pool.submit(self.bridge.start, "chat", "alpha\nbeta").result(timeout=2)
                self.assertEqual(duplicate["status"], "submitting")
                other = pool.submit(self.bridge.chat, "different", 180).result(timeout=2)
                self.assertEqual(other["status"], "queued")
                self.assertEqual(self.bridge.status()["status"], "busy")
                self.assertEqual(self.bridge.get_job(other["job_id"])["queue_position"], 1)
                self.assertEqual(self.bridge.detach_job(other["job_id"])["status"], "detached")
                self.assertNotIn("prompt", self.bridge.read_job(other["job_id"]))
            finally:
                release.set()
            self.assertEqual(first.result(timeout=3)["job_id"], duplicate["job_id"])
            self.bridge.detach_job(duplicate["job_id"])
            self.assertEqual(api.call_count, 1)

    def test_cross_process_lock_owner_exit_and_duplicate_queued_requests(self):
        # A separate Windows process dies while holding the real desktop.lock.
        code = ("import sys, pathlib, os; sys.path.insert(0, sys.argv[1]); import server; "
                "server.STATE=pathlib.Path(sys.argv[2]); lock=server.desktop_lock(); lock.__enter__(); "
                "print('ready',flush=True); input(); os._exit(0)")
        child = subprocess.Popen([sys.executable, "-c", code, str(PLUGIN), str(self.state)],
                                 stdout=subprocess.PIPE, stdin=subprocess.PIPE, text=True)
        with child, patch.object(self.bridge, "desktop", return_value={"status": "running"}) as api:
            try:
                self.assertEqual(child.stdout.readline().strip(), "ready")
                with ThreadPoolExecutor(6) as pool:
                    results = list(pool.map(lambda _: self.bridge.start("task", "one"), range(6)))
                self.assertEqual(len({j["job_id"] for j in results}), 1)
                self.assertTrue(all(j["status"] == "queued" for j in results))
                api.assert_not_called()
            finally:
                child.communicate("\n", timeout=5)
            self.assertEqual(self.bridge.get_job(results[0]["job_id"])["status"], "running")
            api.assert_called_once_with("submit", mode="task", prompt="one", job_id=results[0]["job_id"])

    def test_cached_answer_while_busy_and_expired_queue_never_sends(self):
        with patch.object(self.bridge, "desktop", return_value={"status": "completed", "answer": "ok"}) as api:
            old = self.bridge.start("chat", "first")
            with self.bridge.desktop_lock():
                new = self.bridge.start("task", "second")
                self.assertEqual(self.bridge.get_job(old["job_id"])["answer"], "ok")
            later = time.time_ns() + (self.bridge.QUEUE_TTL + 1) * 10**9
            with patch.object(self.bridge.time, "time_ns", return_value=later):
                expired = self.bridge.get_job(new["job_id"])
            self.assertEqual(expired["reason"], "queue_expired")
            self.assertNotIn("prompt", self.bridge.read_job(new["job_id"]))
            self.assertEqual(api.call_count, 1)

    def test_interrupted_promotion_never_resends(self):
        with self.bridge.desktop_lock():
            new = self.bridge.start("task", "once")
        key = new["job_id"]
        pending = self.bridge.pending_file(key)
        job = self.bridge.read_job(key)
        job["status"] = "submitting"
        self.bridge.job_file(key).write_text(json.dumps(job), encoding="utf-8")
        with patch.object(self.bridge, "desktop", return_value={
                "status": "completed", "answer": "ok", "conversation": "verified"}) as api:
            self.assertEqual(self.bridge.get_job(key)["status"], "completed")
            self.assertFalse(pending.exists())
            self.assertEqual([c.args[0] for c in api.call_args_list], ["poll"])

    def test_invalid_history_cannot_block_or_redirect_new_jobs(self):
        self.state.mkdir()
        for i, data in enumerate(("", "[]", '{"status":"running"}',
                                  json.dumps({"job_id": "gd-" + "f"*32, "mode": "task",
                                              "status": "running", "prompt": "wrong"}))):
            key = "gd-" + str(i)*32
            self.bridge.job_file(key).write_text(data, encoding="utf-8")
            with self.assertRaises(self.bridge.InvalidRecord):
                self.bridge.get_job(key)
            self.assertEqual(self.bridge.job_file(key).read_text(encoding="utf-8"), data)
        with patch.object(self.bridge, "desktop", return_value={"status": "running"}) as api:
            result = self.bridge.start("chat", "real")
            self.assertEqual(result["status"], "running")
            api.assert_called_once_with("submit", mode="chat", prompt="real", job_id=result["job_id"])

    def test_unchanged_history_is_not_reparsed_and_index_is_disposable(self):
        self.state.mkdir()
        for i in range(160):
            self.bridge.save_job({"job_id": "gd-" + format(i, "032x"), "status": "completed",
                                  "mode": "chat", "answer": "private answer"})
        self.assertIsNone(self.bridge.active_job())
        with patch.object(self.bridge, "load_record", wraps=self.bridge.load_record) as load:
            self.assertIsNone(self.bridge.active_job())
            self.assertEqual(load.call_count, 0)
        index = self.state / "history-index.json"
        self.assertNotIn("private answer", index.read_text(encoding="utf-8"))
        key = "gd-" + "0"*32
        self.bridge.save_job({"job_id": key, "status": "running", "mode": "chat", "prompt": "new"})
        self.assertEqual(self.bridge.active_job()["job_id"], key)
        index.write_text("broken", encoding="utf-8")
        self.assertEqual(self.bridge.active_job()["job_id"], key)

    def test_expired_queue_read_and_cancel_do_not_touch_active_window(self):
        with patch.object(self.bridge, "desktop", return_value={"status": "running"}) as api:
            active = self.bridge.start("chat", "other window")
            with self.bridge.desktop_lock():
                first = self.bridge.start("task", "expired")
                second = self.bridge.start("chat", "also expired")
            later = time.time_ns() + (self.bridge.QUEUE_TTL + 1) * 10**9
            with patch.object(self.bridge.time, "time_ns", return_value=later):
                self.assertEqual(self.bridge.stop_job(second["job_id"]).get("reason"), "queue_expired")
                self.assertEqual(self.bridge.get_job(first["job_id"])["reason"], "queue_expired")
            self.assertEqual(api.call_count, 1)
            self.assertEqual(self.bridge.active_job()["job_id"], active["job_id"])

    def test_multiple_processes_after_incomplete_index_write(self):
        self.state.mkdir()
        changed = "gd-" + "a"*32
        unchanged = "gd-" + "b"*32
        for key in (changed, unchanged):
            self.bridge.save_job({"job_id": key, "status": "completed", "mode": "chat", "answer": "ok"})
        self.assertIsNone(self.bridge.active_job())
        setup = """
import sys, pathlib, os
sys.path.insert(0, sys.argv[1])
import server as s
s.STATE = pathlib.Path(sys.argv[2])
def refuse(*args, **kwargs):
    raise AssertionError('unexpected desktop operation')
s.desktop = refuse
"""
        crash = setup + """
with s.queue_lock():
    s.save_job(dict(job_id=sys.argv[3], status='running', mode='task', prompt='active after crash'))
    (s.STATE / 'history-index.tmp').write_text('{', encoding='utf-8')
    print('locked', flush=True)
    input()
    os._exit(1)
"""
        client = setup + """
print('ready', flush=True)
print(s.start('chat','shared')['job_id'], flush=True)
print(s.start('chat',sys.argv[3])['job_id'], flush=True)
"""
        def launch(code, name):
            p = subprocess.Popen([sys.executable, "-c", code, str(PLUGIN), str(self.state), name],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            self.addCleanup(p.__exit__, None, None, None)
            self.addCleanup(lambda: p.kill() if p.poll() is None else None)
            return p
        with self.bridge.desktop_lock():
            holder = launch(crash, changed)
            self.assertEqual(holder.stdout.readline().strip(), "locked")
            clients = [launch(client, f"prompt {i}") for i in range(4)]
            for child in clients:
                self.assertEqual(child.stdout.readline().strip(), "ready")
            holder.communicate("\n", timeout=5)
            self.assertEqual(holder.returncode, 1)
            ids = [p.communicate(timeout=10)[0].splitlines() for p in clients]
            self.assertTrue(all(p.returncode == 0 for p in clients))
            self.assertEqual(len(set(pair[0] for pair in ids)), 1)
            self.assertEqual(len(set(pair[1] for pair in ids)), 4)
            with self.bridge.queue_lock():
                self.assertEqual(len(self.bridge.waiting_jobs()), 5)
                self.assertEqual(self.bridge.active_job()["job_id"], changed)
            index = json.loads((self.state / "history-index.json").read_text(encoding="utf-8"))
            self.assertEqual(set(index), {unchanged})

    def test_damaged_counter_and_unrecognized_status_do_not_block_next_request(self):
        self.state.mkdir()
        for i, extra in enumerate([{"empty_checks": "three"}, {"empty_since_ns": []},
                                   {"status": "unknown"}, {"conversation": ["not a URL"]}]):
            item = {"job_id": "gd-" + str(i)*32, "status": "running", "mode": "chat",
                    "prompt": "malformed", **extra}
            self.bridge.save_job(item)
            with self.assertRaises(self.bridge.InvalidRecord):
                self.bridge.read_job(item["job_id"])
        self.assertIsNone(self.bridge.active_job())

    def test_duplicate_waiters_cannot_exhaust_the_mcp_pool(self):
        # Six simultaneous callers should share one wait for the same in-flight chat.
        gate, entered = threading.Event(), threading.Event()
        def sleep(_):
            entered.set()
            gate.wait(5)
        start = {"status": "running", "job_id": "gd-" + "1"*32}
        done = {**start, "status": "completed", "answer": "done"}
        with patch.object(self.bridge, "start", return_value=start), \
                patch.object(self.bridge, "get_job", return_value=done), \
                patch.object(self.bridge.time, "sleep", side_effect=sleep), ThreadPoolExecutor(6) as pool:
            first = pool.submit(self.bridge.chat, "same", 10)
            try:
                self.assertTrue(entered.wait(2))
                more = [pool.submit(self.bridge.chat, "same", 10) for _ in range(5)]
                for future in more:
                    self.assertEqual(future.result(timeout=1), start)
            finally:
                gate.set()
            self.assertEqual(first.result(timeout=2), done)

    def test_transient_failure_retries_poll_only(self):
        with patch.object(self.bridge, "desktop", side_effect=[
                {"status": "running"}, OSError("temporary"), {"status": "completed", "answer": "ok"}
        ]) as api, patch.object(self.bridge.time, "sleep"):
            self.assertEqual(self.bridge.chat("once", 5)["answer"], "ok")
            self.assertEqual([c.args[0] for c in api.call_args_list], ["submit", "poll", "poll"])

    def test_stalled_chat_releases_queue_without_replay(self):
        def stuck(action, **arguments):
            if action == "submit":
                return {"status": "running"}
            return {"status": "running", "awaiting_conversation": True}

        with patch.object(self.bridge, "desktop", side_effect=stuck) as api:
            old = self.bridge.start("chat", "stalled")
            self.bridge.get_job(old["job_id"])
            queued = self.bridge.start("task", "next")
            self.assertEqual(queued["status"], "queued")
            later = time.time_ns() + 121 * 10**9
            with patch.object(self.bridge.time, "time_ns", return_value=later):
                self.assertEqual(self.bridge.get_job(queued["job_id"])["status"], "running")
            result = self.bridge.get_job(old["job_id"])
            self.assertEqual((result["status"], result["reason"]), ("detached", "no_conversation"))
            self.assertEqual([c.kwargs["prompt"] for c in api.call_args_list if c.args[0] == "submit"],
                             ["stalled", "next"])

    def test_scope_conversation_reuse_persists_and_allows_same_address(self):
        url = "https://gemini.google.com/app/reuse123456"
        seen_calls = []
        def fake_desktop(action, **kwargs):
            seen_calls.append((action, kwargs))
            if action == "submit":
                return {"status": "completed", "conversation": url, "answer": f"reply:{kwargs['prompt']}"}
            raise AssertionError(f"unexpected {action}")

        with patch.object(self.bridge, "desktop", side_effect=fake_desktop):
            first = self.bridge.start("task", "turn one", scope="agent-a:chat:c1")
            self.assertEqual(first["status"], "completed")
            self.assertIsNone(seen_calls[0][1].get("continue_conversation"))
            second = self.bridge.start("task", "turn two", scope="agent-a:chat:c1")
            self.assertEqual(second["status"], "completed")
            self.assertEqual(second["answer"], "reply:turn two")
            self.assertEqual(seen_calls[1][1].get("continue_conversation"), url)

    def test_empty_chat_watchdog_protects_progress_tasks_and_confirmation(self):
        for fields in ({"mode": "task"}, {"conversation": "saved"}, {"saw_progress": True}, {}):
            job = {"mode": "chat", "empty_since_ns": 1, "empty_checks": 10, **fields}
            state = "running" if fields else "needs_confirmation"
            observed = {"status": state, "awaiting_conversation": True}
            self.assertEqual(self.bridge.check_chat_progress(job, observed)["status"], state)
        job = {"mode": "chat", "empty_since_ns": 1, "empty_checks": 1}
        self.assertEqual(self.bridge.check_chat_progress(job, {
            "status": "running", "awaiting_conversation": True})["status"], "running")
        self.bridge.check_chat_progress(job, {"status": "unavailable"})
        self.assertNotIn("empty_since_ns", job)

    def test_stdio_ping_and_status_are_available_during_chat(self):
        # Run the actual JSON-RPC loop with a slow worker, without launching Gemini.
        code = """
import sys, pathlib, time
sys.path.insert(0, sys.argv[1])
import server
server.STATE = pathlib.Path(sys.argv[2])
def slow(action, **kwargs):
    (server.STATE / 'entered').touch()
    time.sleep(1.5)
    return {'status':'running'}
server.desktop = slow
server.serve()
"""
        child = subprocess.Popen([sys.executable, "-c", code, str(PLUGIN), str(self.state)],
                                 stdout=subprocess.PIPE, stdin=subprocess.PIPE, text=True)
        with child:
            child.stdin.write(json.dumps({"id": 1, "method": "tools/call", "params": {
                "name": "chat", "arguments": {"prompt": "sample", "timeout_seconds": 0}}}) + "\n")
            child.stdin.flush()
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and not (self.state / "entered").exists():
                time.sleep(0.02)
            messages = [{"id": 2, "method": "ping"},
                        {"id": 3, "method": "tools/call", "params": {"name": "status"}}]
            output, _ = child.communicate("".join(json.dumps(m) + "\n" for m in messages), timeout=8)
        replies = [json.loads(line) for line in output.splitlines()]
        self.assertEqual([r["id"] for r in replies], [2, 3, 1])
        self.assertEqual(json.loads(replies[1]["result"]["content"][0]["text"])["status"], "busy")

    def test_login_is_not_triggered_by_prompt(self):
        with patch.object(self.bridge, "desktop", return_value={"status": "error", "message": "Google sign-in required"}) as api:
            result = self.bridge.start("chat", "sample prompt")
        self.assertEqual(result["status"], "failed")
        api.assert_called_once_with("submit", mode="chat", prompt="sample prompt", job_id=result["job_id"])

    def test_shutdown_does_not_close_main_desktop(self):
        with patch.object(self.bridge, "gemini_windows", return_value=[{"pid": 1234, "window": 5}]), \
             patch.object(self.bridge, "desktop") as api:
            with self.assertRaises(self.bridge.DesktopError):
                self.bridge.shutdown(force=True)
        api.assert_not_called()

    def test_mcp_start_task_forwards_scope(self):
        with patch.object(self.bridge, "start", return_value={"job_id": "gd-scope", "status": "running"}) as start:
            result = self.bridge.call_tool(
                "start_task",
                {"prompt": "hello", "folder": "C:\\work", "scope": "agent-a:chat:c1"},
            )
        self.assertEqual(result["job_id"], "gd-scope")
        start.assert_called_once_with("task", "hello", None, None, folder="C:\\work", scope="agent-a:chat:c1")

    def test_persistent_worker_reuses_respawns_and_cleans_up_on_shutdown(self):
        launched = []

        class FakeWorkerProcess:
            def __init__(self, worker_dir, worker_id, auto_respond=True):
                self.worker_dir = Path(worker_dir)
                self.worker_id = worker_id
                self.ready_file = self.worker_dir / f"worker-{worker_id}.ready"
                self.req_file = self.worker_dir / f"worker-{worker_id}.req.json"
                self.res_file = self.worker_dir / f"worker-{worker_id}.res.json"
                self.alive = True
                self.terminated = False
                self.closed = False
                self.calls = []
                self.ready_file.write_text("ready", encoding="utf-8")
                self._stop = threading.Event()
                self._thread = None
                if auto_respond:
                    self._thread = threading.Thread(target=self._loop, daemon=True)
                    self._thread.start()

            def _loop(self):
                while not self._stop.is_set() and self.alive:
                    if self.req_file.exists():
                        req = json.loads(self.req_file.read_text(encoding="utf-8"))
                        self.req_file.unlink(missing_ok=True)
                        self.calls.append(req["action"])
                        if req["action"] == "worker_exit":
                            self.res_file.write_text(json.dumps({"status": "exited"}), encoding="utf-8")
                            self.alive = False
                            break
                        reply = {"status": "shutdown_requested"} if req["action"] == "shutdown" else {"status": "ready", "action": req["action"]}
                        self.res_file.write_text(json.dumps(reply), encoding="utf-8")
                        if req["action"] == "shutdown":
                            self.alive = False
                            break
                    time.sleep(0.005)

            def is_alive(self):
                return self.alive

            def wait(self, timeout):
                deadline = time.monotonic() + timeout
                while self.alive and time.monotonic() < deadline:
                    time.sleep(0.005)
                if self.alive:
                    raise TimeoutError("still alive")
                return 0

            def terminate(self):
                self.terminated = True
                self.alive = False
                self._stop.set()

            def close(self):
                self.closed = True
                self._stop.set()

        class FakeDesk:
            def launch(self, command, cwd):
                worker_dir = command[command.index("-WorkerDir") + 1]
                worker_id = command[command.index("-WorkerId") + 1]
                proc = FakeWorkerProcess(worker_dir, worker_id)
                launched.append(proc)
                return proc

        prev_enabled = self.bridge._PERSISTENT_WORKER_ENABLED
        self.bridge.close_persistent_worker()
        self.bridge._PERSISTENT_WORKER_ENABLED = True
        self.addCleanup(self.bridge.close_persistent_worker)
        self.addCleanup(lambda: setattr(self.bridge, "_PERSISTENT_WORKER_ENABLED", prev_enabled))

        desk = FakeDesk()
        r1 = self.bridge.worker(desk, "status", {})
        r2 = self.bridge.worker(desk, "poll", {"prompt": "hi"})
        self.assertEqual(len(launched), 1)
        self.assertEqual(r1["action"], "status")
        self.assertEqual(r2["action"], "poll")

        # Simulate worker crash -> next call respawns automatically
        launched[0].alive = False
        r3 = self.bridge.worker(desk, "status", {})
        self.assertEqual(len(launched), 2)
        self.assertEqual(r3["action"], "status")

        # Shutdown closes and clears the active worker
        r4 = self.bridge.worker(desk, "shutdown", {})
        self.assertEqual(r4["status"], "shutdown_requested")
        self.assertIsNone(self.bridge._PERSISTENT_WORKER)
        self.assertTrue(launched[1].closed)

    def test_clear_scope_conversation_on_detach_session_changed_and_failed_resume(self):
        self.state.mkdir()
        stale_scope = "agent-a:issue:stale"
        other_scope = "agent-a:issue:other"
        stale_url = "https://gemini.google.com/app/stale123"
        other_url = "https://gemini.google.com/app/other456"
        newer_url = "https://gemini.google.com/app/newer789"
        self.bridge.save_scope_conversation(stale_scope, stale_url, folder=None, model="neon")
        self.bridge.save_scope_conversation(other_scope, other_url, folder=None, model="neon")

        # 1. refresh() clears stale scope entry when job detaches with session_changed
        with patch.object(self.bridge, "desktop", return_value={"status": "running", "conversation": stale_url}):
            job1 = self.bridge.start("task", "resume 1", scope=stale_scope)
        self.assertEqual(self.bridge.read_job(job1["job_id"]).get("continue_conversation"), stale_url)
        with patch.object(self.bridge, "desktop", return_value={"status": "session_changed"}):
            refreshed = self.bridge.get_job(job1["job_id"])
        self.assertEqual(refreshed["status"], "detached")
        self.assertEqual(self.bridge.load_scope_conversation(stale_scope), "")
        self.assertEqual(self.bridge.load_scope_conversation(other_scope), other_url)

        # 2. detach_job() clears scope entry for that job and keeps unrelated scope intact
        self.bridge.save_scope_conversation(stale_scope, stale_url, folder=None, model="neon")
        with patch.object(self.bridge, "desktop", return_value={"status": "running", "conversation": stale_url}):
            job2 = self.bridge.start("task", "resume 2", scope=stale_scope)
        detached = self.bridge.detach_job(job2["job_id"])
        self.assertEqual(detached["status"], "detached")
        self.assertEqual(self.bridge.load_scope_conversation(stale_scope), "")
        self.assertEqual(self.bridge.load_scope_conversation(other_scope), other_url)

        # 3. advance() clears scope entry on failed resume, and preserves newer URL if stored entry changed
        self.bridge.save_scope_conversation(stale_scope, stale_url, folder=None, model="neon")
        with patch.object(self.bridge, "desktop", return_value={"status": "error", "message": "resume failed"}):
            job3 = self.bridge.start("task", "resume 3", scope=stale_scope)
        self.assertEqual(job3["status"], "failed")
        self.assertEqual(self.bridge.load_scope_conversation(stale_scope), "")

        self.bridge.save_scope_conversation(stale_scope, stale_url, folder=None, model="neon")
        self.bridge.clear_scope_conversation(stale_scope, expected_conversation=newer_url)
        self.assertEqual(self.bridge.load_scope_conversation(stale_scope), stale_url)


class FolderSearchPermissionTests(unittest.TestCase):
    """A folder-search card rendered as the reply body is a pending permission, never an answer."""
    CARD = "### Search Folders\n\nAllow Gemini to search file and folder names on your device to find relevant folders?"
    BODY_ZH = "要允许 Gemini 在你的设备上搜索文件和文件夹名称以查找相关文件夹吗？"
    CARD_ZH = "### 搜索文件夹\n\n" + BODY_ZH
    REASON = "folder_search_permission"
    MESSAGE = ("Gemini is asking to search folders on this device. The harness does not approve this. "
               "Release the job with detach.")
    SCOPE = "agent-a:issue:folder0001"
    NEXT_SCOPE = "agent-b:issue:folder0002"
    URL = "https://gemini.google.com/app/folder00000001"
    NEXT_URL = "https://gemini.google.com/app/folder00000002"

    @staticmethod
    def url(index):
        return f"https://gemini.google.com/app/folder{index:012d}"

    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, str(PLUGIN))
        cls.bridge = importlib.import_module("server")

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state = Path(tmp.name) / "state"
        self.state.mkdir()
        for patcher in (patch.object(self.bridge, "STATE", self.state),
                        patch.object(self.bridge, "desktop", side_effect=AssertionError("worker is not stubbed")),
                        patch.object(self.bridge, "IsolatedDesktop", side_effect=AssertionError("no desktop access"))):
            patcher.start()
            self.addCleanup(patcher.stop)

    def worker(self, script):
        """script maps a worker action to replies consumed in order; tests may append more replies."""
        calls = []

        def desktop(action, **arguments):
            calls.append((action, dict(arguments)))
            if action == "submit":
                # The real worker checkpoints the previous view immediately before it clicks Send.
                self.bridge.checkpoint_file(arguments["job_id"]).write_text(
                    json.dumps({"previous": ""}), encoding="utf-8-sig")
            replies = script.get(action)
            if not replies:
                raise AssertionError(f"unexpected worker action: {action}")
            return dict(replies.pop(0))

        patcher = patch.object(self.bridge, "desktop", desktop)
        patcher.start()
        self.addCleanup(patcher.stop)
        return calls

    @staticmethod
    def actions(calls):
        return [action for action, _ in calls]

    def card_blocker(self, scope=SCOPE):
        """A running task whose next poll answers with the card: the reported path."""
        script = {"submit": [{"status": "running", "conversation": self.URL}],
                  "poll": [{"status": "completed", "answer": self.CARD, "conversation": self.URL}]}
        calls = self.worker(script)
        first = self.bridge.start("task", "locate a folder", scope=scope)
        self.assertEqual(first["status"], "running")
        result = self.bridge.get_job(first["job_id"])
        self.assertEqual((result["status"], result["reason"]), ("needs_confirmation", self.REASON))
        return first["job_id"], calls, script

    def forbid_release_helpers(self):
        """The queue fallback must not reach detach_job or stop_job: both take desktop_lock again."""
        for name in ("detach_job", "stop_job"):
            stub = patch.object(self.bridge, name, side_effect=AssertionError(f"{name} must not be reused"))
            stub.start()
            self.addCleanup(stub.stop)

    def track_lock_depth(self):
        real = self.bridge.desktop_lock
        depth = {"now": 0, "max": 0}

        @contextmanager
        def tracked(timeout=30):
            depth["now"] += 1
            depth["max"] = max(depth["max"], depth["now"])
            try:
                with real(timeout):
                    yield
            finally:
                depth["now"] -= 1

        patcher = patch.object(self.bridge, "desktop_lock", tracked)
        patcher.start()
        self.addCleanup(patcher.stop)
        return depth

    # ---- the card is recognized through each worker action
    def test_card_on_submit_is_a_pending_permission_not_an_answer(self):
        calls = self.worker({"submit": [{"status": "completed", "answer": self.CARD, "conversation": self.URL}]})
        result = self.bridge.start("task", "locate a folder", scope=self.SCOPE)
        self.assertEqual((result["status"], result["reason"], result["message"]),
                         ("needs_confirmation", self.REASON, self.MESSAGE))
        self.assertNotIn("answer", result)
        # The conversation stays on the record and in the job_action result; the public view never has it.
        self.assertEqual(self.bridge.read_job(result["job_id"])["conversation"], self.URL)
        self.assertNotIn("conversation", result)
        self.assertEqual(self.bridge.load_scope_conversation(self.SCOPE), "")
        self.assertEqual(self.actions(calls), ["submit"])

    def test_card_on_poll_keeps_the_running_phase_mapping(self):
        script = {"submit": [{"status": "running", "conversation": self.URL}],
                  "poll": [{"status": "completed", "answer": self.CARD, "conversation": self.URL}]}
        calls = self.worker(script)
        first = self.bridge.start("task", "locate a folder", scope=self.SCOPE)
        written = json.loads(self.bridge.scope_map_file().read_text(encoding="utf-8"))[self.SCOPE]
        result = self.bridge.get_job(first["job_id"])
        self.assertEqual((result["status"], result["reason"]), ("needs_confirmation", self.REASON))
        self.assertNotIn("answer", result)
        self.assertEqual(json.loads(self.bridge.scope_map_file().read_text(encoding="utf-8"))[self.SCOPE], written)
        self.assertEqual(self.actions(calls), ["submit", "poll"])

    def test_card_on_stop_is_a_pending_permission_not_an_answer(self):
        calls = self.worker({"submit": [{"status": "running", "conversation": self.URL}],
                             "stop": [{"status": "completed", "answer": self.CARD, "conversation": self.URL}]})
        first = self.bridge.start("task", "locate a folder", scope=self.SCOPE)
        result = self.bridge.stop_job(first["job_id"])
        self.assertEqual((result["status"], result["reason"]), ("needs_confirmation", self.REASON))
        self.assertNotIn("answer", result)
        self.assertEqual(self.actions(calls), ["submit", "stop"])

    def test_job_action_returns_the_conversation_without_an_answer_on_a_hit(self):
        self.worker({"submit": [{"status": "completed", "answer": self.CARD, "conversation": self.URL}]})
        job = {"job_id": "gd-" + "e" * 32, "mode": "task", "prompt": "x", "status": "submitting"}
        self.bridge.checkpoint_file(job["job_id"]).write_text(json.dumps({"previous": ""}), encoding="utf-8-sig")
        result = self.bridge.job_action(job, "submit", mode="task", prompt="x")
        self.assertEqual(result, {"status": "needs_confirmation", "reason": self.REASON,
                                  "message": self.MESSAGE, "conversation": self.URL})

    # ---- the existing guards win over the classification
    def test_card_without_the_saved_conversation_keeps_tracking(self):
        calls = self.worker({"submit": [{"status": "running", "conversation": self.URL}],
                             "poll": [{"status": "completed", "answer": self.CARD},
                                      {"status": "completed", "answer": "done", "conversation": self.URL}]})
        first = self.bridge.start("task", "locate a folder", scope=self.SCOPE)
        result = self.bridge.get_job(first["job_id"])
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["message"],
                         "The last worker result omitted the saved conversation. Tracking retained.")
        self.assertNotIn("reason", result)
        stored = self.bridge.read_job(first["job_id"])
        self.assertEqual((stored["status"], stored["conversation"]), ("unavailable", self.URL))
        result = self.bridge.get_job(first["job_id"])
        self.assertEqual(result["answer"], "done")

    def test_card_with_an_unverified_conversation_keeps_tracking(self):
        calls = self.worker({"submit": [{"status": "submission_unknown"}],
                             "poll": [{"status": "completed", "answer": self.CARD}]})
        first = self.bridge.start("task", "locate a folder")
        result = self.bridge.get_job(first["job_id"])
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["message"],
                         "Waiting for a distinct Gemini conversation. Poll the same job ID. Do not resend.")
        self.assertNotIn("reason", result)
        job = {"job_id": "gd-" + "d" * 32, "mode": "task", "prompt": "x", "status": "submission_unknown",
               "unconfirmed_send": True}
        with patch.object(self.bridge, "desktop", return_value={"status": "completed", "answer": self.CARD}):
            with self.assertRaises(self.bridge.UnverifiedConversation) as caught:
                self.bridge.job_action(job, "poll", prompt="x", mode="task", conversation="")
        self.assertEqual(str(caught.exception), "The repeated prompt has no verified new address.")

    # ---- everything that is not the card, and chat mode, are unchanged
    def test_other_answers_and_chat_mode_are_unchanged(self):
        answers = [self.CARD,
                   "The Search Folders prompt appeared. I did not search the device.",
                   f"```\n{self.CARD}\n```"]
        # A conversation address may belong to one job only, so each submission gets its own.
        self.worker({"submit": [{"status": "completed", "answer": answer, "conversation": self.url(10 + index)}
                                for index, answer in enumerate(answers)]})
        for answer in answers:
            self.assertEqual(self.bridge.start("chat", "hello")["answer"], answer)
        self.worker({"submit": [{"status": "completed", "answer": answer, "conversation": self.url(20 + index)}
                                for index, answer in enumerate(answers[1:])]})
        for answer in answers[1:]:
            result = self.bridge.start("task", "describe " + answer[:12])
            self.assertEqual((result["status"], result["answer"]), ("completed", answer))

    def test_normalization_vectors_match_the_card_table(self):
        """Same vector ids as the driver-side normalization test; whole-body equality only."""
        body = "Allow Gemini to search file and folder names on your device to find relevant folders?"
        card = "Search Folders\n" + body
        zh_card = "搜索文件夹\n" + self.BODY_ZH
        vectors = [
            # V1–V5 hit.
            ("V1", "### Search Folders\n\n" + body, True),
            ("V2", "#### Search Folders  \r\nAllow Gemini to search file and folder\u00a0names on your device to find relevant folders?\r\n", True),
            ("V3", card, True),
            ("V4", "### Sea\u200brch Folders\n" + body + "\ufeff", True),
            ("V5", "Search\tFolders\n \t\n" + body, True),
            # N1–N9 miss.
            ("N1", "前言\n" + card, False),
            ("N2", card + "\nAllow once", False),
            ("N3", "Search Folders\nAllow Gemini to scan your device for folders?", False),
            ("N4", "I cannot use Search Folders on this device; the attached folder is the only scope.", False),
            ("N5", "```\n" + card + "\n```", False),
            ("N6", "> Search Folders\n> " + body, False),
            ("N7-1", None, False),
            ("N7-2", {"text": card}, False),
            ("N8", "####### Search Folders\n" + body, False),
            ("N9", "   \n\t", False),
            # C1–C4, H1–H2 hit.
            ("C1", self.CARD_ZH, True),
            ("C2", "#### 搜索文件夹  \r\n要允许 Gemini\u00a0在你的设备上搜索文件和文件夹名称以查找相关文件夹吗？\r\n", True),
            ("C3", zh_card, True),
            ("C4", "搜索文件夹\t\n \t\n" + self.BODY_ZH + "\n   ", True),
            ("H1", "###Search Folders\n" + body, True),
            ("H2", "###搜索文件夹\n" + self.BODY_ZH, True),
            # K1–K5 and the Chinese N1/N2/N5/N6 variants miss.
            ("K1", "### 搜索文件夹\n\n要允许 Gemini 在你的设备上搜索文件和文件夹名称以查找相关文件夹？", False),
            ("K2", "搜索文件夹\n是否允许 Gemini 在这台设备上搜索文件和文件夹名称？", False),
            ("K3", "搜索文件夹", False),
            ("K4", self.CARD_ZH + "\n允许", False),
            ("K5", "任务已停止。我没有搜索设备文件夹，也没有批准「" + self.BODY_ZH + "」这个请求。", False),
            ("N1-zh", "前言\n" + self.CARD_ZH, False),
            ("N2-zh", self.CARD_ZH + "\n允许一次", False),
            ("N5-zh", "```\n" + self.CARD_ZH + "\n```", False),
            ("N6-zh", "> 搜索文件夹\n> " + self.BODY_ZH, False),
        ]
        for label, text, expected in vectors:
            with self.subTest(vector=label):
                self.assertEqual(self.bridge.is_folder_search_permission_text(text), expected)

    def test_chinese_card_on_submit_is_a_pending_permission_not_an_answer(self):
        near_miss = "### 搜索文件夹\n\n要允许 Gemini 在你的设备上搜索文件和文件夹名称以查找相关文件夹？"
        self.worker({"submit": [
            {"status": "completed", "answer": self.CARD_ZH, "conversation": self.url(30)},
            {"status": "completed", "answer": near_miss, "conversation": self.url(31)},
        ], "detach_job": [{"status": "detached"}]})
        result = self.bridge.start("task", "locate a folder", scope=self.SCOPE)
        self.assertEqual((result["status"], result["reason"], result["message"]),
                         ("needs_confirmation", self.REASON, self.MESSAGE))
        self.assertNotIn("answer", result)
        self.assertEqual(self.bridge.read_job(result["job_id"])["conversation"], self.url(30))
        self.assertNotIn("conversation", result)
        self.assertEqual(self.bridge.load_scope_conversation(self.SCOPE), "")
        # Release the pending card before the next submission; a near-miss body stays an ordinary answer.
        self.bridge.detach_job(result["job_id"])
        ordinary = self.bridge.start("task", "describe the folder")
        self.assertEqual((ordinary["status"], ordinary["answer"]), ("completed", near_miss))

    def test_onboarding_confirmation_without_a_reason_is_unchanged(self):
        calls = self.worker({"submit": [{"status": "needs_confirmation"}],
                             "confirm_task_onboarding": [{"status": "running"}]})
        submitted = self.bridge.start("task", "sample task")
        self.assertEqual(submitted["status"], "needs_confirmation")
        self.assertNotIn("reason", submitted)
        self.assertEqual(self.bridge.confirm_task_onboarding(submitted["job_id"])["status"], "running")
        self.assertEqual(self.actions(calls), ["submit", "confirm_task_onboarding"])

    def test_onboarding_confirmation_does_not_release_other_pending_jobs(self):
        calls = self.worker({"submit": [{"status": "needs_confirmation"}], "poll": [{"status": "needs_confirmation"}]})
        old = self.bridge.start("task", "old task")
        queued = self.bridge.start("chat", "new question")
        self.assertEqual((queued["status"], queued["waiting_for"]), ("queued", "needs_confirmation"))
        self.assertEqual(self.bridge.read_job(old["job_id"])["status"], "needs_confirmation")
        self.assertEqual(self.actions(calls), ["submit", "poll"])

    # ---- onboarding confirmation never approves the card
    def test_onboarding_confirmation_is_refused_for_the_card(self):
        job_id, calls, _ = self.card_blocker()
        with self.assertRaises(self.bridge.DesktopError) as caught:
            self.bridge.confirm_task_onboarding(job_id)
        self.assertEqual(str(caught.exception),
                         "This job is waiting for a folder-search permission decision, not task onboarding. "
                         "The harness does not approve it. Release the job with detach.")
        self.assertEqual(self.bridge.read_job(job_id)["status"], "needs_confirmation")
        reply = self.bridge.respond({"id": 1, "method": "tools/call", "params": {
            "name": "confirm_task_onboarding", "arguments": {"job_id": job_id}}})
        self.assertTrue(reply["result"]["isError"])
        self.assertEqual(self.actions(calls), ["submit", "poll"])

    # ---- the queue fallback
    def test_queue_fallback_releases_the_card_without_retaking_the_desktop_lock(self):
        job_id, calls, script = self.card_blocker()
        self.forbid_release_helpers()
        depth = self.track_lock_depth()
        script["poll"].append({"status": "completed", "answer": self.CARD, "conversation": self.URL})
        script["submit"].append({"status": "running", "conversation": self.NEXT_URL})
        second = self.bridge.start("task", "next job", scope=self.NEXT_SCOPE)
        self.assertEqual(second["status"], "running")
        self.assertEqual(self.actions(calls), ["submit", "poll", "poll", "submit"])
        self.assertEqual(depth["max"], 1)
        stored = self.bridge.read_job(job_id)
        self.assertEqual((stored["status"], stored["reason"]), ("detached", self.REASON))
        self.assertNotIn("prompt", stored)
        self.assertEqual(self.bridge.get_job(job_id)["status"], "detached")
        self.assertEqual(self.bridge.load_scope_conversation(self.SCOPE), "")
        self.assertEqual(self.bridge.active_job()["job_id"], second["job_id"])

    def test_queue_fallback_also_releases_when_the_next_job_is_already_queued(self):
        script = {"submit": [{"status": "running", "conversation": self.URL},
                             {"status": "running", "conversation": self.NEXT_URL}],
                  "poll": [{"status": "running", "conversation": self.URL},
                           {"status": "completed", "answer": self.CARD, "conversation": self.URL}]}
        calls = self.worker(script)
        old = self.bridge.start("task", "locate a folder")
        queued = self.bridge.start("task", "next job")
        self.assertEqual((queued["status"], queued["waiting_for"]), ("queued", "running"))
        self.assertEqual(self.bridge.get_job(queued["job_id"])["status"], "running")
        self.assertEqual(self.actions(calls), ["submit", "poll", "poll", "submit"])
        self.assertEqual(self.bridge.read_job(old["job_id"])["status"], "detached")

    def test_queue_fallback_releases_a_card_without_a_scope(self):
        script = {"submit": [{"status": "running", "conversation": self.URL},
                             {"status": "running", "conversation": self.NEXT_URL}],
                  "poll": [{"status": "completed", "answer": self.CARD, "conversation": self.URL}] * 2}
        calls = self.worker(script)
        old = self.bridge.start("task", "locate a folder")
        self.assertEqual(self.bridge.get_job(old["job_id"])["status"], "needs_confirmation")
        self.assertEqual(self.bridge.start("task", "next job")["status"], "running")
        self.assertEqual(self.bridge.read_job(old["job_id"])["status"], "detached")
        self.assertEqual(self.actions(calls), ["submit", "poll", "poll", "submit"])

    def test_polling_the_card_itself_never_releases_it(self):
        job_id, calls, script = self.card_blocker()
        script["poll"].extend([{"status": "completed", "answer": self.CARD, "conversation": self.URL}] * 3)
        for _ in range(3):
            result = self.bridge.get_job(job_id)
            self.assertEqual((result["status"], result["reason"]), ("needs_confirmation", self.REASON))
        self.assertEqual(self.bridge.read_job(job_id)["status"], "needs_confirmation")
        self.assertEqual(self.bridge.active_job()["job_id"], job_id)

    # ---- releasing twice is harmless
    def test_releasing_an_already_released_card_is_a_no_op(self):
        job_id, _, _ = self.card_blocker()
        self.bridge.detach_job(job_id)
        self.assertEqual(self.bridge.detach_job(job_id)["status"], "detached")
        self.assertEqual(self.bridge.stop_job(job_id)["status"], "detached")

    # ---- a released card is not resumed in its conversation
    def test_detach_clears_the_mapping_and_the_next_job_opens_a_new_conversation(self):
        job_id, _, _ = self.card_blocker()
        self.assertEqual(self.bridge.detach_job(job_id)["reason"], self.REASON)
        self.assertEqual(self.bridge.load_scope_conversation(self.SCOPE), "")
        calls = self.worker({"submit": [{"status": "running", "conversation": self.NEXT_URL}]})
        following = self.bridge.start("task", "next job", scope=self.SCOPE)
        self.assertEqual(following["status"], "running")
        self.assertNotIn("continue_conversation", calls[0][1])
        self.assertNotIn("continue_conversation", self.bridge.read_job(following["job_id"]))

    def test_detach_keeps_a_mapping_that_points_to_another_conversation(self):
        job_id, _, _ = self.card_blocker()
        elsewhere = "https://gemini.google.com/app/folder00000009"
        self.bridge.save_scope_conversation(self.SCOPE, elsewhere)
        self.bridge.detach_job(job_id)
        self.assertEqual(self.bridge.load_scope_conversation(self.SCOPE), elsewhere)
        calls = self.worker({"submit": [{"status": "running", "conversation": self.NEXT_URL}]})
        self.bridge.start("task", "next job", scope=self.SCOPE)
        self.assertEqual(calls[0][1].get("continue_conversation"), elsewhere)


class ConcurrentTurnTests(unittest.TestCase):
    """Several turns may run at once; the bridge decides which one the worker may touch next."""

    A = "https://gemini.google.com/app/turnaaaaaaaa"
    B = "https://gemini.google.com/app/turnbbbbbbbb"
    C = "https://gemini.google.com/app/turncccccccc"
    D = "https://gemini.google.com/app/turndddddddd"
    E = "https://gemini.google.com/app/turneeeeeeee"
    UNBOUND_MESSAGE = ("Another job is waiting for its conversation address. "
                       "Stop was not clicked; try again.")
    RELEASED_MESSAGE = ("No conversation address appeared for this task. Tracking released. "
                        "Gemini may still process the original request. Do not resend it automatically.")
    SWITCH_FAILED_REASON = "conversation_switch_failed"
    SWITCH_FAILED_MESSAGE = ("The job's conversation could not be opened yet. "
                             "Tracking is retained. Poll the same job ID.")
    CHANGED_MESSAGE = ("The previous Gemini conversation could not be recovered. Local tracking was "
                       "automatically released; the original request may still execute in Gemini.")
    CARD_WAIT_REASON = "confirmation_in_other_conversation"
    CARD_WAIT_MESSAGE = ("Gemini is awaiting confirmation in another conversation. This job is still "
                         "tracked. Handle the confirmation in the Gemini desktop app, then poll the same job ID.")
    CARD_STOP_MESSAGE = ("Stop was not clicked. Another conversation is awaiting confirmation in Gemini. "
                         "Local tracking was released; the original request may still execute in Gemini.")

    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, str(PLUGIN))
        cls.bridge = importlib.import_module("server")

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name) / "state"
        self.state.mkdir()
        patcher = patch.object(self.bridge, "STATE", self.state)
        patcher.start()
        self.addCleanup(patcher.stop)

    def capacity(self, value):
        patcher = patch.dict(os.environ, {"GEMINI_BRIDGE_MAX_RUNNING": value})
        patcher.start()
        self.addCleanup(patcher.stop)

    def record(self, index, **fields):
        job = {"job_id": "gd-" + format(index, "032x"), "mode": "task", "status": "running",
               "prompt": f"prompt {index}", "queued_ns": time.time_ns() + index}
        job.update(fields)
        return job

    def save(self, *jobs):
        for job in jobs:
            self.bridge.save_job(job)

    def worker(self, replies):
        """Answer worker actions from a callable; every call is recorded in order."""
        calls = []

        def desktop(action, **arguments):
            calls.append((action, dict(arguments)))
            reply = replies(action, arguments)
            if not isinstance(reply, dict):
                raise AssertionError(f"unexpected worker action: {action}")
            return dict(reply)

        patcher = patch.object(self.bridge, "desktop", desktop)
        patcher.start()
        self.addCleanup(patcher.stop)
        return calls

    @staticmethod
    def actions(calls):
        return [action for action, _ in calls]

    def folder(self, name):
        path = Path(self.tmp.name) / name
        path.mkdir()
        return str(path)

    def reset_state(self):
        """Drop every record so the next scenario starts from an empty state directory."""
        for path in self.state.iterdir():
            if path.is_file():
                path.unlink()

    def switch_failed(self):
        return {"status": "unavailable", "reason": self.SWITCH_FAILED_REASON,
                "message": self.SWITCH_FAILED_MESSAGE}

    def card_wait(self):
        return {"status": "unavailable", "reason": self.CARD_WAIT_REASON,
                "message": self.CARD_WAIT_MESSAGE}

    # ---- the capacity switch
    def test_capacity_switch_defaults_and_rejects_invalid_values(self):
        self.assertEqual(self.bridge.parse_max_running(None), 1)
        self.assertEqual(self.bridge.parse_max_running(""), 1)
        for value in ("1", "2", "3", "4"):
            self.assertEqual(self.bridge.parse_max_running(value), int(value))
        for value in ("0", "5", "2.5", "abc"):
            with self.subTest(value=value):
                with self.assertRaises(self.bridge.DesktopError) as caught:
                    self.bridge.parse_max_running(value)
                self.assertEqual(str(caught.exception), "Invalid argument: GEMINI_BRIDGE_MAX_RUNNING "
                                 f"must be an integer 1..4, received {value}")
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("GEMINI_BRIDGE_MAX_RUNNING", None)
            self.assertEqual(self.bridge.max_running(), 1)

    def test_invalid_capacity_stops_the_bridge_before_reading_stdin(self):
        script = str(PLUGIN / "server.py")
        for value in ("0", "5", "2.5", "abc"):
            with self.subTest(value=value):
                done = subprocess.run([sys.executable, script], input="", timeout=120,
                                      env={**os.environ, "GEMINI_BRIDGE_MAX_RUNNING": value},
                                      capture_output=True, text=True)
                self.assertEqual(done.returncode, 2)
                self.assertIn("Invalid argument: GEMINI_BRIDGE_MAX_RUNNING must be an integer 1..4, "
                              f"received {value}", done.stderr)
                self.assertEqual(done.stdout, "")

    # ---- one job per conversation scope
    def test_same_scope_turn_waits_and_continues_on_the_first_address(self):
        self.capacity("4")
        polls = {"count": 0}

        def replies(action, arguments):
            if action == "submit":
                return {"status": "running", "conversation": self.A}
            if action == "poll":
                polls["count"] += 1
                if polls["count"] == 1:
                    return {"status": "running", "conversation": arguments["conversation"]}
                return {"status": "completed", "answer": "done", "conversation": arguments["conversation"]}
            raise AssertionError(action)

        calls = self.worker(replies)
        first = self.bridge.start("task", "turn one", scope="scope-a")
        second = self.bridge.start("task", "turn two", scope="scope-a")
        self.assertEqual(first["status"], "running")
        self.assertEqual((second["status"], second["waiting_for"]), ("queued", "running"))
        self.assertTrue(self.bridge.pending_file(second["job_id"]).exists())
        self.assertFalse(self.bridge.job_file(second["job_id"]).exists())
        self.assertEqual(self.actions(calls), ["submit", "poll"])
        self.bridge.get_job(first["job_id"])
        self.assertEqual(self.actions(calls)[-1], "submit")
        self.assertEqual(calls[-1][1]["continue_conversation"], self.A)
        self.assertEqual(self.bridge.read_job(second["job_id"])["continue_conversation"], self.A)

    def test_cancelling_one_turn_leaves_the_other_running(self):
        self.capacity("4")

        def replies(action, arguments):
            if action == "submit":
                return {"status": "running", "conversation": self.A if arguments["prompt"] == "alpha" else self.B}
            if action == "stop":
                return {"status": "cancelled", "conversation": arguments["conversation"]}
            if action == "poll":
                if arguments.get("conversation") == self.B:
                    return {"status": "completed", "answer": "beta answer", "conversation": self.B}
                return {"status": "running", "conversation": arguments["conversation"]}
            raise AssertionError(action)

        self.worker(replies)
        first = self.bridge.start("task", "alpha", scope="scope-a")
        second = self.bridge.start("task", "beta", scope="scope-b")
        self.assertEqual((first["status"], second["status"]), ("running", "running"))
        self.assertEqual(self.bridge.stop_job(first["job_id"])["status"], "cancelled")
        finished = self.bridge.get_job(second["job_id"])
        self.assertEqual((finished["status"], finished["answer"]), ("completed", "beta answer"))

    # ---- pending decisions, changed sessions and refused resumes stay local
    def test_pending_decision_blocks_new_turns(self):
        self.capacity("4")

        def replies(action, arguments):
            if action == "submit":
                return {"status": "needs_confirmation", "conversation": self.A}
            if action == "poll":
                return {"status": "needs_confirmation", "conversation": arguments["conversation"]}
            raise AssertionError(action)

        calls = self.worker(replies)
        first = self.bridge.start("task", "alpha", scope="scope-a")
        second = self.bridge.start("task", "beta", scope="scope-b")
        self.assertEqual(first["status"], "needs_confirmation")
        self.assertEqual((second["status"], second["waiting_for"]), ("queued", "needs_confirmation"))
        self.assertEqual(self.actions(calls).count("submit"), 1)

    def test_a_changed_session_releases_only_its_own_turn(self):
        self.capacity("4")
        polls = {"count": 0}

        def replies(action, arguments):
            if action == "submit":
                return {"status": "running", "conversation": self.A if arguments["prompt"] == "alpha" else self.B}
            if action == "poll":
                polls["count"] += 1
                if polls["count"] == 2:
                    return {"status": "session_changed"}
                return {"status": "running", "conversation": arguments["conversation"]}
            raise AssertionError(action)

        self.worker(replies)
        first = self.bridge.start("task", "alpha", scope="scope-a")
        second = self.bridge.start("task", "beta", scope="scope-b")
        released = self.bridge.get_job(first["job_id"])
        self.assertEqual((released["status"], released["reason"]), ("detached", "session_changed"))
        self.assertEqual(self.bridge.read_job(second["job_id"])["status"], "running")
        self.assertEqual(self.bridge.load_scope_conversation("scope-b"), self.B)

    def test_refused_resume_returns_to_the_queue_and_fails_after_three_attempts(self):
        self.capacity("4")
        submits = {"count": 0}

        def replies(action, arguments):
            if action == "submit":
                submits["count"] += 1
                if submits["count"] == 1:
                    return {"status": "completed", "conversation": self.A, "answer": "first"}
                return {"status": "unavailable", "reason": "conversation_unavailable",
                        "message": "The saved conversation is still generating."}
            raise AssertionError(action)

        self.worker(replies)
        first = self.bridge.start("task", "turn one", scope="resume")
        self.assertEqual(first["status"], "completed")
        second = self.bridge.start("task", "turn two", scope="resume")
        self.assertEqual(second["status"], "queued")
        record = self.bridge.read_job(second["job_id"])
        self.assertEqual(record["prompt"], "turn two")
        self.assertEqual(record["continue_conversation"], self.A)
        self.assertTrue(self.bridge.pending_file(second["job_id"]).exists())
        self.assertFalse(self.bridge.job_file(second["job_id"]).exists())
        self.assertEqual(self.bridge.get_job(second["job_id"])["status"], "queued")
        failed = self.bridge.get_job(second["job_id"])
        self.assertEqual((failed["status"], failed["reason"]), ("failed", "conversation_unavailable"))
        self.assertIn("still generating", failed["message"])
        self.assertEqual(self.bridge.load_scope_conversation("resume"), "")
        self.assertEqual(submits["count"], 4)

    def test_a_refused_resume_count_that_is_not_an_integer_rejects_the_queue_record(self):
        queued = self.record(1, status="queued", continue_conversation=self.A, continue_retries="1")
        self.bridge.save_job(queued)
        with self.assertRaises(self.bridge.InvalidRecord):
            self.bridge.read_job(queued["job_id"])

    # ---- shutting down and repeating a request
    def test_shutdown_refuses_while_any_turn_is_unfinished(self):
        self.capacity("4")
        self.save(self.record(1, conversation=self.A), self.record(2, conversation=self.B))
        calls = self.worker(lambda action, arguments: None)
        for force in (False, True):
            with self.subTest(force=force):
                with self.assertRaises(self.bridge.DesktopError) as caught:
                    self.bridge.shutdown(force)
                self.assertEqual(str(caught.exception),
                                 "Finish or release all outstanding jobs before shutting down Gemini.")
        self.assertEqual(calls, [])
        # Only the pending decision is left here: the two running turns above must not be
        # the reason this refuses.
        self.reset_state()
        self.save(self.record(3, status="needs_confirmation", conversation=self.C))
        with self.assertRaises(self.bridge.DesktopError):
            self.bridge.shutdown()
        self.assertEqual(calls, [])

    def test_a_repeated_request_matches_any_unfinished_turn(self):
        self.capacity("4")

        def replies(action, arguments):
            if action == "submit":
                return {"status": "running", "conversation": self.A if arguments["prompt"] == "alpha" else self.B}
            if action == "poll":
                return {"status": "running", "conversation": arguments["conversation"]}
            raise AssertionError(action)

        self.worker(replies)
        first = self.bridge.start("task", "alpha", scope="scope-a")
        second = self.bridge.start("task", "beta", scope="scope-b")
        again = self.bridge.start("task", "beta", scope="scope-b")
        self.assertEqual(again["job_id"], second["job_id"])
        self.assertNotEqual(again["job_id"], first["job_id"])
        self.assertEqual(len(list(self.state.glob("gd-*.json"))), 2)
        self.assertEqual(len(list(self.state.glob("pending-gd-*.json"))), 0)

    # ---- folders
    def test_turns_in_different_folders_never_interleave(self):
        self.capacity("4")
        first_folder, second_folder = self.folder("one"), self.folder("two")
        polls = {"count": 0}

        def replies(action, arguments):
            if action == "submit":
                return {"status": "running", "conversation": self.A}
            if action == "poll":
                polls["count"] += 1
                if polls["count"] <= 2:
                    return {"status": "running", "conversation": arguments["conversation"]}
                return {"status": "completed", "answer": "done", "conversation": arguments["conversation"]}
            raise AssertionError(action)

        calls = self.worker(replies)
        first = self.bridge.start("task", "alpha", folder=first_folder)
        second = self.bridge.start("task", "beta", folder=second_folder)
        third = self.bridge.start("task", "gamma")
        self.assertEqual(first["status"], "running")
        self.assertEqual((second["status"], second["waiting_for"]), ("queued", "running"))
        self.assertEqual((third["status"], third["waiting_for"]), ("queued", "running"))
        self.assertTrue(self.bridge.pending_file(second["job_id"]).exists())
        self.assertEqual(self.actions(calls).count("submit"), 1)
        self.bridge.get_job(first["job_id"])
        self.assertEqual(self.actions(calls)[-1], "submit")
        self.assertEqual(calls[-1][1]["prompt"], "beta")

    def test_turns_in_the_same_folder_run_together(self):
        self.capacity("4")
        folder = self.folder("shared")

        def replies(action, arguments):
            if action == "submit":
                return {"status": "running", "conversation": self.A if arguments["prompt"] == "alpha" else self.B}
            if action == "poll":
                return {"status": "running", "conversation": arguments["conversation"]}
            raise AssertionError(action)

        self.worker(replies)
        first = self.bridge.start("task", "alpha", folder=folder)
        second = self.bridge.start("task", "beta", folder=folder)
        self.assertEqual((first["status"], second["status"]), ("running", "running"))
        self.assertNotEqual(self.bridge.read_job(first["job_id"])["conversation"],
                            self.bridge.read_job(second["job_id"])["conversation"])

    # ---- how many worker actions one poll may spend
    def test_one_advance_spends_at_most_two_worker_actions(self):
        self.capacity("4")

        def replies(action, arguments):
            if action == "submit":
                return {"status": "running", "conversation": self.C}
            if action == "poll":
                return {"status": "running", "conversation": arguments.get("conversation", "")}
            raise AssertionError(action)

        self.save(self.record(1, conversation=self.A), self.record(2, conversation=self.B),
                  self.record(3, conversation=self.C), self.record(4, status="queued"))
        calls = self.worker(replies)
        self.bridge.get_job(self.record(4)["job_id"])
        self.assertEqual(self.actions(calls).count("poll"), 1)
        self.assertEqual(self.actions(calls).count("submit"), 1)

        self.save(self.record(5, conversation=self.A), self.record(6, conversation=self.B),
                  self.record(7, conversation=self.C))
        calls.clear()
        self.bridge.get_job(self.record(5)["job_id"])
        self.assertEqual(self.actions(calls), ["poll", "poll"])

    # ---- a turn that has not reported its conversation address yet
    def test_an_unbound_turn_is_polled_alone_until_it_reports_an_address(self):
        self.capacity("4")
        bind = {"ready": False}

        def replies(action, arguments):
            if action == "submit":
                return {"status": "running", "conversation": self.C}
            if action == "poll":
                if not arguments.get("conversation"):
                    if bind["ready"]:
                        return {"status": "running", "conversation": self.A}
                    return {"status": "running"}
                return {"status": "running", "conversation": arguments["conversation"]}
            raise AssertionError(action)

        waiting = self.record(1, submitted_ns=time.time_ns(), scope="scope-x")
        bound = self.record(2, conversation=self.B)
        queued = self.record(3, status="queued")
        self.save(waiting, bound, queued)
        calls = self.worker(replies)
        for job in (waiting, bound, queued):
            before = len(calls)
            self.bridge.get_job(job["job_id"])
            self.assertEqual(self.actions(calls[before:]), ["poll"])
            self.assertEqual(calls[-1][1]["conversation"], "")
        self.assertEqual(self.actions(calls).count("submit"), 0)

        bind["ready"] = True
        view = self.bridge.get_job(waiting["job_id"])
        self.assertEqual(view["status"], "running")
        self.assertNotIn("submitted_ns", view)
        self.assertEqual(self.bridge.read_job(waiting["job_id"])["conversation"], self.A)
        self.assertEqual(self.bridge.load_scope_conversation("scope-x"), self.A)
        before = len(calls)
        self.bridge.get_job(queued["job_id"])
        self.assertIn("submit", self.actions(calls[before:]))

    def test_a_submitting_turn_binds_on_its_first_poll(self):
        self.capacity("4")

        def replies(action, arguments):
            if action == "poll":
                return {"status": "running", "conversation": self.A}
            raise AssertionError(action)

        turn = self.record(1, status="submitting")
        self.save(turn)
        self.worker(replies)
        self.assertEqual(self.bridge.get_job(turn["job_id"])["status"], "running")
        record = self.bridge.read_job(turn["job_id"])
        self.assertEqual((record["status"], record["conversation"]), ("running", self.A))

    def test_an_unbound_turn_is_released_after_the_bind_timeout(self):
        self.capacity("4")

        def replies(action, arguments):
            if action == "submit":
                return {"status": "running", "conversation": self.C}
            if action == "poll":
                return {"status": "running"}
            raise AssertionError(action)

        waiting = self.record(1, submitted_ns=time.time_ns())
        queued = self.record(2, status="queued")
        self.save(waiting, queued)
        calls = self.worker(replies)
        self.assertEqual(self.bridge.get_job(waiting["job_id"])["status"], "running")
        later = time.time_ns() + (self.bridge.BIND_TIMEOUT + 1) * 10**9
        before = len(calls)
        with patch.object(self.bridge.time, "time_ns", return_value=later):
            released = self.bridge.get_job(waiting["job_id"])
        self.assertEqual((released["status"], released["reason"]), ("detached", "no_conversation"))
        self.assertEqual(released["message"], self.RELEASED_MESSAGE)
        self.assertEqual(calls[before:], [])
        before = len(calls)
        self.bridge.get_job(queued["job_id"])
        self.assertIn("submit", self.actions(calls[before:]))

    def test_capacity_one_and_a_pending_decision_never_release_an_unbound_turn(self):
        def replies(action, arguments):
            if action == "poll":
                if arguments["prompt"] == "prompt 2":
                    return {"status": "needs_confirmation"}
                return {"status": "running"}
            raise AssertionError(action)

        self.capacity("1")
        turn = self.record(1, submitted_ns=time.time_ns())
        self.save(turn)
        calls = self.worker(replies)
        later = time.time_ns() + (self.bridge.BIND_TIMEOUT + 1) * 10**9
        with patch.object(self.bridge.time, "time_ns", return_value=later):
            self.assertEqual(self.bridge.get_job(turn["job_id"])["status"], "running")

        # The expired unbound turn above must not be the reason the pending decision survives.
        self.reset_state()
        self.capacity("4")
        pending = self.record(2, status="needs_confirmation", submitted_ns=time.time_ns())
        self.save(pending)
        before = len(calls)
        with patch.object(self.bridge.time, "time_ns", return_value=later):
            self.assertEqual(self.bridge.get_job(pending["job_id"])["status"], "needs_confirmation")
        self.assertEqual(self.actions(calls[before:]), ["poll"])
        self.assertEqual(calls[-1][1]["prompt"], "prompt 2")

    def test_stop_and_quota_wait_for_an_unbound_turn(self):
        self.capacity("4")
        bind = {"ready": False}

        def replies(action, arguments):
            if action == "stop":
                return {"status": "cancelled", "conversation": arguments["conversation"]}
            if action == "quota":
                return {"status": "ready"}
            if action == "poll":
                if not arguments.get("conversation"):
                    if bind["ready"]:
                        return {"status": "running", "conversation": self.A}
                    return {"status": "running"}
                return {"status": "running", "conversation": arguments["conversation"]}
            raise AssertionError(action)

        waiting = self.record(1, submitted_ns=time.time_ns())
        bound = self.record(2, conversation=self.B)
        self.save(waiting, bound)
        calls = self.worker(replies)
        self.assertEqual(self.bridge.get_quota()["status"], "busy")
        self.assertNotIn("quota", self.actions(calls))
        refused = self.bridge.stop_job(bound["job_id"])
        self.assertEqual(refused["status"], "unavailable")
        self.assertEqual(refused["message"], self.UNBOUND_MESSAGE)
        self.assertEqual(self.actions(calls), ["poll"])
        self.assertEqual(calls[0][1]["conversation"], "")
        bind["ready"] = True
        stopped = self.bridge.stop_job(bound["job_id"])
        self.assertEqual(self.actions(calls)[-1], "stop")
        self.assertEqual(calls[-1][1]["conversation"], self.B)
        self.assertEqual(stopped["status"], "cancelled")

    def test_status_reports_running_turns_and_the_capacity(self):
        self.capacity("4")

        def replies(action, arguments):
            if action == "status":
                return {"status": "ready"}
            raise AssertionError(action)

        self.save(self.record(1, conversation=self.A), self.record(2, status="queued"),
                  self.record(3, status="completed", answer="done"))
        self.worker(replies)
        result = self.bridge.status()
        self.assertEqual(result["running_jobs"], [self.record(1)["job_id"]])
        self.assertEqual(result["max_running"], 4)
        self.assertEqual(result["active_job"]["job_id"], self.record(1)["job_id"])
        self.assertEqual(result["queue_length"], 1)

    # ---- a poll that cannot switch back to this job's own conversation
    def switch_failure_worker(self, hits):
        """Polls answer from `hits`, keyed by the polled prompt; everything else keeps running."""
        def replies(action, arguments):
            if action != "poll":
                raise AssertionError(action)
            if arguments["prompt"] in hits:
                return dict(hits[arguments["prompt"]]())
            return {"status": "running", "conversation": arguments["conversation"]}
        return self.worker(replies)

    def test_a_poll_that_cannot_switch_back_keeps_the_turn_tracked(self):
        self.capacity("4")
        first = self.record(1, conversation=self.A, scope="scope-x")
        second = self.record(2, conversation=self.B)
        self.save(first, second)
        self.bridge.save_scope_conversation("scope-x", self.A)
        calls = self.switch_failure_worker({"prompt 1": self.switch_failed})
        view = self.bridge.get_job(first["job_id"])
        self.assertEqual((view["status"], view["reason"]), ("unavailable", self.SWITCH_FAILED_REASON))
        self.assertEqual(view["message"], self.SWITCH_FAILED_MESSAGE)
        self.assertNotIn("switch_fail_checks", view)
        self.assertNotIn("switch_fail_since_ns", view)
        self.assertEqual(self.actions(calls), ["poll", "poll"])
        record = self.bridge.read_job(first["job_id"])
        self.assertEqual((record["status"], record["conversation"]), ("unavailable", self.A))
        self.assertEqual(record["switch_fail_checks"], 1)
        self.assertEqual(self.bridge.load_scope_conversation("scope-x"), self.A)
        self.assertEqual(self.bridge.read_job(second["job_id"])["status"], "running")

    def test_three_hits_inside_the_grace_period_do_not_release_the_turn(self):
        self.capacity("4")
        first = self.record(1, conversation=self.A, scope="scope-x")
        second = self.record(2, conversation=self.B)
        self.save(first, second)
        self.bridge.save_scope_conversation("scope-x", self.A)
        self.switch_failure_worker({"prompt 1": self.switch_failed})
        now = time.time_ns()
        with patch.object(self.bridge.time, "time_ns", return_value=now):
            for _ in range(3):
                view = self.bridge.get_job(first["job_id"])
        self.assertEqual((view["status"], view["reason"]), ("unavailable", self.SWITCH_FAILED_REASON))
        self.assertEqual(self.bridge.read_job(first["job_id"])["switch_fail_checks"], 3)
        self.assertEqual(self.bridge.load_scope_conversation("scope-x"), self.A)
        self.assertEqual(self.bridge.read_job(second["job_id"])["status"], "running")

    def test_three_hits_past_the_grace_period_release_the_turn(self):
        self.capacity("4")
        first = self.record(1, conversation=self.A, scope="scope-x")
        second = self.record(2, conversation=self.B)
        self.save(first, second)
        self.bridge.save_scope_conversation("scope-x", self.A)
        self.switch_failure_worker({"prompt 1": self.switch_failed})
        now = time.time_ns()
        with patch.object(self.bridge.time, "time_ns", return_value=now):
            self.bridge.get_job(first["job_id"])
            self.bridge.get_job(first["job_id"])
        with patch.object(self.bridge.time, "time_ns", return_value=now + 31 * 10**9):
            view = self.bridge.get_job(first["job_id"])
        self.assertEqual((view["status"], view["reason"]), ("detached", "session_changed"))
        self.assertEqual(view["message"], self.CHANGED_MESSAGE)
        record = self.bridge.read_job(first["job_id"])
        self.assertNotIn("switch_fail_checks", record)
        self.assertNotIn("switch_fail_since_ns", record)
        self.assertNotIn("prompt", record)
        self.assertEqual(self.bridge.load_scope_conversation("scope-x"), "")
        self.assertEqual(self.bridge.read_job(second["job_id"])["status"], "running")

    def test_a_running_poll_restarts_the_switch_failure_count(self):
        self.capacity("4")
        first = self.record(1, conversation=self.A)
        second = self.record(2, conversation=self.B)
        self.save(first, second)
        mode = {"hit": True}

        def replies(action, arguments):
            if action != "poll":
                raise AssertionError(action)
            if arguments["prompt"] == "prompt 1" and mode["hit"]:
                return self.switch_failed()
            return {"status": "running", "conversation": arguments["conversation"]}

        self.worker(replies)
        now = time.time_ns()
        with patch.object(self.bridge.time, "time_ns", return_value=now):
            self.bridge.get_job(first["job_id"])
            self.bridge.get_job(first["job_id"])
            mode["hit"] = False
            self.assertEqual(self.bridge.get_job(first["job_id"])["status"], "running")
        record = self.bridge.read_job(first["job_id"])
        self.assertNotIn("switch_fail_checks", record)
        self.assertNotIn("switch_fail_since_ns", record)
        mode["hit"] = True
        with patch.object(self.bridge.time, "time_ns", return_value=now + 31 * 10**9):
            view = self.bridge.get_job(first["job_id"])
            self.assertEqual((view["status"], view["reason"]), ("unavailable", self.SWITCH_FAILED_REASON))
            self.bridge.get_job(first["job_id"])
            self.assertEqual(self.bridge.read_job(first["job_id"])["switch_fail_checks"], 2)
        with patch.object(self.bridge.time, "time_ns", return_value=now + 61 * 10**9):
            view = self.bridge.get_job(first["job_id"])
        self.assertEqual((view["status"], view["reason"]), ("detached", "session_changed"))
        self.assertEqual(view["message"], self.CHANGED_MESSAGE)

    def test_a_plain_unavailable_poll_restarts_the_switch_failure_count(self):
        self.capacity("4")
        first = self.record(1, conversation=self.A)
        second = self.record(2, conversation=self.B)
        self.save(first, second)
        mode = {"hit": True}

        def replies(action, arguments):
            if action != "poll":
                raise AssertionError(action)
            if arguments["prompt"] == "prompt 1":
                if mode["hit"]:
                    return self.switch_failed()
                return {"status": "unavailable", "message": "Gemini is not signed in."}
            return {"status": "running", "conversation": arguments["conversation"]}

        self.worker(replies)
        now = time.time_ns()
        with patch.object(self.bridge.time, "time_ns", return_value=now):
            self.bridge.get_job(first["job_id"])
            self.bridge.get_job(first["job_id"])
            mode["hit"] = False
            self.bridge.get_job(first["job_id"])
        record = self.bridge.read_job(first["job_id"])
        self.assertNotIn("switch_fail_checks", record)
        self.assertNotIn("switch_fail_since_ns", record)
        mode["hit"] = True
        with patch.object(self.bridge.time, "time_ns", return_value=now + 31 * 10**9):
            view = self.bridge.get_job(first["job_id"])
            self.assertEqual(view["status"], "unavailable")
            record = self.bridge.read_job(first["job_id"])
            self.assertEqual(record["switch_fail_checks"], 1)
            self.assertEqual(record["switch_fail_since_ns"], now + 31 * 10**9)
            self.bridge.get_job(first["job_id"])
        with patch.object(self.bridge.time, "time_ns", return_value=now + 61 * 10**9):
            view = self.bridge.get_job(first["job_id"])
        self.assertEqual((view["status"], view["reason"]), ("detached", "session_changed"))

    def test_plain_unavailable_polls_never_release_the_turn(self):
        self.capacity("4")
        first = self.record(1, conversation=self.A, scope="scope-x")
        second = self.record(2, conversation=self.B)
        self.save(first, second)
        self.bridge.save_scope_conversation("scope-x", self.A)
        self.switch_failure_worker({"prompt 1": lambda: {"status": "unavailable",
                                                         "message": "Gemini is not signed in."}})
        now = time.time_ns()
        for extra in (0, 0, 0, 31):
            with patch.object(self.bridge.time, "time_ns", return_value=now + extra * 10**9):
                view = self.bridge.get_job(first["job_id"])
        self.assertEqual(view["status"], "unavailable")
        self.assertNotIn("reason", view)
        self.assertEqual(view["message"], "Gemini is not signed in.")
        self.assertNotIn("switch_fail_checks", self.bridge.read_job(first["job_id"]))
        self.assertEqual(self.bridge.load_scope_conversation("scope-x"), self.A)
        self.assertEqual(self.bridge.read_job(second["job_id"])["status"], "running")

    def test_capacity_one_releases_a_turn_after_the_switch_failure_run(self):
        self.capacity("1")
        first = self.record(1, conversation=self.A, scope="scope-x")
        self.save(first)
        self.bridge.save_scope_conversation("scope-x", self.A)
        calls = self.switch_failure_worker({"prompt 1": self.switch_failed})
        now = time.time_ns()
        with patch.object(self.bridge.time, "time_ns", return_value=now):
            self.bridge.get_job(first["job_id"])
            self.bridge.get_job(first["job_id"])
        with patch.object(self.bridge.time, "time_ns", return_value=now + 31 * 10**9):
            view = self.bridge.get_job(first["job_id"])
        self.assertEqual((view["status"], view["reason"]), ("detached", "session_changed"))
        self.assertEqual(view["message"], self.CHANGED_MESSAGE)
        self.assertEqual(self.actions(calls), ["poll", "poll", "poll"])
        self.assertEqual(self.bridge.load_scope_conversation("scope-x"), "")

    # ---- a confirmation card that belongs to another conversation
    def test_a_card_wait_poll_keeps_the_turn_tracked_and_the_others_refreshed(self):
        self.capacity("4")
        first = self.record(1, conversation=self.A, scope="scope-x")
        second = self.record(2, conversation=self.B)
        self.save(first, second)
        self.bridge.save_scope_conversation("scope-x", self.A)
        calls = self.switch_failure_worker({"prompt 1": self.card_wait})
        view = self.bridge.get_job(first["job_id"])
        self.assertEqual((view["status"], view["reason"]), ("unavailable", self.CARD_WAIT_REASON))
        self.assertEqual(view["message"], self.CARD_WAIT_MESSAGE)
        record = self.bridge.read_job(first["job_id"])
        self.assertEqual((record["status"], record["conversation"]), ("unavailable", self.A))
        self.assertNotIn(record["status"], self.bridge.TERMINAL)
        self.assertNotIn("switch_fail_checks", record)
        self.assertNotIn("switch_fail_since_ns", record)
        self.assertEqual(self.bridge.load_scope_conversation("scope-x"), self.A)
        # The card waits elsewhere: the other turn is still polled, with its own address.
        self.assertEqual(self.actions(calls), ["poll", "poll"])
        self.assertEqual([arguments["conversation"] for action, arguments in calls], [self.A, self.B])
        other = self.bridge.get_job(second["job_id"])
        self.assertEqual(other["status"], "running")
        self.assertEqual(self.bridge.read_job(second["job_id"])["conversation"], self.B)

    def test_card_wait_polls_never_release_the_turn(self):
        self.capacity("4")
        first = self.record(1, conversation=self.A, scope="scope-x")
        second = self.record(2, conversation=self.B)
        self.save(first, second)
        self.bridge.save_scope_conversation("scope-x", self.A)
        calls = self.switch_failure_worker({"prompt 1": self.card_wait})
        now = time.time_ns()
        for extra in (0, 0, 0, 31):
            with patch.object(self.bridge.time, "time_ns", return_value=now + extra * 10**9):
                view = self.bridge.get_job(first["job_id"])
        self.assertEqual((view["status"], view["reason"]), ("unavailable", self.CARD_WAIT_REASON))
        self.assertEqual(view["message"], self.CARD_WAIT_MESSAGE)
        record = self.bridge.read_job(first["job_id"])
        self.assertEqual((record["status"], record["conversation"]), ("unavailable", self.A))
        self.assertNotIn("switch_fail_checks", record)
        self.assertNotIn("switch_fail_since_ns", record)
        self.assertEqual(self.bridge.load_scope_conversation("scope-x"), self.A)
        self.assertEqual(self.bridge.read_job(second["job_id"])["status"], "running")
        self.assertEqual(self.actions(calls), ["poll"] * 8)

    def test_a_card_wait_poll_restarts_the_switch_failure_count(self):
        self.capacity("4")
        first = self.record(1, conversation=self.A)
        second = self.record(2, conversation=self.B)
        self.save(first, second)
        results = [self.switch_failed, self.switch_failed, self.card_wait,
                   self.switch_failed, self.switch_failed]

        def replies(action, arguments):
            if action != "poll":
                raise AssertionError(action)
            if arguments["prompt"] == "prompt 1":
                return results.pop(0)()
            return {"status": "running", "conversation": arguments["conversation"]}

        self.worker(replies)
        now = time.time_ns()
        with patch.object(self.bridge.time, "time_ns", return_value=now):
            self.bridge.get_job(first["job_id"])
            self.bridge.get_job(first["job_id"])
        self.assertEqual(self.bridge.read_job(first["job_id"])["switch_fail_checks"], 2)
        with patch.object(self.bridge.time, "time_ns", return_value=now + 20 * 10**9):
            view = self.bridge.get_job(first["job_id"])
        self.assertEqual((view["status"], view["reason"]), ("unavailable", self.CARD_WAIT_REASON))
        record = self.bridge.read_job(first["job_id"])
        self.assertNotIn("switch_fail_checks", record)
        self.assertNotIn("switch_fail_since_ns", record)
        # Without the restart the next hit would be the third one, past the grace period.
        with patch.object(self.bridge.time, "time_ns", return_value=now + 31 * 10**9):
            view = self.bridge.get_job(first["job_id"])
            self.assertEqual((view["status"], view["reason"]), ("unavailable", self.SWITCH_FAILED_REASON))
            record = self.bridge.read_job(first["job_id"])
            self.assertEqual(record["switch_fail_checks"], 1)
            self.assertEqual(record["switch_fail_since_ns"], now + 31 * 10**9)
            view = self.bridge.get_job(first["job_id"])
        self.assertEqual((view["status"], view["reason"]), ("unavailable", self.SWITCH_FAILED_REASON))
        record = self.bridge.read_job(first["job_id"])
        self.assertEqual((record["status"], record["switch_fail_checks"], record["conversation"]),
                         ("unavailable", 2, self.A))
        self.assertEqual(results, [])

    def test_a_card_wait_turn_holds_new_turns_back_until_the_card_is_handled(self):
        self.capacity("4")
        first = self.record(1, conversation=self.A)
        second = self.record(2, conversation=self.B)
        queued = self.record(3, status="queued")
        self.save(first, second, queued)
        card = {"waiting": True}

        def replies(action, arguments):
            if action == "submit":
                return {"status": "running", "conversation": self.C}
            if action == "poll":
                if arguments["prompt"] == "prompt 1" and card["waiting"]:
                    return self.card_wait()
                return {"status": "running", "conversation": arguments["conversation"]}
            raise AssertionError(action)

        calls = self.worker(replies)
        self.assertEqual(self.bridge.get_job(first["job_id"])["status"], "unavailable")
        before = len(calls)
        view = self.bridge.get_job(queued["job_id"])
        self.assertEqual((view["status"], view["waiting_for"]), ("queued", "unavailable"))
        self.assertNotIn("submit", self.actions(calls))
        # Nothing is sent while the card waits, and the other turn is still refreshed.
        self.assertEqual(self.actions(calls[before:]), ["poll", "poll"])
        self.assertIn("prompt 2", [arguments["prompt"] for action, arguments in calls[before:]])
        card["waiting"] = False
        for _ in range(2):
            view = self.bridge.get_job(queued["job_id"])
            if view["status"] != "queued":
                break
        self.assertEqual(self.actions(calls).count("submit"), 1)
        self.assertNotEqual(view["status"], "queued")
        self.assertEqual(self.bridge.read_job(queued["job_id"])["conversation"], self.C)

    def test_a_card_wait_ends_when_a_later_poll_no_longer_sees_the_card(self):
        self.capacity("4")
        first = self.record(1, conversation=self.A)
        second = self.record(2, conversation=self.B)
        queued = self.record(3, status="queued")
        self.save(first, second, queued)
        card = {"waiting": True}

        def replies(action, arguments):
            if action == "submit":
                return {"status": "running", "conversation": self.C}
            if action == "poll":
                if arguments["prompt"] == "prompt 1":
                    if card["waiting"]:
                        return self.card_wait()
                    return {"status": "unavailable", "message": "Gemini is not signed in."}
                return {"status": "running", "conversation": arguments["conversation"]}
            raise AssertionError(action)

        calls = self.worker(replies)
        view = self.bridge.get_job(first["job_id"])
        self.assertEqual((view["status"], view["reason"]), ("unavailable", self.CARD_WAIT_REASON))
        self.assertEqual((self.bridge.get_job(queued["job_id"])["status"],), ("queued",))
        self.assertNotIn("submit", self.actions(calls))
        card["waiting"] = False
        view = self.bridge.get_job(first["job_id"])
        self.assertEqual(view["status"], "unavailable")
        # The reason belongs to the poll that saw the card; a plain result drops it.
        self.assertNotIn("reason", view)
        self.assertNotIn("reason", self.bridge.read_job(first["job_id"]))
        # The card no longer blocks: only the refresh budget keeps one call from submitting.
        for _ in range(2):
            before = len(calls)
            view = self.bridge.get_job(queued["job_id"])
            if view["status"] != "queued":
                break
            self.assertEqual(self.actions(calls[before:]), ["poll", "poll"])
        self.assertEqual(self.actions(calls).count("submit"), 1)
        self.assertNotEqual(view["status"], "queued")
        self.assertEqual(self.bridge.read_job(queued["job_id"])["conversation"], self.C)

    def test_stopping_a_card_wait_turn_releases_it_with_the_card_reason(self):
        self.capacity("4")
        first = self.record(1, conversation=self.A, scope="scope-x")
        second = self.record(2, conversation=self.B)
        self.save(first, second)
        self.bridge.save_scope_conversation("scope-x", self.A)

        def replies(action, arguments):
            if action == "poll":
                if arguments["prompt"] == "prompt 1":
                    return self.card_wait()
                return {"status": "running", "conversation": arguments["conversation"]}
            if action == "stop":
                return {"status": "detached", "reason": self.CARD_WAIT_REASON,
                        "message": self.CARD_STOP_MESSAGE}
            raise AssertionError(action)

        calls = self.worker(replies)
        self.assertEqual(self.bridge.get_job(first["job_id"])["status"], "unavailable")
        stopped = self.bridge.stop_job(first["job_id"])
        self.assertEqual((stopped["status"], stopped["reason"]), ("detached", self.CARD_WAIT_REASON))
        self.assertEqual(stopped["message"], self.CARD_STOP_MESSAGE)
        self.assertEqual(self.actions(calls)[-1], "stop")
        self.assertEqual(calls[-1][1]["conversation"], self.A)
        record = self.bridge.read_job(first["job_id"])
        self.assertNotIn("prompt", record)
        self.assertEqual(self.bridge.load_scope_conversation("scope-x"), "")
        self.assertEqual(self.bridge.read_job(second["job_id"])["status"], "running")

    # ---- how many worker actions one poll may spend when a refresh frees a slot
    def full_queue(self):
        self.capacity("4")
        jobs = [self.record(index, conversation=address, last_refresh_ns=index * 100)
                for index, address in ((1, self.A), (2, self.B), (3, self.C), (4, self.D))]
        queued = self.record(5, status="queued")
        self.save(*jobs, queued)
        return jobs, queued

    def test_a_slot_freed_by_the_first_refresh_is_filled_in_the_same_call(self):
        jobs, queued = self.full_queue()

        def replies(action, arguments):
            if action == "submit":
                return {"status": "running", "conversation": self.E}
            if action == "poll":
                if arguments["prompt"] == "prompt 1":
                    return {"status": "completed", "answer": "done",
                            "conversation": arguments["conversation"]}
                return {"status": "running", "conversation": arguments["conversation"]}
            raise AssertionError(action)

        calls = self.worker(replies)
        view = self.bridge.get_job(queued["job_id"])
        self.assertEqual(self.actions(calls), ["poll", "submit"])
        self.assertEqual(view["status"], "running")
        self.assertEqual(self.bridge.read_job(jobs[0]["job_id"])["status"], "completed")
        self.assertEqual(self.bridge.read_job(jobs[1]["job_id"])["status"], "running")

    def test_a_slot_freed_by_the_second_refresh_waits_for_the_next_call(self):
        jobs, queued = self.full_queue()

        def replies(action, arguments):
            if action == "submit":
                return {"status": "running", "conversation": self.E}
            if action == "poll":
                if arguments["prompt"] == "prompt 2":
                    return {"status": "completed", "answer": "done",
                            "conversation": arguments["conversation"]}
                return {"status": "running", "conversation": arguments["conversation"]}
            raise AssertionError(action)

        calls = self.worker(replies)
        view = self.bridge.get_job(queued["job_id"])
        self.assertEqual(self.actions(calls), ["poll", "poll"])
        self.assertEqual(view["status"], "queued")
        self.assertEqual(self.bridge.read_job(jobs[1]["job_id"])["status"], "completed")
        calls.clear()
        view = self.bridge.get_job(queued["job_id"])
        self.assertEqual(self.actions(calls), ["poll", "submit"])
        self.assertEqual(view["status"], "running")

    def test_refreshes_start_with_the_polled_turn_then_the_least_recently_refreshed(self):
        self.capacity("4")
        stale = self.record(1, conversation=self.A, last_refresh_ns=100)
        middle = self.record(2, conversation=self.B, last_refresh_ns=200)
        fresh = self.record(3, conversation=self.C, last_refresh_ns=300)
        self.save(stale, middle, fresh)
        calls = self.worker(lambda action, arguments: {"status": "running",
                                                       "conversation": arguments["conversation"]})
        self.bridge.get_job(fresh["job_id"])
        self.assertEqual([arguments["prompt"] for action, arguments in calls if action == "poll"],
                         ["prompt 3", "prompt 1"])

    def test_a_turn_that_only_waits_for_capacity_reports_no_blocker(self):
        self.capacity("2")
        self.save(self.record(1, conversation=self.A), self.record(2, conversation=self.B))
        calls = self.worker(lambda action, arguments: {"status": "running",
                                                       "conversation": arguments["conversation"]})
        view = self.bridge.start("task", "beta")
        self.assertEqual(view["status"], "queued")
        self.assertNotIn("waiting_for", view)
        self.assertEqual(view["message"], "Waiting for a free turn. Poll this job ID with get_job in "
                                          "a few seconds. Do not resubmit.")
        self.assertEqual(self.actions(calls), ["poll", "poll"])

    def test_get_quota_releases_expired_unbound_job_and_reads_quota(self):
        self.capacity("4")
        stale = self.record(1, submitted_ns=time.time_ns() - (self.bridge.BIND_TIMEOUT + 5) * 10**9)
        self.save(stale)
        calls = self.worker(lambda action, arguments: {"status": "ready"} if action == "quota" else {"status": "running"})
        res = self.bridge.get_quota()
        self.assertEqual(res["status"], "ready")
        self.assertEqual(self.actions(calls), ["quota"])
        self.assertEqual(self.bridge.read_job(stale["job_id"])["status"], "detached")
        self.assertEqual(self.bridge.read_job(stale["job_id"])["reason"], "no_conversation")

    def test_queued_same_scope_turn_inherits_conversation_url_at_submit_time(self):
        self.capacity("4")
        first = self.record(1, conversation=self.A, scope="shared-scope")
        self.save(first)
        queued = self.bridge.start("task", "second turn", scope="shared-scope")
        self.assertEqual(queued["status"], "queued")
        # Turn 1 completes and saves its scope conversation URL.
        self.bridge.save_scope_conversation("shared-scope", self.A, None, "neon")
        def replies(action, arguments):
            if action == "poll":
                return {"status": "completed", "answer": "first done", "conversation": self.A}
            if action == "submit":
                return {"status": "running", "conversation": self.A}
            raise AssertionError(action)
        calls = self.worker(replies)
        res = self.bridge.get_job(queued["job_id"])
        self.assertEqual(res["status"], "running")
        submit_args = [args for action, args in calls if action == "submit"][0]
        self.assertEqual(submit_args.get("continue_conversation"), self.A)


if __name__ == "__main__":
    unittest.main()
