#!/usr/bin/env python3
"""The Kiro shim's transcript temp file can't stall the hook or redirect
the write (#306).

Run: python3 hooks/probity/kiro/probity-kiro-transcript.test.py

The shim wrote the transduced transcript through a shell redirect onto a
name `mktemp` had just made, so a named pipe swapped in at that name
stalled the hook before Probity started, with no deadline, and a symlink
had its target overwritten. The transcript is now created by the
`transcript` step itself, in a private `mktemp -d` directory, with one
exclusive open, under a deadline.

No swap here races the shim. The state is set up before the step runs
(the step takes its directory as an argument), or the shim is held at a
point it reaches by itself: the session file is a named pipe, so the
transcript step waits in its read of it, after it has created the
transcript, until the test opens the pipe's other end. Nothing in the
shim was added for the tests.
"""
import glob
import importlib.util
import json
import os
import pathlib
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

_HERE = pathlib.Path(__file__).resolve().parent
_TRANSLATE = _HERE / "probity-kiro-translate.py"
_spec = importlib.util.spec_from_file_location("kiro_transcript_to_claude", _HERE / "kiro-transcript-to-claude.py")
transducer = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(transducer)

failures = []


def check(name, condition, detail=""):
    print(f"  {'ok' if condition else 'FAIL'}: {name}")
    if not condition:
        failures.append(name)
        if detail:
            print(f"      {detail}")


# Tool input that nothing the shim prints may repeat.
SECRET = "SECRET-TOOL-INPUT"
SESSION = "sess_transcript-test"
LINES = [
    {"id": "1", "payload": {"type": "user", "content": "make it"}},
    {"id": "2", "payload": {"type": "tool_call", "toolCallId": "t1", "toolName": "execute_bash",
                            "args": {"command": "npm test"}}},
    {"id": "3", "payload": {"type": "tool_result", "toolCallId": "t1",
                            "content": "Output:\nok\n\nExit Code: 0", "success": True}},
]
SESSION_TEXT = "".join(json.dumps(line) + "\n" for line in LINES)
DENY = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"judged"}}'
# Only the shim's own limits bound a run; this one catches a hang.
RUN_LIMIT_S = 60


def expected_transcript():
    # One state across lines, as the transducer keeps it.
    out, state = [], {}
    for line in SESSION_TEXT.splitlines(keepends=True):
        transducer.transduce_line(line, lambda obj: out.append(json.dumps(obj) + "\n"), state)
    return "".join(out)


EXPECTED = expected_transcript()


def event():
    return {"hook_event_name": "PreToolUse", "session_id": SESSION, "cwd": "/nowhere", "tool_name": "fs_write",
            "tool_input": {"path": f"/nowhere/{SECRET}.kt", "text": SECRET}}


