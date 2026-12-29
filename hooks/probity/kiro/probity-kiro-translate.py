#!/usr/bin/env python3
"""
Translation helper for the Probity <-> Kiro PreToolUse shim.

Two subcommands, both stdin -> stdout so the shim can pipe cleanly
(the earlier inline `python3 - <<'PY'` form clashed the heredoc with the
piped payload on stdin, silently producing empty output = allow):

  event   Read a Kiro preToolUse event JSON on stdin, write the
          equivalent claude-code payload JSON on stdout. Emits NOTHING
          (and exits 0) for non-mutating tools, so the shim can fast-allow.
          Exits 2 with a reason on stdout for a write or shell tool it
          can't translate, which the shim blocks. An edit (str_replace)
          whose file isn't on disk waits up to $PROBITY_KIRO_EDIT_WAIT_S
          (default 2, at most 5) for it, then exits 2 the same way (#230).
          A transcript path, if provided via $TRANSCRIPT_TMP, is attached
          so Probity's history-based rules work under Kiro.

  reason  Read a Probity claude-code response JSON on stdin. If it is a
          deny, write the permissionDecisionReason on stdout; otherwise
          write nothing. The shim turns a non-empty reason into `exit 2`.

  transcript-path
          Read a Kiro preToolUse event JSON on stdin and write the path of
          its session file, or nothing: kiro-cli 2.x's
          ~/.kiro/sessions/cli/<id>.jsonl, or 3.x's
          ~/.kiro/sessions/<workspace>/sess_<id>/messages.jsonl (#176).

  transcript DIR
          Read a Kiro preToolUse event JSON on stdin and transduce its
          session file into DIR/transcript.jsonl, DIR being the shim's
          private `mktemp -d` directory (#306). The file is created with
          O_CREAT | O_EXCL and written through that descriptor, in a
          forked child the step stops 10 s after the hook's start. Exit 0
          written, 1 none (no session file, one that can't be opened or is
          not a regular file, or a transducer without write_private), 3
          refused or failed once started, 124 too slow, and 128 + the
          signal when a signal stops the step (its child is stopped too);
          the shim blocks on every exit but 0 and 1, with the reason this
          step writes to stderr. Stdout holds the file's identity, for:

  transcript-clean DIR [IDENTITY]
          Remove the file `transcript` created, if it is still that file,
          and DIR when it is empty, never following a symlink at DIR.
  deadline
          Read a Kiro preToolUse event JSON on stdin and write how many
          seconds Probity may take, or nothing for no limit. kiro-cli 3.x
          (event `PreToolUse`) drops an agent hook's timeout_ms, runs the
          hook for at most 60 s and then lets the call through, so the shim
          stops at $PROBITY_KIRO_TIMEOUT_S (default 55) and blocks instead.
          A value that isn't a number, is at or below 0, or is above 57
          can't block a call in time, so it gives the default.

  run SECONDS CMD...
          Run CMD with stdin passed through, for at most SECONDS (0: no
          limit) from $PROBITY_KIRO_HOOK_STARTED (epoch seconds; default
          now). CMD gets the deadline as $PROBITY_HOOK_DEADLINE_MS, so
          kiroJudge leaves time for a fallback judge, and
          $PROBITY_JUDGE_STATUS, a JSONL file the judges append their asks,
          answers and skips to. Past the deadline, CMD's process group gets
          SIGTERM, then SIGKILL a second later, and the reason, naming the
          judge it was waiting on, is written to stdout with exit 124.
          An error of the shim's own also writes a reason and exits 124,
          so the call is blocked rather than let through (#213).
          Every run appends one line to $PROBITY_KIRO_LOG when it names a
          path (deprecated, #267; unset or "off", nothing is written):
          the tool and file, the outcome, the reason for a block, and each
          judge event in ms from the hook's start. $PROBITY_KIRO_STAGES
          ("name=epoch-seconds ...", from the shim) adds when each step
          before CMD finished. A log path that isn't a
          plain file of this user's, in a directory only this user can
          write, is not written, and the run says so on stderr (#268).
          For an outcome probity-claude never saw (the deadline, the run
          step's own error, the bare probity bin, a wrapper that ended
          without a verdict and not by its own exit), the run step writes
          a decision line itself after the verdict, with the shim's
          $PROBITY_HOOK_ID (see the decision lines below).

  note DECISION BY CLASS
          Read a claude-code payload JSON on stdin and write the shim's
          decision line for an outcome the shell script decided (Probity
          installed nowhere). The shim runs it in the background after
          the verdict.

  install Read a claude-code payload JSON on stdin; exit 0 when it is a
          shell command that only installs packages (`npm ci`, `npm
          install`, pnpm/yarn/bun install), 1 otherwise. When Probity is
          installed nowhere the shim blocks every call but this one, so
          the session can recover (issue #90).
"""
import glob
import errno
import json
import math
import os
import re
import select
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time

# kiro-cli 2.x: `fs_write`/`write` with a `command` (create, strReplace,
# insert) and `content`. kiro-cli 3.x (V3 engine, #176): `fs_write` {path,
# text} rewrites the file, `str_replace` {path, oldStr, newStr,
# replace_all} edits it, `fs_append` {path, text} appends to it.
WRITE_TOOLS = {"fs_write", "write", "fsWrite"}
REPLACE_TOOLS = {"str_replace", "strReplace"}
APPEND_TOOLS = {"fs_append", "fsAppend"}
DELETE_TOOLS = {"delete_file", "deleteFile"}
SHELL_TOOLS = {
    "shell", "execute_bash", "execute_cmd", "executeBash", "executeCmd",
    "execute_pwsh", "run_command",
}
# Background processes: only `start` runs a command.
PROCESS_TOOLS = {"control_bash_process", "control_pwsh_process", "control_process"}
# Tools kiro-cli 3.1 files under its write or shell capability that the
# shim can't express as a Claude Write/Edit/Bash. A hook matched on `write`
# or `shell` sees them; allowing them would skip every rule, so they block.
UNTRANSLATABLE = {"edit_code", "semantic_rename", "smart_relocate", "create_hook"}
INSTALL_COMMAND = re.compile(
    r"^\s*(?:cd\s+\S+\s*(?:&&|;)\s*)?"
    r"(?:npm\s+(?:ci|install|i)|pnpm\s+(?:install|i)|yarn(?:\s+install)?|bun\s+install)"
    r"(?:\s+-[\w-]+(?:=\S+)?)*\s*$"
)


def _insert_result(path, cwd, content, insert_line):
    """Reconstruct a file's content after a Kiro `insert`, so content-based
    Probity rules (e.g. the glossary guard) see the true result rather than
    only the introduced text. The pending write hasn't run yet, so the file on
    disk is the pre-write state; fall back to the introduced text alone if it
    cannot be read."""
    full = path if os.path.isabs(path) else os.path.join(cwd, path)
    try:
        with open(full, "r", encoding="utf-8") as handle:
            existing = handle.read()
    except OSError:
        return content
    if isinstance(insert_line, int) and not isinstance(insert_line, bool):
        lines = existing.splitlines(keepends=True)
        idx = max(0, min(insert_line, len(lines)))
        block = content if content.endswith("\n") else content + "\n"
        return "".join(lines[:idx]) + block + "".join(lines[idx:])
    separator = "" if existing == "" or existing.endswith("\n") else "\n"
    return existing + separator + content


