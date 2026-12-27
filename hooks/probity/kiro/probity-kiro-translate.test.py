#!/usr/bin/env python3
"""Tests for the Probity<->Kiro pending-action translator (`event` mode).

Run: python3 hooks/probity/kiro/probity-kiro-translate.test.py

The invariant: a Kiro `insert` adds text to an *existing* file, so translating
it to a Claude `Write` of only the introduced text tells Probity the whole
file became that text — content rules (e.g. the glossary guard) then read
every existing term as "removed". The pending write hasn't run yet, so the
file on disk is the pre-write state and the true result is reconstructable.
"""
import importlib.util
import io
import json
import os
import pathlib
import sys
import tempfile

_HERE = pathlib.Path(__file__).parent
_spec = importlib.util.spec_from_file_location(
    "kiro_translate", _HERE / "probity-kiro-translate.py"
)
translate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(translate)

failures = []


def check(name, condition):
    print(f"  {'ok' if condition else 'FAIL'}: {name}")
    if not condition:
        failures.append(name)


def run_event(event):
    old_in, old_out = sys.stdin, sys.stdout
    sys.stdin, sys.stdout = io.StringIO(json.dumps(event)), io.StringIO()
    try:
        translate.cmd_event()
        return sys.stdout.getvalue()
    finally:
        sys.stdin, sys.stdout = old_in, old_out


with tempfile.TemporaryDirectory() as d:
    path = os.path.join(d, "GLOSSARY.md")
    with open(path, "w", encoding="utf-8") as f:
        f.write("# Glossary\n\n## Existing Term\n\nA definition.\n")

    # An insert that appends a new term.
    out = run_event({
        "tool_name": "fs_write",
        "tool_input": {"command": "insert", "path": path,
                       "content": "\n## New Term\n\nAnother definition.\n"},
        "cwd": d,
    })
    payload = json.loads(out) if out.strip() else {}
    content = payload.get("tool_input", {}).get("content", "")
    check("insert translates to a Write", payload.get("tool_name") == "Write")
    check("reconstructed content keeps the existing term", "## Existing Term" in content)
    check("reconstructed content includes the inserted term", "## New Term" in content)

    # insert with an explicit line index keeps everything too.
    out = run_event({
        "tool_name": "fs_write",
        "tool_input": {"command": "insert", "path": path, "insertLine": 1,
                       "content": "inserted-line\n"},
        "cwd": d,
    })
    content = json.loads(out)["tool_input"]["content"] if out.strip() else ""
    check("line-indexed insert keeps existing content", "## Existing Term" in content and "inserted-line" in content)

    # create still carries the whole-file content through unchanged.
    out = run_event({
        "tool_name": "fs_write",
        "tool_input": {"command": "create", "path": os.path.join(d, "new.txt"),
                       "content": "whole file"},
        "cwd": d,
    })
    check("create passes full content as a Write",
          json.loads(out)["tool_input"]["content"] == "whole file")

    # strReplace still maps to an Edit (unchanged).
    out = run_event({
        "tool_name": "fs_write",
        "tool_input": {"command": "strReplace", "path": path, "oldStr": "a", "newStr": "b"},
        "cwd": d,
    })
    check("strReplace maps to Edit", json.loads(out)["tool_name"] == "Edit")

