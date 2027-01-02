"""CLI and MCP tools for the signed-in Windows Gemini desktop application."""

import argparse
import atexit
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hashlib
import json
import msvcrt
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid

from isolation import DESKTOP_NAME, IsolatedDesktop, gemini_windows, input_desktop_name, terminate_isolated_gemini


PLUGIN = Path(__file__).resolve().parent
STATE = Path(os.environ.get("GEMINI_DESKTOP_BRIDGE_STATE_DIR",
                            str(Path(os.environ["LOCALAPPDATA"]) / "GeminiDesktopBridge" / "state")))
VERSION = "1.4.4"
MODEL_PRESETS = {"auto": "auto", "helium": "everyday", "neon": "deep", "carbon": "complex"}
MODEL_ALIASES = {"自动": "auto", "氦": "helium", "氖": "neon", "碳": "carbon"}
EFFORT_PRESETS = {"auto": "auto", "everyday": "helium", "deep": "neon", "complex": "carbon",
                  "low": "helium", "high": "neon", "max": "carbon"}
TERMINAL = {"completed", "failed", "cancelled", "detached"}
JOB_STATES = TERMINAL | {"queued", "submitting", "running", "submission_unknown", "needs_confirmation",
                         "unavailable", "session_changed", "cancellation_pending", "needs_start"}
CHAT_WAITER = threading.Lock()
_PERSISTENT_WORKER_ENABLED = False
_PERSISTENT_WORKER = None
_PERSISTENT_WORKER_LOCK = threading.Lock()
QUEUE_TTL = 600
EMPTY_CHAT_TIMEOUT = 120
IDENTITY_GRACE = 15
MAX_RUNNING_DEFAULT = 1
MAX_RUNNING_LIMIT = 4
# A new turn can stay without a conversation address while Gemini opens it. Polling
# another job in that window would switch the visible conversation away from it.
BIND_TIMEOUT = 60
CONTINUE_RETRIES = 3
# A poll that could not switch the visible conversation back to this job's own one keeps
# the job tracked. Only a run of hits that also spans the grace period releases it.
SWITCH_FAILED_REASON = "conversation_switch_failed"
SWITCH_FAILED_CHECKS = 3
SWITCH_FAILED_GRACE = 30
# A confirmation card that belongs to another conversation is not this job's decision. The
# result is kept like any other, never counted and never released by time; it only holds
# new turns back, because sending would be refused while the card is visible.
CARD_WAIT_REASON = "confirmation_in_other_conversation"


class DesktopError(RuntimeError):
    pass


class DesktopBusy(DesktopError):
    pass


class InvalidRecord(DesktopError):
    pass


class StateWriteError(DesktopError):
    pass


def parse_max_running(raw):
    """The capacity switch: how many jobs may run at once, an integer 1..4."""
    if raw is None or raw == "":
        return MAX_RUNNING_DEFAULT
    if not re.fullmatch(r"[0-9]+", raw) or not 1 <= int(raw) <= MAX_RUNNING_LIMIT:
        raise DesktopError("Invalid argument: GEMINI_BRIDGE_MAX_RUNNING must be an integer 1..4, "
                           f"received {raw}")
    return int(raw)


def max_running():
    return parse_max_running(os.environ.get("GEMINI_BRIDGE_MAX_RUNNING"))


def gemini_executable():
    root = Path(os.environ["LOCALAPPDATA"]) / "Google" / "Gemini"
    installations = []
    for folder in root.glob("app-*"):
        if re.fullmatch(r"app-\d+(?:\.\d+)+", folder.name) and (folder / "Gemini.exe").is_file():
            version = tuple(int(part) for part in folder.name[4:].split("."))
            installations.append((version, folder / "Gemini.exe"))
    if not installations:
        raise DesktopError("The installed Gemini desktop executable was not found.")
    return max(installations)[1]


