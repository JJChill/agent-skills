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
(the step takes its directory as an argument), or the step is held at a
point the test controls, by test code only:

- step-level cases run the step through a wrapper script that makes the
  transducer wait on a pipe the test holds, after the file is created;
- shim-level cases put a stand-in `python3` first on the shim's PATH,
  which runs the real one, holding the `transcript` step (after the file
  is created) or the clean-up on a named pipe the test holds when a flag
  file in the test's folder says so.

Nothing in the shim reads an environment variable for the tests.
"""
import contextlib
import glob
import importlib.util
import json
import os
import pathlib
import resource
import select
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
# The shim's behaviour is asserted with the stock macOS bash 3.2 where it is there.
BASH = "/bin/bash" if os.path.exists("/bin/bash") else "bash"

failures = []


def check(name, condition, detail=""):
    print(f"  {'ok' if condition else 'FAIL'}: {name}")
    if not condition:
        failures.append(name)
        if detail:
            print(f"      {str(detail)[:600]}")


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
# How long a check waits for a stopped step's child to be gone; it only
# runs out when the child was not stopped.
CHILD_LIMIT_S = 30


def expected_transcript(text=SESSION_TEXT):
    # One state across lines, as the transducer keeps it.
    out, state = [], {}
    for line in text.splitlines(keepends=True):
        transducer.transduce_line(line, lambda obj: out.append(json.dumps(obj) + "\n"), state)
    return "".join(out)


transducer.SESSION_CWD = "/nowhere"  # the `cwd` of each event below, which the step passes on (#421)
EXPECTED = expected_transcript()


def event(tool="fs_write"):
    tool_input = ({"path": f"/nowhere/{SECRET}.kt", "text": SECRET} if tool == "fs_write"
                  else {"operations": [{"mode": "Line", "path": f"/nowhere/{SECRET}.kt"}]})
    return {"hook_event_name": "PreToolUse", "session_id": SESSION, "cwd": "/nowhere", "tool_name": tool,
            "tool_input": tool_input}


def text_of(path):
    """The file's text, or None: a check reads through this, so a mutant
    that removes the file fails the check instead of stopping the file."""
    try:
        return pathlib.Path(path).read_text()
    except OSError:
        return None


def survivors(marker):
    """Live processes (zombies count as gone) with `marker` in their arguments."""
    out = subprocess.run(["ps", "-A", "-o", "pid=,stat=,command="], capture_output=True, text=True).stdout
    found = []
    for line in out.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3 and marker in parts[2] and not parts[1].startswith("Z") and int(parts[0]) != os.getpid():
            found.append(int(parts[0]))
    return found


def still_running(marker, limit=CHILD_LIMIT_S):
    """The processes `survivors` finds once none is left or `limit` has
    passed. A process that has finished its work (the shim's background
    decision note, a child just killed) still shows in `ps` until it has
    exited, so one reading of `ps` can find it."""
    ends = time.time() + limit
    while True:
        left = survivors(marker)
        if not left or time.time() >= ends:
            return left
        time.sleep(0.05)


def closed(fd, limit=CHILD_LIMIT_S):
    """True once every holder of the pipe's write end `fd` reads from has
    closed it (a process holding it has ended); False after `limit`."""
    ends = time.time() + limit
    while True:
        left = ends - time.time()
        if left <= 0:
            return False
        if select.select([fd], [], [], left)[0] and not os.read(fd, 4096):
            return True


class Stopped(BaseException):
    """SIGTERM to this test: raised so the clean-up below runs."""


def stopped(signum, frame):
    raise Stopped()


signal.signal(signal.SIGTERM, stopped)


@contextlib.contextmanager
def stopping_what_it_started(tmp):
    """On the way out, however the checks ended, stops every process with
    the test's folder in its arguments, before that folder is removed."""
    try:
        yield
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        marker = str(pathlib.Path(tmp).resolve())
        for pid in survivors(marker):
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                pass
        ends = time.time() + CHILD_LIMIT_S
        while survivors(marker) and time.time() < ends:
            time.sleep(0.05)