def _append_result(path, cwd, text):
    """A V3 `fs_append`'s resulting file: what is on disk (the write hasn't
    run yet), a newline if it doesn't end with one (as Kiro adds), then the
    appended text. The text alone for a new or unreadable file."""
    text = text if isinstance(text, str) else ""
    full = path if os.path.isabs(path) else os.path.join(cwd, path)
    try:
        with open(full, "r", encoding="utf-8") as handle:
            existing = handle.read()
    except Exception:
        return text
    separator = "" if existing == "" or existing.endswith("\n") else "\n"
    return existing + separator + text


def _quote(path):
    return "'" + path.replace("'", "'\\''") + "'"


def _edit(path, cwd, ti):
    return {
        "tool_name": "Edit",
        "tool_input": {
            "file_path": path,
            "old_string": ti.get("oldStr", ""),
            "new_string": ti.get("newStr", ""),
            "replace_all": ti.get("replace_all", ti.get("replaceAll")) is True,
        },
        "cwd": cwd,
    }


DEFAULT_EDIT_WAIT_S = 2.0
MAX_EDIT_WAIT_S = 5.0


def edit_wait_seconds():
    """How long an edit waits for its file: $PROBITY_KIRO_EDIT_WAIT_S,
    default 2, at most 5 (it counts against the hook's 60 s)."""
    try:
        seconds = float(os.environ.get("PROBITY_KIRO_EDIT_WAIT_S") or DEFAULT_EDIT_WAIT_S)
    except ValueError:
        return DEFAULT_EDIT_WAIT_S
    if not math.isfinite(seconds):
        return DEFAULT_EDIT_WAIT_S
    return min(max(seconds, 0.0), MAX_EDIT_WAIT_S)


def _edit_target_missing(path, cwd):
    """The reason to block an edit whose file isn't on disk, or None (#230).

    Probity judges an Edit by reading the file and applying the
    replacement, and refuses one it can't read ("invalid hook payload:
    could not read …: ENOENT"), before any rule or scope applies. Under
    Kiro the file can be on its way: Kiro's write tool returns before its
    write reaches disk (#780), and the hooks of calls made in one turn can
    run before any of them does. So the shim waits briefly for the file.
    If it still isn't there, the edit stays blocked, since the content it
    changes can't be judged, with a reason that says why."""
    full = path if os.path.isabs(path) else os.path.join(cwd, path)
    deadline = time.monotonic() + edit_wait_seconds()
    while not os.path.exists(full):
        if time.monotonic() >= deadline:
            return (
                f"Probity: {path} isn't on disk yet, so the shim can't read the text this edit changes "
                "and blocks it. A write to it may still be landing, or a command in the same turn may be "
                "creating it. Retry the edit once the file exists, or write the whole file with fs_write."
            )
        time.sleep(0.05)
    return None


def cmd_event():
    try:
        event = json.load(sys.stdin)
    except Exception:
        return 0  # unparseable -> emit nothing -> shim allows
    if not isinstance(event, dict):
        return 0

    tool = event.get("tool_name") or ""
    ti = event.get("tool_input")
    ti = ti if isinstance(ti, dict) else {}
    cwd = event.get("cwd") or os.getcwd()

    # A 3.x shell call can name its own directory; the worktree it targets
    # is judged from it.
    shell_cwd = ti.get("cwd") if isinstance(ti.get("cwd"), str) and ti.get("cwd") else cwd
    if tool in UNTRANSLATABLE:
        message = (f"Probity can't judge Kiro's {tool} tool, so the call is blocked. "
                   "Make the change with fs_write, str_replace or fs_append instead.")
        sys.stdout.write(message)
        _say_line("deny", "probity-kiro:translate", "payload", tool=tool, session=event.get("session_id"), reason=message)
        return 2
    if tool in SHELL_TOOLS:
        payload = {"tool_name": "Bash", "tool_input": {"command": ti.get("command", "")}, "cwd": shell_cwd}
    elif tool in PROCESS_TOOLS:
        if ti.get("action") != "start":
            return 0  # stop, status, output: nothing new runs
        payload = {"tool_name": "Bash", "tool_input": {"command": ti.get("command", "")}, "cwd": shell_cwd}
    elif tool in DELETE_TOOLS:
        # Claude Code has no delete tool; Probity sees a deletion as `rm`.
        target = ti.get("targetFile") or ti.get("path") or ""
        payload = {"tool_name": "Bash", "tool_input": {"command": f"rm -- {_quote(target)}"}, "cwd": cwd}
    elif tool in REPLACE_TOOLS:
        missing = _edit_target_missing(ti.get("path", ""), cwd)
        if missing:
            sys.stdout.write(missing)
            _say_line("deny", "probity-kiro:edit-missing", "payload", tool="Edit", session=event.get("session_id"),
                      reason=missing)
            return 2
        payload = _edit(ti.get("path", ""), cwd, ti)
    elif tool in APPEND_TOOLS:
        path = ti.get("path", "")
        payload = {
            "tool_name": "Write",
            "tool_input": {"file_path": path, "content": _append_result(path, cwd, ti.get("text", ti.get("content", "")))},
            "cwd": cwd,
        }
    elif tool in WRITE_TOOLS:
        path = ti.get("path", "")
        if ti.get("command") == "strReplace":
            missing = _edit_target_missing(path, cwd)
            if missing:
                sys.stdout.write(missing)
                _say_line("deny", "probity-kiro:edit-missing", "payload", tool="Edit", session=event.get("session_id"),
                          reason=missing)
                return 2
            payload = _edit(path, cwd, ti)
        elif ti.get("command") == "insert":
            # insert ADDS to an existing file; a Write of only the introduced
            # text would tell Probity the whole file became that text. Rebuild
            # the true resulting content from the pre-write file on disk.
            payload = {
                "tool_name": "Write",
                "tool_input": {
                    "file_path": path,
                    "content": _insert_result(path, cwd, ti.get("content", ""), ti.get("insertLine")),
                },
                "cwd": cwd,
            }
        else:  # create (2.x `content`, 3.x `text`) -> Write of the whole file
            payload = {
                "tool_name": "Write",
                "tool_input": {"file_path": path, "content": ti.get("text", ti.get("content", ""))},
                "cwd": cwd,
            }
    else:
        return 0  # not a mutating tool -> allow without invoking probity

    transcript = os.environ.get("TRANSCRIPT_TMP") or ""
    if transcript:
        payload["transcript_path"] = transcript
    # The Kiro session, so the decision line can name it.
    session = event.get("session_id")
    if isinstance(session, str) and session:
        payload["session_id"] = session

    sys.stdout.write(json.dumps(payload))
    return 0