def _write_json_atomic(path, payload, *, ensure_ascii=True, indent=None, separators=None):
    temp = path.with_name(f"{path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    text = json.dumps(payload, ensure_ascii=ensure_ascii, indent=indent, separators=separators)
    try:
        temp.write_text(text, encoding="utf-8")
        for attempt in range(6):
            try:
                os.replace(temp, path)
                return
            except OSError as error:
                winerror = getattr(error, "winerror", None)
                retryable = isinstance(error, PermissionError) or winerror in (5, 32)
                if not retryable or attempt >= 5:
                    raise
                time.sleep(min(0.3, 0.02 * (2 ** attempt)))
    except OSError:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


class _PersistentWorker:
    def __init__(self, worker_id, state_dir, process):
        self.worker_id = worker_id
        self.state_dir = state_dir
        self.process = process
        self.ready_file = state_dir / f"worker-{worker_id}.ready"
        self.req_file = state_dir / f"worker-{worker_id}.req.json"
        self.res_file = state_dir / f"worker-{worker_id}.res.json"

    def is_alive(self):
        return bool(self.process and self.process.is_alive())

    def call(self, action, arguments, wait_seconds):
        if not self.is_alive():
            self.close(terminate=False)
            raise DesktopError("The isolated Gemini worker exited before handling the request.")
        self.res_file.unlink(missing_ok=True)
        _write_json_atomic(self.req_file, {"action": action, **arguments})
        deadline = time.monotonic() + wait_seconds
        while True:
            if self.res_file.exists():
                try:
                    reply = json.loads(self.res_file.read_text(encoding="utf-8"))
                except ValueError:
                    self.res_file.unlink(missing_ok=True)
                    raise DesktopError("The isolated Gemini worker returned incomplete data.") from None
                self.res_file.unlink(missing_ok=True)
                if not isinstance(reply, dict) or not isinstance(reply.get("status"), str):
                    raise DesktopError("The isolated Gemini worker returned an invalid result.")
                if action == "shutdown":
                    self.close(terminate=False, send_exit=False)
                return reply
            if not self.is_alive():
                self.close(terminate=False, send_exit=False)
                raise DesktopError("The isolated Gemini worker exited before returning a result.")
            if time.monotonic() >= deadline:
                self.close(terminate=True)
                raise DesktopError("The isolated Gemini worker timed out; the main desktop was never accessed.")
            time.sleep(0.015)

    def close(self, terminate=False, send_exit=True):
        if self.process:
            if not terminate and send_exit and self.is_alive():
                try:
                    _write_json_atomic(self.req_file, {"action": "worker_exit"})
                except OSError:
                    pass
                try:
                    self.process.wait(2.0)
                except (TimeoutError, OSError):
                    pass
            if self.is_alive():
                try:
                    self.process.terminate()
                except OSError:
                    pass
                try:
                    self.process.wait(5)
                except (TimeoutError, OSError):
                    pass
            try:
                self.process.close()
            except OSError:
                pass
            self.process = None
        for path in (
            self.ready_file,
            self.req_file,
            self.res_file,
            self.ready_file.with_suffix(self.ready_file.suffix + ".tmp"),
            self.req_file.with_suffix(self.req_file.suffix + ".tmp"),
            self.res_file.with_suffix(self.res_file.suffix + ".tmp"),
        ):
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass


def _start_persistent_worker(desk):
    shell = shutil.which("pwsh.exe")
    if not shell:
        raise DesktopError("The installed PowerShell 7 runtime is unavailable.")
    STATE.mkdir(parents=True, exist_ok=True)
    worker_id = uuid.uuid4().hex
    process = desk.launch(
        [
            shell,
            "-NoProfile",
            "-NonInteractive",
            "-File",
            PLUGIN / "desktop.ps1",
            "-WorkerDir",
            STATE,
            "-WorkerId",
            worker_id,
            "-ParentPid",
            str(os.getpid()),
            "-IdleTimeoutSeconds",
            "120",
        ],
        PLUGIN,
    )
    persistent = _PersistentWorker(worker_id, STATE, process)
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if persistent.ready_file.exists():
            return persistent
        if not persistent.is_alive():
            persistent.close(terminate=False, send_exit=False)
            raise DesktopError("The isolated Gemini worker exited during startup.")
        time.sleep(0.02)
    persistent.close(terminate=True)
    raise DesktopError("The isolated Gemini worker did not become ready in time.")


def close_persistent_worker():
    global _PERSISTENT_WORKER
    with _PERSISTENT_WORKER_LOCK:
        current = _PERSISTENT_WORKER
        _PERSISTENT_WORKER = None
    if current is not None:
        current.close(terminate=False)


atexit.register(close_persistent_worker)


def _worker_oneshot(desk, action, arguments):
    shell = shutil.which("pwsh.exe")
    if not shell:
        raise DesktopError("The installed PowerShell 7 runtime is unavailable.")
    token = uuid.uuid4().hex
    request_file = STATE / f"ipc-{token}.request.json"
    result_file = STATE / f"ipc-{token}.result.json"
    request_file.write_text(json.dumps({"action": action, **arguments}, ensure_ascii=True), encoding="utf-8")
    process = None
    wait_seconds = 90 if action == "submit" else 50
    try:
        process = desk.launch([shell, "-NoProfile", "-NonInteractive", "-File", PLUGIN / "desktop.ps1", request_file, result_file], PLUGIN)
        try:
            exit_code = process.wait(wait_seconds)
        except TimeoutError:
            process.terminate()
            process.wait(5)
            raise DesktopError("The isolated Gemini worker timed out; the main desktop was never accessed.") from None
        if not result_file.exists():
            raise DesktopError(f"The isolated Gemini worker did not return a result (exit {exit_code}).")
        try:
            reply = json.loads(result_file.read_text(encoding="utf-8"))
        except ValueError:
            raise DesktopError("The isolated Gemini worker returned incomplete data.") from None
        if not isinstance(reply, dict) or not isinstance(reply.get("status"), str):
            raise DesktopError("The isolated Gemini worker returned an invalid result.")
        return reply
    finally:
        if process:
            process.close()
        request_file.unlink(missing_ok=True)
        result_file.unlink(missing_ok=True)


def worker(desk, action, arguments):
    global _PERSISTENT_WORKER
    use_persistent = _PERSISTENT_WORKER_ENABLED or os.environ.get("GEMINI_BRIDGE_PERSISTENT_WORKER") == "1"
    if not use_persistent:
        return _worker_oneshot(desk, action, arguments)
    wait_seconds = 90 if action == "submit" else 50
    with _PERSISTENT_WORKER_LOCK:
        if (_PERSISTENT_WORKER is None
                or not _PERSISTENT_WORKER.is_alive()
                or _PERSISTENT_WORKER.state_dir != STATE):
            stale = _PERSISTENT_WORKER
            _PERSISTENT_WORKER = None
            if stale is not None:
                stale.close(terminate=False)
            _PERSISTENT_WORKER = _start_persistent_worker(desk)
        current = _PERSISTENT_WORKER
        try:
            reply = current.call(action, arguments, wait_seconds)
        except Exception:
            if _PERSISTENT_WORKER is current:
                _PERSISTENT_WORKER = None
            current.close(terminate=True)
            raise
        if action == "shutdown" and _PERSISTENT_WORKER is current:
            _PERSISTENT_WORKER = None
        return reply


def desktop(action, **arguments):
    # Never start a second singleton instance while Gemini is on the user's desktop.
    if gemini_windows("Default"):
        return {"status": "error", "message": "Gemini is open on the main desktop. Close that instance before starting the isolated one. The main desktop will not be accessed."}
    if input_desktop_name() == DESKTOP_NAME:
        return {"status": "error", "message": "The isolation desktop is currently visible; refusing a call."}
    STATE.mkdir(parents=True, exist_ok=True)
    with IsolatedDesktop() as desk:
        reply = worker(desk, action, arguments)
        if reply["status"] == "needs_start":
            if action == "shutdown":
                return {"status": "stopped"}
            app = gemini_executable()
            # The user's Gemini may have started while the probe was running.
            if gemini_windows("Default") or input_desktop_name() == DESKTOP_NAME:
                return {"status": "error", "message": "Desktop isolation changed during startup. No isolated launch attempted."}
            process = desk.launch([
                app,
                "--force-renderer-accessibility",
                "--disable-backgrounding-occluded-windows",
                "--disable-renderer-backgrounding",
                "--disable-background-timer-throttling",
            ], app.parent, breakaway=True)
            process.close()
            time.sleep(1)
            reply = worker(desk, action, arguments)
            if reply["status"] == "needs_start":
                reply = {"status": "not_ready" if action == "status" else "error",
                         "message": "Gemini did not start on the isolated desktop. No action was sent."}
        if gemini_windows("Default") or input_desktop_name() == DESKTOP_NAME:
            raise DesktopError("Gemini exited the isolation guarantee. No main-desktop control was attempted.")
        return reply


@contextmanager
def file_lock(name, timeout):
    STATE.mkdir(parents=True, exist_ok=True)
    with (STATE / name).open("a+b") as lock:
        # Windows byte-range locks can extend beyond EOF. Never race initializing it.
        deadline = time.monotonic() + timeout
        while True:
            lock.seek(0)
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise DesktopBusy("Another Gemini desktop operation is still in progress.") from None
                time.sleep(0.05)
        try:
            yield
        finally:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)


def desktop_lock(timeout=30):
    return file_lock("desktop.lock", timeout)


def queue_lock():
    # Never acquire the desktop lock while holding this short-lived metadata lock.
    return file_lock("queue.lock", 5)


def job_file(job_id):
    if not isinstance(job_id, str) or not re.fullmatch(r"gd-[0-9a-f]{32}", job_id):
        raise DesktopError("Invalid Gemini Desktop job ID.")
    return STATE / (job_id + ".json")


def pending_file(job_id):
    # Older bridge processes only look for gd-*.json. They must not poll unsent jobs.
    return job_file(job_id).with_name("pending-" + job_id + ".json")


def checkpoint_file(job_id):
    return job_file(job_id).with_name("send-" + job_id + ".json")


def load_record(path, job_id, pending=False):
    try:
        job = json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, RecursionError):
        job = None
    if (not isinstance(job, dict) or job.get("job_id") != job_id
            or job.get("mode") not in ("chat", "task")
            or not isinstance(job.get("status"), str)
            or job["status"] not in JOB_STATES
            or job.get("requested_model") not in (None, *MODEL_PRESETS)
            or job.get("selected_model") not in (None, *MODEL_PRESETS)
            or (job.get("folder") is not None and (job.get("mode") != "task"
                or not isinstance(job["folder"], str) or not Path(job["folder"]).is_absolute()))
            or not isinstance(job.get("conversation", ""), str)
            or any(type(job.get(key, 0)) is not int for key in
                   ("empty_since_ns", "empty_checks", "identity_since_ns", "identity_checks",
                    "switch_fail_since_ns", "switch_fail_checks", "continue_retries"))
            or (job["status"] == "queued") != pending
            or (pending and type(job.get("queued_ns")) is not int)
            or (job["status"] not in TERMINAL and
                (not isinstance(job.get("prompt"), str) or not job["prompt"].strip()))):
        raise InvalidRecord("Invalid local Gemini job record. The original file was preserved.")
    return job


def read_job(job_id):
    path = job_file(job_id)
    if path.exists():
        return load_record(path, job_id)
    pending = pending_file(job_id)
    if pending.exists():
        return load_record(pending, job_id, pending=True)
    raise DesktopError("Gemini Desktop job ID not found.")