with tempfile.TemporaryDirectory() as tmp, stopping_what_it_started(tmp):
    base = pathlib.Path(tmp).resolve()
    home = base / "home"
    session_dir = home / ".kiro" / "sessions" / "workspace" / SESSION
    session_dir.mkdir(parents=True)
    session_file = session_dir / "messages.jsonl"

    def clear_session():
        if session_file.is_dir() and not session_file.is_symlink():
            session_file.rmdir()
        elif session_file.exists() or session_file.is_symlink():
            session_file.unlink()

    def honest_session(text=SESSION_TEXT):
        clear_session()
        session_file.write_text(text)

    # Session files that are not regular files: the step opens nothing
    # that could hold it, and there is no transcript.
    def fifo_session():
        clear_session()
        os.mkfifo(session_file)

    def device_session():
        clear_session()
        session_file.symlink_to(os.devnull)

    def directory_session():
        clear_session()
        session_file.mkdir()

    NOT_REGULAR = [("a named pipe", fifo_session), (f"a symlink to a device ({os.devnull})", device_session),
                   ("a directory", directory_session)]

    # --- The step, run on a directory set up beforehand -------------------
    def step(directory, hook_started=None, limit_file_size=None):
        env = dict(os.environ, HOME=str(home), PROBITY_KIRO_HOOK_STARTED=str(hook_started or time.time()))

        def limited():
            resource.setrlimit(resource.RLIMIT_FSIZE, (limit_file_size, limit_file_size))
        process = subprocess.Popen([sys.executable, str(_TRANSLATE), "transcript", str(directory)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                   env=env, start_new_session=True,
                                   preexec_fn=limited if limit_file_size is not None else None)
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
        try:
            return target.read_text() == "keep\n" and stat.S_IMODE(target.lstat().st_mode) == mode
        except OSError:
            return False

    def refused(result, words):
        code, _, err = result
        return code == 3 and words in err and "blocks this call" in err and SECRET not in err

    honest_session()
    directory = private("honest")
    result = step(directory)
    written = directory / transducer.TRANSCRIPT_NAME
    check("the step writes the transcript into its directory: exit 0, the transduced session, mode 600",
          result[0] == 0 and text_of(written) == EXPECTED and stat.S_IMODE(written.stat().st_mode) == 0o600,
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
          refused(result, "something was already at its name") and unchanged(target), (result, text_of(target)))

    directory = private("hardlink-at-name")
    target = kept("hardlink-target")
    os.link(target, directory / transducer.TRANSCRIPT_NAME)
    result = step(directory)
    check("a hard link to another file at the transcript's name: refused, and that file is unchanged",
          refused(result, "something was already at its name") and unchanged(target), (result, text_of(target)))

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

    # --- The session file -----------------------------------------------------
    # The old shim skipped a session file that was not a regular file
    # (`[ -f ]`). The step opens it without blocking and goes on only when
    # the descriptor is a regular file, before it creates anything.
    for label, make in NOT_REGULAR:
        make()
        directory = private("not-regular-" + make.__name__)
        result = step(directory)
        check(f"{label} at the session file: no transcript (exit 1) at once, nothing created, nothing printed",
              result[0] == 1 and not any(directory.iterdir()) and result[1] == "" and result[2] == "",
              (result, list(directory.iterdir())))

    # A line longer than the limit is skipped as malformed, never held whole.
    line_limit = getattr(transducer, "LINE_LIMIT", 16 * 1024 * 1024)
    long_line = json.dumps({"id": "x", "payload": {"type": "user", "content": "x" * line_limit}}) + "\n"
    honest_session(json.dumps(LINES[0]) + "\n" + long_line + "".join(json.dumps(line) + "\n" for line in LINES[1:]))
    directory = private("long-line")
    result = step(directory)
    check(f"a session line over {line_limit} bytes is skipped as malformed; the lines around it are kept",
          result[0] == 0 and text_of(directory / transducer.TRANSCRIPT_NAME) == EXPECTED,
          (result, len(text_of(directory / transducer.TRANSCRIPT_NAME) or "")))
    del long_line

    # The transcript holds the whole session, however long: probity-claude
    # gives Probity the newest part of a long transcript, so a cut would
    # leave the newest events out (#306).
    newest = {"id": "newest", "payload": {"type": "user", "content": "NEWEST-EVENT-OF-THE-SESSION"}}
    filler = "".join(json.dumps({"id": f"f{n}", "payload": {"type": "user", "content": f"filler {n} " + "y" * 200}})
                     + "\n" for n in range(1500))
    long_session = SESSION_TEXT + filler + json.dumps(newest) + "\n"
    honest_session(long_session)
    directory = private("long-session")
    result = step(directory)
    whole = text_of(directory / transducer.TRANSCRIPT_NAME) or ""
    last = whole.splitlines()[-1] if whole else ""
    check("a session of a few hundred KB is transcribed whole: the transcript's last line is the session's "
          "newest event", result[0] == 0 and len(whole) > 256 * 1024 and whole == expected_transcript(long_session)
          and json.loads(last or "{}").get("message", {}).get("content", [{}])[0].get("text")
          == "NEWEST-EVENT-OF-THE-SESSION", (result, len(whole), last[:200]))

    # A line the transducer can't read is skipped as malformed, like a line
    # that is not JSON: it must not block every later call of the session.
    UNREADABLE = [
        ("100,000 nested arrays", "[" * 100000 + "]" * 100000),
        ("a list toolCallId", json.dumps({"id": "b1", "payload": {"type": "tool_call", "toolCallId": ["x"],
                                                                   "toolName": "execute_bash",
                                                                   "args": {"command": "ls"}}})),
        ("delete_file with a list targetFile", json.dumps({"id": "b2", "payload": {
            "type": "tool_call", "toolCallId": "b2", "toolName": "delete_file", "args": {"targetFile": ["a"]}}})),
        ("a 2.x Prompt with numeric content", json.dumps({"kind": "Prompt", "data": {"content": 5}})),
    ]

    def with_unreadable(line):
        return (json.dumps(LINES[0]) + "\n" + json.dumps(LINES[1]) + "\n" + line + "\n"
                + json.dumps(LINES[2]) + "\n")
    for label, bad in UNREADABLE:
        honest_session(with_unreadable(bad))
        directory = private("unreadable-" + str(UNREADABLE.index((label, bad))))
        result = step(directory)
        check(f"a session line with {label}, in the middle of the session: skipped (exit 0), and the transcript "
              "holds the events before and after it", result[0] == 0
              and text_of(directory / transducer.TRANSCRIPT_NAME) == EXPECTED, result)

    # A line that is not UTF-8 is skipped, and the lines around it are
    # kept: with the bad byte in the middle of the line, and in a line
    # that runs across the reader's 64 KiB chunk boundary.
    first, rest = (json.dumps(LINES[0]) + "\n").encode(), "".join(json.dumps(l) + "\n" for l in LINES[1:]).encode()
    bad_line = b'{"id": "u", "payload": {"type": "user", "content": "bad \xff byte"}}\n'
    chunk = getattr(transducer, "READ_CHUNK", 64 * 1024)
    pad = b" " * (chunk - len(first) - 10 - 1) + b"\n"
    across = b'{"id": "v", "payload": {"type": "user", "content": "' + b"z" * 20 + b'\xff"}}\n'
    for label, data in (("in the middle of a line", first + bad_line + rest),
                        (f"in a line across the {chunk}-byte chunk boundary", first + pad + across + rest)):
        clear_session()
        session_file.write_bytes(data)
        directory = private("not-utf8-" + str(len(data)))
        result = step(directory)
        check(f"a session line that is not UTF-8 ({label}) is skipped, and the lines around it are kept",
              result[0] == 0 and text_of(directory / transducer.TRANSCRIPT_NAME) == EXPECTED, result)
    check("...the second starts before the boundary, and its bad byte is after it",
          len(first + pad) < chunk <= (first + pad + across).index(b"\xff"))

    # A write that fails once the file exists (a full temp volume, here a
    # file-size limit on the step alone) blocks: the file is no transcript
    # Probity could be given, and nothing else would say so.
    honest_session()
    directory = private("write-fails")
    result = step(directory, limit_file_size=64)
    check("a write that fails after the file is created blocks (exit 3), with a reason and no tool input",
          result[0] == 3 and "could not write this session's history" in result[2] and "EFBIG" in result[2]
          and "blocks this call" in result[2] and SECRET not in result[2], result)
    check("...and, since the error is EFBIG, the reason says the temp folder may be full",
          "The temp folder may be full; free space there before retrying." in result[2], result)

    # Any other failure once the file exists, and a child that ends with
    # no result: the reason names what failed, and does not send the user
    # to free space. The step runs through a wrapper (test code) that
    # makes the transducer raise EIO, or the child exit 5.
    failing = base / "failing.py"
    failing.write_text(
        "import errno, importlib.util, os, sys\n"
        "translate_path, mode = sys.argv[1], sys.argv[2]\n"
        "spec = importlib.util.spec_from_file_location('probity_kiro_translate_failing', translate_path)\n"
        "translate = importlib.util.module_from_spec(spec)\n"
        "spec.loader.exec_module(translate)\n"
        "module = translate._transducer()\n"
        "def transduce(src, out):\n"
        "    if mode == 'eio':\n"
        "        raise OSError(errno.EIO, 'input/output error')\n"
        "    os._exit(5)\n"
        "module.transduce = transduce\n"
        "translate._transducer = lambda: module\n"
        "sys.exit(translate.main([translate_path] + sys.argv[3:]))\n")
    for mode, words in (("eio", "(EIO)"), ("exit", "(its step ended without a result)")):
        honest_session()
        directory = private("failing-" + mode)
        process = subprocess.run([sys.executable, str(failing), str(_TRANSLATE), mode, "transcript", str(directory)],
                                 input=json.dumps(event()), capture_output=True, text=True, timeout=RUN_LIMIT_S,
                                 env=dict(os.environ, HOME=str(home), PROBITY_KIRO_HOOK_STARTED=str(time.time())))
        err = process.stderr
        check(f"a failure once the file exists other than a full volume {words}: exit 3, a reason that names it "
              "and says the call is blocked, and no advice to free space", process.returncode == 3
              and words in err and "blocks this call" in err and "Retry it." in err and "free space" not in err
              and "may be full" not in err and SECRET not in err, (process.returncode, err))
    _tspec = importlib.util.spec_from_file_location("probity_kiro_translate_reason", _TRANSLATE)
    translate_module = importlib.util.module_from_spec(_tspec)
    _tspec.loader.exec_module(translate_module)
    reason_of = getattr(translate_module, "transcript_reason", lambda *args: "")
    check("ENOSPC and EDQUOT are full-volume errors as well: their reason says to free space",
          all("The temp folder may be full; free space there before retrying." in reason_of(3, "failed", name)
              and f"({name})" in reason_of(3, "failed", name) for name in ("ENOSPC", "EDQUOT", "EFBIG")),
          [reason_of(3, "failed", name) for name in ("ENOSPC", "EDQUOT")])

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
          and text_of(directory / "moved.jsonl") == EXPECTED, error)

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
    clean(directory, "1:1")
    check("...never a file it did not create", text_of(directory / transducer.TRANSCRIPT_NAME) == "not ours\n")
    check("...and with no identity, only an empty directory",
          clean(directory, "").returncode == 0 and text_of(directory / transducer.TRANSCRIPT_NAME) == "not ours\n")
    keep_beside = private("clean-beside")
    ident = step(keep_beside)[1].strip()
    (keep_beside / "beside.txt").write_text("keep\n")
    clean(keep_beside, ident)
    check("...and never a directory that still holds something: only its own file goes",
          text_of(keep_beside / "beside.txt") == "keep\n" and not (keep_beside / transducer.TRANSCRIPT_NAME).exists())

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

    # --- The deadline, and the step's child ------------------------------
    # The step runs through a wrapper (test code) that makes the transducer
    # wait on a pipe the test holds, after the file is created. With
    # `fake`, the wrapper's clock reads the hook's start until the step has
    # printed the file's identity, then 11 s after it: the deadline passes
    # then, and only then. The child also holds a second pipe the test
    # reads, which closes when the child (and the step) are gone.
    stall = base / "stall.py"
    stall.write_text(
        "import importlib.util, os, sys, time, types\n"
        "translate_path, clock, hold, life = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])\n"
        "spec = importlib.util.spec_from_file_location('probity_kiro_translate_stall', translate_path)\n"
        "translate = importlib.util.module_from_spec(spec)\n"
        "spec.loader.exec_module(translate)\n"
        "module = translate._transducer()\n"
        "real = module.transduce\n"
        "def transduce(src, out):\n"
        "    os.read(hold, 1)\n"
        "    real(src, out)\n"
        "module.transduce = transduce\n"
        "translate._transducer = lambda: module\n"
        "if clock == 'fake':\n"
        "    started = float(os.environ['PROBITY_KIRO_HOOK_STARTED'])\n"
        "    printed = []\n"
        "    class Out:\n"
        "        def __init__(self, inner):\n"
        "            self.inner = inner\n"
        "        def write(self, text):\n"
        "            printed.append(text)\n"
        "            return self.inner.write(text)\n"
        "        def flush(self):\n"
        "            self.inner.flush()\n"
        "    sys.stdout = Out(sys.stdout)\n"
        "    fake = types.ModuleType('time')\n"
        "    fake.__dict__.update(time.__dict__)\n"
        "    fake.time = lambda: started + 11 if printed else started\n"
        "    translate.time = fake\n"
        "sys.exit(translate.main([translate_path] + sys.argv[5:]))\n")

    def stalled_step(name, clock):
        honest_session()
        directory = private(name)
        hold_r, hold_w = os.pipe()
        life_r, life_w = os.pipe()
        env = dict(os.environ, HOME=str(home), PROBITY_KIRO_HOOK_STARTED=str(time.time()))
        process = subprocess.Popen([sys.executable, str(stall), str(_TRANSLATE), clock, str(hold_r), str(life_w),
                                    "transcript", str(directory)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   env=env, pass_fds=(hold_r, life_w), start_new_session=True)
        os.close(hold_r)
        os.close(life_w)
        process.stdin.write(json.dumps(event()).encode())
        process.stdin.close()
        process.stdin = None
        return process, directory, hold_w, life_r

    def end_stall(process, directory, hold_w, life_r):
        # Lets a child the step failed to stop finish, and stops anything left.
        os.close(hold_w)
        for pid in survivors(str(directory)):
            os.kill(pid, signal.SIGTERM)
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
        process.communicate()
        os.close(life_r)

    process, directory, hold_w, life_r = stalled_step("stall", "fake")
    try:
        out, err = process.communicate(timeout=RUN_LIMIT_S)
        result = (process.returncode, out.decode(), err.decode())
    except subprocess.TimeoutExpired:
        result = (None, "", f"still running after {RUN_LIMIT_S} s")
    check("a session read that never ends: the step gives up at its deadline with exit 124 and a reason, "
          "no tool input", result[0] == 124 and "within 10 s of the hook's start" in result[2]
          and "blocks this call" in result[2] and SECRET not in result[2], result)
    check("...after creating the file, whose identity it printed, so the shim can remove it",
          result[1].strip() == transducer.identity((directory / transducer.TRANSCRIPT_NAME).lstat()), result)
    gone = closed(life_r)
    left = still_running(str(directory)) if gone else survivors(str(directory))
    check("...and once the step has returned on its deadline, its child is gone: no process with the step's "
          "directory in its arguments remains", gone and left == [], (gone, left))
    end_stall(process, directory, hold_w, life_r)

    # SIGTERM to the step's parent alone, once the child has reported.
    process, directory, hold_w, life_r = stalled_step("stall-term", "real")
    ready, ends = b"", time.time() + RUN_LIMIT_S
    while b"\n" not in ready and time.time() < ends:
        if select.select([process.stdout], [], [], max(0.0, ends - time.time()))[0]:
            chunk = os.read(process.stdout.fileno(), 4096)
            if not chunk:
                break
            ready += chunk
    os.kill(process.pid, signal.SIGTERM)
    try:
        process.wait(timeout=RUN_LIMIT_S)
    except subprocess.TimeoutExpired:
        pass
    code = process.returncode
    gone = closed(life_r)
    left = still_running(str(directory)) if gone else survivors(str(directory))
    check("SIGTERM to the step's parent alone: it exits 143, and its child is gone: no process with the step's "
          "directory in its arguments remains", code == 143 and gone and left == [], (ready, code, gone, left))
    end_stall(process, directory, hold_w, life_r)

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

    # The stand-in python3, first on the shim's PATH. It runs the real one,
    # except: with `exit-transcript` holding a number, the transcript step
    # ends with that status at once; with `pause-transcript`, the
    # transcript step's transducer first reads the named pipe `pause` to
    # its end, after the file is created; with `pause-clean`, the clean-up
    # first reads a line from `pause`.
    seam = base / "seam"
    seam.mkdir()
    seam_bin = seam / "bin"
    seam_bin.mkdir()
    pause = seam / "pause"
    os.mkfifo(pause)
    wrap = seam / "wrap.py"
    wrap.write_text(
        "import importlib.util, os, sys\n"
        "spec = importlib.util.spec_from_file_location('probity_kiro_translate_seam', sys.argv[1])\n"
        "translate = importlib.util.module_from_spec(spec)\n"
        "spec.loader.exec_module(translate)\n"
        "found = translate._transducer\n"
        "def paused():\n"
        "    module = found()\n"
        f"    if module is not None and os.path.exists({str(seam / 'pause-transcript')!r}):\n"
        "        real = module.transduce\n"
        "        def transduce(src, out):\n"
        f"            with open({str(pause)!r}) as fifo:\n"
        "                fifo.read()\n"
        "            real(src, out)\n"
        "        module.transduce = transduce\n"
        "    return module\n"
        "translate._transducer = paused\n"
        "sys.exit(translate.main(sys.argv[1:]))\n")
    (seam_bin / "python3").write_text(
        "#!/bin/sh\n"
        'if [ "$2" = transcript ]; then\n'
        f"  if [ -f '{seam}/exit-transcript' ]; then\n"
        f"    read code < '{seam}/exit-transcript'\n"
        '    exit "$code"\n'
        "  fi\n"
        f"  exec '{sys.executable}' '{wrap}' \"$@\"\n"
        "fi\n"
        f"if [ \"$2\" = transcript-clean ] && [ -f '{seam}/pause-clean' ]; then\n"
        f"  read go < '{pause}'\n"
        "fi\n"
        f"exec '{sys.executable}' \"$@\"\n")
    (seam_bin / "python3").chmod(0o755)

    def set_seam(flag=None, value=""):
        for name in ("exit-transcript", "pause-transcript", "pause-clean"):
            if (seam / name).exists():
                (seam / name).unlink()
        if flag:
            (seam / flag).write_text(value)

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

    def start_shim(tool="fs_write", **env_extra):
        env = {k: v for k, v in os.environ.items() if k not in ("KIRO_SESSION_ID", "NODE_PATH", "PROBITY_KIRO_LOG")}
        env.update(HOME=str(home), TMPDIR=str(shim_tmp), PROBE=str(probe), PROBITY_DECISION_LOG="off",
                   PATH=f"{seam_bin}:{os.environ.get('PATH', '')}")
        env.update(env_extra)
        process = subprocess.Popen([BASH, str(hooks / "probity-kiro.sh")], stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=str(project),
                                   env=env, start_new_session=True)
        process.stdin.write(json.dumps(event(tool)))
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

    def held(process):
        """Waits until the stand-in is reading `pause` (the transcript
        step after creating its file, or the clean-up), and returns the
        pipe's write end and the step's private directory."""
        ends = time.time() + RUN_LIMIT_S
        while True:
            try:
                fd = os.open(pause, os.O_WRONLY | os.O_NONBLOCK)
                break
            except OSError:
                if time.time() > ends or process.poll() is not None:
                    return None, None
                time.sleep(0.02)
        os.set_blocking(fd, True)
        found = glob.glob(str(shim_tmp / "probity-kiro-transcript.*"))
        return fd, pathlib.Path(found[0]) if len(found) == 1 else None

    def release(fd):
        if fd is None:
            return
        try:
            os.write(fd, b"go\n")
        except BrokenPipeError:
            pass
        os.close(fd)

    set_seam()
    honest_session()
    reset_probe()
    result = finish(start_shim())
    check("an allowed call: the transcript reaches Probity", result[0] == 0
          and text_of(probe / "transcript.seen") == EXPECTED, (result, list(probe.iterdir())))
    check("...from the shim's private directory",
          (payload() or {}).get("transcript_path", "").startswith(str(shim_tmp / "probity-kiro-transcript.")),
          payload())
    check("...and nothing is left in the temp folder", leftovers() == [], leftovers())

    reset_probe(deny=True)
    result = finish(start_shim())
    check("a denied call: blocked, and nothing is left in the temp folder",
          result[0] == 2 and "judged" in result[2] and leftovers() == [], (result, leftovers()))

    # A session file the transducer can't open: there is no transcript,
    # and the call is judged without one, as before.
    honest_session()
    session_file.chmod(0)
    reset_probe()
    try:
        result = finish(start_shim())
    finally:
        session_file.chmod(0o600)
    check("a session file that can't be opened: Probity judges the call with no transcript_path",
          result[0] == 0 and (probe / "ran").exists() and "transcript_path" not in (payload() or {"transcript_path": 1}),
          (result, payload()))
    check("...and nothing is left in the temp folder", leftovers() == [], leftovers())

    # A session file that is not a regular file: no transcript, at once
    # (a wait would end in the deadline's block, not in these verdicts).
    for label, make in NOT_REGULAR:
        make()
        reset_probe()
        result = finish(start_shim())
        check(f"{label} at the session file, on a write: judged with no transcript_path, not blocked",
              result[0] == 0 and (probe / "ran").exists()
              and "transcript_path" not in (payload() or {"transcript_path": 1}) and leftovers() == [],
              (result, payload(), leftovers()))
        reset_probe()
        result = finish(start_shim(tool="fs_read"))
        check(f"{label} at the session file, on a read: allowed, Probity not asked",
              result[0] == 0 and not (probe / "ran").exists() and leftovers() == [], (result, leftovers()))

    # Any exit of the transcript step but 0 (written) and 1 (none) blocks:
    # an older probity-kiro-translate.py without the step (64), a python3
    # that can't be run (126, 127), the step killed by a signal (137,
    # 143), or anything else (2, 255). The reason points the right way.
    honest_session()
    for code in (2, 64, 126, 127, 137, 143, 255):
        set_seam("exit-transcript", f"{code}\n")
        reset_probe()
        result = finish(start_shim())
        check(f"the transcript step ending with exit {code}: the hook blocks before Probity runs, with a reason",
              result[0] == 2 and f"exit {code}" in result[2] and "blocks this call" in result[2]
              and SECRET not in result[2] and not (probe / "ran").exists() and leftovers() == [],
              (result, leftovers()))
        err = result[2]
        if code == 64:
            right = "older than it: run /probity-update" in err
        elif code in (126, 127):
            right = "could not run python3" in err and "/probity-update" not in err and "older" not in err
        else:
            right = ("ended without a result" in err and "Retry it; if it happens again, run /probity-update." in err
                     and "older" not in err)
        check(f"...and its reason for exit {code} says what happened", right, err)
    set_seam()

    # A session line the transducer can't read, in the middle of the
    # session, is skipped: a write is judged with the lines around it, and
    # a read is allowed, not blocked.
    for label, bad in UNREADABLE:
        honest_session(with_unreadable(bad))
        reset_probe()
        result = finish(start_shim())
        check(f"a session line with {label}, on a write: judged with the transcript of the lines around it",
              result[0] == 0 and (probe / "ran").exists() and text_of(probe / "transcript.seen") == EXPECTED
              and leftovers() == [], (result, leftovers()))
        reset_probe()
        result = finish(start_shim(tool="fs_read"))
        check(f"a session line with {label}, on a read: allowed", result[0] == 0 and leftovers() == [],
              (result, leftovers()))

    # Held in the transcript step, after the transcript exists.
    def held_case(swap, **env_extra):
        honest_session()
        reset_probe()
        set_seam("pause-transcript")
        process = start_shim(**env_extra)
        fd, directory = held(process)
        state = swap(directory) if directory is not None else None
        release(fd)
        set_seam()
        return finish(process), state

    def blocked(result, words):
        code, _, err = result
        return (code == 2 and words in err and "blocks this call" in err and SECRET not in err
                and not (probe / "ran").exists())

    def fifo_at_name(directory):
        (directory / transducer.TRANSCRIPT_NAME).rename(directory / "moved.jsonl")
        os.mkfifo(directory / transducer.TRANSCRIPT_NAME)
        return directory
    result, directory = held_case(fifo_at_name)
    check("a named pipe swapped in at the transcript's name: the hook blocks, before Probity runs",
          blocked(result, "its file was replaced"), result)
    check("...without waiting on the pipe or the deadline", result[0] is not None, result)
    if directory:
        shutil.rmtree(directory, ignore_errors=True)

    swapped_target = kept("shim-symlink-target")

    def symlink_at_name(directory):
        (directory / transducer.TRANSCRIPT_NAME).unlink()
        (directory / transducer.TRANSCRIPT_NAME).symlink_to(swapped_target)
        return directory
    result, directory = held_case(symlink_at_name)
    check("a symlink swapped in at the transcript's name: the hook blocks, and the target's bytes and mode are unchanged",
          blocked(result, "its file was replaced") and unchanged(swapped_target), (result, text_of(swapped_target)))
    check("...and the clean-up leaves the symlink's target alone",
          unchanged(swapped_target) and directory is not None and (directory / transducer.TRANSCRIPT_NAME).is_symlink())
    if directory:
        shutil.rmtree(directory, ignore_errors=True)

    shim_elsewhere = private("shim-elsewhere")

    def dir_to_symlink_shim(directory):
        moved = directory.with_name(directory.name + "-moved")
        directory.rename(moved)
        directory.symlink_to(shim_elsewhere)
        return directory, moved
    result, state = held_case(dir_to_symlink_shim)
    directory, moved = state or (None, None)
    check("the private directory replaced by a symlink to another directory: the hook blocks",
          blocked(result, "its directory was replaced"), result)
    check("...nothing is written in, or removed from, the other directory, and the link is left",
          not any(shim_elsewhere.iterdir()) and directory is not None and directory.is_symlink(),
          list(shim_elsewhere.iterdir()))
    if directory:
        directory.unlink(missing_ok=True)
        shutil.rmtree(moved, ignore_errors=True)

    def dir_to_file_shim(directory):
        moved = directory.with_name(directory.name + "-moved")
        directory.rename(moved)
        directory.write_text("keep\n")
        return directory, moved
    result, state = held_case(dir_to_file_shim)
    directory, moved = state or (None, None)
    check("the private directory replaced by a file: the hook blocks, and the file is unchanged",
          blocked(result, "its directory was replaced") and directory is not None and text_of(directory) == "keep\n",
          result)
    if directory:
        directory.unlink(missing_ok=True)
        shutil.rmtree(moved, ignore_errors=True)
    check("after the swaps, the test's own clean-up leaves the temp folder empty", leftovers() == [], leftovers())

    # HUP, INT or TERM to the shim while the transcript step runs: the
    # shell runs its trap once the step returns. Kiro blocks a call only on
    # exit 2, so the trap exits 2, and the clean-up removes what it made.
    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        honest_session()
        reset_probe()
        set_seam("pause-transcript")
        process = start_shim()
        fd, _ = held(process)
        if fd is not None:
            os.kill(process.pid, sig)
        release(fd)
        set_seam()
        result = finish(process)
        check(f"{sig.name} to the shim: it exits 2 (a block) before Probity runs, and nothing is left in the "
              "temp folder", result[0] == 2 and not (probe / "ran").exists() and leftovers() == [],
              (result, leftovers()))

    # TERM to the shim's whole process group during the clean-up after a
    # deny: the clean-up ignores it, so the block stands and nothing is left.
    honest_session()
    reset_probe(deny=True)
    set_seam("pause-clean")
    process = start_shim()
    fd, _ = held(process)
    if fd is not None:
        os.killpg(process.pid, signal.SIGTERM)
    release(fd)
    set_seam()
    result = finish(process)
    check("SIGTERM to the shim's process group during the clean-up after a deny: still exit 2, and nothing is "
          "left in the temp folder", fd is not None and result[0] == 2 and "judged" in result[2]
          and leftovers() == [], (fd, result, leftovers()))

    # A transcript step that never ends: the shim blocks at the step's
    # deadline (10 s from the hook's start), not at kiro-cli's 60 s.
    honest_session()
    reset_probe()
    set_seam("pause-transcript")
    result = finish(start_shim())
    set_seam()
    check("a session read that never ends: the hook blocks with the deadline's reason, before Probity runs",
          blocked(result, "within 10 s of the hook's start"), result)
    check("...and nothing is left in the temp folder", leftovers() == [], leftovers())

    # The shim writes its own decision line for a block at this step.
    log = base / "decisions.jsonl"
    result, directory = held_case(fifo_at_name, PROBITY_DECISION_LOG=str(log))
    if directory:
        shutil.rmtree(directory, ignore_errors=True)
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

    left = still_running(str(base))
    check("nothing the checks started is still running", left == [], left)

if failures:
    raise SystemExit(f"{len(failures)} check(s) failed")
print("all checks passed")