def cmd_reason():
    raw = sys.stdin.read().strip()
    if not raw:
        return 0
    try:
        obj = json.loads(raw)
    except Exception:
        return 0
    if not isinstance(obj, dict):
        return 0
    out = obj.get("hookSpecificOutput", {})
    if isinstance(out, dict) and out.get("permissionDecision") == "deny":
        sys.stdout.write(out.get("permissionDecisionReason", "blocked by Probity"))
    return 0


SESSION_ID = re.compile(r"^[A-Za-z0-9_-]+$")


def _transcript_source(event):
    """The Kiro session file for `event`, or None."""
    # The event's own session first: under kiro-cli 3.x KIRO_SESSION_ID is
    # the root conversation, so a subagent would otherwise get its parent's
    # history.
    candidates = []
    if isinstance(event, dict):
        candidates.append(str(event.get("session_id") or ""))
    candidates.append(os.environ.get("KIRO_SESSION_ID") or "")
    sessions = os.path.join(os.path.expanduser("~"), ".kiro", "sessions")
    for session in candidates:
        # An id that isn't a plain name could reach outside the sessions folder.
        if not SESSION_ID.match(session):
            continue
        v2 = os.path.join(sessions, "cli", session + ".jsonl")
        if os.path.isfile(v2):
            return v2
        names = {session, session if session.startswith("sess_") else "sess_" + session}
        found = [
            path
            for name in names
            for path in glob.glob(os.path.join(glob.escape(sessions), "*", name, "messages.jsonl"))
        ]
        if found:
            return max(found, key=os.path.getmtime)
    return None


def cmd_transcript_path():
    try:
        event = json.load(sys.stdin)
    except Exception:
        event = {}
    source = _transcript_source(event)
    if source:
        sys.stdout.write(source)
    return 0


# The transcript step's deadline, from the hook's start. The step alone
# took about 2.2 s on a 50 MB session on a loaded machine (load average
# about 7), so a session over roughly 200 MB can pass 10 s, which blocks
# the call with the deadline's reason. A stall is a named pipe or a held
# file, which never ends. 10 s leaves Probity at least 45 s of the default
# 55 s deadline, which is also counted from the hook's start, so the whole
# hook still ends inside kiro-cli 3.x's 60 s.
TRANSCRIPT_LIMIT_S = 10
TRANSCRIPT_WRITTEN, TRANSCRIPT_NONE, TRANSCRIPT_REFUSED, TRANSCRIPT_OVERRUN = 0, 1, 3, 124
IDENTITY = re.compile(r"[0-9]{1,20}:[0-9]{1,20}")
# The signals that stop the transcript step; its parent stops its child
# on each (#306).
STOPPING = (signal.SIGTERM, signal.SIGHUP, signal.SIGINT)


def _transducer():
    """kiro-transcript-to-claude.py from this file's folder, or None."""
    try:
        import importlib.util
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "kiro-transcript-to-claude.py")
        sys.dont_write_bytecode = True
        spec = importlib.util.spec_from_file_location("kiro_transcript_to_claude", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module if hasattr(module, "write_private") else None
    except Exception:
        return None


def _problem(error):
    """A short name for `error`, with no path: its errno name, or its type."""
    if isinstance(error, OSError) and error.errno:
        return errno.errorcode.get(error.errno, "OSError")
    return type(error).__name__


def _stop_child(pid):
    """SIGKILL to the transcript step's child; reaped when it has already
    ended, never waited for, since a child in an uninterruptible wait can't
    hold the hook."""
    try:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, os.WNOHANG)
    except OSError:
        pass


def _transcribe_child(directory, source, module, read_fd, write_fd):
    """The forked child: runs module.write_private and exits 0 (written),
    1 (no transcript: NoSource before the file exists) or 3, after
    writing `refused <why>` or `failed <why>` to the parent. Anything that
    goes wrong once the file exists is `failed`, so the call is blocked
    instead of judged without the history it was to have (#306)."""
    code = TRANSCRIPT_REFUSED
    try:
        for signum in STOPPING:
            signal.signal(signum, signal.SIG_DFL)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, STOPPING)
        os.close(read_fd)
        # The child holds none of the hook's output, so a child stalled
        # past the deadline can't hold the verdict.
        null = os.open(os.devnull, os.O_RDWR)
        for fd in (0, 1, 2):
            os.dup2(null, fd)
        reported = []

        def report(ident):
            os.write(write_fd, f"{ident}\n".encode())
            reported.append(ident)

        def say(kind, why):
            os.write(write_fd, f"{kind} {str(why)[:200]}\n".encode("utf-8", "replace"))
        try:
            module.write_private(directory, source, report)
            code = TRANSCRIPT_WRITTEN
        except module.Refused as refused:
            say("refused", refused)
        except BaseException as error:
            if isinstance(error, getattr(module, "NoSource", ())) and not reported:
                code = TRANSCRIPT_NONE
            else:
                say("failed", _problem(error))
    except BaseException:
        pass
    finally:
        os._exit(code)


def _transcribe(directory, source, module, ends):
    """Runs module.write_private in a forked child, and waits for it until
    `ends` (epoch seconds). Each identity the child reports is written to
    stdout at once, so the shim can remove the file even when this step is
    stopped. Past `ends`, or on SIGTERM, SIGHUP or SIGINT to this step, the
    child is killed; a signal then raises _Signalled. The child stays in
    the hook's process group, so a signal the host sends the group reaches
    it as well. Returns (exit code, "refused" or "failed" or None, why)."""
    for stream in (sys.stdout, sys.stderr):
        stream.flush()
    child = []

    def stop(signum, frame):
        if child:
            _stop_child(child[0])
        raise _Signalled(signum)
    read_fd, write_fd = os.pipe()
    previous = {}
    # The signals wait until the child's pid is known, so the handler can
    # always stop it.
    signal.pthread_sigmask(signal.SIG_BLOCK, STOPPING)
    try:
        try:
            for signum in STOPPING:
                previous[signum] = signal.signal(signum, stop)
            pid = os.fork()
            if pid == 0:
                _transcribe_child(directory, source, module, read_fd, write_fd)
            child.append(pid)
        finally:
            signal.pthread_sigmask(signal.SIG_UNBLOCK, STOPPING)
        os.close(write_fd)
        kind, why, pending, ended = None, None, b"", False
        try:
            while not ended:
                left = ends - time.time()
                if left <= 0 or not select.select([read_fd], [], [], left)[0]:
                    break
                chunk = os.read(read_fd, 4096)
                ended = not chunk
                pending += chunk
                *lines, pending = pending.split(b"\n")
                for line in lines:
                    text = line.decode("utf-8", "replace")
                    if IDENTITY.fullmatch(text):
                        sys.stdout.write(text + "\n")
                        sys.stdout.flush()
                    elif text.startswith(("refused ", "failed ")):
                        kind, _, why = text.partition(" ")
        finally:
            os.close(read_fd)
        if not ended:
            _stop_child(pid)
            return TRANSCRIPT_OVERRUN, None, None
        _, status = os.waitpid(pid, 0)
        if os.WIFEXITED(status) and os.WEXITSTATUS(status) in (TRANSCRIPT_WRITTEN, TRANSCRIPT_NONE,
                                                                TRANSCRIPT_REFUSED):
            return os.WEXITSTATUS(status), kind, why
        return TRANSCRIPT_REFUSED, "failed", "its step ended without a result"
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler if handler is not None else signal.SIG_DFL)