def save_job(job):
    waiting = pending_file(job["job_id"])
    path = waiting if job["status"] == "queued" else job_file(job["job_id"])
    try:
        _write_json_atomic(path, job, ensure_ascii=False)
    except OSError as error:
        raise StateWriteError("Cannot persist the Gemini job. Check the local state directory.") from error
    if path != waiting:
        # Commit the real record first. Even after a crash it always wins on restart.
        waiting.unlink(missing_ok=True)
        if job["status"] in TERMINAL or job.get("conversation"):
            checkpoint_file(job["job_id"]).unlink(missing_ok=True)


def address_key(address):
    return hashlib.sha256(address.encode("utf-8", "surrogatepass")).hexdigest() if address else ""


def scan_jobs():
    """Skip only unchanged terminal files. The index never holds prompts or replies."""
    if not STATE.is_dir():
        return [], {}
    index = STATE / "history-index.json"
    try:
        cached = json.loads(index.read_bytes())
        if not isinstance(cached, dict):
            cached = {}
    except (OSError, ValueError, RecursionError):
        cached = {}
    history = {}
    outstanding = []
    # Windows supplies size and timestamps with the directory listing.
    with os.scandir(STATE) as entries:
        for entry in entries:
            if not re.fullmatch(r"gd-[0-9a-f]{32}\.json", entry.name):
                continue
            key = entry.name[:-5]
            stat = entry.stat()
            signature = [stat.st_mtime_ns, stat.st_size]
            previous = cached.get(key)
            if (isinstance(previous, list) and len(previous) == 3 and previous[:2] == signature
                    and isinstance(previous[2], str) and (not previous[2] or re.fullmatch("[0-9a-f]{64}", previous[2]))):
                history[key] = previous
            else:
                try:
                    job = load_record(Path(entry.path), key)
                except InvalidRecord:
                    continue
                if job["status"] not in TERMINAL:
                    outstanding.append(job)
                    continue
                history[key] = [*signature, address_key(job.get("conversation"))]
    if history != cached:
        # An index write failure affects only the cost of the next scan.
        try:
            _write_json_atomic(index, history, ensure_ascii=True, separators=(",", ":"))
        except OSError:
            pass
    outstanding.sort(key=lambda item: (item["queued_ns"] if type(item.get("queued_ns")) is int else 0,
                                       item["job_id"]))
    return outstanding, history


def outstanding_jobs():
    """Every job that is not finished yet, oldest first. Call under queue_lock."""
    return scan_jobs()[0]


def active_job():
    """The first unfinished job. Call under queue_lock."""
    jobs = scan_jobs()[0]
    return jobs[0] if jobs else None


def scope_map_file():
    return STATE / "scope-conversations.json"


def load_scope_conversation(scope, folder=None):
    if not scope or not isinstance(scope, str):
        return ""
    path = scope_map_file()
    if not path.exists():
        return ""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return ""
    entry = data.get(scope) if isinstance(data, dict) else None
    if not isinstance(entry, dict):
        return ""
    url = entry.get("conversation", "")
    if not isinstance(url, str) or not url.startswith("https://gemini.google.com/"):
        return ""
    saved_folder = entry.get("folder")
    if folder is not None and saved_folder is not None and str(saved_folder).lower() != str(folder).lower():
        return ""
    return url


def save_scope_conversation(scope, conversation, folder=None, model=None):
    if not scope or not isinstance(scope, str) or not conversation:
        return
    path = scope_map_file()
    data = {}
    if path.exists():
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                data = loaded
        except (OSError, ValueError, TypeError):
            data = {}
    data[scope] = {
        "conversation": conversation,
        "folder": folder,
        "model": model,
        "updated_ns": time.time_ns(),
    }
    try:
        _write_json_atomic(path, data, ensure_ascii=False, indent=2)
    except OSError as error:
        print(f"[gemini-bridge] warning: failed to save scope conversation mapping: {error}", file=sys.stderr, flush=True)


def clear_scope_conversation(scope, expected_conversation=None):
    if not scope or not isinstance(scope, str):
        return
    path = scope_map_file()
    if not path.exists():
        return
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return
    if not isinstance(data, dict) or scope not in data:
        return
    entry = data.get(scope)
    if expected_conversation:
        stored = entry.get("conversation") if isinstance(entry, dict) else None
        if stored != expected_conversation:
            return
    data.pop(scope, None)
    try:
        _write_json_atomic(path, data, ensure_ascii=False, indent=2)
    except OSError as error:
        print(f"[gemini-bridge] warning: failed to clear scope conversation mapping: {error}", file=sys.stderr, flush=True)


def address_was_used(address):
    with queue_lock():
        _, history = scan_jobs()
        fingerprint = address_key(address)
        return any(row[2] == fingerprint for row in history.values())


def expire_waiting(job):
    if job["status"] == "queued" and time.time_ns() - job["queued_ns"] >= QUEUE_TTL * 10**9:
        job.update(status="failed", reason="queue_expired",
                   message="Queue wait expired before submission. No prompt was sent.")
        job.pop("prompt")
        save_job(job)
    return job


def waiting_jobs():
    """Call under queue_lock. An abandoned, unsent request cannot run hours later."""
    waiting = []
    for path in STATE.glob("pending-gd-*.json"):
        key = path.stem.removeprefix("pending-")
        if not re.fullmatch(r"gd-[0-9a-f]{32}", key):
            continue
        if job_file(key).exists():
            path.unlink(missing_ok=True)
            continue
        try:
            job = load_record(path, key, pending=True)
        except InvalidRecord:
            continue
        if expire_waiting(job)["status"] == "queued":
            waiting.append(job)
    return sorted(waiting, key=lambda item: (item["queued_ns"], item["job_id"]))


def normalized_folder(folder):
    """Compare folders by their canonical form; a job without one never shares a turn."""
    if not folder or not isinstance(folder, str):
        return ""
    return os.path.normcase(os.path.abspath(folder))


def blocking_job(job, running):
    """The running job that holds this queued job back: a pending decision, a confirmation
    card that belongs to another conversation, the same scope or another folder. None means
    only the capacity keeps it waiting."""
    for other in running:
        if other["status"] == "needs_confirmation":
            return other
        if other["status"] == "unavailable" and other.get("reason") == CARD_WAIT_REASON:
            return other
    scope = job.get("scope")
    folder = normalized_folder(job.get("folder"))
    for other in running:
        if scope and other.get("scope") == scope:
            return other
        if normalized_folder(other.get("folder")) != folder:
            return other
    return None


def first_submittable(waiting, running, capacity):
    """The first queued job that may be sent now. Call under queue_lock."""
    if len(running) >= capacity:
        return None
    for job in waiting:
        if blocking_job(job, running) is None:
            return job
    return None


def refresh_stamp(job):
    stamp = job.get("last_refresh_ns")
    return stamp if type(stamp) is int else 0


def unbound_task_expired(job):
    """A task whose conversation address never appeared. Call under queue_lock."""
    submitted = job.get("submitted_ns")
    return (job["mode"] == "task" and job["status"] == "running" and not job.get("conversation")
            and type(submitted) is int and time.time_ns() - submitted >= BIND_TIMEOUT * 10**9)


def release_unbound(job):
    """Stop tracking a task that never reported an address; Gemini may still answer it."""
    job.update(status="detached", reason="no_conversation",
               message="No conversation address appeared for this task. Tracking released. "
                       "Gemini may still process the original request. Do not resend it automatically.")
    job.pop("prompt", None)
    if job.get("scope"):
        clear_scope_conversation(job["scope"], job.get("continue_conversation") or job.get("conversation") or None)
    with queue_lock():
        save_job(job)
    return job


