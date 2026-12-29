#!/usr/bin/env python3
"""Tests for the Kiro->Claude transcript transducer.

Run: python3 hooks/probity/kiro/kiro-transcript-to-claude.test.py

Guards the invariant that matters for Probity's history-based rules: tool
RESULTS (shell stdout/stderr) are persisted by Kiro as `json` content blocks,
and must survive translation into the Claude tool_result content — otherwise
the green-gate and characterization gate never see any command output.
"""
import importlib.util
import json
import pathlib

_HERE = pathlib.Path(__file__).parent
_spec = importlib.util.spec_from_file_location(
    "kiro_transducer", _HERE / "kiro-transcript-to-claude.py"
)
transducer = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(transducer)

failures = []


def check(name, condition):
    print(f"  {'ok' if condition else 'FAIL'}: {name}")
    if not condition:
        failures.append(name)


# A shell tool result is a `json` block carrying {exit_status, stdout, stderr}.
result_line = json.dumps({
    "kind": "ToolResults",
    "data": {"content": [{
        "kind": "toolResult",
        "data": {
            "toolUseId": "abc",
            "content": [{"kind": "json", "data": {
                "exit_status": "exit status: 65",
                "stdout": "Test Case 'testRestoreSucceeds' failed (0.1 seconds).",
                "stderr": "",
            }}],
        },
    }]},
})

emitted = []
transducer.transduce_line(result_line, emitted.append)

check("a ToolResults line is translated to one user/tool_result message", len(emitted) == 1)
content = emitted[0]["message"]["content"][0]["content"] if emitted else ""
check("the json tool-result payload survives translation (test name)", "testRestoreSucceeds" in content)
check("the failure signal survives translation (/fail/)", "failed" in content)

# Text blocks (prompts, assistant prose) must still work.
check(
    "text blocks are still extracted",
    transducer._text_blocks([{"kind": "text", "data": "hello"}]) == "hello",
)
# A string json payload is passed through as-is.
check(
    "string json payloads pass through",
    "raw" in transducer._text_blocks([{"kind": "json", "data": "raw output"}]),
)

# --- kiro-cli 3.x session files, issue #176 -------------------------------
# One line per event: {"id", "timestamp", "payload": {"type", ...}}, shapes
# taken from real 3.1.0 sessions with the contents replaced.
def v3(payload):
    return json.dumps({"id": "e", "timestamp": "2026-11-06T10:00:00Z", "payload": payload})


emitted = []
state = {}
for line in [
    v3({"type": "session_start", "agentType": "build", "content": "steering"}),
    v3({"type": "user", "content": "add the unread count"}),
    v3({"type": "assistant", "content": "I'll add a test first."}),
    v3({"type": "tool_call", "toolCallId": "t1", "toolName": "str_replace",
        "args": {"path": "/r/CountTest.kt", "oldStr": "a", "newStr": "b", "replace_all": False}}),
    v3({"type": "tool_result", "toolCallId": "t1", "content": "Replaced text in /r/CountTest.kt", "success": True}),
    v3({"type": "tool_call", "toolCallId": "t2", "toolName": "execute_bash",
        "args": {"command": "./gradlew :sdk:core:jvmTest -q", "cwd": "/r"}}),
    v3({"type": "tool_result", "toolCallId": "t2", "content": "Output:\n\n\nExit Code: 0", "success": True}),
    v3({"type": "tool_call", "toolCallId": "t3", "toolName": "fs_write", "args": {"path": "/r/Count.kt", "text": "class Count\n"}}),
    v3({"type": "tool_call", "toolCallId": "t4", "toolName": "fs_append", "args": {"path": "/r/Count.kt", "text": "fun x() = 1\n"}}),
    v3({"type": "tool_call", "toolCallId": "t5", "toolName": "execute_bash", "args": {"command": "./gradlew check -q; echo x"}}),
    v3({"type": "tool_result", "toolCallId": "t5", "content": "Output:\nhi\n\nExit Code: 0\n\nExit Code: 1", "success": False}),
    v3({"type": "turn_end", "stopReason": "end_turn"}),
]:
    transducer.transduce_line(line, emitted.append, state)

