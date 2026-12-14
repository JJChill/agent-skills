#!/usr/bin/env python3
"""The Kiro shim and the hook wrapper share one decision log (issue #267).

Run: python3 hooks/probity/kiro/probity-kiro-shim-lines.test.py

The shim makes one hook id per call and exports it, with the harness, so
the wrapper's decision line carries both. The wrapper writes the line
for every call it sees. The shim writes one itself only for an outcome
the wrapper never saw or may have been killed before writing: its own
deadline, its own error, a call it can't translate, an edit to a file
that never appeared, Probity installed nowhere, and the bare `probity`
bin when `probity-claude` is missing. Those lines are written after the
verdict is out, by a child the shim does not wait for, so nothing planted
at the log can delay the verdict. PROBITY_KIRO_LOG still writes its old
line when set to a path, and nothing goes to its old temp-folder default.
"""
import importlib.util
import json
import os
import pathlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time

_HERE = pathlib.Path(__file__).resolve().parent
_PACKAGE = _HERE.parent.resolve()
_MODULES = _PACKAGE / "node_modules"
_TRANSLATE = _HERE / "probity-kiro-translate.py"
SHIM_FILES = ("probity-kiro.sh", "probity-kiro-translate.py", "probity-kiro-decision-log.py",
              "kiro-transcript-to-claude.py")

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("kiro_translate", _TRANSLATE)
translate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(translate)

failures = []


def check(name, condition, detail=""):
    print(f"  {'ok' if condition else 'FAIL'}: {name}")
    if not condition:
        failures.append(name)
        if detail:
            print(f"      {detail}")


HOOK_ID = re.compile(r"[0-9a-f]{16}")
TEMPLATE = json.loads((_HERE / "kiro-agent.template.json").read_text())
HOOK_COMMAND = TEMPLATE["hooks"]["preToolUse"][0]["command"]
CONFIG = """export default { rules: [function probe() {
  return { kind: 'violation', reason: 'id=' + process.env.PROBITY_HOOK_ID }
}] }
"""