def public_job(job):
    fields = ("job_id", "status", "mode", "reason", "message", "requested_model", "selected_model", "folder", "quota_notice")
    if job["status"] == "completed":
        fields += ("answer",)
    result = {key: job[key] for key in fields if key in job}
    if job.get("selected_model") in MODEL_PRESETS:
        result["reasoning_preset"] = MODEL_PRESETS[job["selected_model"]]
    return result


def snapshot(job_id):
    """Report only the caller's job. Never expose the answer or title of the blocker."""
    with queue_lock():
        waiting = waiting_jobs()
        record = read_job(job_id)
        job = public_job(record)
        if job["status"] == "queued":
            job["queue_position"] = [j["job_id"] for j in waiting].index(job_id) + 1
            running = outstanding_jobs()
            capacity = max_running()
            blocker = running[0] if capacity == 1 and running else blocking_job(record, running)
            if blocker:
                job["waiting_for"] = blocker["status"]
            job["message"] = ("Waiting for a free turn. Poll this job ID with get_job in a few seconds. Do not resubmit."
                              if capacity > 1 and blocker is None and len(running) >= capacity
                              else "Waiting for Gemini. Poll this job ID with get_job in a few seconds. Do not resubmit.")
        elif job["status"] == "submitting":
            job["message"] = "Submission in progress. Poll this job ID with get_job. Do not resubmit."
        return job


def release_changed_session(observed):
    if observed["status"] == "session_changed":
        return {"status": "detached", "reason": "session_changed",
                "message": "The previous Gemini conversation could not be recovered. Local tracking was automatically released; the original request may still execute in Gemini."}
    return observed


def track_switch_failure(job, observed):
    """Keep a job tracked while its polls cannot switch back to its own conversation.

    A hit is a poll that reported the dedicated reason. Only a run of hits that also spans
    the grace period releases the job, the same way a changed session does. Any other poll
    result restarts the count, and a poll that never happened leaves it alone.
    """
    if observed.get("status") != "unavailable" or observed.get("reason") != SWITCH_FAILED_REASON:
        job.pop("switch_fail_checks", None)
        job.pop("switch_fail_since_ns", None)
        return observed
    now = time.time_ns()
    since = job.setdefault("switch_fail_since_ns", now)
    job["switch_fail_checks"] = job.get("switch_fail_checks", 0) + 1
    if (job["switch_fail_checks"] >= SWITCH_FAILED_CHECKS
            and now - since >= SWITCH_FAILED_GRACE * 10**9):
        job.pop("switch_fail_checks", None)
        job.pop("switch_fail_since_ns", None)
        return release_changed_session({"status": "session_changed"})
    return observed


def check_chat_progress(job, observed):
    """Only an empty chat shell can time out. Never infer that Google stopped it."""
    empty = observed.pop("awaiting_conversation", False)
    if (not empty or job["mode"] != "chat" or job.get("conversation") or observed.get("conversation")
            or observed["status"] != "running" or job.get("saw_progress")):
        job.pop("empty_since_ns", None)
        job.pop("empty_checks", None)
        if observed["status"] == "running" and not empty:
            job["saw_progress"] = True
        return observed
    now = time.time_ns()
    since = job.setdefault("empty_since_ns", now)
    job["empty_checks"] = job.get("empty_checks", 0) + 1
    if job["empty_checks"] >= 3 and now - since >= EMPTY_CHAT_TIMEOUT * 10**9:
        return {"status": "detached", "reason": "no_conversation",
                "message": "No chat address or response body appeared for two minutes. Tracking released. Gemini may still process the original request. Do not resend it automatically."}
    return observed


POLL_STATES = {"running", "completed", "needs_confirmation", "unavailable", "session_changed", "detached", "error"}
ACTION_STATES = {
    "submit": {"running", "completed", "needs_confirmation", "submission_unknown", "unavailable", "error"},
    "poll": POLL_STATES,
    "stop": POLL_STATES | {"cancelled", "cancellation_pending"},
    "confirm_task_onboarding": {"running", "error"},
}

FOLDER_SEARCH_REASON = "folder_search_permission"
FOLDER_SEARCH_MESSAGE = ("Gemini is asking to search folders on this device. The harness does not "
                         "approve this. Release the job with detach.")
FOLDER_SEARCH_ONBOARDING_REFUSAL = ("This job is waiting for a folder-search permission decision, not task "
                                    "onboarding. The harness does not approve it. Release the job with detach.")
# The permission card can be rendered as the reply body. Compare the whole body after
# dropping heading levels, blank lines and layout whitespace.
FOLDER_SEARCH_PROMPTS = (
    "Search Folders\nAllow Gemini to search file and folder names on your device to find relevant folders?",
    "搜索文件夹\n要允许 Gemini 在你的设备上搜索文件和文件夹名称以查找相关文件夹吗？",
)
_INVISIBLE = dict.fromkeys(map(ord, "\u200b\ufeff\ufffc"))


def normalize_prompt_text(value):
    if not isinstance(value, str):
        return ""
    lines = []
    for line in (value.translate(_INVISIBLE).replace("\u00a0", " ")
                 .replace("\r\n", "\n").replace("\r", "\n").split("\n")):
        line = re.sub(r"[ \t]+", " ", line).strip(" \t")
        line = re.sub(r"^#{1,6} ?", "", line)
        if line:
            lines.append(line)
    return "\n".join(lines)


def is_folder_search_permission_text(value):
    normalized = normalize_prompt_text(value)
    return bool(normalized) and any(normalize_prompt_text(entry) == normalized
                                    for entry in FOLDER_SEARCH_PROMPTS)


def folder_search_reply(job, status, reply):
    """True when a Task worker reports a finished turn whose body is the folder-search card."""
    answer = reply.get("answer")
    return (status == "completed" and job["mode"] == "task" and isinstance(answer, str)
            and is_folder_search_permission_text(answer))


class UnverifiedConversation(DesktopError):
    pass


def check_first_address(job, address):
    if job.get("continue_conversation") and address == job["continue_conversation"]:
        return
    # The worker checkpoints the previous view immediately before it clicks Send.
    # A lost process may have left the old question and its Copy button visible.
    path = checkpoint_file(job["job_id"])
    if path.exists():
        try:
            previous = json.loads(path.read_text(encoding="utf-8-sig"))["previous"]
        except (KeyError, ValueError, TypeError, RecursionError):
            raise UnverifiedConversation("Invalid send checkpoint.") from None
        if not isinstance(previous, str) or (previous and previous == address):
            raise UnverifiedConversation("The view still shows the previous conversation.")
    elif job.get("expect_checkpoint"):
        raise UnverifiedConversation("The send attempt was interrupted before it could be verified.")
    if address_was_used(address):
        raise UnverifiedConversation("This conversation already belongs to an earlier job.")


def retry_identity(job):
    now = time.time_ns()
    since = job.setdefault("identity_since_ns", now)
    job["identity_checks"] = job.get("identity_checks", 0) + 1
    if job["identity_checks"] >= 3 and now - since >= IDENTITY_GRACE * 10**9:
        return release_changed_session({"status": "session_changed"})
    return {"status": "unavailable",
            "message": "Waiting for a distinct Gemini conversation. Poll the same job ID. Do not resend."}