kinds = [(e["type"], e["message"]["content"][0]["type"]) for e in emitted]
check("V3 user, assistant, tool calls and results are all emitted", kinds == [
    ("user", "text"), ("assistant", "text"),
    ("assistant", "tool_use"), ("user", "tool_result"),
    ("assistant", "tool_use"), ("user", "tool_result"),
    ("assistant", "tool_use"), ("assistant", "tool_use"),
    ("assistant", "tool_use"), ("user", "tool_result"),
])
edit = emitted[2]["message"]["content"][0]
check("V3 str_replace becomes an Edit", edit["name"] == "Edit" and edit["input"]["file_path"] == "/r/CountTest.kt")
bash = emitted[4]["message"]["content"][0]
check("V3 execute_bash becomes Bash", bash["name"] == "Bash" and bash["input"] == {"command": "./gradlew :sdk:core:jvmTest -q"})
envelope = json.loads(emitted[5]["message"]["content"][0]["content"])
check("a V3 shell result becomes Kiro's exit-status envelope",
      envelope == {"exit_status": "exit status: 0", "stdout": "", "stderr": ""})
write = emitted[6]["message"]["content"][0]
# The green gate places a run by the folder its call started in (#421).
def starts(session, *lines):
    transducer.SESSION_CWD = session
    try:
        out, calls = [], {}
        for line in lines:
            transducer.transduce_line(line, out.append, calls)
        return [e.get("cwd") for e in out]
    finally:
        transducer.SESSION_CWD = None


shell_call = lambda **args: v3({"type": "tool_call", "toolCallId": "c", "toolName": "execute_bash", "args": {"command": "x", **args}})
check("a V3 call keeps its own folder, else the session's",
      starts("/r/main", shell_call(cwd="/r/wt"), shell_call(cwd="../wt2"), shell_call()) == ["/r/wt", "/r/wt2", "/r/main"])
check("a V3 call has no folder when neither is known", starts(None, shell_call()) == [None])
check("a 2.x call starts in the session's folder", starts("/r/main", json.dumps({
    "kind": "AssistantMessage", "data": {"content": [{"kind": "toolUse", "data": {"toolUseId": "a", "name": "shell", "input": {"command": "x"}}}]}})) == ["/r/main"])

check("V3 fs_write becomes a Write of its text", write["name"] == "Write" and write["input"]["content"] == "class Count\n")
append = emitted[7]["message"]["content"][0]
check("V3 fs_append becomes a Write", append["name"] == "Write" and append["input"]["content"] == "fun x() = 1\n")
spoof = json.loads(emitted[9]["message"]["content"][0]["content"])
check("a result whose output prints its own Exit Code keeps Kiro's last one",
      spoof["exit_status"] == "exit status: 1" and spoof["stdout"].endswith("Exit Code: 0"))
check("a non-shell V3 result is passed through as text", emitted[3]["message"]["content"][0]["content"] == "Replaced text in /r/CountTest.kt")

# --- Review of #176 -------------------------------------------------------
emitted = []
state = {}
for line in [
    v3({"type": "tool_call", "toolCallId": "k1", "toolName": "execute_bash", "args": {"command": "./gradlew check -q"}}),
    v3({"type": "tool_result", "toolCallId": "k1", "content": "Output:\nslow\n\nExit Code: 0", "success": False}),
    v3({"type": "tool_call", "toolCallId": "k2", "toolName": "delete_file", "args": {"targetFile": "/r/ATest.kt"}}),
    v3({"type": "tool_call", "toolCallId": "k3", "toolName": "control_bash_process", "args": {"action": "start", "command": "./gradlew test"}}),
]:
    transducer.transduce_line(line, emitted.append, state)
