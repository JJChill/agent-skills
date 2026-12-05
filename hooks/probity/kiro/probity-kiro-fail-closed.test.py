#!/usr/bin/env python3
"""The Kiro shim fails closed when its own run step breaks (#213, #216).

Run: python3 hooks/probity/kiro/probity-kiro-fail-closed.test.py

`probity-kiro-translate.py run` had no handler for an unexpected error: it
exited 1 with nothing on stdout, and the shim, which blocked only on exit
124 or a deny reason, let the call through. Each trigger below used to
allow the call; each must now block it. The end-to-end checks run the real
shim with a stand-in probity-claude; the rest call the translator directly.
"""
import importlib.util
import io
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

_HERE = pathlib.Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("kiro_translate", _HERE / "probity-kiro-translate.py")
translate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(translate)

failures = []


def check(name, condition, detail=""):
    print(f"  {'ok' if condition else 'FAIL'}: {name}")
    if not condition:
        failures.append(name)
        if detail:
            print(f"      {detail}")


DENY = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"judged"}}'

with tempfile.TemporaryDirectory() as tmp:
    base = pathlib.Path(tmp).resolve()
    project = base / "project"
    hooks = project / ".kiro" / "hooks"
    hooks.mkdir(parents=True)
    for name in ("probity-kiro.sh", "probity-kiro-translate.py", "kiro-transcript-to-claude.py"):
        shutil.copy(_HERE / name, hooks / name)
    bin_dir = project / "node_modules" / ".bin"
    bin_dir.mkdir(parents=True)
    probity = bin_dir / "probity-claude"
    (project / "src").mkdir()
    path = str(project / "src" / "Thing.kt")

    def stand_in(script):
        probity.write_text("#!/bin/sh\ncat >/dev/null\n" + script)
        probity.chmod(0o755)

    def shim(**env_extra):
        event = {"hook_event_name": "PreToolUse", "session_id": "sess_fail-closed", "cwd": str(project),
                 "tool_name": "fs_write", "tool_input": {"path": path, "text": "class Thing\n"}}
        env = {k: v for k, v in os.environ.items()
               if k not in ("KIRO_SESSION_ID", "NODE_PATH", "PROBITY_KIRO_TIMEOUT_S")}
        env.update(HOME=str(base / "home"), PROBITY_KIRO_LOG="off", **env_extra)
        return subprocess.run(["bash", str(hooks / "probity-kiro.sh")], input=json.dumps(event),
                              capture_output=True, text=True, cwd=str(project), env=env)

    # A non-numeric timeout made `run` raise on float() before Probity ran.
    stand_in(f"printf '%s' '{DENY}'\n")
    res = shim(PROBITY_KIRO_TIMEOUT_S="soon")
    check("a non-numeric PROBITY_KIRO_TIMEOUT_S still has Probity judge the call",
          res.returncode == 2 and "judged" in res.stderr, (res.returncode, res.stderr))

    # A NaN "at" from a judge made round() raise while logging a verdict, so
    # the deny was never printed.
    stand_in('printf \'{"event":"ask","judge":"kiro","at":NaN}\\n\' >> "$PROBITY_JUDGE_STATUS"\n'
             f"printf '%s' '{DENY}'\n")
    res = shim()
    check("a judge event with \"at\": NaN doesn't lose Probity's deny",
          res.returncode == 2 and "judged" in res.stderr, (res.returncode, res.stderr))

    # An infinite "at" made round() raise while writing the timeout message.
    stand_in('printf \'{"event":"ask","judge":"kiro","at":Infinity}\\n\' >> "$PROBITY_JUDGE_STATUS"\n'
             "sleep 5\n")
    # 3 s: the hook's start is whole seconds, so 1 s can expire before the
    # stand-in writes its event.
    res = shim(PROBITY_KIRO_TIMEOUT_S="3")
    check("a judge event with \"at\": Infinity still blocks a call past the deadline",
          res.returncode == 2 and "took longer than" in res.stderr, (res.returncode, res.stderr))

    # Probity (or `run`) failing with no verdict on stdout is not an allow.
    stand_in("exit 3\n")
    res = shim()
    check("Probity exiting non-zero with no verdict blocks the call",
          res.returncode == 2 and "exit 3" in res.stderr, (res.returncode, res.stderr))

    stand_in("printf 'not json'\nexit 1\n")
    res = shim()
    check("Probity exiting non-zero with output that isn't a verdict blocks the call",
          res.returncode == 2, (res.returncode, res.stderr))

    stand_in("exit 0\n")
    res = shim()
    check("Probity exiting 0 with no deny still allows the call", res.returncode == 0, (res.returncode, res.stderr))


def run(argv, stdin=b"{}"):
    """cmd_run in-process; returns (exit code, stdout)."""
    old_in, old_out = sys.stdin, sys.stdout
    sys.stdin = io.TextIOWrapper(io.BytesIO(stdin))
    sys.stdout = io.TextIOWrapper(io.BytesIO(), write_through=True)
    try:
        code = translate.cmd_run(argv)
        sys.stdout.flush()
        return code, sys.stdout.buffer.getvalue().decode()
    finally:
        sys.stdin, sys.stdout = old_in, old_out


os.environ["PROBITY_KIRO_LOG"] = "off"

# A temp directory that can't be written: mkstemp raises before Probity runs.
# (tempfile falls back to /tmp when only $TMPDIR is unwritable, so the
# failure is simulated.)
real_mkstemp = translate.tempfile.mkstemp


def no_temp(*args, **kwargs):
    raise PermissionError(13, "Permission denied", "/unwritable")


def guarded(argv):
    try:
        return run(argv)
    except Exception as error:  # the unfixed behaviour: exit 1, nothing on stdout
        return 1, repr(error)


translate.tempfile.mkstemp = no_temp
try:
    code, out = guarded(["55", "true"])
finally:
    translate.tempfile.mkstemp = real_mkstemp
check("run blocks when it can't create the judge status file",
      code == 124 and "blocks this call" in out and "Permission denied" in out, (code, out))

code, out = guarded(["55"])
check("run blocks on any other error, with a reason on stdout", code == 124 and out.strip(), (code, out))


def deadline(value):
    env = dict(os.environ, PROBITY_KIRO_TIMEOUT_S=value) if value is not None else \
        {k: v for k, v in os.environ.items() if k != "PROBITY_KIRO_TIMEOUT_S"}
    res = subprocess.run([sys.executable, str(_HERE / "probity-kiro-translate.py"), "deadline"],
                         input='{"hook_event_name":"PreToolUse"}', capture_output=True, text=True, env=env)
    return res.stdout


check("the 3.x deadline defaults to 55 s", deadline(None) == "55", deadline(None))
for value, expected in (("1", "1"), ("2.5", "2.5"), ("57", "57"), ("57.5", "55"), ("58", "55"), ("59.9", "55"),
                        ("0", "55"), ("-3", "55"),
                        ("60", "55"), ("600", "55"), ("soon", "55"), ("nan", "55"), ("inf", "55"), ("", "55")):
    check(f"PROBITY_KIRO_TIMEOUT_S={value!r} gives a {expected} s deadline", deadline(value) == expected, deadline(value))

if failures:
    raise SystemExit(f"{len(failures)} check(s) failed")
print("all checks passed")