def cmd_transcript(argv):
    """`transcript DIR`, the Kiro event on stdin: writes the call's session
    transcript into the shim's private directory DIR (#306). Exit 0 when it
    is written; 1 when there is none (no session file, one that can't be
    opened or is not a regular file, or a transducer without
    write_private: Probity then judges without history, as before); 3 when
    it was refused (something changed DIR or the file) or failed once
    started; 124 when it did not finish TRANSCRIPT_LIMIT_S after the hook
    started. The shim blocks on 3 and 124, with the reason on stderr.
    Stdout holds the file's identity for `transcript-clean`. A signal
    raises _Signalled, after the child is stopped."""
    try:
        directory = argv[0]
        try:
            event = json.load(sys.stdin)
        except ValueError:
            event = {}
        source = _transcript_source(event)
        if not source:
            return TRANSCRIPT_NONE
        module = _transducer()
        if module is None:
            return TRANSCRIPT_NONE
        cwd = event.get("cwd")
        module.SESSION_CWD = cwd if isinstance(cwd, str) and cwd else os.getcwd()
        started = _hook_started()
        ends = (started if started is not None else time.time()) + TRANSCRIPT_LIMIT_S
    except Exception:
        return TRANSCRIPT_NONE
    try:
        code, kind, why = _transcribe(directory, source, module, ends)
    except Exception as error:
        code, kind, why = TRANSCRIPT_REFUSED, "failed", f"its step could not start: {_problem(error)}"
    reason = transcript_reason(code, kind, why)
    if reason:
        _say(reason)
    return code


# The errors that mean the temp volume is full or at its limit.
FULL_VOLUME = ("ENOSPC", "EDQUOT", "EFBIG")


def transcript_reason(code, kind, why):
    """The transcript step's block reason for `code`, or None. Never the
    call's input or a path: the reason reaches the model."""
    if code == TRANSCRIPT_OVERRUN:
        return (f"Probity: the Kiro shim could not read this session's history within {TRANSCRIPT_LIMIT_S} s of "
                "the hook's start, so it blocks this call. Something may be holding the session file or the "
                "shim's temp folder; retry it.\n")
    if code == TRANSCRIPT_REFUSED and kind == "failed":
        advice = ("The temp folder may be full; free space there before retrying." if why in FULL_VOLUME
                  else "Retry it.")
        return (f"Probity: the Kiro shim could not write this session's history for Probity ({why}), so it "
                f"blocks this call. {advice}\n")
    if code == TRANSCRIPT_REFUSED:
        return (f"Probity: the Kiro shim did not write this session's history for Probity ({why or 'refused'}), "
                "so it blocks this call. Another process changed the shim's temp files while the hook ran; "
                "retry it once that process has stopped.\n")
    return None


def cmd_transcript_clean(argv):
    """`transcript-clean DIR [IDENTITY]`: removes the transcript `transcript`
    wrote and the private directory DIR (see remove_private)."""
    try:
        module = _transducer()
        written = argv[1] if len(argv) > 1 and IDENTITY.fullmatch(argv[1]) else None
        if module is not None and argv:
            module.remove_private(argv[0], written)
    except Exception:
        pass
    return 0


DEFAULT_TIMEOUT_S = 55
# kiro-cli 3.x lets a call through once its hook has run 60 s. Past the
# deadline the shim still sends SIGTERM, waits up to 1 s, sends SIGKILL,
# then reads the judge events (at most 0.5 s), writes the deprecated log
# when it is set (at most 0.5 s) and the block reason, and hands the
# decision line to a child it does not wait for (a fork, a few ms); the
# shim's clean-up then starts one more Python process to remove the
# transcript (about 0.1 s, not bounded). So the block can land a second
# or two after the deadline.
# 57 keeps that inside 60 s with a little margin for a loaded machine.
MAX_TIMEOUT_S = 57


def timeout_seconds(raw):
    """$PROBITY_KIRO_TIMEOUT_S as a number of seconds: the default when it
    is unset, not a number, not finite, at or below 0, or above
    MAX_TIMEOUT_S, since none of those can block a call before Kiro lets it
    through."""
    try:
        seconds = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_TIMEOUT_S
    if not math.isfinite(seconds) or seconds <= 0 or seconds > MAX_TIMEOUT_S:
        return DEFAULT_TIMEOUT_S
    return int(seconds) if seconds.is_integer() else seconds


def cmd_deadline():
    try:
        event = json.load(sys.stdin)
    except Exception:
        event = {}
    if isinstance(event, dict) and event.get("hook_event_name") == "PreToolUse":
        sys.stdout.write(str(timeout_seconds(os.environ.get("PROBITY_KIRO_TIMEOUT_S"))))
    return 0


LOG_LIMIT = 5 * 1024 * 1024
LOG_REASON_LIMIT = 500
# The real status file holds a few dozen events, a few kilobytes.
STATUS_READ_LIMIT = 1024 * 1024
# The status file and the log are handled after Probity's deadline, so
# nothing else bounds them.
STATUS_READ_LIMIT_S = 0.5
LOG_WRITE_LIMIT_S = 0.5
# The names Probity's judges write ("kiro", "claude", "claude:<model>",
# and judgeChain's "judge <n>"). The name reaches the model in the timeout
# message, and anything able to replace the status file chooses it, so an
# event with any other name is dropped (#268).
JUDGE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,99}|judge [0-9]{1,4}")
# The names the timeout reason shows. rules/kiro-judge.ts writes ask and
# answer events, the only ones the reason reads, as "kiro", "claude" or
# "claude:<model>" (judgeChain's names reach only skip events). Anything
# able to write the status file chooses the name, and the reason reaches
# the model, so no text of the name is shown: "claude:<anything>" is shown
# as "claude", and any other name as "unknown".
SHOWN_JUDGE = {"kiro": "kiro", "claude": "claude"}


def shown_judge(name):
    """The word the timeout reason shows for the judge `name`, or None."""
    if isinstance(name, str) and name.startswith("claude:"):
        return "claude"
    return SHOWN_JUDGE.get(name)
# How much of the log path a notice shows.
SHOWN_PATH_LIMIT = 300


class _Overrun(Exception):
    pass


def _overrun(signum, frame):
    raise _Overrun()