def job_action(job, action, **arguments):
    """Worker IPC may report progress, never replace a job's local identity or input."""
    if action == "submit":
        arguments["job_id"] = job["job_id"]
        if job.get("folder"):
            arguments["folder"] = job["folder"]
        if job.get("requested_model"):
            arguments["model"] = job["requested_model"]
        if job.get("continue_conversation"):
            arguments["continue_conversation"] = job["continue_conversation"]
    reply = desktop(action, **arguments)
    if action == "submit":
        # The worker returned. A crash before this point leaves the durable guard set.
        job.pop("expect_checkpoint", None)
    status = reply.get("status") if isinstance(reply, dict) else None
    if not isinstance(status, str) or status not in ACTION_STATES[action]:
        raise DesktopError(f"Unexpected worker response during {action}. Keep the original job ID.")
    result = {"status": status}
    # Only a marker: every guard below still sees the worker's raw status.
    card = folder_search_reply(job, status, reply)
    if (action == "submit" and job.get("requested_model")
            and status in ("running", "completed", "needs_confirmation")
            and reply.get("selected_model") != job["requested_model"]):
        raise DesktopError("Gemini did not report the verified requested model. Keep tracking this job.")
    if action == "submit" and reply.get("selected_model") in MODEL_PRESETS:
        result["selected_model"] = reply["selected_model"]
    for key in ("message", "reason", "quota_notice"):
        if isinstance(reply.get(key), str):
            result[key] = reply[key]
    address = reply.get("conversation", "")
    if not isinstance(address, str) or (address and job.get("conversation") and address != job["conversation"]):
        raise DesktopError("Worker reported a different conversation. Tracking retained.")
    if status in ("completed", "cancelled") and job.get("conversation") and not address:
        raise DesktopError("The last worker result omitted the saved conversation. Tracking retained.")
    if not job.get("conversation") and status in {"completed", "running", "needs_confirmation"}:
        if address:
            check_first_address(job, address)
        elif status == "completed" and (job.get("unconfirmed_send") or checkpoint_file(job["job_id"]).exists()):
            raise UnverifiedConversation("The repeated prompt has no verified new address.")
    if address and status in {"running", "completed", "needs_confirmation", "cancelled", "cancellation_pending"}:
        result["conversation"] = address
        if job.get("scope") and status in {"running", "completed"} and not card:
            save_scope_conversation(
                job["scope"],
                address,
                job.get("folder"),
                result.get("selected_model") or job.get("selected_model") or job.get("requested_model"),
            )
    if status == "completed":
        answer = reply.get("answer")
        if not isinstance(answer, str) or not answer.strip():
            raise DesktopError("Worker reported completion without an answer. Tracking retained.")
        if card:
            # The guards above have accepted this completion. It is a permission request,
            # so nothing is delivered and the job waits like any other pending decision.
            result.update(status="needs_confirmation", reason=FOLDER_SEARCH_REASON,
                          message=FOLDER_SEARCH_MESSAGE)
        else:
            result["answer"] = answer
    if status == "running" and reply.get("awaiting_conversation") is True:
        result["awaiting_conversation"] = True
    return result


def refresh(job):
    if job["status"] in TERMINAL:
        return job
    if job["status"] in {"submitting", "submission_unknown"} and not job.get("conversation"):
        job["unconfirmed_send"] = True
    try:
        observed = job_action(job, "poll", prompt=job["prompt"], mode=job["mode"], conversation=job.get("conversation", ""))
    except UnverifiedConversation:
        observed = retry_identity(job)
    except (RuntimeError, subprocess.SubprocessError, OSError) as error:
        observed = {"status": "unavailable", "message": str(error)}
    if observed["status"] == "error":
        observed["status"] = "unavailable"
    observed = check_chat_progress(job, observed)
    # Before the message is replaced: a hit still reports the worker's own text.
    observed = track_switch_failure(job, observed)
    # The previous result's reason belongs to that poll alone: a plain result must not
    # keep reporting a reason, such as a confirmation card elsewhere, that is no longer seen.
    job.pop("message", None)
    job.pop("reason", None)
    job.update(release_changed_session(observed))
    if job.get("conversation") or job["status"] in TERMINAL:
        for key in ("unconfirmed_send", "expect_checkpoint", "identity_checks", "identity_since_ns"):
            job.pop(key, None)
    if job["status"] in TERMINAL:
        job.pop("prompt", None)
    if job["status"] == "detached" and job.get("scope"):
        clear_scope_conversation(job["scope"], job.get("continue_conversation") or job.get("conversation") or None)
    job["last_refresh_ns"] = time.time_ns()
    with queue_lock():
        save_job(job)
    return job


def choose_model(model=None, reasoning_effort=None):
    if model is not None and not isinstance(model, str):
        raise DesktopError("model must be a Gemini model mode ID.")
    if reasoning_effort is not None and not isinstance(reasoning_effort, str):
        raise DesktopError("reasoning_effort must be a Gemini reasoning preset.")
    selected = MODEL_ALIASES.get(model, model.lower()) if model else None
    if selected and selected not in MODEL_PRESETS:
        raise DesktopError("Unknown Gemini model mode. Use list_models to inspect current modes.")
    if reasoning_effort:
        from_effort = EFFORT_PRESETS.get(reasoning_effort.lower())
        if not from_effort:
            raise DesktopError("Unsupported Gemini reasoning preset. Available presets: auto, everyday, deep, complex.")
        if selected and selected != from_effort:
            raise DesktopError("Gemini uses one combined mode; the requested model and reasoning preset conflict.")
        selected = from_effort
    return selected


def get_quota():
    with queue_lock():
        unbound = [job for job in outstanding_jobs() if not job.get("conversation")]
    expired = [job for job in unbound if unbound_task_expired(job)]
    if expired:
        for job in expired:
            release_unbound(job)
        with queue_lock():
            unbound = [job for job in outstanding_jobs() if not job.get("conversation")]
    if unbound:
        # Opening the usage page would switch the visible conversation away from a turn
        # that still waits for its own address.
        return {"status": "busy", "version": VERSION,
                "message": "Another job is waiting for its conversation address. Quota was not read; try again."}
    try:
        with desktop_lock(timeout=0):
            result = desktop("quota")
    except DesktopBusy:
        return {"status": "busy", "version": VERSION, "message": "Gemini is processing another bridge action; retry quota check."}
    result["version"] = VERSION
    return result


def list_models():
    try:
        with desktop_lock(timeout=0):
            result = desktop("list_models")
    except DesktopBusy:
        return {"status": "busy", "version": VERSION, "message": "Gemini is processing another bridge action; retry the catalog."}
    result["version"] = VERSION
    if result.get("status") == "ready":
        entries = result.get("models", [])
        result["models"] = [{**entry, "reasoning_preset": MODEL_PRESETS[entry["id"]],
                             "access_status": "selected" if entry.get("selected") else "verify_on_selection"}
                            for entry in entries if isinstance(entry, dict) and entry.get("id") in MODEL_PRESETS]
        result["independent_reasoning_effort"] = False
        result["reasoning_effort_aliases"] = {key: model for key, model in EFFORT_PRESETS.items()
                                               if any(entry["id"] == model and entry.get("enabled") for entry in result["models"])}
    return result


def start(mode, prompt, model=None, reasoning_effort=None, *, folder=None, scope=None):
    if not isinstance(prompt, str) or not prompt.strip():
        raise DesktopError("Provide a nonempty prompt.")
    try:
        prompt.encode("utf-8")
    except UnicodeEncodeError:
        raise DesktopError("The prompt contains malformed Unicode characters.") from None
    if mode not in ("chat", "task"):
        raise DesktopError("Choose chat or task mode.")
    if folder is not None:
        if mode != "task" or not isinstance(folder, str) or not Path(folder).is_absolute():
            raise DesktopError("An absolute folder path is required for a folder-bound task.")
        workspace = Path(folder)
        if not workspace.is_dir():
            raise DesktopError("The requested Gemini workspace folder does not exist or is inaccessible.")
        folder = str(workspace.resolve(strict=True))
    selected = choose_model(model, reasoning_effort)
    prompt = prompt.replace("\r\n", "\n").replace("\r", "\n")
    norm_scope = scope.strip() if isinstance(scope, str) and scope.strip() else None
    with queue_lock():
        waiting = waiting_jobs()
        for item in [*outstanding_jobs(), *waiting]:
            if (item and item["mode"] == mode and item["prompt"] == prompt
                    and item.get("requested_model") == selected and item.get("folder") == folder
                    and item.get("scope") == norm_scope):
                job_id = item["job_id"]
                break
        else:
            job_id = "gd-" + uuid.uuid4().hex
            stamp = max(time.time_ns(), waiting[-1]["queued_ns"] + 1 if waiting else 0)
            record = {"job_id": job_id, "mode": mode, "prompt": prompt,
                      "status": "queued", "queued_ns": stamp, "requested_model": selected, "folder": folder}
            if norm_scope:
                record["scope"] = norm_scope
                saved_url = load_scope_conversation(norm_scope, folder)
                if saved_url:
                    record["continue_conversation"] = saved_url
            save_job(record)
    return get_job(job_id)


