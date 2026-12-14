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


# The test's temp folder; every writer a call starts names it on its command
# line (below), so none can be missed.
BASE = None
WRITERS_DEADLINE_S = 60


def writers_running(base):
    """The processes whose command line names `base`. Every writer a call
    can start does: the shim's grandchildren are forks of the translator
    (`python3 <base>/<project>/.kiro/hooks/probity-kiro-translate.py ...`),
    the `note` step is a fork of the shim's bash and its python3 child,
    both naming the shim's path, and the wrapper's writer is
    `node .../decision-log-writer.mjs <base>/<project>`. Each is started
    before the call's own process exits (a fork or spawn is synchronous),
    so once the call has returned and no such process is left, every line
    the call will ever write is on disk. The test needs `ps`; `-ww` keeps
    a long command line from being cut."""
    res = subprocess.run(["ps", "-A", "-ww", "-o", "command="], capture_output=True, text=True, timeout=30)
    if res.returncode != 0:
        # A ps that refuses these options must not read as "no writers left".
        raise SystemExit(f"ps -A -ww -o command= failed (exit {res.returncode}): {res.stderr.strip()[:300]}")
    return [line for line in res.stdout.splitlines() if str(base) in line]


def writers_gone(base=None, deadline_s=WRITERS_DEADLINE_S):
    base = base or BASE
    end = time.time() + deadline_s
    while time.time() < end:
        if not writers_running(base):
            return True
        time.sleep(0.05)
    return not writers_running(base)


def settle(path):
    """The log's lines once every writer the calls so far started has
    ended (`writers_gone`)."""
    if not writers_gone():
        raise SystemExit(f"writers still running after {WRITERS_DEADLINE_S} s: {writers_running(BASE)}")
    return lines(path)


class Scratch:
    """A temp folder removed on the way out, even after a failure, once no
    writer is left in it, so the removal never races a late line."""

    def __enter__(self):
        global BASE
        BASE = pathlib.Path(tempfile.mkdtemp(prefix="shim-lines-")).resolve()
        return str(BASE)

    def __exit__(self, *exc):
        writers_gone(BASE)
        for _ in range(3):
            shutil.rmtree(BASE, ignore_errors=True)
            if not BASE.exists():
                break
            time.sleep(0.5)
        return False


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


