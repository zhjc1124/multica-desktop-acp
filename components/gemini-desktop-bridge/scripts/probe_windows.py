"""Read-only inventory of the Gemini windows on the isolated desktop.

The probe answers one question: does the Gemini process offer a second
conversation surface besides the single window the bridge drives today?
It lists every visible top-level window of the Gemini process on the
isolated desktop and, for each main-size window, reads the UI Automation
tree once and summarises it. It never clicks, focuses, navigates, starts
the app, or drives a turn.

Usage:
    py -3 -X utf8 scripts/probe_windows.py --output probe-windows.json

Run it while no Gemini turn is running: reading a tree is extra load on
the same UI Automation client the bridge uses.

Output file: one object per window, with the fields

    handle, title, pid, class, rect   window identity and position
    bridge_window                     true for the window the bridge drives
    tree_read                         whether the control tree was read
    node_count                        number of nodes in the tree
    conversation_documents            Document nodes whose value is a
                                      conversation URL
    conversation_refs                 those URLs, with the last path
                                      segment cut to its first six characters
    has_input_control                 an input control the bridge's composer
                                      lookup accepts is present
    busy, error                       a turn is in progress; why the tree
                                      could not be read

How to read the result:

    Measured                                          Meaning
    ---------------------------------------------------------------------------
    A window other than the bridge window has         A second conversation
    conversation_documents >= 1 and                   surface exists in the
    has_input_control: true                           same process. Driving it
                                                      needs a bridge that
                                                      addresses windows by
                                                      handle; that is a
                                                      separate design.

    Such a window has has_input_control: true         A surface without a
    and conversation_documents: 0                     conversation yet, or one
                                                      still loading. Repeat the
                                                      probe while a second
                                                      window is open by hand.

    No other window has an input control              The second window is a
                                                      helper surface; one
                                                      process has one
                                                      conversation surface.
                                                      One window, one turn at
                                                      a time stays the rule.

Refusal conditions (exit code 2, nothing is launched):
    * the isolated desktop is the visible input desktop;
    * the bridge state directory holds an unfinished job (a missing state
      directory counts as no job).

Exit codes:
    0   ran and wrote the output file;
    2   refused before launching anything (see above);
    3   ran, but the worker found no window or reported an error (message on
        stderr);
    1   unexpected error.
"""

import argparse
import json
import sys
from pathlib import Path

# The probe reuses the bridge's own isolation and one-shot worker code.
PLUGIN = Path(__file__).resolve().parent.parent / "plugins" / "gemini-desktop-bridge"
if str(PLUGIN) not in sys.path:
    sys.path.insert(0, str(PLUGIN))

from isolation import DESKTOP_NAME, IsolatedDesktop, input_desktop_name  # noqa: E402
from server import STATE, VERSION, DesktopError, _worker_oneshot, active_job  # noqa: E402


def cut_conversation_ref(url):
    """Keep scheme, host and path; cut the last path segment to six characters.

    The full conversation id is account history, not probe evidence: the
    shortened reference is enough to tell two conversations apart.
    """
    text = str(url or "")
    scheme, separator, rest = text.partition("://")
    if not separator:
        return text
    host, slash, path_part = rest.partition("/")
    if not slash or not path_part:
        return text
    segments = path_part.split("/")
    segments[-1] = segments[-1][:6]
    return scheme + "://" + host + "/" + "/".join(segments)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Read-only inventory of the Gemini windows on the isolated desktop.")
    parser.add_argument("--output", required=True, help="path of the JSON report to write")
    args = parser.parse_args(argv)

    try:
        if input_desktop_name() == DESKTOP_NAME:
            print("Refusing: the isolated desktop is the visible input desktop. Nothing was launched.", file=sys.stderr)
            return 2
        if active_job() is not None:
            print("Refusing: a bridge job is still unfinished. Run the probe while no Gemini turn is running. Nothing was launched.", file=sys.stderr)
            return 2
    except Exception as error:
        print(f"Probe failed before launch: {error}", file=sys.stderr)
        return 1

    try:
        STATE.mkdir(parents=True, exist_ok=True)
        desk = IsolatedDesktop()
    except Exception as error:
        print(f"Probe failed to open the isolated desktop: {error}", file=sys.stderr)
        return 1

    try:
        with desk:
            # The same one-shot request/result path the bridge uses for its
            # actions; it never starts the app when none is running.
            reply = _worker_oneshot(desk, "list_windows", {})
    except DesktopError as error:
        print(f"Probe worker failed: {error}", file=sys.stderr)
        return 3
    except Exception as error:
        print(f"Probe failed: {error}", file=sys.stderr)
        return 1

    if not isinstance(reply, dict) or reply.get("status") != "ok":
        message = reply.get("message") if isinstance(reply, dict) else None
        print(f"Probe worker reported an error: {message or reply}", file=sys.stderr)
        return 3
    windows = reply.get("windows") or []
    if not windows:
        print("No Gemini window was found on the isolated desktop.", file=sys.stderr)
        return 3

    for window in windows:
        window["conversation_refs"] = [cut_conversation_ref(url) for url in window.get("conversation_refs") or []]
    report = {
        "desktop": DESKTOP_NAME,
        "bridge_version": VERSION,
        "active_job": False,
        "windows": windows,
    }
    try:
        output = Path(args.output)
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except OSError as error:
        print(f"Probe could not write the report: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())