# --- kiro-cli 3.x (V3 engine) tool names, issue #176 ----------------------
with tempfile.TemporaryDirectory() as d:
    path = os.path.join(d, "Thing.kt")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("class Thing\n")

    out = json.loads(run_event({
        "hook_event_name": "PreToolUse", "session_id": "s", "cwd": d,
        "tool_name": "fs_write", "tool_input": {"path": path, "text": "class Thing(val x: Int)\n"},
    }))
    check("V3 fs_write maps to a Write of its text",
          out["tool_name"] == "Write" and out["tool_input"] == {"file_path": path, "content": "class Thing(val x: Int)\n"})

    out = json.loads(run_event({
        "hook_event_name": "PreToolUse", "session_id": "s", "cwd": d,
        "tool_name": "str_replace",
        "tool_input": {"path": path, "oldStr": "Thing", "newStr": "Other", "replace_all": True},
    }))
    check("V3 str_replace maps to an Edit with replace_all",
          out["tool_name"] == "Edit" and out["tool_input"] == {
              "file_path": path, "old_string": "Thing", "new_string": "Other", "replace_all": True})

    out = json.loads(run_event({
        "hook_event_name": "PreToolUse", "session_id": "s", "cwd": d,
        "tool_name": "fs_append", "tool_input": {"path": path, "text": "fun go() = 1\n"},
    }))
    check("V3 fs_append maps to a Write of the existing content plus the text",
          out["tool_name"] == "Write" and out["tool_input"]["content"] == "class Thing\nfun go() = 1\n")

    out = json.loads(run_event({
        "hook_event_name": "PreToolUse", "session_id": "s", "cwd": d,
        "tool_name": "fs_append", "tool_input": {"path": os.path.join(d, "New.kt"), "text": "x\n"},
    }))
    check("V3 fs_append to a new file writes just the text", out["tool_input"]["content"] == "x\n")

    out = json.loads(run_event({
        "hook_event_name": "PreToolUse", "session_id": "s", "cwd": d,
        "tool_name": "execute_bash",
        "tool_input": {"command": "git commit -m x", "cwd": d, "description": "commit", "run_in_background": False, "timeout": 60},
    }))
    check("V3 execute_bash maps to Bash, keeping the Kiro session for the shim's log",
          out == {"tool_name": "Bash", "tool_input": {"command": "git commit -m x"}, "cwd": d, "session_id": "s"})

    for tool in ("read_file", "grep_search", "file_search"):
        check(f"V3 {tool} is not judged", run_event({"tool_name": tool, "tool_input": {"path": path}, "cwd": d}) == "")


def run_transcript_path(event, home):
    old_in, old_out, old_home = sys.stdin, sys.stdout, os.environ.get("HOME")
    old_session = os.environ.pop("KIRO_SESSION_ID", None)
    sys.stdin, sys.stdout = io.StringIO(json.dumps(event)), io.StringIO()
    os.environ["HOME"] = home
    try:
        translate.cmd_transcript_path()
        return sys.stdout.getvalue()
    finally:
        sys.stdin, sys.stdout = old_in, old_out
        if old_home is not None:
            os.environ["HOME"] = old_home
        if old_session is not None:
            os.environ["KIRO_SESSION_ID"] = old_session


with tempfile.TemporaryDirectory() as home:
    v3 = os.path.join(home, ".kiro", "sessions", "5c3b8f6213d4a67e", "sess_abc-123")
    os.makedirs(v3)
    with open(os.path.join(v3, "messages.jsonl"), "w") as handle:
        handle.write("{}\n")
    check("a V3 session is found by the event's session_id",
          run_transcript_path({"session_id": "sess_abc-123"}, home) == os.path.join(v3, "messages.jsonl"))
    check("a V3 session is found when session_id lacks the sess_ prefix",
          run_transcript_path({"session_id": "abc-123"}, home) == os.path.join(v3, "messages.jsonl"))
    v2 = os.path.join(home, ".kiro", "sessions", "cli")
    os.makedirs(v2)
    with open(os.path.join(v2, "old-id.jsonl"), "w") as handle:
        handle.write("{}\n")
    check("a V2 session is still found", run_transcript_path({"session_id": "old-id"}, home) == os.path.join(v2, "old-id.jsonl"))
    check("an unknown session gives no path", run_transcript_path({"session_id": "nope"}, home) == "")
    check("a session id cannot climb out of the sessions folder",
          run_transcript_path({"session_id": "../../etc"}, home) == "")

# --- Review of #176: the rest of kiro-cli 3.x's write and shell tools ----
def run_event_code(event):
    old_in, old_out = sys.stdin, sys.stdout
    sys.stdin, sys.stdout = io.StringIO(json.dumps(event)), io.StringIO()
    try:
        code = translate.cmd_event()
        return code, sys.stdout.getvalue()
    finally:
        sys.stdin, sys.stdout = old_in, old_out