def _bounded(seconds, fn, *args):
    """fn(*args), raising _Overrun once it has run `seconds`. A SIGALRM
    timer can be set only from the main thread; elsewhere fn runs without
    one, so the call is still made. Not reentrant: it replaces any
    ITIMER_REAL timer already set, and clears it on return, so a call made
    inside another, or under a caller's own timer, cancels that timer."""
    if not hasattr(signal, "setitimer") or threading.current_thread() is not threading.main_thread():
        return fn(*args)
    previous = signal.signal(signal.SIGALRM, _overrun)
    try:
        signal.setitimer(signal.ITIMER_REAL, seconds)
        try:
            return fn(*args)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
    finally:
        signal.signal(signal.SIGALRM, previous if previous is not None else signal.SIG_DFL)


def _read_status_fd(fd, limit):
    """The judge events in the open file `fd`, read from its start, at most
    `limit` bytes; none unless it is a regular file."""
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        return []
    os.lseek(fd, 0, os.SEEK_SET)
    chunks, size = [], 0
    while size < limit:
        try:
            chunk = os.read(fd, min(65536, limit - size))
        except BlockingIOError:
            break
        if not chunk:
            break
        chunks.append(chunk)
        size += len(chunk)
    lines = b"".join(chunks).split(b"\n")
    if size >= limit:
        lines.pop()  # The cap may have cut through it.
    events = []
    for line in lines:
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if not isinstance(event, dict):
            continue
        # JSON allows NaN and Infinity, which round() can't convert.
        at = event.get("at")
        judge = event.get("judge")
        if isinstance(judge, str) and JUDGE_NAME.fullmatch(judge) and isinstance(at, (int, float)) \
                and math.isfinite(at):
            events.append(event)
    return events


