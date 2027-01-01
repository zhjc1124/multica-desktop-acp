"""Interleave probe: can a second turn be submitted and finished while the
first one is still generating?

The bridge drives one conversation at a time. This probe measures the facts a
single-window, multi-conversation design depends on, and records the raw answer
of the worker's own poll while the second turn is generating:

    1. submit_b_while_a_running   a second turn is accepted while the first one
                                  generates and holds its own conversation address
                                  before reaching a terminal state; the address may
                                  come from the submit reply or a later poll, and its
                                  source and delay are reported separately;
    2. a_answer_complete          the first turn keeps generating after the view
                                  moved away and finishes completed with its end
                                  marker and no cross-talk; the length ratio against
                                  the control answer is reported for reference only;
    3. poll_a_while_b_busy        the worker's raw reply when the first turn
                                  is polled while the second one generates;
    4. quota_read_while_a_running the worker's raw reply when the quota page is
                                  read while the first turn still generates.

All turns use Task mode and share one folder, matching how the driver submits
(gemini-driver.mjs). The control turn, task A and task B carry distinct scopes
so each opens a fresh conversation. Every turn is registered through start();
task A reaches running through the real get_job() path. Task B bypasses only
the scheduler's "an unfinished job blocks new submissions" gate: its submit
otherwise replays advance() (submitting + expect_checkpoint + job_action), so
the bridge's own submit guards and send checkpoint still apply. Measurement
polls call the worker's poll action through job_action() directly and never the
scheduler's refresh or get_job paths: those release a job whose session address
changed, which would detach the turn under measurement and destroy the evidence.

Each worker action runs under desktop_lock(), the same lock the real path uses.
get_job(), get_quota() and status() take that lock themselves, so the probe does
not hold one long-lived lock; it locks around each manual action and releases
between them. The persistent worker is enabled (GEMINI_BRIDGE_PERSISTENT_WORKER=1)
so a submit returns running within a few seconds instead of waiting for the
whole turn, which is what makes the interleave observable.

Usage:
    py -3 -X utf8 scripts/probe_interleave.py --output probe-interleave.json

The probe writes its own job records to the default bridge state directory and
removes them again when it is done (detaching any turn that is not terminal
first), clears the scope conversation mappings it created, and removes the
temporary folder. The Gemini conversations it creates stay in the app history.

Refusal conditions (exit code 2, nothing is launched, no prompt is sent):
    * the isolated desktop is the visible input desktop;
    * Gemini is open on the main desktop;
    * the default state directory holds a non-terminal job or a pending job;
    * status() does not return ready.

Exit codes:
    0   ran and wrote the report (read gate_pass for the outcome);
    2   refused before launching anything;
    3   ran, but the measurement could not be completed; a partial report is
        still written and "errors" says why;
    1   unexpected error.

Every turn consumes account quota. A run sends three turns: one control turn
alone, then the two interleaved turns. Pass --control-length to reuse an
earlier control answer length and send only the two interleaved turns. Reading
the quota does not consume a prompt.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

# The probe reuses the bridge's own isolation, worker and record code.
SCRIPTS = Path(__file__).resolve().parent
PLUGIN = SCRIPTS.parent / "plugins" / "gemini-desktop-bridge"
for candidate in (PLUGIN, SCRIPTS):
    if str(candidate) not in sys.path:
        sys.path.insert(0, str(candidate))

import isolation  # noqa: E402
import server  # noqa: E402
from probe_windows import cut_conversation_ref  # noqa: E402


POLL_INTERVAL = 2.0
LOCK_TIMEOUT = 30
CONTROL_DEADLINE = 900
ADDRESS_DEADLINE = 240
SECOND_DEADLINE = 420
FIRST_DEADLINE_FACTOR = 3.0

# The worker reports a turn it can no longer verify as status "detached" with
# reason "session_changed"; the raw reply keeps both fields.
POLL_TERMINAL = frozenset({"completed", "failed", "cancelled", "detached",
                           "session_changed", "needs_confirmation", "error"})
SUBMIT_ACCEPTED = frozenset({"running", "completed", "needs_confirmation"})
SETTLED = frozenset({"completed", "failed", "cancelled", "detached"})


class ProbeFailure(Exception):
    """The measurement cannot continue; the reason goes into the report."""


class Turn:
    """One registered turn, as far as the probe tracks it."""

    def __init__(self, job_id, prompt, scope):
        self.job_id = job_id
        self.prompt = prompt
        self.scope = scope
        self.conversation = ""
        self.status = "queued"
        self.answer = ""
        self.message = ""
        self.reason = ""
        # When and from where the conversation address first appeared.
        self.address_source = ""
        self.address_at = None
        self.submitted_at = None

    def adopt(self, reply, source=None):
        if not isinstance(reply, dict):
            return
        if not self.conversation and isinstance(reply.get("conversation"), str) and reply["conversation"]:
            self.conversation = reply["conversation"]
            if source:
                self.address_source = source
                self.address_at = time.monotonic()
        self.status = reply.get("status", self.status)
        if isinstance(reply.get("answer"), str):
            self.answer = reply["answer"]
        if isinstance(reply.get("message"), str):
            self.message = reply["message"]
        if isinstance(reply.get("reason"), str):
            self.reason = reply["reason"]


def long_prompt(marker):
    return ("Write a detailed technical explanation of cache coherence in distributed systems. "
            "Cover the background, the common problems, the typical protocols and their trade-offs. "
            "Use at least 900 words. "
            f"On the last line output exactly this marker and nothing else: {marker}")


def short_prompt(marker):
    return f"Reply with exactly one line containing only: {marker}. Do not output anything else."


def register(prompt, folder, scope):
    """Register a turn through the real start() path (Task mode, folder, scope)."""
    try:
        snapshot = server.start("task", prompt, folder=folder, scope=scope)
    except server.DesktopError as error:
        raise ProbeFailure(f"start() rejected a turn: {error}") from error
    job_id = snapshot.get("job_id")
    if not isinstance(job_id, str):
        raise ProbeFailure("start() returned no job ID.")
    turn = Turn(job_id, prompt, scope)
    turn.adopt(snapshot)
    return turn


def raw_poll(turn):
    """Call the worker's poll action through job_action under the desktop lock.

    The reply is kept as it came back and is never passed through refresh or
    get_job: those release a job whose session address changed. An address the
    turn does not have yet is adopted; a known address is never replaced.
    """
    try:
        job = server.read_job(turn.job_id)
    except server.DesktopError as error:
        return {"status": "error", "message": str(error)}
    if job.get("status") in server.TERMINAL:
        reply = {key: job[key] for key in ("status", "answer", "conversation", "message", "reason") if key in job}
        turn.adopt(reply, source="poll")
        return reply
    try:
        with server.desktop_lock(timeout=LOCK_TIMEOUT):
            reply = server.job_action(job, "poll", prompt=job.get("prompt", ""), mode=job["mode"],
                                      conversation=job.get("conversation", ""))
    except server.UnverifiedConversation as error:
        reply = {"status": "unavailable", "message": str(error)}
    except server.DesktopBusy:
        reply = {"status": "unavailable", "message": "The desktop lock was held by another action."}
    except (RuntimeError, OSError, subprocess.SubprocessError, server.DesktopError) as error:
        reply = {"status": "error", "message": str(error)}
    if not isinstance(reply, dict):
        reply = {"status": "error", "message": "The worker returned no object."}
    turn.adopt(reply, source="poll")
    return reply


def poll_until_terminal(turn, deadline_seconds, interval):
    deadline = time.monotonic() + deadline_seconds
    while True:
        reply = raw_poll(turn)
        if reply.get("status") in POLL_TERMINAL or time.monotonic() >= deadline:
            return reply
        time.sleep(interval)


def progress_to_running(turn, deadline_seconds, interval):
    """Advance a freshly registered turn through the real get_job() path until
    it is running and its conversation address is known."""
    deadline = time.monotonic() + deadline_seconds
    while True:
        snapshot = server.get_job(turn.job_id)
        turn.adopt(snapshot)
        # public_job() does not expose the conversation address; it lives in the
        # record that get_job()'s refresh path persists.
        try:
            record = server.read_job(turn.job_id)
            if record.get("conversation"):
                turn.conversation = record["conversation"]
        except server.DesktopError:
            pass
        if turn.status == "running" and turn.conversation:
            return snapshot
        if turn.status in POLL_TERMINAL or time.monotonic() >= deadline:
            return snapshot
        time.sleep(interval)


def submit_second(turn):
    """Replay advance()'s submit portion for B, without its serial queue gate.

    Under the desktop lock: mark submitting + expect_checkpoint and save, call
    job_action(submit) (which keeps the bridge's address check and send
    checkpoint), then handle and save the result exactly as advance() does.
    """
    with server.desktop_lock(timeout=LOCK_TIMEOUT):
        with server.queue_lock():
            job = server.read_job(turn.job_id)
            job["status"] = "submitting"
            job["expect_checkpoint"] = True
            server.save_job(job)
        turn.submitted_at = time.monotonic()
        try:
            result = server.job_action(job, "submit", mode=job["mode"], prompt=job["prompt"])
        except (RuntimeError, subprocess.SubprocessError, OSError) as error:
            result = {"status": "submission_unknown", "message": str(error)}
        except server.DesktopError as error:
            result = {"status": "error", "message": str(error)}
        if result.get("status") == "error":
            result["status"] = "failed"
        job.update(result)
        if job["status"] in server.TERMINAL:
            job.pop("prompt", None)
        with server.queue_lock():
            server.save_job(job)
    turn.adopt(job, source="submit")
    return job


def raw_summary(reply):
    if not isinstance(reply, dict):
        return {"status": "", "reason": "", "message": ""}
    return {"status": reply.get("status", ""), "reason": reply.get("reason", ""),
            "message": reply.get("message", "")}


def marker_present(answer, marker):
    return isinstance(answer, str) and marker in answer


def marker_is_last_line(answer, marker):
    if not isinstance(answer, str):
        return False
    lines = [line.strip() for line in answer.splitlines() if line.strip()]
    return bool(lines) and lines[-1] == marker


def length_ratio(answer, baseline):
    if not baseline or not isinstance(answer, str):
        return 0.0
    return round(len(answer) / baseline, 4)


def cleanup(turns, folder, report):
    """Detach any turn that is not terminal, then remove the probe's records,
    checkpoints and scope mappings, and the temporary folder."""
    detached = []
    for turn in turns:
        if turn.status not in SETTLED:
            try:
                server.detach_job(turn.job_id)
                detached.append(turn.job_id)
            except Exception as error:  # the report keeps the reason; the run is over
                report["errors"].append(f"Could not detach {turn.job_id}: {error}")
    if detached:
        report["detached_before_cleanup"] = detached
    removed = []
    for turn in turns:
        for path in (server.job_file(turn.job_id), server.pending_file(turn.job_id),
                     server.checkpoint_file(turn.job_id)):
            try:
                if path.exists():
                    path.unlink()
                    removed.append(path.name)
            except OSError as error:
                report["errors"].append(f"Could not remove {path.name}: {error}")
        try:
            server.clear_scope_conversation(turn.scope)
        except Exception as error:
            report["errors"].append(f"Could not clear scope {turn.scope}: {error}")
    report["state_records_removed"] = removed
    if folder:
        try:
            shutil.rmtree(folder, ignore_errors=True)
        except OSError as error:
            report["errors"].append(f"Could not remove the temporary folder: {error}")


def measure(report, turns, marker_a, marker_b, control_length, interval, folder):
    control = report["control"]
    interleave = report["interleave"]
    scope_c = "probe-control-" + uuid.uuid4().hex[:8]
    scope_a = "probe-a-" + uuid.uuid4().hex[:8]
    scope_b = "probe-b-" + uuid.uuid4().hex[:8]

    # Step 1: control turn alone, to baseline the answer length and duration.
    if control_length is None:
        control_started = time.monotonic()
        baseline_turn = register(long_prompt(marker_a), folder, scope_c)
        turns.append(baseline_turn)
        reply = poll_until_terminal(baseline_turn, CONTROL_DEADLINE, interval)
        control_seconds = time.monotonic() - control_started
        if reply.get("status") != "completed" or not baseline_turn.answer.strip():
            raise ProbeFailure("The control turn did not complete "
                               f"({reply.get('status')}: {reply.get('message', '')}).")
        baseline = len(baseline_turn.answer)
        control.update(measured=True, status="completed", answer_length=baseline,
                       marker_present=marker_present(baseline_turn.answer, marker_a),
                       marker_is_last_line=marker_is_last_line(baseline_turn.answer, marker_a),
                       duration_seconds=round(control_seconds, 1))
    else:
        baseline = int(control_length)
        control_seconds = None
        control.update(measured=False, provided_length=baseline)
    if baseline <= 0:
        raise ProbeFailure("The control answer is empty; completeness cannot be measured.")

    # Step 2: submit task A through the real path, wait for running + address.
    first = register(long_prompt(marker_a), folder, scope_a)
    turns.append(first)
    a_started = time.monotonic()
    before = progress_to_running(first, ADDRESS_DEADLINE, interval)
    interleave["a_status_after_submit"] = first.status
    interleave["a_status_before_b"] = before.get("status", "")
    interleave["a_conversation_ref"] = cut_conversation_ref(first.conversation)
    interleave["a_address_captured"] = bool(first.conversation)
    if first.status != "running" or not first.conversation:
        raise ProbeFailure("Task A was not running with a conversation address when task B was about "
                           f"to be submitted ({first.status}: {first.message}); the premise cannot be measured.")

    # Step 3: submit task B, bypassing only the serial queue gate.
    second = register(short_prompt(marker_b), folder, scope_b)
    turns.append(second)
    submit_second(second)
    interleave["b_status_after_submit"] = second.status
    interleave["b_message"] = second.message
    interleave["b_address_at_submit"] = cut_conversation_ref(second.conversation)
    b_accepted = second.status in SUBMIT_ACCEPTED

    # Step 4: one raw poll of A while B has only just been sent.
    if b_accepted and second.status == "running":
        busy_reply = raw_poll(first)
        report["poll_a_while_b_busy"] = raw_summary(busy_reply)
    else:
        report["poll_a_while_b_busy"] = {
            "status": "not_observed", "reason": "",
            "message": "Task B was not accepted as running while task A generated; "
                       "there was no second generating turn to poll task A against."}

    # Step 5: poll B to terminal (B is the visible conversation now). The address
    # may first appear in a poll rather than in the submit reply, so premise 1 is
    # judged from the address B holds before/at terminal, not from submit alone.
    if b_accepted:
        second_final = poll_until_terminal(second, SECOND_DEADLINE, interval)
        interleave["b_final_status"] = second_final.get("status", "")
    else:
        interleave["b_final_status"] = second.status
    interleave["b_answer"] = second.answer
    interleave["b_marker_present"] = marker_present(second.answer, marker_b)
    interleave["b_conversation_ref"] = cut_conversation_ref(second.conversation)
    report["b_address_source"] = second.address_source
    report["b_address_delay_seconds"] = (
        round(second.address_at - second.submitted_at, 2)
        if second.address_at is not None and second.submitted_at is not None else None)
    report["submit_b_while_a_running"] = bool(
        b_accepted and second.conversation and second.conversation != first.conversation)

    # Step 6: read the quota once while A may still generate in the background.
    elapsed = time.monotonic() - a_started
    if control_seconds is not None and elapsed > control_seconds:
        report["quota_read_while_a_running"] = {
            "status": "not_observed", "reason": "",
            "message": "More than the control duration had elapsed since task A started; "
                       "task A was no longer expected to be generating."}
    else:
        try:
            quota_reply = server.get_quota()
        except Exception as error:
            quota_reply = {"status": "error", "message": str(error)}
        report["quota_read_while_a_running"] = raw_summary(quota_reply)

    # Step 7: poll A to terminal through its own address; cap the wait at 3x control.
    first_deadline = (control_seconds * FIRST_DEADLINE_FACTOR) if control_seconds else CONTROL_DEADLINE
    first_final = poll_until_terminal(first, first_deadline, interval)
    timed_out = first_final.get("status") not in POLL_TERMINAL or first.status not in SETTLED
    answer = first.answer
    interleave["a_final_status"] = first_final.get("status", "")
    interleave["a_answer_length"] = len(answer)
    interleave["a_length_ratio"] = length_ratio(answer, baseline)
    interleave["a_marker_present"] = marker_present(answer, marker_a)
    interleave["a_marker_is_last_line"] = marker_is_last_line(answer, marker_a)
    interleave["a_timeout"] = bool(timed_out)
    interleave["no_cross_talk"] = bool(answer and marker_b not in answer
                                       and marker_a not in interleave.get("b_answer", ""))
    # Completeness is judged by the terminal state, the end marker and the absence
    # of cross-talk; the length ratio is reported for reference only.
    report["a_answer_complete"] = bool(
        first_final.get("status") == "completed" and interleave["a_marker_present"]
        and interleave["no_cross_talk"] and not timed_out)

    reasons = []
    if not b_accepted:
        reasons.append("task B was not accepted while task A was generating")
    elif not report["submit_b_while_a_running"]:
        reasons.append("task B was accepted but never exposed a conversation address of its own "
                       "before reaching a terminal state")
    if not report["a_answer_complete"]:
        if timed_out:
            reasons.append("task A did not reach a terminal state within three times the control duration (timeout)")
        elif not interleave.get("a_address_captured"):
            reasons.append("task A never exposed its conversation address, so its answer could not be read back")
        elif first_final.get("status") != "completed":
            reasons.append(f"task A did not finish completed ({first_final.get('status')})")
        elif not interleave["a_marker_present"]:
            reasons.append("task A finished without its end marker")
        else:
            reasons.append("task A's answer showed cross-talk with task B's marker")
    report["gate_pass"] = bool(report["submit_b_while_a_running"] and report["a_answer_complete"])
    report["gate_reason"] = "both premises hold" if not reasons else "; ".join(reasons)


def run_probe(control_length=None, interval=POLL_INTERVAL):
    started = time.monotonic()
    marker_a = "END-A-" + uuid.uuid4().hex[:8]
    marker_b = "OK-B-" + uuid.uuid4().hex[:8]
    turns = []
    folder = tempfile.mkdtemp(prefix="gemini-interleave-")
    report = {
        "desktop": isolation.DESKTOP_NAME,
        "bridge_version": server.VERSION,
        "mode": "task",
        "folder": folder,
        "control": {},
        "interleave": {},
        "submit_b_while_a_running": False,
        "b_address_source": "",
        "b_address_delay_seconds": None,
        "a_answer_complete": False,
        "poll_a_while_b_busy": {},
        "quota_read_while_a_running": {},
        "gate_pass": False,
        "gate_reason": "",
        "notes": [
            "poll_a_while_b_busy is the worker's raw poll reply. A session the worker can no "
            "longer verify comes back as status 'detached' with reason 'session_changed'.",
            "Turns are registered through start(); task A reaches running through get_job(). "
            "Task B bypasses only the scheduler's serial queue gate, replaying advance()'s submit guards.",
            "Measurement polling uses job_action's raw poll, never refresh or get_job, which would "
            "release the session under measurement.",
            "All turns use Task mode and share one folder; scopes are distinct so each opens a fresh conversation.",
        ],
        "errors": [],
    }
    try:
        measure(report, turns, marker_a, marker_b, control_length, interval, folder)
        code = 0
    except ProbeFailure as failure:
        report["errors"].append(str(failure))
        code = 3
    except Exception as error:
        report["errors"].append(f"Unexpected probe failure: {error}")
        code = 3
    finally:
        try:
            cleanup(turns, folder, report)
        except Exception as error:
            report["errors"].append(f"Cleanup failed: {error}")
        report["duration_seconds"] = round(time.monotonic() - started, 1)
    return report, code


def precheck():
    """Return None when the probe may run, otherwise a refusal reason."""
    if isolation.input_desktop_name() == isolation.DESKTOP_NAME:
        return "the isolated desktop is the visible input desktop"
    if isolation.gemini_windows("Default"):
        return "Gemini is open on the main desktop"
    if server.active_job() is not None:
        return "a bridge job is still unfinished"
    with server.queue_lock():
        if server.waiting_jobs():
            return "a bridge job is still queued"
    state = server.status()
    if state.get("status") != "ready":
        return f"status() is not ready ({state.get('status')}: {state.get('message', '')})"
    return None


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Measure whether a second Gemini turn can run while the first one generates.")
    parser.add_argument("--output", required=True, help="path of the JSON report to write")
    parser.add_argument("--control-length", type=int, default=None,
                        help="reuse this control answer length instead of running the control turn")
    parser.add_argument("--poll-interval", type=float, default=POLL_INTERVAL,
                        help="seconds between two polls of a generating turn")
    args = parser.parse_args(argv)

    # Use the same persistent worker as the resident bridge so a submit returns
    # running quickly instead of waiting for the whole turn.
    os.environ["GEMINI_BRIDGE_PERSISTENT_WORKER"] = "1"

    try:
        reason = precheck()
    except Exception as error:
        print(f"Probe failed before launch: {error}", file=sys.stderr)
        return 1
    if reason:
        print(f"Refusing: {reason}. Nothing was launched.", file=sys.stderr)
        return 2

    try:
        server.STATE.mkdir(parents=True, exist_ok=True)
        report, code = run_probe(args.control_length, args.poll_interval)
    except Exception as error:
        print(f"Probe failed: {error}", file=sys.stderr)
        return 1

    try:
        output = Path(args.output)
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except OSError as error:
        print(f"Probe could not write the report: {error}", file=sys.stderr)
        return 1
    return code


if __name__ == "__main__":
    sys.exit(main())