with tempfile.TemporaryDirectory() as d:
    path = os.path.join(d, "A.kt")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("class A {}")

    code, out = run_event_code({"tool_name": "delete_file", "tool_input": {"targetFile": path, "explanation": "x"}, "cwd": d})
    check("delete_file is judged as an rm", code == 0 and json.loads(out)["tool_input"]["command"] == f"rm -- '{path}'")
    code, out = run_event_code({"tool_name": "control_bash_process", "tool_input": {"action": "start", "command": "git commit -m x", "cwd": d}, "cwd": d})
    check("control_bash_process start is judged as Bash", json.loads(out)["tool_input"]["command"] == "git commit -m x")
    code, out = run_event_code({"tool_name": "control_bash_process", "tool_input": {"action": "stop", "processId": 3}, "cwd": d})
    check("control_bash_process stop is let through", code == 0 and out == "")
    for tool in ("execute_pwsh", "run_command"):
        code, out = run_event_code({"tool_name": tool, "tool_input": {"command": "rm -rf src"}, "cwd": d})
        check(f"{tool} is judged as Bash", json.loads(out)["tool_name"] == "Bash")
    for tool in ("edit_code", "semantic_rename", "smart_relocate", "create_hook"):
        code, out = run_event_code({"tool_name": tool, "tool_input": {"path": path}, "cwd": d})
        check(f"{tool} (a write the shim can't translate) is blocked", code == 2 and "can't judge" in out)

    code, out = run_event_code({"tool_name": "fs_append", "tool_input": {"path": path, "text": "class B {}\n"}, "cwd": d})
    check("fs_append adds the newline Kiro adds", json.loads(out)["tool_input"]["content"] == "class A {}\nclass B {}\n")
    with open(os.path.join(d, "bin.dat"), "wb") as handle:
        handle.write(b"\xff\xfe\x00")
    code, out = run_event_code({"tool_name": "fs_append", "tool_input": {"path": os.path.join(d, "bin.dat"), "text": "x"}, "cwd": d})
    check("fs_append to an unreadable file falls back to the text", code == 0 and json.loads(out)["tool_input"]["content"] == "x")

    other = os.path.join(d, "other-tree")
    code, out = run_event_code({"tool_name": "execute_bash", "tool_input": {"command": "sed -i s/a/b/ src/A.kt", "cwd": other}, "cwd": d})
    check("execute_bash is judged in its own cwd", json.loads(out)["cwd"] == other)
    code, out = run_event_code({"tool_name": "str_replace", "tool_input": {"path": path, "oldStr": "a", "newStr": "b", "replace_all": "false"}, "cwd": d})
    check("replace_all is true only when it is true", json.loads(out)["tool_input"]["replace_all"] is False)

with tempfile.TemporaryDirectory() as home:
    for name in ("sess_root", "sess_child"):
        os.makedirs(os.path.join(home, ".kiro", "sessions", "w", name))
        open(os.path.join(home, ".kiro", "sessions", "w", name, "messages.jsonl"), "w").close()
    os.environ["KIRO_SESSION_ID"] = "root"
    old_in, old_out, old_home = sys.stdin, sys.stdout, os.environ.get("HOME")
    sys.stdin, sys.stdout = io.StringIO(json.dumps({"session_id": "sess_child"})), io.StringIO()
    os.environ["HOME"] = home
    try:
        translate.cmd_transcript_path()
        found = sys.stdout.getvalue()
    finally:
        sys.stdin, sys.stdout = old_in, old_out
        os.environ.pop("KIRO_SESSION_ID", None)
        if old_home is not None:
            os.environ["HOME"] = old_home
    check("the event's session_id wins over KIRO_SESSION_ID (a subagent's own history)", found.endswith("sess_child/messages.jsonl"))


# #230: Probity judges an Edit by reading the file and applying the
# replacement (apply-edit.js), so an edit to a file not on disk yet (a
# Kiro write still landing, #780, or a command in the same turn that
# creates it) was denied as "invalid hook payload: could not read …:
# ENOENT", even for a file no rule covers. The shim waits briefly for the
# file, then blocks with a reason that says what happened.
def event_with_code(event):
    old_in, old_out = sys.stdin, sys.stdout
    sys.stdin, sys.stdout = io.StringIO(json.dumps(event)), io.StringIO()
    try:
        code = translate.cmd_event()
        return code, sys.stdout.getvalue()
    finally:
        sys.stdin, sys.stdout = old_in, old_out


import threading
import time

