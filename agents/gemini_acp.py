"""[DEPRECATED] Legacy Python ACP adapter for Gemini Desktop.

Use `scripts/gemini-acp.cmd` (running `harness/acp-runtime.mjs --driver gemini`)
for production runs: it provides concurrency, quota guard, Gemini Assist,
context delta, and Multica issue bridge support.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import uuid


ROOT = Path(__file__).resolve().parents[1]
BRIDGE = Path(os.environ.get(
    "GEMINI_DESKTOP_BRIDGE_DIR",
    str(ROOT / "components" / "gemini-desktop-bridge" / "plugins" / "gemini-desktop-bridge"),
))
COMMAND = BRIDGE / "gemini-desktop.cmd"
TERMINAL_STATES = {"completed", "failed", "cancelled", "detached"}
SESSIONS = {}
ACTIVE = {}
LOCK = threading.Lock()
WRITE_LOCK = threading.Lock()


def bridge(*args, timeout=30):
    if not COMMAND.is_file():
        raise RuntimeError(f"Gemini bridge command was not found: {COMMAND}")
    completed = subprocess.run(
        ["cmd.exe", "/d", "/c", str(COMMAND), *map(str, args)],
        cwd=str(BRIDGE), capture_output=True, text=True, encoding="utf-8",
        errors="replace", timeout=timeout, check=False,
    )
    lines = [line for line in completed.stdout.splitlines() if line.strip()]
    if completed.returncode or not lines:
        reason = completed.stderr.strip() or completed.stdout.strip() or f"exit code {completed.returncode}"
        raise RuntimeError(f"Gemini bridge failed: {reason}")
    try:
        result = json.loads(lines[-1])
    except json.JSONDecodeError as error:
        raise RuntimeError("Gemini bridge returned invalid JSON.") from error
    if not isinstance(result, dict):
        raise RuntimeError("Gemini bridge returned an invalid result.")
    return result


def send(message):
    with WRITE_LOCK:
        sys.stdout.write(json.dumps(message, ensure_ascii=True) + "\n")
        sys.stdout.flush()


def error(request_id, code, message):
    send({"jsonrpc": "2.0", "id": request_id,
          "error": {"code": code, "message": str(message)}})


def text_from_prompt(content):
    if not isinstance(content, list):
        raise ValueError("ACP prompt content must be a list.")
    chunks = []
    for item in content:
        if not isinstance(item, dict):
            raise ValueError("ACP prompt blocks must be objects.")
        if item.get("type") == "text":
            chunks.append(str(item.get("text", "")))
        elif item.get("type") == "resource":
            resource = item.get("resource", {})
            if not isinstance(resource, dict) or not isinstance(resource.get("text"), str):
                raise ValueError("Only text resources are supported.")
            chunks.append(resource["text"])
        else:
            raise ValueError("Gemini ACP adapter currently accepts text prompt blocks.")
    prompt = "\n".join(chunks).strip()
    if not prompt:
        raise ValueError("Prompt is empty.")
    return prompt


def prompt_worker(request_id, session_id, prompt, session, cancellation):
    prompt_file = ROOT / "work" / f"gemini-{uuid.uuid4().hex}.txt"
    try:
        prompt_file.parent.mkdir(parents=True, exist_ok=True)
        cwd = session["cwd"]
        model = session["model"]
        effort = session["effort"]
        folder = ""
        if cwd:
            if not Path(cwd).is_absolute():
                raise ValueError("Gemini Task requires an absolute workspace folder in session/new (cwd).")
            workspace = Path(os.path.abspath(cwd))
            if not workspace.is_dir():
                raise ValueError(f"Gemini Task workspace folder does not exist: {workspace}")
            folder = str(workspace)
        prompt = (
            "Never run PowerShell, shell commands, tests, builds, or any other local execution. "
            "You may read and write files inside the attached folder only; executing commands is "
            "forbidden, and execution-dependent results must be reported as unverified."
            + (f"\n\nUse this local workspace folder for file operations: {folder}" if folder else "")
            + f"\n\n{prompt}"
        )
        prompt_file.write_text(prompt, encoding="utf-8")
        try:
            args = ["task", "--prompt-file", str(prompt_file)]
            if folder:
                args.extend(["--folder", folder])
            if model and model != "auto":
                args.extend(["--model", model])
            if effort and effort != "auto":
                args.extend(["--reasoning-effort", effort])
            state = bridge(*args, timeout=90)
        finally:
            prompt_file.unlink(missing_ok=True)

        job_id = state.get("job_id")
        if not job_id:
            raise RuntimeError(f"Gemini task did not return a job ID: {state}")
        with LOCK:
            active = ACTIVE.get(session_id)
            if active is None:
                return
            active["job_id"] = job_id
            if active["cancelled"]:
                cancellation.set()

        while state.get("status") not in TERMINAL_STATES:
            if state.get("status") == "needs_confirmation":
                raise RuntimeError(
                    f"Gemini Task {job_id} requires confirmation. Review the request in Gemini. "
                    f"For first-use onboarding only, run 'gemini-desktop.cmd confirm-task-onboarding {job_id}'."
                )
            if cancellation.is_set():
                state = bridge("stop", job_id, timeout=60)
                if state.get("status") in TERMINAL_STATES:
                    break
            cancellation.wait(2)
            state = bridge("get", job_id, timeout=60)

        if state.get("status") == "cancelled":
            result = {"stopReason": "cancelled"}
        elif state.get("status") != "completed":
            detail = state.get("message") or state.get("reason") or state.get("status")
            raise RuntimeError(f"Gemini task ended without a completed answer: {detail}")
        else:
            answer = state.get("answer")
            if not isinstance(answer, str):
                raise RuntimeError("Gemini completed without a text answer.")
            send({"jsonrpc": "2.0", "method": "session/update",
                  "params": {"sessionId": session_id, "update": {
                      "sessionUpdate": "agent_message_chunk",
                      "content": {"type": "text", "text": answer}}}})
            result = {"stopReason": "end_turn"}
        send({"jsonrpc": "2.0", "id": request_id, "result": result})
    except Exception as exc:
        error(request_id, -32603, exc)
    finally:
        prompt_file.unlink(missing_ok=True)
        with LOCK:
            ACTIVE.pop(session_id, None)


def config_options(session):
    return [
        {"id": "model", "name": "Gemini model", "category": "model", "type": "select",
         "currentValue": session["model"], "options": [
             {"value": value, "name": name} for value, name in (
                 ("auto", "Automatic"), ("helium", "Everyday"),
                 ("neon", "Deep"), ("carbon", "Complex"))]},
        {"id": "effort", "name": "Reasoning mode", "category": "thought_level", "type": "select",
         "currentValue": session["effort"], "options": [
             {"value": value, "name": name} for value, name in (
                 ("auto", "Automatic"), ("everyday", "Everyday"),
                 ("deep", "Deep"), ("complex", "Complex"))]},
    ]


def handle(request):
    request_id = request.get("id")
    method = request.get("method")
    params = request.get("params") or {}
    if not isinstance(params, dict):
        error(request_id, -32602, "Request params must be an object.")
        return

    if method == "initialize":
        send({"jsonrpc": "2.0", "id": request_id, "result": {
            "protocolVersion": 1,
            "agentCapabilities": {"loadSession": False,
                                  "promptCapabilities": {"image": False, "audio": False,
                                                         "embeddedContext": False}},
            "agentInfo": {"name": "gemini-desktop-acp", "version": "0.1.0"}}})
    elif method == "session/new":
        cwd = params.get("cwd", "")
        if not isinstance(cwd, str):
            error(request_id, -32602, "Session cwd must be a string.")
            return
        session_id = "gemini-" + uuid.uuid4().hex
        session = {"cwd": cwd, "model": "auto", "effort": "auto"}
        with LOCK:
            SESSIONS[session_id] = session
        send({"jsonrpc": "2.0", "id": request_id, "result": {
            "sessionId": session_id, "configOptions": config_options(session)}})
    elif method == "session/set_config_option":
        session_id = params.get("sessionId")
        config_id = params.get("configId")
        value = params.get("value")
        model_values = {"auto", "helium", "neon", "carbon"}
        effort_values = {"auto", "everyday", "deep", "complex"}
        with LOCK:
            session = SESSIONS.get(session_id)
            if not session:
                error(request_id, -32602, "Unknown session.")
                return
            if config_id == "model" and isinstance(value, str) and value in model_values:
                session["model"] = value
            elif config_id in {"effort", "reasoning_effort"} and isinstance(value, str) and value in effort_values:
                session["effort"] = value
            else:
                error(request_id, -32602, "Unsupported Gemini model or reasoning option.")
                return
            options = config_options(session)
        send({"jsonrpc": "2.0", "id": request_id, "result": {}})
        send({"jsonrpc": "2.0", "method": "session/update", "params": {
            "sessionId": session_id,
            "update": {"sessionUpdate": "config_option_update", "configOptions": options}}})
    elif method == "session/prompt":
        session_id = params.get("sessionId")
        try:
            prompt = text_from_prompt(params.get("prompt"))
        except ValueError as exc:
            error(request_id, -32602, exc)
            return
        with LOCK:
            if session_id not in SESSIONS:
                error(request_id, -32602, "Unknown session.")
                return
            if session_id in ACTIVE:
                error(request_id, -32600, "This Gemini session already has an active prompt.")
                return
            session = dict(SESSIONS[session_id])
            cancellation = threading.Event()
            ACTIVE[session_id] = {"job_id": None, "cancelled": False,
                                  "event": cancellation, "thread": None}
        thread = threading.Thread(
            target=prompt_worker,
            args=(request_id, session_id, prompt, session, cancellation),
            daemon=True,
        )
        with LOCK:
            ACTIVE[session_id]["thread"] = thread
        thread.start()
    elif method == "session/cancel":
        with LOCK:
            active = ACTIVE.get(params.get("sessionId"))
            if active:
                active["cancelled"] = True
                active["event"].set()
        send({"jsonrpc": "2.0", "id": request_id, "result": {}})
    elif method == "session/set_model":
        session_id = params.get("sessionId")
        model = params.get("modelId")
        with LOCK:
            session = SESSIONS.get(session_id)
            if not session:
                error(request_id, -32602, "Unknown session.")
                return
            if not isinstance(model, str) or model not in {"auto", "helium", "neon", "carbon"}:
                error(request_id, -32602, "Unsupported Gemini model.")
                return
            session["model"] = model
            options = config_options(session)
        send({"jsonrpc": "2.0", "id": request_id, "result": {}})
        send({"jsonrpc": "2.0", "method": "session/update", "params": {
            "sessionId": session_id,
            "update": {"sessionUpdate": "config_option_update", "configOptions": options}}})
    elif method == "session/set_mode":
        send({"jsonrpc": "2.0", "id": request_id, "result": {}})
    elif method == "session/close":
        session_id = params.get("sessionId")
        with LOCK:
            if session_id in ACTIVE:
                error(request_id, -32600, "Cannot close a session while a prompt is active.")
                return
            SESSIONS.pop(session_id, None)
        send({"jsonrpc": "2.0", "id": request_id, "result": {}})
    elif method:
        error(request_id, -32601, f"Unsupported ACP method: {method}")


def main():
    print("[DEPRECATED] agents/gemini_acp.py is legacy; use scripts/gemini-acp.cmd instead.", file=sys.stderr, flush=True)
    if os.name != "nt":
        raise SystemExit("Gemini Desktop ACP adapter requires Windows.")
    for line in sys.stdin:
        try:
            request = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if isinstance(request, dict):
            handle(request)


if __name__ == "__main__":
    main()




