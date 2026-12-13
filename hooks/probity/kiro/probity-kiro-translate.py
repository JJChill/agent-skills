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
          Every run appends one line to $PROBITY_KIRO_LOG (default
          <tmpdir>/probity-kiro-judge/shim-log.jsonl; "off" disables it):
          the tool and file, the outcome, the reason for a block, and each
          judge event in ms from the hook's start. $PROBITY_KIRO_STAGES
          ("name=epoch-seconds ...", from the shim) adds when each step
          before CMD finished. Kiro keeps no hook output, so this is the
          only record of why a call was blocked. A log path that isn't a
          plain file of this user's, in a directory only this user can
          write, is not written, and the run says so on stderr (#268).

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
        sys.stdout.write(
            f"Probity can't judge Kiro's {tool} tool, so the call is blocked. "
            "Make the change with fs_write, str_replace or fs_append instead."
        )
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
    # The Kiro session, so the shim's log can name it.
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


def cmd_transcript_path():
    try:
        event = json.load(sys.stdin)
    except Exception:
        event = {}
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
            sys.stdout.write(v2)
            return 0
        names = {session, session if session.startswith("sess_") else "sess_" + session}
        found = [
            path
            for name in names
            for path in glob.glob(os.path.join(glob.escape(sessions), "*", name, "messages.jsonl"))
        ]
        if found:
            sys.stdout.write(max(found, key=os.path.getmtime))
            return 0
    return 0


DEFAULT_TIMEOUT_S = 55
# kiro-cli 3.x lets a call through once its hook has run 60 s. Past the
# deadline the shim still sends SIGTERM, waits up to 1 s, sends SIGKILL,
# then reads the judge events (at most 0.5 s), writes the log (at most
# 0.5 s) and the block reason, so the block can land a second or two after
# the deadline.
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


def _read_status(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return []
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
    finally:
        os.close(fd)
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


def read_events(path, limit=STATUS_READ_LIMIT):
    """The judge events Probity appended to $PROBITY_JUDGE_STATUS (JSONL).
    Read after Probity's deadline, so a named pipe swapped in at the path
    is opened without blocking and, like anything but a plain file, not
    read; at most `limit` bytes are read, within 0.5 s, so a large file
    swapped in can't hold back the verdict either (#268). A file that
    can't be read in time reads as no events. An event whose judge name
    isn't one of the short names Probity writes (JUDGE_NAME) is dropped."""
    try:
        return _bounded(STATUS_READ_LIMIT_S, _read_status, path, limit)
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
        parts.append(f"It was waiting on the {event['judge']} judge, asked {into(event)} s into the call "
                     f"({max(0, round(now - event['at'] / 1000))} s before the block).")
    elif answers:
        event = answers[-1]
        parts.append(f"Its last judge ({event['judge']}) answered {into(event)} s into the call; "
                     "the rest went to Probity's rules.")
    else:
        parts.append("No kiroJudge or claudeJudge had been asked yet: the time went to Probity's "
                     "startup and rules, or to a judge that doesn't report itself.")
    parts.append("Retry it; if this keeps happening, use a faster judge or raise "
                 "PROBITY_KIRO_TIMEOUT_S (57 at most).")
    if log_path:
        parts.append(f"Timings: {log_path}.")
    return " ".join(parts)


def log_path():
    """Where the shim logs each judged call; None when $PROBITY_KIRO_LOG is "off"."""
    configured = os.environ.get("PROBITY_KIRO_LOG")
    if configured == "off":
        return None
    return configured or os.path.join(tempfile.gettempdir(), "probity-kiro-judge", "shim-log.jsonl")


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


def _append_log(path, line, tighten=False):
    directory = os.path.dirname(path) or "."
    name = os.path.basename(path)
    try:
        os.makedirs(directory, mode=0o700, exist_ok=True)
    except FileExistsError:
        pass  # Not a directory: the checks below say so.
    problem = _directory_problem(os.lstat(directory), mode=not tighten)
    if problem:
        return problem, None
    dir_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        # Checked again on what was opened, so a directory swapped in after
        # the lstat isn't used; the file is then reached through this one.
        info = os.fstat(dir_fd)
        problem = _directory_problem(info, mode=False)
        if problem:
            return problem, None
        # The default directory, which an older kiroJudge created with the
        # umask's mode (0775 under umask 002), is made private once it is
        # known to be a real directory of this user's. A directory chosen
        # through $PROBITY_KIRO_LOG is never changed.
        if tighten and stat.S_IMODE(info.st_mode) != 0o700:
            os.fchmod(dir_fd, 0o700)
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
    """Appends one line; a log that can't be written only loses the record,
    and says so on stderr (#268). The default directory sits in the shared
    temp directory, so it is created private (0700). The log is written
    only in a real directory this user owns that no one else can write to,
    only to a plain file of this user's with one link, and never through a
    symlink (#216). The write runs under a 0.5 s timer, so nothing at the
    log path can hold back the verdict: kiro-cli 3.x lets a call through
    once its hook has run 60 s. The default directory, and only that one,
    is tightened to 0700 when it is a real directory of this user's."""
    if not path:
        return
    tighten = not os.environ.get("PROBITY_KIRO_LOG") and path == log_path()
    problem = rotation = None
    try:
        problem, rotation = _bounded(LOG_WRITE_LIMIT_S, _append_log, path, (json.dumps(record) + "\n").encode(),
                                     tighten)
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
    fd, status_path = tempfile.mkstemp(prefix="probity-judge-status.")
    os.close(fd)
    env = dict(os.environ, PROBITY_JUDGE_STATUS=status_path)
    if seconds > 0:
        env["PROBITY_HOOK_DEADLINE_MS"] = str(int((started + seconds) * 1000))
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
            events = read_events(status_path)
            message = timeout_message(seconds, events, started, now, log)
            record.update(outcome="timeout", endMs=ms(now), reason=message[:LOG_REASON_LIMIT],
                          judges=[dict(e, atMs=ms(e["at"] / 1000)) for e in events])
            write_log(log, record)
            sys.stdout.write(message + "\n")
            return 124
        text = out.decode("utf-8", "replace")
        reason = deny_reason(text)
        outcome = "deny" if reason else ("allow" if process.returncode == 0 else "error")
        record.update(outcome=outcome, exit=process.returncode, endMs=ms(time.time()),
                      judges=[dict(e, atMs=ms(e["at"] / 1000)) for e in read_events(status_path)])
        if reason:
            record["reason"] = reason[:LOG_REASON_LIMIT]
        write_log(log, record)
        sys.stdout.buffer.write(out)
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
        return cmd_event()
    if mode == "reason":
        return cmd_reason()
    if mode == "install":
        return cmd_install()
    if mode == "transcript-path":
        return cmd_transcript_path()
    if mode == "deadline":
        return cmd_deadline()
    if mode == "run":
        return cmd_run(argv[2:])
    sys.stderr.write("usage: probity-kiro-translate.py {event|reason|transcript-path|deadline|run|install}\n")
    return 64


if __name__ == "__main__":
    sys.exit(main(sys.argv))