os.environ["PROBITY_KIRO_EDIT_WAIT_S"] = "0.3"
with tempfile.TemporaryDirectory() as d:
    missing = os.path.join(d, "build", "lag.txt")
    for event in (
        {"tool_name": "str_replace", "tool_input": {"path": missing, "oldStr": "a", "newStr": "b"}, "cwd": d},
        {"tool_name": "fs_write", "tool_input": {"command": "strReplace", "path": missing, "oldStr": "a", "newStr": "b"}, "cwd": d},
        {"tool_name": "str_replace", "tool_input": {"path": "build/lag.txt", "oldStr": "a", "newStr": "b"}, "cwd": d},
    ):
        started = time.monotonic()
        code, out = event_with_code(event)
        waited = time.monotonic() - started
        check(f"an edit to a file not on disk is blocked with a plain reason ({event['tool_name']}, {event['tool_input']['path']})",
              code == 2 and "isn't on disk yet" in out and "lag.txt" in out and "fs_write" in out)
        check("...after waiting for it, but not much longer", 0.25 <= waited < 1.5)

    # A file that lands during the wait is judged as usual.
    late = os.path.join(d, "late.txt")
    os.environ["PROBITY_KIRO_EDIT_WAIT_S"] = "2"

    def land():
        time.sleep(0.2)
        with open(late, "w") as handle:
            handle.write("a\n")

    writer = threading.Thread(target=land)
    writer.start()
    code, out = event_with_code({"tool_name": "str_replace", "tool_input": {"path": late, "oldStr": "a", "newStr": "b"}, "cwd": d})
    writer.join()
    payload = json.loads(out) if code == 0 and out else {}
    check("an edit to a file that lands during the wait is translated as usual",
          code == 0 and payload.get("tool_name") == "Edit" and payload["tool_input"]["file_path"] == late)

    # An existing file isn't waited on.
    started = time.monotonic()
    code, out = event_with_code({"tool_name": "str_replace", "tool_input": {"path": late, "oldStr": "a", "newStr": "b"}, "cwd": d})
    check("an edit to an existing file doesn't wait", code == 0 and time.monotonic() - started < 0.2)

    for value, expected in (("", 2.0), ("soon", 2.0), ("-1", 0.0), ("0.5", 0.5), ("60", 5.0), ("nan", 2.0)):
        os.environ["PROBITY_KIRO_EDIT_WAIT_S"] = value
        check(f"PROBITY_KIRO_EDIT_WAIT_S={value!r} waits {expected} s", translate.edit_wait_seconds() == expected)
del os.environ["PROBITY_KIRO_EDIT_WAIT_S"]

# The deadline message names the judge Probity was waiting on. With judges
# started together, one judge can be asked twice before either answers.
started = 1000.0
ask = lambda judge, s: {"event": "ask", "judge": judge, "at": int((started + s) * 1000)}
answer = lambda judge, s: {"event": "answer", "judge": judge, "at": int((started + s) * 1000), "kind": "pass"}
head = ("Probity took longer than 50s to judge this call. kiro-cli 3.x lets a call through when its "
        "hook runs past 60 s, so the shim blocks it instead. ")
tail = " Retry it; if this keeps happening, use a faster judge or raise PROBITY_KIRO_TIMEOUT_S (57 at most)."
serial = (
    ([], "No kiroJudge or claudeJudge had been asked yet: the time went to Probity's startup and rules, "
         "or to a judge that doesn't report itself."),
    ([ask("kiro", 3)], "It was waiting on the kiro judge, asked 3 s into the call (47 s before the block)."),
    ([ask("claude:x", 1), answer("claude:x", 9), ask("kiro", 12)],
     "It was waiting on the kiro judge, asked 12 s into the call (38 s before the block)."),
    ([ask("kiro", 2), answer("kiro", 20)],
     "Its last judge (kiro) answered 20 s into the call; the rest went to Probity's rules."),
    ([ask("kiro", 2), answer("kiro", 8), ask("kiro", 9), answer("kiro", 30)],
     "Its last judge (kiro) answered 30 s into the call; the rest went to Probity's rules."),
)
for i, (events, middle) in enumerate(serial, 1):
    check(f"deadline message, one judge at a time, case {i}: {middle[:40]}",
          translate.timeout_message(50, events, started, started + 50) == head + middle + tail)
check("deadline message: two asks to one judge and one answer is still waiting on that judge",
      translate.timeout_message(50, [ask("kiro", 0), ask("kiro", 1), answer("kiro", 10)], started, started + 50)
      == head + "It was waiting on the kiro judge, asked 1 s into the call (49 s before the block)." + tail)

if failures:
    print(f"\n{len(failures)} check(s) failed")
    raise SystemExit(1)
print("\nall checks passed")