with Scratch() as tmp:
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
    found = settle(log)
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
    found = settle(log)
    check("...but one that exits 2, which the wrapper does only after writing its own line, gets no shim line",
          res is not None and res.returncode == 2 and found == [], found)
    stand_in(stub, "probity-claude", "exit 0\n")
    log = base / "allowed.jsonl"
    res, _ = shim(stub, log)
    check("...nor does a call the wrapper allowed", res is not None and res.returncode == 0 and settle(log) == [])

    log = base / "shim-error.jsonl"
    env = dict(os.environ, PROBITY_DECISION_LOG=str(log), PROBITY_HOOK_ID="0123456789abcdef", PROBITY_KIRO_HOOK_STARTED=str(time.time()))
    # The project's own copy of the translator, so its writer's command line
    # names the temp folder and `settle` waits for it.
    res = subprocess.run([sys.executable, str(stub / ".kiro" / "hooks" / "probity-kiro-translate.py"), "run", "nan"], input="{}",
                         capture_output=True, text=True, timeout=30, env=env, cwd=str(stub))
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
        writers_gone()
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
    writers_gone()
    check("a symlink planted at the decision log: the verdict comes at once and the link's target is untouched",
          res is not None and res.returncode == 2 and took < 3 and target.read_text() == "keep\n", took)

    # A translator that raises still blocks the call (#213): its line is
    # written and the exception goes on, so the shim sees exit 1.
    log = base / "raises.jsonl"
    res, _ = shim(stub, log, tool="str_replace", tool_input={"path": 5, "oldStr": "a", "newStr": "b"})
    found = settle(log)
    check("a translator that raises blocks the call with the could-not-translate message",
          res is not None and res.returncode == 2 and "could not translate this call (exit 1)" in res.stderr,
          res and (res.returncode, res.stderr[-300:]))
    check("...and writes one line: error, probity-kiro:translate, infra",
          one_shim_line(found, "probity-kiro:translate", "error", "infra"), found)

    # A bare probity that ends 1 with no verdict is an error, never an allow.
    stand_in(bare, "probity", "exit 1\n")
    log = base / "bare-exit1.jsonl"
    res, _ = shim(bare, log)
    found = settle(log)
    check("a bare probity that exits 1 is blocked, with one line: error, probity-kiro:run, infra",
          res is not None and res.returncode == 2 and one_shim_line(found, "probity-kiro:run", "error", "infra"), found)

    # The caller's PROBITY_HARNESS is the shim line's harness too.
    log = base / "harness-line.jsonl"
    shim(stub, log, tool="edit_code", tool_input={"path": "x"}, PROBITY_HARNESS="other")
    found = settle(log)
    check("PROBITY_HARNESS set by the caller is the harness of the shim's own line",
          [line.get("harness") for line in found] == ["other"], found)

    # Under bash 3.2 an exported SRANDOM is an ordinary variable: the
    # shell's version picks the id's source, so the ids stay random and
    # nothing reaches stderr but the block's reason.
    for value in ("5", "abc"):
        log = base / f"srandom-{value}.jsonl"
        first, _ = shim(stub, log, tool="edit_code", tool_input={"path": "x"}, SRANDOM=value)
        second, _ = shim(stub, log, tool="edit_code", tool_input={"path": "x"}, SRANDOM=value)
        found = settle(log)
        ids = [line["id"] for line in found]
        quiet = all(r is not None and r.stderr.strip().startswith("Probity can't judge Kiro's edit_code tool")
                    and r.stderr.count("\n") == 1 for r in (first, second))
        check(f"SRANDOM={value} exported: the two calls' ids differ, are 16 lowercase hex, and stderr holds only the reason",
              len(ids) == 2 and ids[0] != ids[1] and all(HOOK_ID.fullmatch(i) for i in ids) and quiet,
              (ids, first and first.stderr, second and second.stderr))

    # The note step gives up the hook's stdout and stderr: a writer that
    # stalls on the not-installed path does not hold the verdict.
    stalled = project_at(base, "stalled-note", install="none")
    (stalled / ".kiro" / "hooks" / "probity-kiro-decision-log.py").write_text(
        "import time\ndef append_decision_line(entry, **kwargs):\n    time.sleep(5)\n")
    res, took = shim(stalled, base / "stalled-note.jsonl")
    check("Probity installed nowhere with a writer that stalls for 5 s: the block still comes at once",
          res is not None and res.returncode == 2 and took < 3, (took, res and res.stderr))

    # A writer that stalls holds up only the child: the call that writes
    # the line returns at once. The log must be on for the hook to fork at all.
    os.environ["PROBITY_DECISION_LOG"] = str(base / "unit.jsonl")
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

    # With the log off, the hook neither loads the appender nor forks.
    loads = []
    translate._decision_log = lambda: loads.append(True) or Stalled
    real_fork = translate.os.fork
    forks = []
    translate.os.fork = lambda: forks.append(True) or real_fork()
    os.environ["PROBITY_DECISION_LOG"] = " Off\u00a0"
    try:
        started = time.time()
        translate.write_decision_line({"v": 1})
        took = time.time() - started
    finally:
        translate._decision_log = real_loader
        translate.os.fork = real_fork
        os.environ["PROBITY_DECISION_LOG"] = str(base / "unit.jsonl")
    check("with the log off, write_decision_line forks nothing and loads nothing", not loads and not forks and took < 0.1,
          (loads, forks, took))

    # The translator's copy of the off rule agrees with the appender's:
    # off exactly when decision_log_target gives None.
    dl_spec = importlib.util.spec_from_file_location("dl_for_off", _HERE / "probity-kiro-decision-log.py")
    dl = importlib.util.module_from_spec(dl_spec)
    dl_spec.loader.exec_module(dl)
    settings = [None, "", "/abs/path", "rel", "\x85off", "\x1coff"]
    for word in ("off", "0", "false", "no", "none"):
        for spelled in (word, word.upper(), word[:1].upper() + word[1:]):
            settings += [spelled, f"\u00a0{spelled}\u00a0", f"\ufeff{spelled}\ufeff", f"\u2028{spelled}\u2028", f" {spelled}\t"]
    disagree = []
    for setting in settings:
        if setting is None:
            os.environ.pop("PROBITY_DECISION_LOG", None)
        else:
            os.environ["PROBITY_DECISION_LOG"] = setting
        target = dl.decision_log_target(env=dict(os.environ), home="/h", project_dir="/p")
        if translate.decision_log_off() != (target is None):
            disagree.append(setting)
    os.environ["PROBITY_DECISION_LOG"] = str(base / "unit.jsonl")
    check(f"the translator's off rule agrees with the appender's for {len(settings)} settings", not disagree,
          [repr(s) for s in disagree])

    # The timeout message points at kiro.stages only when a line can be
    # written: the log on and the decision-log module beside the translator.
    clause = "Stage timings: the decision log's kiro.stages."
    with_module = translate.timeout_message(1, [], time.time(), time.time() + 1)
    real_path = translate._decision_log_path
    translate._decision_log_path = lambda: str(base / "no-such-module.py")
    try:
        without_module = translate.timeout_message(1, [], time.time(), time.time() + 1)
    finally:
        translate._decision_log_path = real_path
    check("the timeout message names kiro.stages with the module beside the translator, and not without it",
          clause in with_module and clause not in without_module, (with_module[-80:], without_module[-80:]))

    # The module is loaded in the grandchild, not before the verdict: a
    # module that takes 3 s to load does not hold the hook.
    slow_module = ("import importlib.util, sys, time\nsys.dont_write_bytecode = True\n"
                   f"spec = importlib.util.spec_from_file_location('t', {str(_TRANSLATE)!r})\n"
                   "t = importlib.util.module_from_spec(spec); spec.loader.exec_module(t)\n"
                   "def slow():\n    time.sleep(3)\n    return None\n"
                   "t._decision_log = slow\nprint('verdict', flush=True)\nt.write_decision_line({'v': 1})\n")
    started = time.time()
    res = subprocess.run([sys.executable, "-c", slow_module], capture_output=True, text=True, timeout=30,
                         env=dict(os.environ, PROBITY_DECISION_LOG=str(base / "unit.jsonl")))
    took = time.time() - started
    check("...and with it on, a module that loads slowly is loaded in the grandchild, not before the verdict",
          res.stdout == "verdict\n" and took < 2, (res.stdout, took))

    # The grandchild is in a session of its own and holds no other
    # descriptor of the hook's: an inherited pipe sees its end at once.
    record = base / "grandchild.json"

    class Recorder:
        @staticmethod
        def append_decision_line(entry, **kwargs):
            record.write_text(json.dumps({"sid": os.getsid(0), "pid": os.getpid()}))
            time.sleep(3)

    read_end, write_end = os.pipe()
    translate._decision_log = lambda: Recorder
    try:
        translate.write_decision_line({"v": 1})
    finally:
        translate._decision_log = real_loader
        os.close(write_end)
    import select
    ready, _, _ = select.select([read_end], [], [], 2)
    at_end = bool(ready) and os.read(read_end, 1) == b""
    os.close(read_end)
    for _ in range(100):
        if record.exists() and record.read_text():
            break
        time.sleep(0.02)
    seen = json.loads(record.read_text()) if record.exists() else {}
    alive = False
    try:
        os.kill(seen.get("pid", 0), 0)
        alive = seen.get("pid", 0) > 0
    except OSError:
        pass
    check("the grandchild is in a session of its own", seen.get("sid") not in (None, os.getsid(0)), seen)
    check("...and closes every inherited descriptor: a pipe it inherited is at its end while it still runs",
          at_end and alive, (at_end, alive))

    # A shim line's reason hash and length are the wrapper's: SHA-256 of the
    # text as JavaScript holds it, a lone surrogate as U+FFFD, the length
    # in code points.
    reasons = ["Probity: plain", "Probity: caf\u00e9 \U0001F600 \u65e5\u672c", "Probity: " + "x\u00e9" * 400,
               "Probity: lone \ud800 surrogate", "Probity: pair \ud83d\ude00 split"]
    node = subprocess.run(
        ["node", "-e",
         "const { createHash } = require('node:crypto')\n"
         "const reasons = JSON.parse(process.argv[1])\n"
         "process.stdout.write(JSON.stringify(reasons.map((r) => [createHash('sha256').update(r).digest('hex').slice(0, 12), [...r].length])))\n",
         json.dumps(reasons)], capture_output=True, text=True, timeout=30)
    expected = json.loads(node.stdout) if node.returncode == 0 else node.stderr
    got = [[e["reasonHash"], e["reasonLen"]] for e in (translate.decision_entry("deny", "probity-kiro:translate", "payload", reason=r)
                                                      for r in reasons)]
    check("reasonHash and reasonLen are the wrapper's for plain, non-ASCII, long and lone-surrogate reasons", got == expected,
          (got, expected))

    entry = translate.decision_entry("deny", "probity-kiro:translate", "payload", tool="bad tool\nname")
    check("a tool name outside the line's form is (other) on a shim line", entry["tool"] == "(other)", entry["tool"])
    started_s = time.time()
    events = [{"event": "ask", "judge": name, "at": (started_s + 1) * 1000} for name in ("kiro", "judge 12", "a/b@c", "claude:x")]
    os.environ["PROBITY_KIRO_HOOK_STARTED"] = str(started_s)
    try:
        part = translate._kiro_part(started_s, events)
    finally:
        os.environ.pop("PROBITY_KIRO_HOOK_STARTED", None)
    check("a judge name outside the line's name form is dropped from kiro.judges, leaving (other)",
          [j["judge"] for j in part.get("judges", [])] == ["kiro", "(other)", "(other)", "claude:x"], part)
    os.environ.pop("PROBITY_DECISION_LOG", None)

    # --- PROBITY_KIRO_LOG is deprecated ---------------------------------------------
    # These calls test the old log only, so the decision log is off: no
    # wrapper writer is left running when the temp folder goes.
    project = project_at(base, "old-log")
    log = base / "old-log.jsonl"
    res, _ = shim(project, log, PROBITY_DECISION_LOG="off")
    check("with PROBITY_KIRO_LOG unset, nothing is written to the old temp-folder default",
          res is not None and res.returncode == 2 and not (shim_tmp / "probity-kiro-judge").exists(),
          list(shim_tmp.iterdir()))
    old_dir = base / "old"
    old_dir.mkdir(mode=0o700)
    res, _ = shim(project, log, PROBITY_KIRO_LOG=str(old_dir / "shim-log.jsonl"), PROBITY_DECISION_LOG="off")
    old = lines(old_dir / "shim-log.jsonl")
    check("with it set to a path, the old line is still written there",
          res is not None and res.returncode == 2 and len(old) == 1 and old[0]["outcome"] == "deny", old)
    res, _ = shim(project, log, PROBITY_KIRO_LOG="off", PROBITY_DECISION_LOG="off")
    check("...and off still writes nothing", res is not None and len(lines(old_dir / "shim-log.jsonl")) == 1
          and not (shim_tmp / "probity-kiro-judge").exists() and not log.exists())

if failures:
    raise SystemExit(f"{len(failures)} check(s) failed")
print("all checks passed")