def release_folder_search(job):
    """Release a job that asked for folder-search permission. Call only from advance().

    advance() already holds desktop_lock. detach_job() and stop_job() take that lock again,
    and a second lock on the same byte from this process only ends in DesktopBusy.
    """
    job.update(status="detached",
               message="Local tracking released. The original Gemini request may still execute.")
    job.pop("prompt", None)
    if job.get("scope"):
        clear_scope_conversation(job["scope"], job.get("continue_conversation") or job.get("conversation") or None)
    with queue_lock():
        save_job(job)
    return job


def advance(job_id):
    """Under desktop_lock, spend at most two worker actions: one or two refreshes, then one submit."""
    capacity = max_running()
    with queue_lock():
        target = expire_waiting(read_job(job_id))
        running = outstanding_jobs()
        waiting = waiting_jobs()
    if capacity > 1:
        for job in running:
            if unbound_task_expired(job):
                # Nothing is polled: the turn never showed an address in time.
                release_unbound(job)
                return
        for job in running:
            if not job.get("conversation"):
                # Polling another job would switch the visible conversation away from
                # the turn that still needs its own address.
                job = refresh(job)
                if (job["job_id"] != job_id and job["status"] == "needs_confirmation"
                        and job.get("reason") == FOLDER_SEARCH_REASON):
                    release_folder_search(job)
                return
    candidate = first_submittable(waiting, running, capacity)
    if capacity == 1:
        order = [target] if target["status"] != "queued" else running[:1]
    else:
        order = [target] if target["status"] != "queued" else []
        order += sorted((job for job in running if job["job_id"] != target["job_id"]),
                        key=refresh_stamp)
    plan = order[:1 if candidate else 2]
    refreshed = 0
    for position, job in enumerate(plan, start=1):
        # Also recovers 'submitting' after a process exit by polling, never replaying.
        job = refresh(job)
        refreshed = position
        if (job["job_id"] != job_id and job["status"] == "needs_confirmation"
                and job.get("reason") == FOLDER_SEARCH_REASON):
            # Only the folder-search card is released here. The caller that hit it
            # rejects the turn, and nothing else can clear it. Any other pending
            # decision still belongs to its own window and keeps the queue waiting.
            release_folder_search(job)
        if position < len(plan):
            with queue_lock():
                freed = first_submittable(waiting_jobs(), outstanding_jobs(), capacity) is not None
            if freed:
                # A slot opened up: the second action is the submit, not another refresh.
                break
    with queue_lock():
        waiting = waiting_jobs()
        running = outstanding_jobs()
        candidate = first_submittable(waiting, running, capacity)
        if candidate is None or refreshed >= 2:
            return
        try:
            job = expire_waiting(read_job(candidate["job_id"]))
        except DesktopError:
            return
        if job["status"] != "queued":
            return
        if job.get("scope"):
            saved_url = load_scope_conversation(job["scope"], job.get("folder"))
            if saved_url:
                job["continue_conversation"] = saved_url
            else:
                job.pop("continue_conversation", None)
        job["status"] = "submitting"
        job["expect_checkpoint"] = True
        save_job(job)
    try:
        result = job_action(job, "submit", mode=job["mode"], prompt=job["prompt"])
    except (RuntimeError, subprocess.SubprocessError, OSError) as error:
        result = {"status": "submission_unknown", "message": str(error)}
    if result["status"] == "error":
        result["status"] = "failed"
    job["submitted_ns"] = time.time_ns()
    if result["status"] == "unavailable":
        # The worker refused to resend: the saved conversation could not be reused yet.
        attempts = (job["continue_retries"] if type(job.get("continue_retries")) is int else 0) + 1
        if attempts >= CONTINUE_RETRIES:
            job.update(status="failed", reason="conversation_unavailable",
                       message=result.get("message") or "The saved conversation could not be reused.")
            job.pop("prompt", None)
            job.pop("continue_retries", None)
            if job.get("scope"):
                clear_scope_conversation(job["scope"], job.get("continue_conversation"))
        else:
            job.update(status="queued", reason="conversation_unavailable",
                       message=result.get("message") or "The saved conversation could not be reused yet.")
            job["continue_retries"] = attempts
            job["queued_ns"] = time.time_ns()
    else:
        job.pop("continue_retries", None)
        job.pop("message", None)
        job.pop("reason", None)
        job.update(result)
        if job["status"] in TERMINAL:
            job.pop("prompt", None)
        if job["status"] == "failed" and job.get("scope") and job.get("continue_conversation"):
            clear_scope_conversation(job["scope"], job["continue_conversation"])
    with queue_lock():
        save_job(job)
        if job["status"] == "queued":
            # The queue record is authoritative from here on; drop the finished attempt.
            job_file(job["job_id"]).unlink(missing_ok=True)


def get_job(job_id):
    # A previously durable ID remains the only safe way to recover after a
    # failed commit. In particular, the Send click may already have happened.
    job_file(job_id)
    try:
        return poll_saved_job(job_id)
    except StateWriteError:
        return {"job_id": job_id, "status": "unavailable", "reason": "state_write_failed",
                "message": "Could not update local tracking. Keep this job ID and poll again. Do not resend."}


def poll_saved_job(job_id):
    with queue_lock():
        job = expire_waiting(read_job(job_id))
        if job["status"] in TERMINAL:
            return public_job(job)
    try:
        with desktop_lock(timeout=0):
            advance(job_id)
    except DesktopBusy:
        pass
    return snapshot(job_id)


def release_waiting(job_id, status):
    with queue_lock():
        job = expire_waiting(read_job(job_id))
        if job["status"] in TERMINAL:
            return public_job(job)
        if job["status"] == "queued":
            job.update(status=status, message="Removed from the local queue. No prompt was sent.")
            job.pop("prompt")
            save_job(job)
            return public_job(job)


def stop_job(job_id):
    if result := release_waiting(job_id, "cancelled"):
        return result
    with desktop_lock():
        job = read_job(job_id)
        if job["status"] in TERMINAL:
            return public_job(job)
        if job["status"] == "queued":
            with queue_lock():
                job = expire_waiting(read_job(job_id))
                if job["status"] == "queued":
                    job.pop("reason", None)
                    job.update(status="cancelled", message="Removed from the local queue. No prompt was sent.")
                    job.pop("prompt", None)
                    save_job(job)
                return public_job(job)
        with queue_lock():
            unbound = [other for other in outstanding_jobs()
                       if other["job_id"] != job_id and not other.get("conversation")]
        if unbound:
            if unbound_task_expired(unbound[0]):
                release_unbound(unbound[0])
            else:
                # Stopping would switch the visible conversation away from a turn that
                # still waits for its own address.
                other = refresh(unbound[0])
                if not other.get("conversation") and other["status"] not in TERMINAL:
                    return {**public_job(job), "status": "unavailable",
                            "message": "Another job is waiting for its conversation address. "
                                       "Stop was not clicked; try again."}
        if not job.get("conversation"):
            job = refresh(job)
            if job["status"] not in ("running", "cancellation_pending"):
                return public_job(job)
            if not job.get("conversation"):
                return {**public_job(job), "message": "No verified conversation address. Stop was not clicked."}
        result = job_action(job, "stop", mode=job["mode"], prompt=job["prompt"], conversation=job.get("conversation", ""))
        if result["status"] == "error":
            raise DesktopError(result.get("message", "Gemini stop failed."))
        job.pop("message", None)
        job.pop("reason", None)
        job.update(release_changed_session(result))
        if job["status"] in TERMINAL:
            job.pop("prompt", None)
        if job["status"] == "detached" and job.get("scope"):
            clear_scope_conversation(job["scope"], job.get("continue_conversation") or job.get("conversation") or None)
        with queue_lock():
            save_job(job)
        return public_job(job)