def _read_status(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        return _read_status_fd(fd, limit)
    finally:
        os.close(fd)


def read_events(path, limit=STATUS_READ_LIMIT):
    """The judge events in the status file at `path` (JSONL), for a caller
    that has only a path; the run step reads through its descriptor
    (read_status_events). A named pipe at the path is opened without
    blocking and, like anything but a plain file, not read; at most `limit`
    bytes are read, within 0.5 s (#268). A file that can't be read in time
    reads as no events. An event whose judge name isn't one of the short
    names Probity writes (JUDGE_NAME) is dropped. The open itself can be
    held past the timer, by an on-access scanner for one (#316)."""
    try:
        return _bounded(STATUS_READ_LIMIT_S, _read_status, path, limit)
    except (OSError, _Overrun):
        return []


def read_status_events(fd, limit=STATUS_READ_LIMIT):
    """The judge events Probity appended to $PROBITY_JUDGE_STATUS, read
    through the descriptor the run step created the file with (#316).
    The shim opens nothing put at the path: a file renamed over it, a
    symlink or a named pipe. Probity's own append still opens the path by
    name. Events Probity wrote after such a swap went to the new file, so
    they are lost. Probity, or anything it started, can still
    grow the real file, so at most `limit` bytes are read, within 0.5 s."""
    try:
        return _bounded(STATUS_READ_LIMIT_S, _read_status_fd, fd, limit)
    except (OSError, _Overrun):
        return []


def timeout_message(seconds, events, started, now, log_path=None):
    """The shim's block reason when Probity ran past its deadline (#200)."""
    seconds = int(seconds) if float(seconds).is_integer() else seconds
    parts = [f"Probity took longer than {seconds}s to judge this call. kiro-cli 3.x lets a call "
             "through when its hook runs past 60 s, so the shim blocks it instead."]
    into = lambda event: max(0, round(event["at"] / 1000 - started))
    # Asks still unanswered, per judge, oldest first: judges started
    # together can ask one judge again before its first answer.
    pending = {}
    for event in events:
        if event.get("event") == "ask":
            pending.setdefault(event["judge"], []).append(event)
        elif event.get("event") == "answer" and pending.get(event["judge"]):
            pending[event["judge"]].pop(0)
    pending = [ask for asks in pending.values() for ask in asks]
    answers = [e for e in events if e.get("event") == "answer"]
    if pending:
        event = max(pending, key=lambda e: e["at"])
        shown = shown_judge(event["judge"])
        waiting = f"the {shown} judge" if shown else "an unknown judge"
        parts.append(f"It was waiting on {waiting}, asked {into(event)} s into the call "
                     f"({max(0, round(now - event['at'] / 1000))} s before the block).")
    elif answers:
        event = answers[-1]
        last = shown_judge(event["judge"]) or "unknown"
        parts.append(f"Its last judge ({last}) answered {into(event)} s into the call; "
                     "the rest went to Probity's rules.")
    else:
        parts.append("No kiroJudge or claudeJudge had been asked yet: the time went to Probity's "
                     "startup and rules, or to a judge that doesn't report itself.")
    parts.append("Retry it; if this keeps happening, use a faster judge or raise "
                 "PROBITY_KIRO_TIMEOUT_S (57 at most).")
    if log_path:
        parts.append(f"Timings: {log_path}.")
    elif not decision_log_off() and os.path.isfile(_decision_log_path()):
        parts.append("Stage timings: the decision log's kiro.stages.")
    return " ".join(parts)


def log_path():
    """Where the shim's old log goes: $PROBITY_KIRO_LOG when it names a path.
    None when it is unset, empty or "off": the decision log (#267) holds
    what this log did, so the old temp-folder default is no longer written.
    PROBITY_KIRO_LOG is deprecated."""
    configured = os.environ.get("PROBITY_KIRO_LOG")
    if not configured or configured == "off":
        return None
    return configured


def _directory_problem(info, mode=True):
    """Why a log directory can't be used, or None. The agent being judged
    runs as this user, so ownership alone doesn't keep it out; a group- or
    world-writable one (/tmp itself, sticky or not) lets others in too.
    `mode=False` leaves out the last check."""
    if stat.S_ISLNK(info.st_mode):
        return "its directory is a symlink"
    if not stat.S_ISDIR(info.st_mode):
        return "its directory is not a directory"
    if info.st_uid != os.getuid():
        return "its directory belongs to another user"
    if mode and info.st_mode & 0o022:
        return f"its directory is group- or world-writable (mode {stat.S_IMODE(info.st_mode):o})"
    return None


def _file_problem(info):
    """Why a log file can't be written, or None: only a plain file of this
    user's with one name is, so a named pipe, a device or a hard link to
    another file is never written through."""
    if not stat.S_ISREG(info.st_mode):
        return "it is not a regular file"
    if info.st_uid != os.getuid():
        return "it belongs to another user"
    if info.st_nlink != 1:
        return f"it has {info.st_nlink} links"
    return None


def _os_problem(error):
    return f"{errno.errorcode.get(error.errno, 'error')}: {error.strerror}"


def _append_log(path, line):
    directory = os.path.dirname(path) or "."
    name = os.path.basename(path)
    try:
        os.makedirs(directory, mode=0o700, exist_ok=True)
    except FileExistsError:
        pass  # Not a directory: the checks below say so.
    problem = _directory_problem(os.lstat(directory))
    if problem:
        return problem, None
    dir_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        # Checked again on what was opened, so a directory swapped in after
        # the lstat isn't used; the file is then reached through this one.
        # A directory chosen through $PROBITY_KIRO_LOG is never changed.
        info = os.fstat(dir_fd)
        problem = _directory_problem(info)
        if problem:
            return problem, None
        try:
            current = os.lstat(name, dir_fd=dir_fd)
        except FileNotFoundError:
            current = None
        # A rename replaces whatever is at .1 without opening it, so a
        # symlink, hard link or FIFO there is neither followed nor blocks.
        # One that fails (a directory at .1) loses the rotation, not the
        # record.
        rotation = None
        if current and current.st_size > LOG_LIMIT and not _file_problem(current):
            try:
                os.replace(name, name + ".1", src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
            except OSError as error:
                rotation = _os_problem(error)
        # O_NONBLOCK: a FIFO with no reader fails at once (ENXIO).
        fd = os.open(name, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
                     0o600, dir_fd=dir_fd)
        try:
            problem = _file_problem(os.fstat(fd))
            if problem:
                return problem, None
            os.write(fd, line)
        finally:
            os.close(fd)
    finally:
        os.close(dir_fd)
    return None, rotation


def write_log(path, record):
    """Appends one line to the shim's old log ($PROBITY_KIRO_LOG, deprecated);
    a log that can't be written only loses the record, and says so on
    stderr (#268). The log is written only in a real directory this user
    owns that no one else can write to, only to a plain file of this user's
    with one link, and never through a symlink (#216). The write runs under
    a 0.5 s timer, so nothing at the log path can hold back the verdict:
    kiro-cli 3.x lets a call through once its hook has run 60 s."""
    if not path:
        return
    problem = rotation = None
    try:
        problem, rotation = _bounded(LOG_WRITE_LIMIT_S, _append_log, path, (json.dumps(record) + "\n").encode())
    except _Overrun:
        problem = f"writing it took longer than {LOG_WRITE_LIMIT_S} s"
    except OSError as error:
        problem = _os_problem(error)
    except Exception as error:
        problem = type(error).__name__
    # Never the record itself: it holds the call's tool input. Said on
    # every call: on a block Kiro returns stderr to the model, the one
    # reader of hook output known.
    if problem:
        notice = f"Probity: the Kiro shim did not write this call to its log {_shown(path)}: {problem}.\n"
    elif rotation:
        notice = (f"Probity: the Kiro shim could not rotate its log {_shown(path)} to .1 ({rotation}), "
                  "so it keeps growing; this call was still written.\n")
    else:
        return
    try:
        _say(notice)
    except Exception:
        pass


def _shown(path):
    """The log path for a notice: escaped, so a newline or an escape byte in
    it can't start a line of its own, and cut to its start and end past
    SHOWN_PATH_LIMIT characters."""
    shown = repr(path)
    if len(shown) > SHOWN_PATH_LIMIT:
        half = SHOWN_PATH_LIMIT // 2
        shown = f"{shown[:half]}...{shown[-half:]}"
    return shown


def _say(text):
    """Writes `text` to stderr in one non-blocking write, so a stderr pipe
    that is full or has no reader loses the text and holds back nothing.
    The write goes straight to the descriptor: text left in sys.stderr's
    buffer would be flushed at exit, where a broken pipe turns the exit
    status into 120. The descriptor is shared with the shim, which blocks
    on it, so it is made blocking again straight after."""
    try:
        fd = sys.stderr.fileno()
    except (AttributeError, ValueError, OSError):
        sys.stderr.write(text)  # Not a file (a test's stand-in).
        return
    blocking = os.get_blocking(fd)
    if blocking:
        os.set_blocking(fd, False)
    try:
        os.write(fd, text.encode("utf-8", "replace"))
    finally:
        if blocking:
            os.set_blocking(fd, True)


def deny_reason(out):
    try:
        obj = json.loads(out)
    except ValueError:
        return None
    hook = obj.get("hookSpecificOutput") if isinstance(obj, dict) else None
    if isinstance(hook, dict) and hook.get("permissionDecision") == "deny":
        return str(hook.get("permissionDecisionReason", "blocked by Probity"))
    return None


# --- The shim's own decision lines (#267) -----------------------------------
# probity-claude writes a decision line for every call it sees. The shim
# writes one itself only for an outcome the wrapper never saw or may have
# been killed before writing, with the same hook id ($PROBITY_HOOK_ID),
# through probity-kiro-decision-log.py beside this file. A line holds no
# path and no reason text: the shim's reasons can name the file.

# The forms probity-claude and rules/decision-line check (ASCII \w, as in
# JavaScript), so a line from here passes the same filters.
LINE_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_.:()-]{0,79}")
LINE_SESSION = re.compile(r"[A-Za-z0-9_.:-]{1,128}")
LINE_TOOL = re.compile(r"[A-Za-z][A-Za-z0-9_.:-]{0,63}")
LINE_HARNESS = re.compile(r"[a-z][a-z0-9-]{0,31}")
LINE_HOOK_ID = re.compile(r"[0-9a-f]{16}")
LINE_STAGE_AT = re.compile(r"[0-9]{1,12}(?:[.,][0-9]{1,9})?")
LINE_STAGES = 16
LINE_JUDGE_EVENTS = 16
LINE_MAX_MS = 3_600_000


def _decision_log_path():
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "probity-kiro-decision-log.py")