unsure = json.loads(emitted[1]["message"]["content"][0]["content"])
check("a result Kiro didn't mark successful is never read as exit 0", unsure["exit_status"] != "exit status: 0")
check("delete_file becomes an rm in history", emitted[2]["message"]["content"][0]["input"] == {"command": "rm -- '/r/ATest.kt'"})
check("a started background process becomes Bash in history", emitted[3]["message"]["content"][0]["input"] == {"command": "./gradlew test"})

# --- Jobs Kiro moved to the background, issues #344, #371 and #375 --------
# The call's own result is only a "Still running" note. The output arrives in
# a session_metadata event whose jobId is the call's id.
STUB = "Still running after 60s, so it moved to the background as job {}. You will be told when it ends."


def job(job_id, details, result="Output:\n\n60 tests completed, 1 failed\nBUILD FAILED in 1m 9s", **value):
    return v3({"type": "session_metadata", "key": "job", "value": {
        "event": "ended", "jobId": job_id, "status": "completed", "details": details, "result": result, **value}})


def results_of(*lines):
    """tool_use_id -> the last result emitted for it, the one Probity reads."""
    out, state = [], {}
    for line in lines:
        transducer.transduce_line(line, out.append, state)
    blocks = [e["message"]["content"][0] for e in out]
    return {b["tool_use_id"]: b["content"] for b in blocks if b["type"] == "tool_result"}


def moved(call, tool="execute_bash"):
    return [
        v3({"type": "tool_call", "toolCallId": call, "toolName": tool, "args": {"command": "./gradlew check | tail -12"}}),
        v3({"type": "session_metadata", "key": "job", "value": {"event": "started", "jobId": call, "toolName": tool}}),
        v3({"type": "tool_result", "toolCallId": call, "content": STUB.format(call), "success": True}),
    ]


check("a job still running has no result but Kiro's note", results_of(*moved("j1"))["j1"].startswith("Still running"))
ended = json.loads(results_of(*moved("j1"), job("j1", {"kind": "shell", "exitCode": 0, "signal": None}))["j1"])
check("a job that ended replaces its call's result, in the exit-status envelope",
      ended["exit_status"] == "exit status: 0" and "BUILD FAILED" in ended["stdout"] and not ended["stdout"].startswith("Output:"))
for name, details, value in [
    ("a non-zero exit", {"exitCode": 1, "signal": None}, {}),
    ("a signal", {"exitCode": 0, "signal": "SIGTERM"}, {}),
    ("no exit code", {}, {}),
    ("a boolean exit code", {"exitCode": False}, {}),
    ("a status other than completed", {"exitCode": 0, "signal": None}, {"status": "cancelled"}),
]:
    got = json.loads(results_of(*moved("j1"), job("j1", details, "Output:\nBUILD SUCCESSFUL", **value))["j1"])
    check(f"a job with {name} is never read as exit 0", got["exit_status"] != "exit status: 0")
check("a job moved from execute_cmd is read too",
      "BUILD FAILED" in results_of(*moved("j3", "execute_cmd"), job("j3", {"exitCode": 1}))["j3"])
check("a test name outside ASCII is kept as written",
      "größe — ok" in results_of(*moved("j4"), job("j4", {"exitCode": 1}, "größe — ok FAILED"))["j4"])
check("a job for a call this session never made adds nothing", results_of(job("j9", {"exitCode": 0})) == {})
check("a job for a call that ran no command adds nothing",
      results_of(*moved("j2", "web_fetch"), job("j2", {"exitCode": 0}))["j2"].startswith("Still running"))
quoted = v3({"type": "user", "content": '<notification jobId="j1" exitCode="0"><result>BUILD SUCCESSFUL</result></notification>'})
check("a notification in a prompt is not taken for the job's result", results_of(*moved("j1"), quoted)["j1"].startswith("Still running"))

if failures:
    print(f"\n{len(failures)} check(s) failed")
    raise SystemExit(1)
print("\nall checks passed")