def detach_job(job_id):
    if result := release_waiting(job_id, "detached"):
        return result
    with desktop_lock(), queue_lock():
        job = read_job(job_id)
        if job["status"] in TERMINAL:
            return public_job(job)
        job.update(status="detached", message="Local tracking released. The original Gemini request may still execute.")
        job.pop("prompt", None)
        if job.get("scope"):
            clear_scope_conversation(job["scope"], job.get("continue_conversation") or job.get("conversation") or None)
        save_job(job)
        return public_job(job)


def confirm_task_onboarding(job_id):
    """Approve only the known first-use disclosure, on an explicit user request."""
    with desktop_lock():
        job = read_job(job_id)
        if job["mode"] != "task" or job["status"] != "needs_confirmation":
            raise DesktopError("This job is not waiting for task onboarding confirmation.")
        if job.get("reason") == FOLDER_SEARCH_REASON:
            raise DesktopError(FOLDER_SEARCH_ONBOARDING_REFUSAL)
        result = job_action(job, "confirm_task_onboarding", prompt=job["prompt"])
        if result["status"] != "running":
            raise DesktopError(result.get("message", "The exact task onboarding dialog was not confirmed."))
        job.pop("message", None)
        job.update(result)
        with queue_lock():
            save_job(job)
        return public_job(job)


def status():
    try:
        with desktop_lock(timeout=0):
            result = desktop("status")
    except DesktopBusy:
        result = {"status": "busy", "busy": True, "message": "Another call is using Gemini. You can enqueue work or poll by ID."}
    result["version"] = VERSION
    with queue_lock():
        result["queue_length"] = len(waiting_jobs())
        outstanding = outstanding_jobs()
        active = outstanding[0] if outstanding else None
        if active:
            result["active_job"] = {key: active[key] for key in ("job_id", "mode", "status")}
        result["running_jobs"] = [job["job_id"] for job in outstanding if job["status"] == "running"]
        result["max_running"] = max_running()
        return result


def authorize():
    with desktop_lock():
        return desktop("authorize")


def shutdown(force=False):
    """Close an idle isolated app explicitly; never close the user's ordinary app."""
    with desktop_lock():
        with queue_lock():
            if outstanding_jobs() or waiting_jobs():
                raise DesktopError("Finish or release all outstanding jobs before shutting down Gemini.")
        if gemini_windows("Default"):
            raise DesktopError("Gemini is open on the ordinary desktop; refusing to close it.")
        windows = gemini_windows(DESKTOP_NAME)
        if not windows:
            return {"status": "stopped"}
        if len(windows) != 1:
            raise DesktopError("Unexpected number of isolated Gemini windows.")
        result = desktop("shutdown")
        if result["status"] != "shutdown_requested":
            return result
        for _ in range(10):
            if not gemini_windows(DESKTOP_NAME):
                return {"status": "stopped"}
            time.sleep(0.5)
        if force:
            terminate_isolated_gemini(windows[0]["pid"])
            return {"status": "stopped", "message": "The idle isolated Gemini process was explicitly terminated."}
        return {"status": "shutdown_pending", "message": "Gemini remained running after its close request. Use shutdown --force only if you want to terminate the idle isolated instance."}


def chat(prompt, timeout_seconds=45, *, interrupt=None, model=None, reasoning_effort=None):
    if type(timeout_seconds) is not int or not 0 <= timeout_seconds <= 240:
        raise DesktopError("timeout_seconds must be between 0 and 240.")
    deadline = time.monotonic() + timeout_seconds
    job = start("chat", prompt, model, reasoning_effort)
    # A single isolated view has only one active chat. Duplicate calls can use
    # its ID immediately instead of filling every MCP thread with sleeping polls.
    if not timeout_seconds or not CHAT_WAITER.acquire(blocking=False):
        return job
    try:
        while job["status"] in ("running", "submission_unknown", "unavailable") and time.monotonic() < deadline:
            delay = min(3, max(0, deadline - time.monotonic()))
            if interrupt is None:
                time.sleep(delay)
            elif interrupt.wait(delay):
                break
            if time.monotonic() >= deadline:
                break
            job = get_job(job["job_id"])
        return job
    finally:
        CHAT_WAITER.release()