def _decision_log():
    """probity-kiro-decision-log.py from this file's folder, or None when it
    is missing or broken (a project that copied an older shim), so the
    verdict never depends on it. No bytecode is written beside the shim."""
    try:
        import importlib.util
        path = _decision_log_path()
        if not os.path.isfile(path):
            return None
        sys.dont_write_bytecode = True
        spec = importlib.util.spec_from_file_location("probity_kiro_decision_log", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    except Exception:
        return None


def _hook_started():
    try:
        started = float(os.environ.get("PROBITY_KIRO_HOOK_STARTED") or "")
        return started if math.isfinite(started) else None
    except ValueError:
        return None


def _since_start_ms(at, started):
    ms = round((at - started) * 1000)
    return ms if 0 <= ms <= LINE_MAX_MS else None


def _kiro_part(started, events=None):
    """The line's `kiro` object: the shim's stages and, for a timeout, the
    judge events, each in whole ms from the hook's start, names checked."""
    kiro = {}
    stages = {}
    if started is not None:
        for item in os.environ.get("PROBITY_KIRO_STAGES", "")[:4096].split():
            name, _, at = item.partition("=")
            if len(stages) >= LINE_STAGES or not LINE_NAME.fullmatch(name) or not LINE_STAGE_AT.fullmatch(at):
                continue
            ms = _since_start_ms(float(at.replace(",", ".")), started)
            if ms is not None:
                stages[name] = ms
    if stages:
        kiro["stages"] = stages
    judges = []
    for event in (events or [])[-LINE_JUDGE_EVENTS:]:
        kind = event.get("event")
        ms = _since_start_ms(event["at"] / 1000, started) if started is not None else None
        if kind not in ("ask", "answer", "skip") or ms is None:
            continue
        judge = {"judge": event["judge"] if LINE_NAME.fullmatch(event["judge"]) else "(other)", "event": kind, "atMs": ms}
        if kind == "answer":
            if event.get("kind") in ("pass", "violation"):
                judge["kind"] = event["kind"]
            duration = event.get("durationMs")
            if isinstance(duration, (int, float)) and not isinstance(duration, bool) and math.isfinite(duration) \
                    and 0 <= duration <= LINE_MAX_MS:
                judge["ms"] = round(duration)
            if event.get("unavailable"):
                judge["unavailable"] = True
            if event.get("deadlineLimited") is True:
                judge["deadlineLimited"] = True
        judges.append(judge)
    if judges:
        kiro["judges"] = judges
    return kiro


def decision_entry(decision, by, kind=None, tool=None, session=None, reason=None, events=None, missing=None):
    """One decision line (schema v1) for an outcome the shim decided. The
    session rule is the wrapper's: under kiro-cli 3.x KIRO_SESSION_ID is
    the root conversation, so when it differs from the event's own session,
    the root is `session` and the event's session `agent`."""
    env = os.environ
    started = _hook_started()
    hook_id = env.get("PROBITY_HOOK_ID", "")
    harness = env.get("PROBITY_HARNESS", "")
    now = time.time()
    entry = {
        "v": 1,
        "id": hook_id if LINE_HOOK_ID.fullmatch(hook_id) else os.urandom(8).hex(),
        "at": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + f".{int(now * 1000) % 1000:03d}Z",
        "harness": harness if LINE_HARNESS.fullmatch(harness) else "kiro",
    }
    root = env.get("KIRO_SESSION_ID", "")
    root = root if LINE_SESSION.fullmatch(root) else None
    own = session if isinstance(session, str) and LINE_SESSION.fullmatch(session) else None
    if root or own:
        entry["session"] = root or own
    if root and own and own != root:
        entry["agent"] = own
    entry["tool"] = tool if isinstance(tool, str) and LINE_TOOL.fullmatch(tool) else "(other)"
    entry["decision"] = decision
    entry["by"] = by
    if kind:
        entry["class"] = kind
    if isinstance(reason, str):
        # Imported here: hashlib takes about 6.6 ms to load, and every step of
        # the shim runs this file, while only the rare shim line needs it.
        import hashlib
        # The reason as JavaScript holds it: a surrogate pair is one code
        # point and a lone surrogate becomes U+FFFD, so the hash and the
        # length are the wrapper's for the same text.
        text = reason.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")
        entry["reasonHash"] = hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]
        entry["reasonLen"] = len(text)
    entry["ms"] = max(0, round((now - started) * 1000)) if started is not None else 0
    if missing:
        entry["missing"] = missing
    kiro = _kiro_part(started, events)
    if kiro:
        entry["kiro"] = kiro
    return entry


