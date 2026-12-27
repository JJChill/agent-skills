#!/usr/bin/env python3
"""
The decision log for the Probity <-> Kiro shim (issue #267): a port of
`scripts/decision-log.mjs`, so the shim can write a decision line itself
for the outcomes the hook wrapper never sees (its own timeout, a call it
can't translate, a missing install).

It finds the same log as the Node module for the same checkout: the same
`PROBITY_DECISION_LOG` forms, the same default under
`${XDG_STATE_HOME:-~/.local/state}/probity/decisions/<repository key>/`
with one file per UTC month, and the same repository key, found by
reading `.git` and `commondir` only, with no `git` process
(`scripts/decision-log-keys.json` holds the vectors both ports check).
It appends under the same checks: each level is reached through its
parent's descriptor and never through a symlink, the file is opened
without following a symlink or waiting for a FIFO's reader, and it must
then be a regular file of this user's with one link and no group or
other permission bits. Directories are made 0700 and the file 0600, and
the line goes out in one write of at most 4,096 bytes.

There is no path hashing here: the shim's own lines carry no file paths,
so `PROBITY_DECISION_LOG_PATHS=hash` has nothing to hash and no key file
is read or made.

Every public call is bounded in time: `append_line` and
`append_decision_line` run under a 0.5 s `ITIMER_REAL` timer, as the
shim's `write_log` does (#268), and give up with "timed out" when it
fires. A timer can be set only from the main thread; elsewhere the call
runs without one. A timer interrupts a call that waits interruptibly (a
slow network mount), but not a thread held in an uninterruptible kernel
wait (a hard-mounted share that is down), so a caller that must answer
in time also keeps this off its own path. Nothing here raises: a line
that can't be written is lost, and the call returns a short fixed reason
that never holds the line or a path.

Python 3.6 or later, standard library only. Written for the Kiro shim
(`probity-kiro-translate.py`), to be kept in the same folder as it.
"""
import datetime
import errno
import hashlib
import json
import os
import re
import signal
import stat
import threading
import unicodedata

LINE_CAP = 4096
"""The longest decision line, newline included."""

APPEND_LIMIT_S = 0.5
"""The longest a public call may take, as for the shim's own log (#268)."""

OFF = {"off", "0", "false", "no", "none"}
"""Values of PROBITY_DECISION_LOG that turn the log off, compared in lower case."""

RESERVED_NAME = ("PROBITY_DECISION_LOG: the name errors.jsonl, and any name ending in .errors.jsonl, "
                 "is kept for notes about lines that could not be written")

IDENTITY = ("v", "id", "at", "decision", "by", "class", "ms")
"""Keys an over-long line keeps longest, as in `formatDecisionLine`."""
IDENTITY_VALUE_BYTES = 256

SMALL_FILE = 4096
"""The longest `.git` or `commondir` file that is read."""

_DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NONBLOCK", 0)
_LEVEL_FLAGS = _DIR_FLAGS | getattr(os, "O_NOFOLLOW", 0)
_FILE_FLAGS = (os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
_READ_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
_SUPPORTED = (hasattr(os, "getuid") and all(hasattr(os, name) for name in ("O_DIRECTORY", "O_NOFOLLOW", "O_NONBLOCK"))
              and os.open in os.supports_dir_fd and os.mkdir in os.supports_dir_fd and os.stat in os.supports_dir_fd)

# JavaScript's String.prototype.trim, so a setting reads as Node reads it.
_JS_SPACE = "\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_JS_TRIM = re.compile(f"^[{_JS_SPACE}]+|[{_JS_SPACE}]+$")


def _trim(text):
    return _JS_TRIM.sub("", text)


class _Overrun(BaseException):
    """Raised by the timer. A BaseException, so no `except Exception` inside
    the bounded call can swallow it."""


def _overrun(signum, frame):
    raise _Overrun()


def _bounded(fn, *args, **kwargs):
    """fn(...) under an APPEND_LIMIT_S timer: its result, or "timed out".
    Restores the caller's SIGALRM handler on return. Not reentrant, and it
    replaces any ITIMER_REAL timer the caller had running: that timer is
    cancelled, not resumed. A timer that fires just after a successful
    write, before it is cleared, reports "timed out" for a line that was
    written."""
    if not hasattr(signal, "setitimer") or threading.current_thread() is not threading.main_thread():
        return fn(*args, **kwargs)
    try:
        previous = signal.signal(signal.SIGALRM, _overrun)
    except (ValueError, OSError):
        return fn(*args, **kwargs)
    try:
        signal.setitimer(signal.ITIMER_REAL, APPEND_LIMIT_S)
        try:
            return fn(*args, **kwargs)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
    except _Overrun:
        return "timed out"
    finally:
        signal.signal(signal.SIGALRM, previous if previous is not None else signal.SIG_DFL)


# --- Where the log goes -------------------------------------------------------


def log_file_name(now):
    """The log file's name for `now`: one file per UTC month, never renamed."""
    now = now.astimezone(datetime.timezone.utc)
    return f"{now.year:04d}-{now.month:02d}.jsonl"


def iso_time(now):
    """`now` as JavaScript's toISOString gives it: UTC, milliseconds, Z."""
    now = now.astimezone(datetime.timezone.utc)
    return now.strftime("%Y-%m-%dT%H:%M:%S") + f".{now.microsecond // 1000:03d}Z"


def is_errors_file(name):
    """Whether a file named `name` holds dropped-line notes, not decision lines."""
    return name == "errors.jsonl" or name.endswith(".errors.jsonl")


def errors_file_for(target):
    """Where a line that could not be written to `target["file"]` is noted:
    `errors.jsonl` beside the monthly files in the default location, else a
    name from the log file's own (`mine.errors.jsonl`). None when the file
    is itself an errors file."""
    file = target.get("file") if isinstance(target, dict) else None
    if not isinstance(file, str) or is_errors_file(os.path.basename(file)):
        return None
    levels = target.get("levels")
    if isinstance(levels, list) and levels:
        return os.path.join(os.path.dirname(file), "errors.jsonl")
    name = os.path.basename(file)
    stem = name[:-len(".jsonl")] if name.endswith(".jsonl") else name
    return os.path.join(os.path.dirname(file), stem + ".errors.jsonl")


def decision_log_off(env):
    setting = env.get("PROBITY_DECISION_LOG") if env is not None else None
    return isinstance(setting, str) and _trim(setting).lower() in OFF


def _usable_home(home):
    return isinstance(home, str) and home != "" and os.path.isabs(home)


def _safe_home():
    """$HOME as it is when set, as Node's os.homedir() reads it, else the
    password database's entry; '' when neither can be had."""
    home = os.environ.get("HOME")
    if home is not None:
        return home
    try:
        import pwd
        return pwd.getpwuid(os.getuid()).pw_dir
    except (ImportError, KeyError, OSError, AttributeError):
        return ""


def _safe_cwd():
    try:
        return os.getcwd()
    except OSError:
        return ""


def _resolve(*parts):
    """Node's path.resolve for POSIX: the parts joined right to left until
    one is absolute, from the working directory, normalized."""
    joined = os.path.join(*parts) if parts else "."
    if not os.path.isabs(joined):
        joined = os.path.join(os.getcwd(), joined)
    joined = os.path.normpath(joined)
    return "/" + joined.lstrip("/") if joined.startswith("//") else joined


def default_log_directory(env, home, project_dir):
    xdg = env.get("XDG_STATE_HOME")
    if isinstance(xdg, str) and os.path.isabs(xdg):
        base = xdg
    elif _usable_home(home):
        base = os.path.join(home, ".local", "state")
    else:
        return None
    return {"base": base, "levels": ["probity", "decisions", repository_key(project_dir)]}


def decision_log_target(env=None, home=None, project_dir=None, now=None):
    """Where the decision log goes, as `decisionLogTarget` gives it: a dict
    with `base`, `levels` and `file`; None when the log is off; or
    `{"problem": ...}` when there is nowhere usable to put it. The default
    location reads the agent-controlled `.git`, so this is not bounded in
    time on its own; append_decision_line runs it under its timer."""
    env = os.environ if env is None else env
    home = _safe_home() if home is None else home
    project_dir = _safe_cwd() if project_dir is None else project_dir
    now = datetime.datetime.now(datetime.timezone.utc) if now is None else now
    raw = env.get("PROBITY_DECISION_LOG")
    setting = _trim(raw) if isinstance(raw, str) else ""
    if decision_log_off(env):
        return None
    if setting:
        path = setting
        if path.startswith("~/"):
            if not _usable_home(home):
                return {"problem": "PROBITY_DECISION_LOG: no home directory for ~/"}
            # Node's join(home, rest): the rest is joined even when it starts
            # with a slash, where os.path.join would throw the home away.
            path = os.path.normpath(home + "/" + path[2:])
        if not os.path.isabs(path):
            return {"problem": "PROBITY_DECISION_LOG: not an absolute path"}
        path = _resolve(path)
        if is_errors_file(os.path.basename(path)):
            return {"problem": RESERVED_NAME, "instead": os.path.join(os.path.dirname(path), "decisions.jsonl")}
        if path.endswith(".jsonl"):
            return {"base": os.path.dirname(path), "levels": [], "file": path}
        return {"base": path, "levels": [], "file": os.path.join(path, log_file_name(now))}
    if not isinstance(project_dir, str) or not project_dir:
        return {"problem": "no working directory"}
    directory = default_log_directory(env, home, project_dir)
    if directory is None:
        return {"problem": "no home directory"}
    return dict(directory, file=os.path.join(directory["base"], *directory["levels"], log_file_name(now)))


# --- The repository key -------------------------------------------------------

_libc = None


def _libc_realpath(path):
    """realpath(3) through ctypes, the call Node's realpathSync.native makes,
    so a case- or normalization-insensitive file system gives the name on
    disk; os.path.realpath keeps the name as typed."""
    global _libc
    import ctypes
    if _libc is None:
        _libc = ctypes.CDLL(None, use_errno=True)
        _libc.realpath.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
        _libc.realpath.restype = ctypes.c_void_p
        _libc.free.argtypes = [ctypes.c_void_p]
    raw = os.fsencode(path)
    if b"\0" in raw:
        raise OSError(errno.EINVAL, "embedded NUL")
    pointer = _libc.realpath(raw, None)
    if not pointer:
        raise OSError(ctypes.get_errno(), "realpath")
    try:
        return ctypes.string_at(pointer)
    finally:
        _libc.free(pointer)


def _decoded(raw):
    """A path's bytes as Node decodes them: UTF-8, each invalid sequence U+FFFD."""
    return raw.decode("utf-8", "replace")


def _real_or_resolved(path):
    try:
        return _decoded(_libc_realpath(path))
    except (OSError, ValueError, AttributeError, ImportError):
        pass
    try:
        return _decoded(os.fsencode(_resolve(path)))
    except (OSError, ValueError):
        return str(path)


def _basename(path):
    stripped = path.rstrip("/")
    return os.path.basename(stripped) if stripped else ""


def _repository_label(anchor, is_git):
    name = _basename(anchor)
    if is_git:
        name = _basename(os.path.dirname(anchor)) if name.startswith(".") else re.sub(r"\.git$", "", name)
    label = re.sub(r"^\.+", "", re.sub(r"[^A-Za-z0-9._-]", "_", name))[:40]
    return label or "repo"


def key_for_path(path, is_git):
    """`keyForPath`: the label, a dash, and the first 8 hex digits of SHA-256
    over the NFC form of the canonical path in UTF-8."""
    anchor = unicodedata.normalize("NFC", path)
    digest = hashlib.sha256(anchor.encode("utf-8", "replace")).hexdigest()[:8]
    return f"{_repository_label(anchor, is_git)}-{digest}"


def _is_directory(path):
    try:
        return stat.S_ISDIR(os.stat(path).st_mode)
    except (OSError, ValueError):
        return False


def _exists(path):
    try:
        os.lstat(path)
        return True
    except (OSError, ValueError):
        return False


def _opened_entry(path, linked_directory=False):
    """What is at `path`, from one open that never follows a final symlink
    or waits for a FIFO: a directory, a regular file of at most 4,096
    bytes with its text, "other", or None for nothing. The type, the size
    and the text all come from the one descriptor."""
    fd = None
    try:
        fd = os.open(path, _READ_FLAGS)
        info = os.fstat(fd)
        if stat.S_ISDIR(info.st_mode):
            return {"kind": "directory"}
        if not stat.S_ISREG(info.st_mode) or info.st_size > SMALL_FILE:
            return {"kind": "other"}
        return {"kind": "file", "text": os.pread(fd, SMALL_FILE, 0).decode("utf-8", "replace")}
    except (OSError, ValueError):
        if linked_directory and _is_directory(path):
            return {"kind": "directory"}
        return {"kind": "other"} if _exists(path) else None
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass


def _common_from_git_file(dot_git, text):
    match = re.match(r"gitdir:[ \t]*([^\r\n]*)", text)
    named = re.sub(r"[ \t]+$", "", match.group(1)) if match else ""
    if not named:
        return None
    gitdir = _resolve(os.path.dirname(dot_git), named)
    if not _is_directory(gitdir):
        return None
    commondir = _opened_entry(os.path.join(gitdir, "commondir"))
    pointer = _trim(commondir["text"]) if commondir and commondir["kind"] == "file" else ""
    common = _resolve(gitdir, pointer) if pointer else gitdir
    return _real_or_resolved(common) if _is_directory(common) else None


def _git_anchor(start):
    directory = start
    while True:
        dot_git = os.path.join(directory, ".git")
        entry = _opened_entry(dot_git, linked_directory=True)
        if entry and entry["kind"] == "directory":
            return _real_or_resolved(dot_git), True
        if entry and entry["kind"] == "file":
            common = _common_from_git_file(dot_git, entry["text"])
            return (directory, False) if common is None else (common, True)
        if entry:
            return directory, False
        parent = os.path.dirname(directory)
        if parent == directory:
            return None
        directory = parent


def repository_key(directory):
    """`repositoryKey`: the key of the repository holding `directory`, from
    its git common directory's real path, or from `directory`'s own real
    path outside git. File reads only; never raises; not bounded in time on
    its own (append_decision_line bounds it)."""
    try:
        start = _real_or_resolved(directory)
        anchor = _git_anchor(start)
        return key_for_path(start, False) if anchor is None else key_for_path(*anchor)
    except Exception:
        return key_for_path(str(directory), False)


# --- The appender -------------------------------------------------------------


def directory_problem(info, uid):
    if not stat.S_ISDIR(info.st_mode):
        return "not a directory"
    if info.st_uid != uid:
        return "owner"
    if info.st_mode & 0o022:
        return "writable by others"
    return None


def file_problem(info, uid):
    if not stat.S_ISREG(info.st_mode):
        return "not a regular file"
    if info.st_uid != uid:
        return "owner"
    if info.st_nlink != 1:
        return "links"
    if info.st_mode & 0o077:
        return "open to others"
    return None


class _Refused(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class _Step:
    """The name of the system call under way, for a reason such as
    `open failed: ELOOP`, which never holds the path."""

    def __init__(self):
        self.name = "call"

    def __call__(self, name, fn, *args, **kwargs):
        self.name = name
        return fn(*args, **kwargs)


def _failure(step, error):
    code = errno.errorcode.get(getattr(error, "errno", None) or -1)
    return f"{step.name} failed: {code}" if code else "error"


def _is_level_name(level):
    return isinstance(level, str) and level not in ("", ".", "..") and "/" not in level and "\\" not in level


def _same(a, b):
    return a.st_dev == b.st_dev and a.st_ino == b.st_ino


def _open_log_directory(target, uid, step, fds):
    """The descriptor of the checked log directory, made where missing. The
    base may be a symlink the user made; each level is made 0700 and
    reached through its parent's descriptor without following a symlink,
    and every one must be a directory of this user's that no one else can
    write to, checked on what was opened. Raises _Refused."""
    base, levels = target["base"], target.get("levels")
    if not isinstance(levels, list) or not all(_is_level_name(level) for level in levels):
        raise _Refused("bad levels")
    step("mkdir", os.makedirs, base, mode=0o700, exist_ok=True)
    looked = step("stat", os.stat, base)
    problem = directory_problem(looked, uid)
    if problem:
        raise _Refused(f"base directory: {problem}")
    fd = step("open", os.open, base, _DIR_FLAGS)
    fds.append(fd)
    opened = step("fstat", os.fstat, fd)
    if not _same(opened, looked):
        raise _Refused("log directory moved")
    problem = directory_problem(opened, uid)
    if problem:
        raise _Refused(f"base directory: {problem}")
    for level in levels:
        try:
            step("mkdir", os.mkdir, level, 0o700, dir_fd=fd)
        except FileExistsError:
            pass
        looked = step("lstat", os.stat, level, dir_fd=fd, follow_symlinks=False)
        problem = directory_problem(looked, uid)
        if problem:
            raise _Refused(f"log directory: {problem}")
        fd = step("open", os.open, level, _LEVEL_FLAGS, dir_fd=fd)
        fds.append(fd)
        opened = step("fstat", os.fstat, fd)
        if not _same(opened, looked):
            raise _Refused("log directory moved")
        problem = directory_problem(opened, uid)
        if problem:
            raise _Refused(f"log directory: {problem}")
    return fd


_CREATE_TRIES = 3


def _open_file(step, name, directory):
    """The log file opened through the checked directory's descriptor. On
    macOS, an openat with O_CREAT that races another process creating the
    same file can fail with ENOENT although the directory is held open: 8
    processes opening one new file at once failed 197 of 240 opens here,
    and none once each retried. The directory can't have gone, since its
    descriptor is held, so ENOENT is retried a bounded number of times."""
    for attempt in range(_CREATE_TRIES):
        try:
            return step("open", os.open, name, _FILE_FLAGS, 0o600, dir_fd=directory)
        except FileNotFoundError:
            if attempt == _CREATE_TRIES - 1:
                raise


def _append(target, text):
    """append_line without its timer: None when written, else why not."""
    if not _SUPPORTED:
        return "unsupported host"
    if isinstance(target, dict) and isinstance(target.get("problem"), str):
        return target["problem"]
    if not isinstance(target, dict) or not isinstance(target.get("file"), str) or not target["file"] \
            or not isinstance(target.get("base"), str) or not target["base"]:
        return "no target"
    if not isinstance(text, str):
        return "text is not a string"
    if not text.endswith("\n") or text.index("\n") != len(text) - 1:
        return "text is not one line"
    uid = os.getuid()
    step = _Step()
    fds = []
    try:
        levels = target.get("levels")
        if isinstance(levels, list) and all(_is_level_name(level) for level in levels):
            if _resolve(os.path.dirname(target["file"])) != _resolve(target["base"], *levels):
                return "file not in the log directory"
        directory = _open_log_directory(target, uid, step, fds)
        name = os.path.basename(target["file"])
        fd = _open_file(step, name, directory)
        fds.append(fd)
        opened = step("fstat", os.fstat, fd)
        problem = file_problem(opened, uid)
        if problem:
            return f"log file: {problem}"
        if not _same(step("lstat", os.stat, name, dir_fd=directory, follow_symlinks=False), opened):
            return "log file moved"
        data = text.encode("utf-8", "replace")
        return None if step("write", os.write, fd, data) == len(data) else "short write"
    except _Refused as refused:
        return refused.reason
    except OSError as error:
        return _failure(step, error)
    except Exception:
        return "error"
    finally:
        for fd in reversed(fds):
            try:
                os.close(fd)
            except OSError:
                pass


def append_line(target, text):
    """Appends `text`, one line ending in its only newline, to
    `target["file"]` (from decision_log_target) in a single write, as
    `appendLine` does. Returns None when it was written, else a short
    fixed reason (`log file: links`, `open failed: ELOOP`, `timed out`)
    that never holds the text or a path. Never raises; bounded by its
    0.5 s timer. A `{"problem": ...}` target returns its problem and
    creates nothing."""
    try:
        return _bounded(_append, target, text)
    except Exception:
        return "error"


def _json(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=True, allow_nan=False)


def format_decision_line(entry, cap=LINE_CAP):
    """`entry` as one JSON line of at most `cap` bytes, or None when it is
    not a dict JSON can write. An over-long entry gets `truncated: true`
    and loses keys from the end, the IDENTITY keys last; failing that, only
    the identity is kept, less any value over 256 bytes as JSON."""
    try:
        if not isinstance(entry, dict):
            return None
        line = _json(entry) + "\n"
        if len(line.encode()) <= cap:
            return line
        cut = dict(entry, truncated=True)
        for key in reversed([k for k in entry if k not in IDENTITY and k != "truncated"]):
            del cut[key]
            line = _json(cut) + "\n"
            if len(line.encode()) <= cap:
                return line
        identity = {k: entry[k] for k in entry if k in IDENTITY and len(_json(entry[k]).encode()) <= IDENTITY_VALUE_BYTES}
        identity["truncated"] = True
        line = _json(identity) + "\n"
        if len(line.encode()) <= cap:
            return line
        return _json({"v": entry["v"], "truncated": True} if isinstance(entry.get("v"), int) else {"truncated": True}) + "\n"
    except (TypeError, ValueError, RecursionError, OverflowError):
        return None


def _write_decision(entry, env, home, project_dir, now):
    target = decision_log_target(env=env, home=home, project_dir=project_dir, now=now)
    if target is None:
        return None
    if "problem" in target:
        return target["problem"]
    line = format_decision_line(entry)
    problem = "entry is not JSON" if line is None else _append(target, line)
    if problem:
        # Noted beside the log, under the same checks, when the log's own
        # folder is usable; a refused note is noted nowhere.
        note = errors_file_for(target)
        if note is not None:
            _append(dict(target, file=note), format_decision_line({"at": iso_time(now), "problem": problem}))
    return problem


def append_decision_line(entry, env=None, home=None, project_dir=None, now=None):
    """Writes `entry` as one decision line to the log for `project_dir`
    (default: the working directory), as `decision-log-writer.mjs` does
    without path hashing: finding the log, the append, and a note of a
    dropped line in the errors file beside it. None when written or the
    log is off, else why not. The whole call, the repository key's file
    reads included, runs under one 0.5 s timer. Never raises."""
    env = os.environ if env is None else env
    now = datetime.datetime.now(datetime.timezone.utc) if now is None else now
    try:
        return _bounded(_write_decision, entry, env, home, project_dir, now)
    except Exception:
        return "error"