def lines(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def settle(path, count=1, deadline_s=15, quiet_s=0.5):
    """The log's lines once there are `count` and no more arrive for
    `quiet_s`: the writers are children nobody waits for."""
    end = time.time() + deadline_s
    while time.time() < end and len(lines(path)) < count:
        time.sleep(0.05)
    time.sleep(quiet_s)
    return lines(path)


def project_at(base, name, install="claude"):
    """A project with the shim copied in and, by `install`: the real
    probity-claude ("claude"), a stand-in script for it ("stub"), only a
    stand-in bare probity bin ("bare"), or nothing ("none")."""
    project = base / name
    hooks = project / ".kiro" / "hooks"
    hooks.mkdir(parents=True)
    for file in SHIM_FILES:
        shutil.copy(_HERE / file, hooks / file)
    (project / "src").mkdir()
    (project / "src" / "A.kt").write_text("class A\n")
    (project / "probity.config.mjs").write_text(CONFIG)
    if install != "none":
        bin_dir = project / "node_modules" / ".bin"
        bin_dir.mkdir(parents=True)
    if install == "claude":
        modules = project / "node_modules"
        (modules / "@nizos").symlink_to(_MODULES / "@nizos", target_is_directory=True)
        (modules / "jiti").symlink_to(_MODULES / "jiti", target_is_directory=True)
        (modules / ".bin" / "probity").symlink_to(_MODULES / "@nizos" / "probity" / "dist" / "bin.js")
        (modules / ".bin" / "probity-claude").symlink_to(_PACKAGE / "scripts" / "probity-claude.mjs")
    return project


def stand_in(project, name, script):
    path = project / "node_modules" / ".bin" / name
    path.write_text("#!/bin/sh\ncat >/dev/null\n" + script)
    path.chmod(0o755)


with tempfile.TemporaryDirectory() as tmp:
    base = pathlib.Path(tmp).resolve()
    home = base / "home"
    home.mkdir()
    shim_tmp = base / "tmp"
    shim_tmp.mkdir()

    def shim(project, log, tool="fs_write", tool_input=None, session="sess_child", within=30, **env_extra):
        event = {"hook_event_name": "PreToolUse", "session_id": session, "cwd": str(project), "tool_name": tool,
                 "tool_input": tool_input if tool_input is not None else {"path": str(project / "src" / "A.kt"), "text": "class A\n"}}
        env = {k: v for k, v in os.environ.items()
               if k not in ("KIRO_SESSION_ID", "NODE_PATH", "PROBITY_DEBUG", "PROBITY_HARNESS", "PROBITY_HOOK_ID",
                            "PROBITY_KIRO_TIMEOUT_S", "PROBITY_KIRO_LOG", "XDG_STATE_HOME")}
        env.update({"HOME": str(home), "TMPDIR": str(shim_tmp), "PROBITY_DECISION_LOG": str(log),
                    "KIRO_SESSION_ID": "sess_root", **env_extra})
        started = time.time()
        try:
            res = subprocess.run(["sh", "-c", HOOK_COMMAND], input=json.dumps(event), capture_output=True, text=True,
                                 cwd=str(project), env=env, timeout=within)
        except subprocess.TimeoutExpired:
            return None, time.time() - started
        return res, time.time() - started

    # --- A wrapped call: one line, the wrapper's, with the shim's id -----------
    project = project_at(base, "wrapped")
    log = base / "wrapped.jsonl"
    res, _ = shim(project, log)
    found = settle(log)
    said = re.search(r"id=([0-9a-f]*)", res.stderr) if res else None
    check("a wrapped call is blocked by its rule", res is not None and res.returncode == 2 and said, res and res.stderr)
    check("...and yields exactly one decision line, the wrapper's, marked kiro",
          len(found) == 1 and found[0]["harness"] == "kiro" and found[0]["by"] == "probe", found)
    check("...whose id is the hook id the shim exported, 16 lowercase hex digits",
          bool(found) and said is not None and found[0]["id"] == said.group(1) and HOOK_ID.fullmatch(found[0]["id"]),
          (found, said and said.group(1)))
    check("...with the root conversation as session and the event's own session as agent",
          bool(found) and (found[0].get("session"), found[0].get("agent")) == ("sess_root", "sess_child"), found)
    stages = found[0].get("kiro", {}).get("stages", {}) if found else {}
    check("...and the shim's stage timings under kiro, last",
          bool(found) and list(found[0])[-1] == "kiro" and {"worktree", "input", "transcript", "translate", "deadline"} <= set(stages)
          and all(isinstance(ms, int) and ms >= 0 for ms in stages.values()), found)
    res2, _ = shim(project, log)
    found = settle(log, 2)
    check("a second call gets a new id", len(found) == 2 and found[0]["id"] != found[1]["id"], found)
    log.unlink()
    shim(project, log, PROBITY_HARNESS="other")
    found = settle(log)
    check("PROBITY_HARNESS set in the hook's environment still wins", [line["harness"] for line in found] == ["other"], found)

    def one_shim_line(found, by, decision, kind):
        return (len(found) == 1 and found[0]["by"] == by and found[0]["decision"] == decision
                and found[0].get("class") == kind and found[0]["harness"] == "kiro" and HOOK_ID.fullmatch(found[0]["id"])
                and "file" not in found[0] and "reason" not in found[0])

    # --- The outcomes only the shim sees -----------------------------------------
    stub = project_at(base, "stub", install="stub")
    stand_in(stub, "probity-claude", "sleep 30\n")
    log = base / "timeout.jsonl"
    res, took = shim(stub, log, PROBITY_KIRO_TIMEOUT_S="2")
    found = settle(log)
    check("the shim's own deadline: the call is blocked", res is not None and res.returncode == 2
          and "took longer than 2s" in res.stderr and took < 10, (res and res.stderr, took))
    check("...and one shim line: timeout, by probity-kiro:timeout, class timeout, with its hash and length",
          one_shim_line(found, "probity-kiro:timeout", "timeout", "timeout") and HOOK_ID.fullmatch(found[0]["id"])
          and re.fullmatch(r"[0-9a-f]{12}", found[0].get("reasonHash", "")) and found[0].get("reasonLen", 0) > 0
          and (found[0].get("session"), found[0].get("agent")) == ("sess_root", "sess_child")
          and found[0].get("tool") == "Write" and "stages" in found[0].get("kiro", {}), found)

    log = base / "untranslatable.jsonl"
    res, _ = shim(stub, log, tool="edit_code", tool_input={"path": "x"})
    found = settle(log)
    check("a call the shim can't translate is blocked, and writes one line: deny, probity-kiro:translate, payload",
          res is not None and res.returncode == 2 and one_shim_line(found, "probity-kiro:translate", "deny", "payload")
          and found[0]["tool"] == "edit_code", (res and res.stderr, found))
    check("...with the stages the shim had finished by then",
          bool(found) and {"worktree", "input", "transcript"} <= set(found[0].get("kiro", {}).get("stages", {})), found)

    stand_in(stub, "probity-claude", "printf '{\"hookSpecificOutput\":{\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"harness=%s\"}}' \"$PROBITY_HARNESS\"\n")
    res, _ = shim(stub, base / "harness.jsonl")
    check("the shim exports PROBITY_HARNESS=kiro to probity-claude", res is not None and "harness=kiro" in res.stderr,
          res and res.stderr)
    stand_in(stub, "probity-claude", "sleep 30\n")

    log = base / "missing-edit.jsonl"
    res, _ = shim(stub, log, tool="str_replace", tool_input={"path": str(stub / "src" / "Gone.kt"), "oldStr": "a", "newStr": "b"},
                  PROBITY_KIRO_EDIT_WAIT_S="0")
    found = settle(log)
    check("an edit whose file never appeared is blocked, and writes one line: deny, probity-kiro:edit-missing, payload",
          res is not None and res.returncode == 2 and one_shim_line(found, "probity-kiro:edit-missing", "deny", "payload")
          and found[0]["tool"] == "Edit" and "Gone" not in json.dumps(found), (res and res.stderr, found))

    nowhere = project_at(base, "nowhere", install="none")
    log = base / "nowhere.jsonl"
    res, _ = shim(nowhere, log)
    found = settle(log)
    check("Probity installed nowhere: the call is blocked and writes one line: error, probity-kiro:no-probity, infra",
          res is not None and res.returncode == 2 and one_shim_line(found, "probity-kiro:no-probity", "error", "infra"),
          (res and res.stderr, found))
    log = base / "nowhere-install.jsonl"
    res, _ = shim(nowhere, log, tool="execute_bash", tool_input={"command": "npm ci"})
    found = settle(log)
    check("...and the install that fixes it goes through, with one line: allow, probity-kiro:no-probity, infra",
          res is not None and res.returncode == 0 and one_shim_line(found, "probity-kiro:no-probity", "allow", "infra")
          and found[0]["tool"] == "Bash", (res and res.stderr, found))

    bare = project_at(base, "bare", install="bare")
    deny = json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                              "permissionDecisionReason": "bare judged"}})
    stand_in(bare, "probity", f"printf '%s' '{deny}'\n")
    log = base / "bare.jsonl"
    res, _ = shim(bare, log)
    found = settle(log)
    check("the bare probity fallback: its deny stands, with one line: deny, probity-kiro:bare-probity, no trace",
          res is not None and res.returncode == 2 and "bare judged" in res.stderr and len(found) == 1
          and found[0]["by"] == "probity-kiro:bare-probity" and found[0]["decision"] == "deny"
          and found[0].get("missing") == ["trace"] and "class" not in found[0], (res and res.stderr, found))
    stand_in(bare, "probity", "exit 0\n")
    log = base / "bare-allow.jsonl"
    res, _ = shim(bare, log)
    found = settle(log)
    check("...and its allow, with one line: allow, probity-kiro:bare-probity",
          res is not None and res.returncode == 0 and len(found) == 1 and found[0]["decision"] == "allow"
          and found[0]["by"] == "probity-kiro:bare-probity", (res and res.stderr, found))

    stand_in(stub, "probity-claude", "kill -9 $$\n")
    log = base / "killed.jsonl"
    res, _ = shim(stub, log)
    found = settle(log)
    check("probity-claude killed before a verdict: the call is blocked, and one line: error, probity-kiro:run, infra",
          res is not None and res.returncode == 2 and one_shim_line(found, "probity-kiro:run", "error", "infra"),
          (res and res.stderr, found))
    stand_in(stub, "probity-claude", "exit 2\n")
    log = base / "status2.jsonl"
    res, _ = shim(stub, log)
    found = settle(log, deadline_s=3)
    check("...but one that exits 2, which the wrapper does only after writing its own line, gets no shim line",
          res is not None and res.returncode == 2 and found == [], found)
    stand_in(stub, "probity-claude", "exit 0\n")
    log = base / "allowed.jsonl"
    res, _ = shim(stub, log)
    check("...nor does a call the wrapper allowed", res is not None and res.returncode == 0 and settle(log, deadline_s=3) == [])

    log = base / "shim-error.jsonl"
    env = dict(os.environ, PROBITY_DECISION_LOG=str(log), PROBITY_HOOK_ID="0123456789abcdef", PROBITY_KIRO_HOOK_STARTED=str(time.time()))
    res = subprocess.run([sys.executable, str(_TRANSLATE), "run", "nan"], input="{}", capture_output=True, text=True,
                         timeout=30, env=env, cwd=str(stub))
    found = settle(log)
    check("an error of the shim's own run step blocks (124) and writes one line: error, probity-kiro:error, infra",
          res.returncode == 124 and one_shim_line(found, "probity-kiro:error", "error", "infra")
          and found[0]["id"] == "0123456789abcdef", (res.stdout, found))

    # --- Nothing at the log can hold the verdict --------------------------------
    fifo_dir = base / "fifo-log"
    fifo_dir.mkdir(mode=0o700)
    fifo = fifo_dir / "decisions.jsonl"
    os.mkfifo(fifo)
    reader = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
    try:
        res, took = shim(stub, fifo, tool="edit_code", tool_input={"path": "x"}, within=10)
        time.sleep(0.5)
        try:
            read = os.read(reader, 65536)
        except BlockingIOError:
            read = b""
    finally:
        os.close(reader)
    check("a FIFO with a reader planted at the decision log: the verdict comes at once and the FIFO gets nothing",
          res is not None and res.returncode == 2 and took < 3 and read == b"", (took, read))
    os.unlink(fifo)
    os.mkfifo(fifo)
    res, took = shim(stub, fifo, tool="edit_code", tool_input={"path": "x"}, within=10)
    check("...and one with no reader", res is not None and res.returncode == 2 and took < 3, took)
    target = base / "kept.txt"
    target.write_text("keep\n")
    linked = fifo_dir / "linked.jsonl"
    linked.symlink_to(target)
    res, took = shim(stub, linked, tool="edit_code", tool_input={"path": "x"}, within=10)
    time.sleep(1)
    check("a symlink planted at the decision log: the verdict comes at once and the link's target is untouched",
          res is not None and res.returncode == 2 and took < 3 and target.read_text() == "keep\n", took)

    # A writer that stalls holds up only the child: the call that writes
    # the line returns at once.
    real_loader = translate._decision_log

    class Stalled:
        @staticmethod
        def append_decision_line(entry, **kwargs):
            time.sleep(3)

    translate._decision_log = lambda: Stalled
    try:
        started = time.time()
        translate.write_decision_line({"v": 1})
        took = time.time() - started
    finally:
        translate._decision_log = real_loader
    check("write_decision_line hands the line to a child and returns without waiting for it", took < 0.5, took)
    translate._decision_log = lambda: None
    try:
        translate.write_decision_line({"v": 1})
        missing_ok = True
    except Exception as error:
        missing_ok = error
    finally:
        translate._decision_log = real_loader
    check("...and with no decision-log module beside the shim, it writes nothing and raises nothing", missing_ok is True, missing_ok)

    # The host reads the hook's output to its end: the child writing the
    # line must hold none of it, or a stalled write would hold the verdict.
    holder = ("import importlib.util, sys, time\nsys.dont_write_bytecode = True\n"
              f"spec = importlib.util.spec_from_file_location('t', {str(_TRANSLATE)!r})\n"
              "t = importlib.util.module_from_spec(spec); spec.loader.exec_module(t)\n"
              "class Stalled:\n    @staticmethod\n    def append_decision_line(entry, **kwargs):\n        time.sleep(3)\n"
              "t._decision_log = lambda: Stalled\nprint('verdict', flush=True)\nt.write_decision_line({'v': 1})\n")
    started = time.time()
    res = subprocess.run([sys.executable, "-c", holder], capture_output=True, text=True, timeout=30)
    took = time.time() - started
    check("...and its child holds none of the hook's output: a reader of stdout and stderr gets the end at once",
          res.stdout == "verdict\n" and took < 2, (res.stdout, took))

    # --- PROBITY_KIRO_LOG is deprecated ---------------------------------------------
    project = project_at(base, "old-log")
    log = base / "old-log.jsonl"
    res, _ = shim(project, log)
    check("with PROBITY_KIRO_LOG unset, nothing is written to the old temp-folder default",
          res is not None and res.returncode == 2 and not (shim_tmp / "probity-kiro-judge").exists(),
          list(shim_tmp.iterdir()))
    old_dir = base / "old"
    old_dir.mkdir(mode=0o700)
    res, _ = shim(project, log, PROBITY_KIRO_LOG=str(old_dir / "shim-log.jsonl"))
    old = lines(old_dir / "shim-log.jsonl")
    check("with it set to a path, the old line is still written there",
          res is not None and res.returncode == 2 and len(old) == 1 and old[0]["outcome"] == "deny", old)
    res, _ = shim(project, log, PROBITY_KIRO_LOG="off")
    check("...and off still writes nothing", res is not None and len(lines(old_dir / "shim-log.jsonl")) == 1
          and not (shim_tmp / "probity-kiro-judge").exists())

if failures:
    raise SystemExit(f"{len(failures)} check(s) failed")
print("all checks passed")