def _detached(fn):
    """Runs fn() in a grandchild that holds none of this process's
    descriptors: 0, 1 and 2 point at /dev/null and every other inherited
    descriptor is closed before anything else runs, in a session of its
    own, and returns at once: the host reads the hook's output to its end,
    so a child that kept it would hold the verdict. Python's buffers are
    flushed first, so the child copies nothing out twice. When the fork
    fails, nothing is written and the caller goes on to its verdict."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except Exception:
            pass
    try:
        pid = os.fork()
    except (OSError, AttributeError):
        return
    if pid:
        try:
            os.waitpid(pid, 0)
        except OSError:
            pass
        return
    try:
        # The first child only starts a session and forks, so the hook's
        # wait for it is short; the grandchild gives up every descriptor
        # before it does anything else.
        os.setsid()
        if os.fork():
            os._exit(0)
        null = os.open(os.devnull, os.O_RDWR)
        for fd in (0, 1, 2):
            os.dup2(null, fd)
        try:
            limit = os.sysconf("SC_OPEN_MAX")
        except (ValueError, OSError):
            limit = 1024
        os.closerange(3, min(limit if limit > 0 else 1024, 65536))
        fn()
    except BaseException:
        pass
    finally:
        os._exit(0)


# JavaScript's String.prototype.trim and the off words, as
# probity-kiro-decision-log.py and decision-log.mjs read PROBITY_DECISION_LOG,
# so the hook can tell the log is off without loading the appender.
_JS_SPACE = "\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_JS_TRIM = re.compile(f"^[{_JS_SPACE}]+|[{_JS_SPACE}]+$")
_LOG_OFF = {"off", "0", "false", "no", "none"}


def decision_log_off():
    setting = os.environ.get("PROBITY_DECISION_LOG")
    return isinstance(setting, str) and _JS_TRIM.sub("", setting).lower() in _LOG_OFF


def write_decision_line(entry):
    """Writes the decision line `entry` (a dict, or a function that makes
    one) through probity-kiro-decision-log.py, in a grandchild the shim does
    not wait for. With the log off, nothing more is done. Otherwise the
    hook only flushes and forks; the module is loaded, the entry built and
    the line appended in the grandchild, under the module's 0.5 s bound,
    so neither the load nor a stalled file system holds the verdict.
    Never raises; with no decision-log module, nothing is written."""
    try:
        if decision_log_off():
            return

        def work():
            module = _decision_log()
            if module is None:
                return
            made = entry() if callable(entry) else entry
            module.append_decision_line(made, project_dir=os.getcwd())
        _detached(work)
    except Exception:
        pass


def _say_line(*args, **kwargs):
    write_decision_line(lambda: decision_entry(*args, **kwargs))


def cmd_note(argv):
    """`note DECISION BY CLASS`, the payload on stdin: the shim's line for an
    outcome the shell script decided (Probity installed nowhere). Run in the
    background after the verdict, so it writes in-process."""
    try:
        decision, by, kind = argv[:3]
        try:
            payload = json.load(sys.stdin)
        except ValueError:
            payload = {}
        payload = payload if isinstance(payload, dict) else {}
        module = _decision_log()
        if module is not None:
            module.append_decision_line(decision_entry(decision, by, kind, tool=payload.get("tool_name"),
                                                       session=payload.get("session_id")),
                                        project_dir=os.getcwd())
    except Exception:
        pass
    return 0


def cmd_run(argv):
    """Runs Probity; an error of the shim's own blocks the call as a timeout
    does (exit 124 and a reason), since an empty exit 1 let it through (#213)."""
    try:
        return _run(argv)
    except Exception as error:
        message = (f"Probity: the Kiro shim failed before Probity gave a verdict "
                   f"({type(error).__name__}: {error}), so it blocks this call. Retry it; "
                   "if this keeps happening, report the message.")
        try:
            write_log(log_path(), {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                                   "outcome": "shim-error", "reason": message[:LOG_REASON_LIMIT]})
        except Exception:
            pass
        sys.stdout.write(message + "\n")
        _say_line("error", "probity-kiro:error", "infra", reason=message)
        return 124


def _run(argv):
    seconds, command = float(argv[0]), argv[1:]
    if not math.isfinite(seconds) or not command:
        raise ValueError(f"bad run arguments: {argv!r}")
    hook_started = os.environ.get("PROBITY_KIRO_HOOK_STARTED")
    try:
        started = float(hook_started) if hook_started else time.time()
    except ValueError:
        started = time.time()
    if not math.isfinite(started):
        started = time.time()
    data = sys.stdin.buffer.read()
    try:
        payload = json.loads(data)
    except ValueError:
        payload = {}
    payload = payload if isinstance(payload, dict) else {}
    tool_input = payload.get("tool_input") if isinstance(payload.get("tool_input"), dict) else {}
    log = log_path()
    record = {
        "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(started)),
        "session": payload.get("session_id"),
        "tool": payload.get("tool_name"),
        "file": tool_input.get("file_path"),
        "cwd": payload.get("cwd"),
        "deadlineS": seconds if seconds > 0 else None,
    }
    ms = lambda t: round((t - started) * 1000)
    stages = {}
    for item in os.environ.get("PROBITY_KIRO_STAGES", "").split():
        name, _, at = item.partition("=")
        try:
            stages[name] = ms(float(at.replace(",", ".")))
        except (ValueError, OverflowError):
            continue
    if stages:
        record["stages"] = stages
    # A signal (the host stopping the hook) ends the step through its
    # finally, so Probity is stopped and the status file removed.
    for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(signum, _signalled)
    # The descriptor is kept, and the events are read through it after
    # Probity ends, so nothing put at the path is opened (#316). Probity
    # appends through the path; it does not inherit the descriptor
    # (mkstemp's is not inheritable, and Popen closes the rest).
    status_fd, status_path = tempfile.mkstemp(prefix="probity-judge-status.")
    env = dict(os.environ, PROBITY_JUDGE_STATUS=status_path)
    if seconds > 0:
        env["PROBITY_HOOK_DEADLINE_MS"] = str(int((started + seconds) * 1000))
    process = None
    try:
        record["probityStartMs"] = ms(time.time())
        # Probity's stderr is dropped, as the shim always did; the run
        # step's own stderr (a dropped log record) reaches Kiro.
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, start_new_session=True, env=env)
        try:
            limit = max(0.0, started + seconds - time.time()) if seconds > 0 else None
            out, _ = process.communicate(data, timeout=limit)
        except subprocess.TimeoutExpired:
            # SIGTERM first, so Probity can stop the judges it started in
            # process groups of their own; SIGKILL whatever is left.
            for sig, wait in ((signal.SIGTERM, 1.0), (signal.SIGKILL, None)):
                try:
                    os.killpg(process.pid, sig)
                except OSError:
                    break
                try:
                    process.wait(timeout=wait)
                    break
                except subprocess.TimeoutExpired:
                    continue
            process.wait()
            now = time.time()
            events = read_status_events(status_fd)
            message = timeout_message(seconds, events, started, now, log)
            record.update(outcome="timeout", endMs=ms(now), reason=message[:LOG_REASON_LIMIT],
                          judges=[dict(e, atMs=ms(e["at"] / 1000)) for e in events])
            write_log(log, record)
            sys.stdout.write(message + "\n")
            _say_line("timeout", "probity-kiro:timeout", "timeout", tool=payload.get("tool_name"),
                      session=payload.get("session_id"), reason=message, events=events)
            return 124
        text = out.decode("utf-8", "replace")
        reason = deny_reason(text)
        outcome = "deny" if reason else ("allow" if process.returncode == 0 else "error")
        record.update(outcome=outcome, exit=process.returncode, endMs=ms(time.time()),
                      judges=[dict(e, atMs=ms(e["at"] / 1000)) for e in read_status_events(status_fd)])
        if reason:
            record["reason"] = reason[:LOG_REASON_LIMIT]
        write_log(log, record)
        sys.stdout.buffer.write(out)
        # The wrapper wrote this call's line unless it is not there (the
        # bare probity bin) or ended without a verdict and not by one of its
        # own exits (0 or 2): killed, or Node failing to start it.
        line = None
        bare = os.path.basename(command[0]) == "probity"
        if bare and (reason or process.returncode == 0):
            line = ("deny" if reason else "allow", "probity-kiro:bare-probity", None)
        elif not reason and (bare or process.returncode not in (0, 2)):
            line = ("error", "probity-kiro:run", "infra")
        if line:
            _say_line(*line, tool=payload.get("tool_name"), session=payload.get("session_id"), reason=reason,
                      missing=["trace"] if line[1] == "probity-kiro:bare-probity" else None)
        return process.returncode
    finally:
        # An error of the shim's own must not leave Probity or its judges running.
        if process is not None and process.poll() is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except OSError:
                pass
        try:
            os.unlink(status_path)
        except OSError:
            pass
        os.close(status_fd)


class _Signalled(BaseException):
    """A signal that ends the run step; BaseException, so cmd_run's
    handler for the shim's own errors lets it through."""

    def __init__(self, signum):
        super().__init__(signum)
        self.signum = signum


def _signalled(signum, frame):
    raise _Signalled(signum)


def cmd_install():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        return 1
    command = payload.get("tool_input", {}).get("command") if isinstance(payload, dict) else None
    return 0 if isinstance(command, str) and INSTALL_COMMAND.match(command) else 1


def main(argv):
    mode = argv[1] if len(argv) > 1 else ""
    if mode == "event":
        try:
            return cmd_event()
        except Exception:
            # The shim blocks a translator that fails (exit 1, the traceback
            # on stderr, as before); the line says so.
            _say_line("error", "probity-kiro:translate", "infra")
            raise
    if mode == "note":
        return cmd_note(argv[2:])
    if mode == "reason":
        return cmd_reason()
    if mode == "install":
        return cmd_install()
    if mode == "transcript-path":
        return cmd_transcript_path()
    if mode == "transcript":
        try:
            return cmd_transcript(argv[2:])
        except _Signalled as signalled:
            return 128 + signalled.signum
    if mode == "transcript-clean":
        return cmd_transcript_clean(argv[2:])
    if mode == "deadline":
        return cmd_deadline()
    if mode == "run":
        try:
            return cmd_run(argv[2:])
        except _Signalled as signalled:
            return 128 + signalled.signum
    sys.stderr.write("usage: probity-kiro-translate.py {event|reason|transcript-path|transcript|transcript-clean|deadline|run|install|note}\n")
    return 64


if __name__ == "__main__":
    sys.exit(main(sys.argv))