with tempfile.TemporaryDirectory() as tmp:
    base = pathlib.Path(tmp).resolve()
    home = base / "home"
    session_dir = home / ".kiro" / "sessions" / "workspace" / SESSION
    session_dir.mkdir(parents=True)
    session_file = session_dir / "messages.jsonl"

    def honest_session():
        if session_file.exists() or session_file.is_symlink():
            session_file.unlink()
        session_file.write_text(SESSION_TEXT)

    def piped_session():
        if session_file.exists() or session_file.is_symlink():
            session_file.unlink()
        os.mkfifo(session_file)

    # --- The step, run on a directory set up beforehand -------------------
    def step(directory, hook_started=None):
        env = dict(os.environ, HOME=str(home), PROBITY_KIRO_HOOK_STARTED=str(hook_started or time.time()))
        process = subprocess.Popen([sys.executable, str(_TRANSLATE), "transcript", str(directory)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                   env=env, start_new_session=True)
        try:
            out, err = process.communicate(json.dumps(event()), timeout=RUN_LIMIT_S)
        except subprocess.TimeoutExpired:
            # The whole group, so a stalled child can't hold the pipes.
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate()
            return None, "", f"still running after {RUN_LIMIT_S} s"
        return process.returncode, out, err

    def private(name):
        directory = base / name
        directory.mkdir(mode=0o700)
        return directory

    def kept(name, mode=0o640):
        target = base / name
        target.write_text("keep\n")
        target.chmod(mode)
        return target

    def unchanged(target, mode=0o640):
        return target.read_text() == "keep\n" and stat.S_IMODE(target.lstat().st_mode) == mode

    def refused(result, words):
        code, _, err = result
        return code == 3 and words in err and "blocks this call" in err and SECRET not in err

    honest_session()
    directory = private("honest")
    result = step(directory)
    written = directory / transducer.TRANSCRIPT_NAME
    check("the step writes the transcript into its directory: exit 0, the transduced session, mode 600",
          result[0] == 0 and written.read_text() == EXPECTED and stat.S_IMODE(written.stat().st_mode) == 0o600,
          result)
    check("...and prints the file's identity for the clean-up",
          result[1].strip() == transducer.identity(written.lstat()) and result[2] == "", result)

    directory = private("fifo-at-name")
    os.mkfifo(directory / transducer.TRANSCRIPT_NAME)
    result = step(directory)
    check("a named pipe at the transcript's name: refused at once (exit 3, not the deadline's 124), with a reason "
          "and no tool input", refused(result, "something was already at its name"), result)
    check("...and the pipe is left as it was",
          stat.S_ISFIFO((directory / transducer.TRANSCRIPT_NAME).lstat().st_mode))

    directory = private("symlink-at-name")
    target = kept("symlink-target")
    (directory / transducer.TRANSCRIPT_NAME).symlink_to(target)
    result = step(directory)
    check("a symlink at the transcript's name: refused, and its target's bytes and mode are unchanged",
          refused(result, "something was already at its name") and unchanged(target), (result, target.read_text()))

    directory = private("hardlink-at-name")
    target = kept("hardlink-target")
    os.link(target, directory / transducer.TRANSCRIPT_NAME)
    result = step(directory)
    check("a hard link to another file at the transcript's name: refused, and that file is unchanged",
          refused(result, "something was already at its name") and unchanged(target), (result, target.read_text()))

    elsewhere = private("elsewhere")
    (base / "dir-symlink").symlink_to(elsewhere)
    result = step(base / "dir-symlink")
    check("the private directory replaced by a symlink to another directory: refused, nothing written there",
          refused(result, "its directory could not be opened") and not any(elsewhere.iterdir()),
          (result, list(elsewhere.iterdir())))

    target = kept("dir-file")
    result = step(target)
    check("the private directory replaced by a file: refused, and the file is unchanged",
          refused(result, "its directory could not be opened") and unchanged(target), result)

    directory = base / "group-writable"
    directory.mkdir()
    directory.chmod(0o770)
    result = step(directory)
    check("a directory others can write to is not private: refused, nothing written",
          refused(result, "its directory is not private (mode 770)") and not any(directory.iterdir()), result)

    # --- Swaps after the file is created, before the write ends ----------
    # write_private writes through its own descriptor, then checks that
    # the names Probity reads still lead to what it wrote.
    def swap_during_write(name, swap):
        directory = private(name)
        honest_session()
        real = transducer.transduce
        reported = []

        def swapping(src, out):
            swap(directory)
            real(src, out)
        transducer.transduce = swapping
        try:
            transducer.write_private(str(directory), str(session_file), reported.append)
            error = None
        except transducer.Refused as refusal:
            error = str(refusal)
        finally:
            transducer.transduce = real
        return directory, reported, error

    def name_to_fifo(directory):
        (directory / transducer.TRANSCRIPT_NAME).rename(directory / "moved.jsonl")
        os.mkfifo(directory / transducer.TRANSCRIPT_NAME)
    directory, reported, error = swap_during_write("fifo-swapped", name_to_fifo)
    check("a named pipe swapped in at the name after the file is created: the write goes to the file created, "
          "not the pipe, and is refused", error == "its file was replaced or removed after it was created"
          and (directory / "moved.jsonl").read_text() == EXPECTED, error)

    target = kept("swapped-symlink-target")

    def name_to_symlink(directory):
        (directory / transducer.TRANSCRIPT_NAME).unlink()
        (directory / transducer.TRANSCRIPT_NAME).symlink_to(target)
    directory, reported, error = swap_during_write("symlink-swapped", name_to_symlink)
    check("a symlink swapped in at the name after the file is created: refused, its target unchanged",
          error == "its file was replaced or removed after it was created" and unchanged(target), error)

    def dir_to_symlink(directory):
        directory.rename(directory.with_name(directory.name + "-moved"))
        directory.symlink_to(elsewhere)
    directory, reported, error = swap_during_write("dir-swapped", dir_to_symlink)
    check("the private directory replaced by a symlink after the file is created: refused, nothing written there",
          error == "its directory was replaced after it was created" and not any(elsewhere.iterdir()), error)

    # --- Clean-up -----------------------------------------------------------
    def clean(directory, ident):
        return subprocess.run([sys.executable, str(_TRANSLATE), "transcript-clean", str(directory), ident],
                              capture_output=True, text=True, timeout=RUN_LIMIT_S)

    honest_session()
    directory = private("clean-honest")
    ident = step(directory)[1].strip()
    clean(directory, ident)
    check("transcript-clean removes the transcript it was given and its directory", not directory.exists())

    directory = private("clean-not-ours")
    (directory / transducer.TRANSCRIPT_NAME).write_text("not ours\n")
    other = transducer.identity((directory / transducer.TRANSCRIPT_NAME).lstat())
    clean(directory, "1:1")
    check("...never a file it did not create", (directory / transducer.TRANSCRIPT_NAME).read_text() == "not ours\n")
    check("...and with no identity, only an empty directory",
          clean(directory, "").returncode == 0 and (directory / transducer.TRANSCRIPT_NAME).exists())

    directory = private("clean-symlink")
    ident = step(directory)[1].strip()
    moved = base / "clean-symlink-moved"
    directory.rename(moved)
    directory.symlink_to(moved)
    clean(directory, ident)
    check("...and never follows a symlink at its directory: the file behind it stays, and so does the link",
          (moved / transducer.TRANSCRIPT_NAME).exists() and directory.is_symlink())

    target = kept("clean-file")
    clean(target, ident)
    check("...nor removes a file at its directory's name", unchanged(target))

    # --- The deadline -------------------------------------------------------
    # A named pipe at the session file, with no writer: the read never
    # ends. The deadline is counted from the hook's start, set here so
    # little of it is left; with the deadline gone the step never returns.
    piped_session()
    directory = private("stall")
    hook_started = time.time() - 9.5
    result = step(directory, hook_started=hook_started)
    check("a session read that never ends: the step gives up at its deadline with exit 124 and a reason, "
          "no tool input", result[0] == 124 and "within 10 s of the hook's start" in result[2]
          and "blocks this call" in result[2] and SECRET not in result[2], result)
    check("...after creating the file, whose identity it printed, so the shim can remove it",
          result[1].strip() == transducer.identity((directory / transducer.TRANSCRIPT_NAME).lstat()), result)

    # --- The whole shim -------------------------------------------------------
    project = base / "project"
    hooks = project / ".kiro" / "hooks"
    hooks.mkdir(parents=True)
    for name in ("probity-kiro.sh", "probity-kiro-translate.py", "kiro-transcript-to-claude.py",
                 "probity-kiro-decision-log.py"):
        shutil.copy(_HERE / name, hooks / name)
    bin_dir = project / "node_modules" / ".bin"
    bin_dir.mkdir(parents=True)
    probe = base / "probe"
    probe.mkdir()
    # The stand-in for Probity records that it ran, the payload, and the
    # transcript the payload names; it denies when the probe holds `deny`.
    (bin_dir / "probity-claude").write_text(
        "#!/bin/sh\n"
        'cat > "$PROBE/payload.json"\n'
        'touch "$PROBE/ran"\n'
        "tp=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get(\"transcript_path\", \"\"))' "
        '"$PROBE/payload.json")\n'
        '[ -n "$tp" ] && cp "$tp" "$PROBE/transcript.seen"\n'
        f"[ -e \"$PROBE/deny\" ] && printf '%s' '{DENY}'\n"
        "exit 0\n")
    (bin_dir / "probity-claude").chmod(0o755)
    shim_tmp = base / "shim-tmp"
    shim_tmp.mkdir(mode=0o700)

    def reset_probe(deny=False):
        for entry in probe.iterdir():
            entry.unlink()
        if deny:
            (probe / "deny").touch()

    def payload():
        try:
            return json.loads((probe / "payload.json").read_text())
        except (OSError, ValueError):
            return None

    def start_shim(**env_extra):
        env = {k: v for k, v in os.environ.items() if k not in ("KIRO_SESSION_ID", "NODE_PATH", "PROBITY_KIRO_LOG")}
        env.update(HOME=str(home), TMPDIR=str(shim_tmp), PROBE=str(probe), PROBITY_DECISION_LOG="off")
        env.update(env_extra)
        process = subprocess.Popen(["bash", str(hooks / "probity-kiro.sh")], stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=str(project),
                                   env=env, start_new_session=True)
        process.stdin.write(json.dumps(event()))
        process.stdin.close()
        process.stdin = None  # So communicate() does not flush it again.
        return process

    def finish(process):
        try:
            out, err = process.communicate(timeout=RUN_LIMIT_S)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            out, err = process.communicate()
            return None, out, f"still running after {RUN_LIMIT_S} s"
        return process.returncode, out, err

    def leftovers():
        return sorted(os.listdir(shim_tmp))

    def held():
        """Waits until the transcript step is reading the piped session
        file (it opens it after creating the transcript), and returns the
        pipe's write end and the step's private directory."""
        ends = time.time() + RUN_LIMIT_S
        while True:
            try:
                fd = os.open(session_file, os.O_WRONLY | os.O_NONBLOCK)
                break
            except OSError:
                if time.time() > ends:
                    raise
                time.sleep(0.02)
        os.set_blocking(fd, True)
        found = glob.glob(str(shim_tmp / "probity-kiro-transcript.*"))
        return fd, pathlib.Path(found[0]) if len(found) == 1 else None

    def release(fd):
        os.write(fd, SESSION_TEXT.encode())
        os.close(fd)

    honest_session()
    reset_probe()
    result = finish(start_shim())
    check("an allowed call: the transcript reaches Probity", result[0] == 0
          and (probe / "transcript.seen").read_text() == EXPECTED, (result, list(probe.iterdir())))
    check("...from the shim's private directory",
          (payload() or {}).get("transcript_path", "").startswith(str(shim_tmp / "probity-kiro-transcript.")),
          payload())
    check("...and nothing is left in the temp folder", leftovers() == [], leftovers())

    reset_probe(deny=True)
    result = finish(start_shim())
    check("a denied call: blocked, and nothing is left in the temp folder",
          result[0] == 2 and "judged" in result[2] and leftovers() == [], (result, leftovers()))

    # A session file the transducer can't open: it fails, and the call is
    # judged without a transcript, as before.
    honest_session()
    session_file.chmod(0)
    reset_probe()
    try:
        result = finish(start_shim())
    finally:
        session_file.chmod(0o600)
    check("a transducer that fails: Probity judges the call with no transcript_path",
          result[0] == 0 and (probe / "ran").exists() and "transcript_path" not in (payload() or {"transcript_path": 1}),
          (result, payload()))
    check("...and nothing is left in the temp folder", leftovers() == [], leftovers())

    # Held in the transcript step, after the transcript exists.
    def held_case(swap, **env_extra):
        piped_session()
        reset_probe()
        process = start_shim(**env_extra)
        fd, directory = held()
        state = swap(directory)
        release(fd)
        return finish(process), state

    def blocked(result, words):
        code, _, err = result
        return (code == 2 and words in err and "blocks this call" in err and SECRET not in err
                and not (probe / "ran").exists())

    def fifo_at_name(directory):
        (directory / transducer.TRANSCRIPT_NAME).rename(directory / "moved.jsonl")
        os.mkfifo(directory / transducer.TRANSCRIPT_NAME)
        return directory
    started = time.time()
    result, directory = held_case(fifo_at_name)
    check("a named pipe swapped in at the transcript's name: the hook blocks, before Probity runs",
          blocked(result, "its file was replaced"), result)
    check("...without waiting on the pipe or the deadline", result[0] is not None, result)
    shutil.rmtree(directory)

    swapped_target = kept("shim-symlink-target")

    def symlink_at_name(directory):
        (directory / transducer.TRANSCRIPT_NAME).unlink()
        (directory / transducer.TRANSCRIPT_NAME).symlink_to(swapped_target)
        return directory
    result, directory = held_case(symlink_at_name)
    check("a symlink swapped in at the transcript's name: the hook blocks, and the target's bytes and mode are unchanged",
          blocked(result, "its file was replaced") and unchanged(swapped_target), (result, swapped_target.read_text()))
    check("...and the clean-up leaves the symlink's target alone",
          unchanged(swapped_target) and (directory / transducer.TRANSCRIPT_NAME).is_symlink())
    shutil.rmtree(directory)

    shim_elsewhere = private("shim-elsewhere")

    def dir_to_symlink_shim(directory):
        moved = directory.with_name(directory.name + "-moved")
        directory.rename(moved)
        directory.symlink_to(shim_elsewhere)
        return directory, moved
    result, (directory, moved) = held_case(dir_to_symlink_shim)
    check("the private directory replaced by a symlink to another directory: the hook blocks",
          blocked(result, "its directory was replaced"), result)
    check("...nothing is written in, or removed from, the other directory, and the link is left",
          not any(shim_elsewhere.iterdir()) and directory.is_symlink(), list(shim_elsewhere.iterdir()))
    directory.unlink()
    shutil.rmtree(moved)

    def dir_to_file_shim(directory):
        moved = directory.with_name(directory.name + "-moved")
        directory.rename(moved)
        directory.write_text("keep\n")
        return directory, moved
    result, (directory, moved) = held_case(dir_to_file_shim)
    check("the private directory replaced by a file: the hook blocks, and the file is unchanged",
          blocked(result, "its directory was replaced") and directory.read_text() == "keep\n", result)
    directory.unlink()
    shutil.rmtree(moved)
    check("after the swaps, the test's own clean-up leaves the temp folder empty", leftovers() == [], leftovers())

    # SIGTERM to the shim while the transcript step runs: the shell runs its
    # trap once the step returns, and the trap removes what it made.
    def terminate(directory):
        os.kill(current[0].pid, signal.SIGTERM)
        return directory
    piped_session()
    reset_probe()
    current = [start_shim()]
    fd, _ = held()
    terminate(None)
    release(fd)
    result = finish(current[0])
    check("SIGTERM to the shim: it exits 143 before Probity runs, and nothing is left in the temp folder",
          result[0] == 143 and not (probe / "ran").exists() and leftovers() == [], (result, leftovers()))

    # A session read that never ends: the shim blocks at the transcript
    # step's deadline (10 s from the hook's start), not at kiro-cli's 60 s.
    piped_session()
    reset_probe()
    result = finish(start_shim())
    check("a session read that never ends: the hook blocks with the deadline's reason, before Probity runs",
          blocked(result, "within 10 s of the hook's start"), result)
    check("...and nothing is left in the temp folder", leftovers() == [], leftovers())

    # The shim writes its own decision line for a block at this step.
    log = base / "decisions.jsonl"
    result, directory = held_case(fifo_at_name, PROBITY_DECISION_LOG=str(log))
    shutil.rmtree(directory)
    ends = time.time() + RUN_LIMIT_S
    while not log.exists() and time.time() < ends:
        time.sleep(0.05)
    try:
        line = json.loads(log.read_text().splitlines()[0])
    except (OSError, ValueError, IndexError):
        line = {}
    check("a block at the transcript step gets a decision line: by probity-kiro:transcript, error, infra",
          line.get("by") == "probity-kiro:transcript" and line.get("decision") == "error"
          and line.get("class") == "infra" and SECRET not in json.dumps(line), line)

if failures:
    raise SystemExit(f"{len(failures)} check(s) failed")
print("all checks passed")