PROMPT = {"type": "string", "minLength": 1}
MODEL = {"type": "string", "enum": list(MODEL_PRESETS), "description": "Gemini's combined model mode; discover live availability with list_models."}
EFFORT = {"type": "string", "enum": list(EFFORT_PRESETS), "description": "Gemini mode alias, not an independent reasoning budget. auto/everyday/deep/complex correspond to auto/helium/neon/carbon."}
TOOLS = [
    {"name": "status", "description": "Check Gemini on its dedicated invisible Windows desktop, including sign-in state, without accessing the user's main desktop.",
     "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
     "annotations": {"readOnlyHint": True}},
    {"name": "list_models", "description": "Inspect the real model mode selector on the invisible Gemini desktop. Returns currently available modes and reasoning presets.",
     "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}, "annotations": {"readOnlyHint": True}},
    {"name": "get_quota", "description": "Read live 5-hour and weekly usage percentages and reset times from Gemini Desktop.",
     "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}, "annotations": {"readOnlyHint": True}},
    {"name": "authorize", "description": "Start the official Gemini Google sign-in in the default browser. This is the only operation permitted to open a login browser; invoke only when the user explicitly authorizes this one-time browser action.",
     "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "chat", "description": "Ask Gemini Desktop in chat mode. If queued or still running, poll get_job with the returned ID. Do not resubmit.",
     "inputSchema": {"type": "object", "properties": {"prompt": PROMPT,
         "model": MODEL, "reasoning_effort": EFFORT,
         "timeout_seconds": {"type": "integer", "minimum": 0, "maximum": 240, "default": 45}},
         "required": ["prompt"], "additionalProperties": False}},
    {"name": "start_task", "description": "Submit a Gemini Desktop Task. Keep polling the returned job ID even when queued. Do not resubmit.",
     "inputSchema": {"type": "object", "properties": {"prompt": PROMPT, "model": MODEL, "reasoning_effort": EFFORT,
         "folder": {"type": "string", "description": "Absolute path of the local folder to select for this Task."},
         "scope": {"type": "string", "description": "Optional conversation scope key for best-effort dialog reuse."}},
         "required": ["prompt"], "additionalProperties": False}},
    {"name": "get_job", "description": "Poll the returned job ID every few seconds. Polling queued jobs advances the queue in order. An unrecoverable conversation is detached locally without approval.",
     "inputSchema": {"type": "object", "properties": {"job_id": {"type": "string"}}, "required": ["job_id"], "additionalProperties": False}},
    {"name": "stop_job", "description": "Stop the matching Gemini Desktop job only when the user requests cancellation.",
     "inputSchema": {"type": "object", "properties": {"job_id": {"type": "string"}}, "required": ["job_id"], "additionalProperties": False}},
    {"name": "detach_job", "description": "Release local tracking of a stalled job without claiming that the remote Gemini request stopped. Use only on explicit user request.",
     "inputSchema": {"type": "object", "properties": {"job_id": {"type": "string"}}, "required": ["job_id"], "additionalProperties": False}},
    {"name": "confirm_task_onboarding", "description": "After the user explicitly accepts Gemini Task's first-use disclosure about connected apps and possible third-party data sharing, confirm only that exact onboarding dialog for the named job. Does not approve any task-specific permission or action.",
     "inputSchema": {"type": "object", "properties": {"job_id": {"type": "string"}}, "required": ["job_id"], "additionalProperties": False}},
]


def call_tool(name, arguments, interrupt=None):
    if interrupt is not None and interrupt.is_set() and name in {"start_task", "get_job", "stop_job", "get_quota", "list_jobs", "chat"}:
        return {"status": "cancelled", "reason": "request_cancelled", "message": "Request was cancelled before execution."}
    if name == "status":
        return status()
    if name == "list_models":
        return list_models()
    if name == "get_quota":
        return get_quota()
    if name == "authorize":
        return authorize()
    if name == "chat":
        return chat(arguments["prompt"], arguments.get("timeout_seconds", 45), interrupt=interrupt,
                    model=arguments.get("model"), reasoning_effort=arguments.get("reasoning_effort"))
    if name == "start_task":
        if interrupt is not None and interrupt.is_set():
            return {"status": "cancelled", "reason": "request_cancelled", "message": "Request was cancelled before submission."}
        return start("task", arguments["prompt"], arguments.get("model"), arguments.get("reasoning_effort"),
                     folder=arguments.get("folder"), scope=arguments.get("scope"))
    if name == "get_job":
        return get_job(arguments["job_id"])
    if name == "stop_job":
        return stop_job(arguments["job_id"])
    if name == "detach_job":
        return detach_job(arguments["job_id"])
    if name == "confirm_task_onboarding":
        return confirm_task_onboarding(arguments["job_id"])
    raise DesktopError(f"Unknown tool: {name}")


def respond(request, interrupt=None):
    if "id" not in request:
        return None
    response = {"jsonrpc": "2.0", "id": request["id"]}
    method = request.get("method")
    params = request.get("params", {})
    if method == "initialize":
        response["result"] = {"protocolVersion": params.get("protocolVersion", "2025-11-25"),
                              "capabilities": {"tools": {}},
                              "serverInfo": {"name": "gemini-desktop-bridge", "version": VERSION}}
    elif method == "ping":
        response["result"] = {}
    elif method == "tools/list":
        response["result"] = {"tools": TOOLS}
    elif method == "tools/call":
        try:
            result = call_tool(params["name"], params.get("arguments", {}), interrupt)
        except (RuntimeError, OSError, KeyError, ValueError, TypeError, subprocess.SubprocessError) as error:
            result = {"status": "error", "message": str(error)}
        response["result"] = {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}],
                              "isError": result.get("status") in {"error", "failed"}}
    else:
        response["error"] = {"code": -32601, "message": "Method unavailable"}
    return response


def serve():
    global _PERSISTENT_WORKER_ENABLED
    prev_persistent = _PERSISTENT_WORKER_ENABLED
    _PERSISTENT_WORKER_ENABLED = True
    sys.stdin.reconfigure(encoding="utf-8", errors="strict")
    sys.stdout.reconfigure(encoding="utf-8", errors="strict")
    output = threading.Lock()

    pending = {}
    pending_lock = threading.Lock()

    def dispatch(request, interrupt=None):
        key = request["id"]
        if interrupt is not None:
            with pending_lock:
                if pending.get(key) is not interrupt:
                    return
        try:
            reply = respond(request, interrupt)
        except Exception:
            reply = {"jsonrpc": "2.0", "id": request.get("id"),
                     "error": {"code": -32603, "message": "Gemini bridge request failed."}}
        if interrupt is not None:
            with pending_lock:
                if pending.get(key) is not interrupt:
                    return
                del pending[key]
        if reply is not None:
            with output:
                print(json.dumps(reply, ensure_ascii=True), flush=True)

    # A long chat wait must not block pings, status or polling from another window.
    with ThreadPoolExecutor(max_workers=10) as pool:
        try:
            for line in sys.stdin:
                try:
                    request = json.loads(line)
                except (ValueError, RecursionError):
                    continue
                if not isinstance(request, dict):
                    continue
                if request.get("method") == "notifications/cancelled":
                    params = request.get("params")
                    key = params.get("requestId") if isinstance(params, dict) else None
                    if type(key) in (str, int):
                        with pending_lock:
                            event = pending.pop(key, None)
                            if event is not None:
                                event.set()
                    continue
                key = request.get("id")
                if type(key) not in (str, int):
                    continue
                if request.get("method") == "tools/call":
                    with pending_lock:
                        if key in pending:
                            continue
                        interrupt = pending[key] = threading.Event()
                    pool.submit(dispatch, request, interrupt)
                else:
                    dispatch(request)
        finally:
            # Stop local polling before joining workers. Remote jobs stay retrievable.
            with pending_lock:
                for event in pending.values():
                    event.set()
            _PERSISTENT_WORKER_ENABLED = prev_persistent
            close_persistent_worker()


def main():
    try:
        max_running()
    except DesktopError as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(2)
    if len(sys.argv) == 1:
        serve()
        return
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status")
    commands.add_parser("models")
    commands.add_parser("quota")
    commands.add_parser("authorize")
    shutdown_parser=commands.add_parser("shutdown")
    shutdown_parser.add_argument("--force", action="store_true", help="Terminate only the idle isolated Gemini process if normal close leaves it running.")
    for name in ("chat", "task"):
        sub = commands.add_parser(name)
        prompt = sub.add_mutually_exclusive_group(required=True)
        prompt.add_argument("--prompt")
        prompt.add_argument("--prompt-file", type=Path)
        sub.add_argument("--model", choices=MODEL_PRESETS)
        sub.add_argument("--reasoning-effort", choices=EFFORT_PRESETS)
        sub.add_argument("--scope", help="Optional conversation scope key for best-effort dialog reuse.")
        if name == "chat":
            sub.add_argument("--timeout", type=int, default=45)
        else:
            sub.add_argument("--folder", help="Select and verify this absolute local folder in Task mode.")
    commands.add_parser("get").add_argument("job_id")
    commands.add_parser("stop").add_argument("job_id")
    commands.add_parser("detach").add_argument("job_id")
    commands.add_parser("confirm-task-onboarding").add_argument("job_id")
    args = parser.parse_args()
    try:
        if args.command == "status":
            result = status()
        elif args.command == "models":
            result = list_models()
        elif args.command == "quota":
            result = get_quota()
        elif args.command == "authorize":
            result = authorize()
        elif args.command == "shutdown":
            result = shutdown(args.force)
        elif args.command == "get":
            result = get_job(args.job_id)
        elif args.command == "stop":
            result = stop_job(args.job_id)
        elif args.command == "detach":
            result = detach_job(args.job_id)
        elif args.command == "confirm-task-onboarding":
            result = confirm_task_onboarding(args.job_id)
        else:
            prompt = args.prompt if args.prompt is not None else args.prompt_file.read_text(encoding="utf-8-sig")
            result = (chat(prompt, args.timeout, model=args.model, reasoning_effort=args.reasoning_effort)
                      if args.command == "chat" else start("task", prompt, args.model, args.reasoning_effort, folder=args.folder, scope=args.scope))
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
        result = {"status": "error", "message": str(error)}
    print(json.dumps(result, ensure_ascii=False))
    if result.get("status") in {"error", "failed"}:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
