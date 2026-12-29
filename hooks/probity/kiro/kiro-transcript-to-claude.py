#!/usr/bin/env python3
"""
Kiro session transcript -> Anthropic (Claude Code) transcript transducer.

Probity's claude-code vendor reconstructs conversation history from a
JSONL transcript in Anthropic's persisted message shape (see
node_modules/@nizos/probity/dist/vendors/claude-code/transcript.js):

    {"type":"assistant","message":{"content":[
        {"type":"tool_use","id":<id>,"name":<ClaudeToolName>,"input":{...}}]}}
    {"type":"user","message":{"content":[
        {"type":"tool_result","tool_use_id":<id>,"content":<string|blocks>}]}}
    {"type":"user","message":{"content":[{"type":"text","text":<prompt>}]}}

Kiro persists a different, versioned event stream at
~/.kiro/sessions/cli/<KIRO_SESSION_ID>.jsonl:

    {"kind":"Prompt","data":{"content":[{"kind":"text","data":<str>}]}}
    {"kind":"AssistantMessage","data":{"content":[
        {"kind":"toolUse","data":{"toolUseId","name","input"}},
        {"kind":"text","data":<str>}, {"kind":"thinking",...}]}}
    {"kind":"ToolResults","data":{"content":[
        {"kind":"toolResult","data":{"toolUseId","content":[{"kind":"text","data"}],"status"}}]}}

kiro-cli 3.x (V3 engine, #176) persists one event per line at
~/.kiro/sessions/<workspace>/sess_<id>/messages.jsonl:

    {"id","timestamp","payload":{"type":"user","content":<str>}}
    {"id","timestamp","payload":{"type":"assistant","content":<str>}}
    {"id","timestamp","payload":{"type":"tool_call","toolCallId","toolName","args"}}
    {"id","timestamp","payload":{"type":"tool_result","toolCallId","content":<str>,"success"}}

A shell call that outlasts Kiro's foreground limit goes on as a background
job (#344, #371, #375). Its tool_result is then only a note, and the output
comes in a later event:

    {"payload":{"type":"session_metadata","key":"job","value":{"event":"ended",
        "jobId":<the call's toolCallId>,"status","details":{"exitCode","signal"},"result"}}}

It is emitted as a second result for that call. Probity keeps the last result
of a call, at the place in the history where the call was made, so a green
run doesn't cover edits made while it ran.

A V3 shell result is the output then "\n\nExit Code: N"; it is rewritten
as 2.x's {exit_status, stdout, stderr} envelope, so the green gate's Kiro
exit-status check reads both versions alike.

This script maps both onto the Anthropic shape so Probity's history-based
rules (the commit green-gate `requireGreenTestRun`, the TDD RED-before-GREEN
judge, characterization/probe resolution) can see prior tool calls and their
output when running under Kiro.

Tool-name mapping matters: Probity's history `toCanonical` only treats a
Claude `Bash` action as a shell command and `Write`/`Edit` as a file write.
So Kiro's `shell` must become `Bash` (or the green-gate never sees the
`xcodebuild ... test` output), and Kiro's `write` becomes `Write`/`Edit`.

Reads Kiro JSONL from argv[1] (or stdin) and writes Claude JSONL to stdout.
Malformed lines, and lines the transducer can't read, are skipped,
mirroring Probity's own tolerant reader.

The shim does not use stdout: probity-kiro-translate.py's `transcript`
step calls write_private, which creates the transcript itself in the
shim's private directory (#306).
"""
import errno
import json
import os
import re
import stat
import sys

# Kiro appends the exit code last, so the last match is Kiro's own even
# when the command printed "Exit Code: …" itself.
V3_SHELL_RESULT = re.compile(r"\AOutput:\n(.*)\n\nExit Code: (-?\d+)\s*\Z", re.S)


def _text_blocks(content):
    """Join the payloads of a Kiro content array into one string.

    Text blocks (`kind == "text"`) carry prompts and assistant prose. Tool
    RESULTS, however, are persisted as `kind == "json"` blocks — the shell
    tool's {exit_status, stdout, stderr} object, write confirmations, etc.
    The history-based rules match on command OUTPUT (the green-gate looks for
    a passing test run; the characterization gate looks for the marked test
    failing), so those json payloads must be serialized in rather than
    dropped — otherwise every command's output is invisible under Kiro and
    the gates can never see a test run at all.
    """
    out = []
    for item in content or []:
        if not isinstance(item, dict):
            continue
        kind = item.get("kind")
        data = item.get("data")
        if kind == "text":
            if isinstance(data, str):
                out.append(data)
        elif kind == "json":
            if isinstance(data, str):
                out.append(data)
            else:
                try:
                    out.append(json.dumps(data))
                except (TypeError, ValueError):
                    pass
    return "\n".join(out)


def _map_tool(name, tool_input):
    """Map a Kiro tool name+input to a Claude (tool_name, input) pair.

    Only the shapes Probity's history reader interprets need to be exact:
      - shell   -> Bash  {command}
      - write   -> Write {file_path, content} / Edit {file_path, new_string}
    Everything else is passed through under its own name and read by
    Probity as an inert `other` action (no rule matches it).
    """
    tool_input = tool_input if isinstance(tool_input, dict) else {}
    if name in SHELL_TOOLS:
        return "Bash", {"command": tool_input.get("command", "")}
    if name in ("control_bash_process", "control_pwsh_process", "control_process") and tool_input.get("action") == "start":
        return "Bash", {"command": tool_input.get("command", "")}
    if name in ("delete_file", "deleteFile"):
        target = tool_input.get("targetFile") or tool_input.get("path") or ""
        return "Bash", {"command": "rm -- '" + target.replace("'", "'\\''") + "'"}
    if name in ("str_replace", "strReplace"):
        return "Edit", {
            "file_path": tool_input.get("path", ""),
            "old_string": tool_input.get("oldStr", ""),
            "new_string": tool_input.get("newStr", ""),
            "replace_all": bool(tool_input.get("replace_all", tool_input.get("replaceAll", False))),
        }
    if name in ("fs_append", "fsAppend"):
        return "Write", {"file_path": tool_input.get("path", ""), "content": tool_input.get("text", "")}
    if name in ("write", "fs_write", "fsWrite"):
        op = tool_input.get("command")
        path = tool_input.get("path", "")
        if op == "strReplace":
            return "Edit", {
                "file_path": path,
                "old_string": tool_input.get("oldStr", ""),
                "new_string": tool_input.get("newStr", ""),
                "replace_all": bool(tool_input.get("replaceAll", False)),
            }
        # create / insert / append: the introduced text is `content` (2.x)
        # or `text` (3.x).
        return "Write", {
            "file_path": path,
            "content": tool_input.get("text", tool_input.get("content", "")),
        }
    return name or "Unknown", tool_input


# The session's folder, where a call with no `cwd` of its own starts.
# probity-kiro-translate.py sets it from the hook event.
SESSION_CWD = None


def _started_in(own=None):
    """The entry's `cwd`, as Claude Code records it (#421); {} when unknown."""
    own = own if isinstance(own, str) else ""
    cwd = os.path.normpath(os.path.join(SESSION_CWD or "", own)) if SESSION_CWD or own else ""
    return {"cwd": cwd} if cwd else {}


SHELL_TOOLS = ("shell", "execute_bash", "execute_cmd", "execute_pwsh", "run_command")


def _envelope(code, stdout):
    # Not escaped: the marker rule looks for a test's name as it is written.
    return json.dumps({"exit_status": f"exit status: {code}", "stdout": stdout, "stderr": ""}, ensure_ascii=False)


def _job_result(job):
    """The output of an ended background job. Zero counts only when Kiro
    reports it as the exit code of a job that completed with no signal."""
    details = job.get("details")
    details = details if isinstance(details, dict) else {}
    code = details.get("exitCode")
    if type(code) is not int:
        code = 1
    if code == 0 and (job.get("status") != "completed" or details.get("signal") is not None):
        code = 1
    result = job.get("result")
    result = result if isinstance(result, str) else ""
    return _envelope(code, result[len("Output:\n"):] if result.startswith("Output:\n") else result)


def _v3_shell_result(content, success):
    match = V3_SHELL_RESULT.match(content)
    if not match:
        return content
    code = match.group(2)
    # Kiro adds the trailer only when it has an exit code; output that ends
    # in its own "Exit Code: 0" must not pass for one. Zero counts only
    # when Kiro also marked the call successful.
    if code == "0" and success is not True:
        code = "1"
    return _envelope(code, match.group(1))


def transduce_v3(payload, emit, state):
    """One kiro-cli 3.x event. `state` maps toolCallId -> tool name, so a
    result can be read the way its call's tool reports."""
    kind = payload.get("type")
    if kind == "user" and isinstance(payload.get("content"), str) and payload["content"]:
        emit({"type": "user", "message": {"content": [{"type": "text", "text": payload["content"]}]}})
    elif kind == "assistant" and isinstance(payload.get("content"), str) and payload["content"]:
        emit({"type": "assistant", "message": {"content": [{"type": "text", "text": payload["content"]}]}})
    elif kind == "tool_call":
        name = payload.get("toolName")
        state[payload.get("toolCallId", "")] = name
        cname, cinput = _map_tool(name, payload.get("args"))
        args = payload.get("args")
        started = _started_in(args.get("cwd") if isinstance(args, dict) else None)
        emit({"type": "assistant", **started, "message": {"content": [{
            "type": "tool_use", "id": payload.get("toolCallId", ""), "name": cname, "input": cinput}]}})
    elif kind == "tool_result":
        content = payload.get("content")
        content = content if isinstance(content, str) else _text_blocks(content)
        if state.get(payload.get("toolCallId", "")) in SHELL_TOOLS:
            content = _v3_shell_result(content, payload.get("success"))
        emit({"type": "user", "message": {"content": [{
            "type": "tool_result", "tool_use_id": payload.get("toolCallId", ""), "content": content}]}})
    elif kind == "session_metadata" and payload.get("key") == "job":
        job = payload.get("value")
        if isinstance(job, dict) and job.get("event") == "ended" and state.get(job.get("jobId")) in SHELL_TOOLS:
            emit({"type": "user", "message": {"content": [{
                "type": "tool_result", "tool_use_id": job["jobId"], "content": _job_result(job)}]}})
    # Other 3.x events (session_start, turn_start, usage_summary, ...) carry no history.


def transduce_line(raw, emit, state=None):
    line = raw.strip()
    if not line:
        return
    try:
        entry = json.loads(line)
    except (ValueError, TypeError):
        return
    if not isinstance(entry, dict):
        return
    if isinstance(entry.get("payload"), dict):
        transduce_v3(entry["payload"], emit, state if state is not None else {})
        return
    kind = entry.get("kind")
    data = entry.get("data") or {}
    content = data.get("content") if isinstance(data, dict) else None

    if kind == "Prompt":
        text = _text_blocks(content)
        if text:
            emit({"type": "user",
                  "message": {"content": [{"type": "text", "text": text}]}})
        return

    if kind == "AssistantMessage":
        blocks = []
        for item in content or []:
            if not isinstance(item, dict):
                continue
            ikind = item.get("kind")
            idata = item.get("data") or {}
            if ikind == "toolUse" and isinstance(idata, dict):
                cname, cinput = _map_tool(idata.get("name"), idata.get("input"))
                blocks.append({
                    "type": "tool_use",
                    "id": idata.get("toolUseId", ""),
                    "name": cname,
                    "input": cinput,
                })
            elif ikind == "text" and isinstance(idata, str):
                blocks.append({"type": "text", "text": idata})
        if blocks:
            emit({"type": "assistant", **_started_in(), "message": {"content": blocks}})
        return

    if kind == "ToolResults":
        for item in content or []:
            if not isinstance(item, dict) or item.get("kind") != "toolResult":
                continue
            idata = item.get("data") or {}
            if not isinstance(idata, dict):
                continue
            emit({
                "type": "user",
                "message": {"content": [{
                    "type": "tool_result",
                    "tool_use_id": idata.get("toolUseId", ""),
                    "content": _text_blocks(idata.get("content")),
                }]},
            })
        return
    # Unknown top-level kinds are ignored.


def transduce(src, out):
    """Every line of the Kiro JSONL stream `src`, written to `out` as Claude
    JSONL. A line the transducer raises on (nested past the recursion
    limit, or a field of an unexpected type) is skipped as malformed, like
    a line that is not JSON, so one such line can't cost the session its
    history. Errors from writing to `out` are raised."""
    state = {}
    for raw in src:
        emitted = []
        try:
            transduce_line(raw, emitted.append, state)
            text = "".join(json.dumps(obj) + "\n" for obj in emitted)
        except Exception:
            continue
        out.write(text)


# --- The shim's transcript file (#306) --------------------------------------
# The shim makes a private directory with `mktemp -d` and names it here.
# The transcript is created in it with one exclusive open and written
# through that descriptor, so nothing put at its name (a named pipe, a
# symlink, a hard link) is opened, followed or waited on.
TRANSCRIPT_NAME = "transcript.jsonl"
# The transcript holds the whole transduced session, however long, as it
# did before #306. Probity is handed a long one as before: probity-claude
# gives it the newest 32 MiB of whole lines, and the bare `probity` bin
# refuses a transcript over 100 MiB with its "start a new session" block.
# What bounds this step is its 10 s deadline (TRANSCRIPT_LIMIT_S in
# probity-kiro-translate.py).
# A session line longer than this is skipped as malformed, and never held
# whole, so the step holds at most this much of the session at once.
# Parsing and re-encoding a line takes a few times its size: a line just
# under 16 MiB raised the step's peak memory by about 72 MB on macOS, so
# the step stays near 100 MB at worst. One line is one Kiro event: a
# prompt, a tool call or one tool result. What Probity would have read
# from a longer line is lost, so the history rules have that much less to
# allow a call with.
LINE_LIMIT = 16 * 1024 * 1024
READ_CHUNK = 64 * 1024


class Refused(Exception):
    """The transcript was not written, because something other than this
    step changed the directory or the file."""


class NoSource(Exception):
    """The session file could not be opened, or is not a regular file:
    there is no transcript, as when there is no session file."""


def _decoded(line):
    try:
        return line.decode("utf-8")
    except UnicodeDecodeError:
        return None


def _lines(fd, limit):
    """The lines read from the descriptor `fd`, as text. A line over
    `limit` bytes, or one that is not UTF-8, is skipped as malformed; at
    most `limit` bytes of a line are held."""
    parts, size, skipping = [], 0, False
    while True:
        chunk = os.read(fd, READ_CHUNK)
        if not chunk:
            break
        start = 0
        while start < len(chunk):
            end = chunk.find(b"\n", start)
            piece = chunk[start:] if end < 0 else chunk[start:end]
            if not skipping:
                size += len(piece)
                if size > limit:
                    parts, skipping = [], True
                else:
                    parts.append(piece)
            if end < 0:
                break
            if not skipping:
                line = _decoded(b"".join(parts))
                if line is not None:
                    yield line + "\n"
            parts, size, skipping = [], 0, False
            start = end + 1
    if parts:
        line = _decoded(b"".join(parts))
        if line is not None:
            yield line


def identity(info):
    return f"{info.st_dev}:{info.st_ino}"


def _os_problem(error):
    return errno.errorcode.get(error.errno, "error")


def _directory_problem(info):
    if not stat.S_ISDIR(info.st_mode):
        return "its directory is not a directory"
    if info.st_uid != os.getuid():
        return "its directory belongs to another user"
    if stat.S_IMODE(info.st_mode) & 0o077:
        return f"its directory is not private (mode {stat.S_IMODE(info.st_mode):o})"
    return None


def write_private(directory, source, report):
    """Transduces the Kiro JSONL file `source` into TRANSCRIPT_NAME inside
    `directory`, and calls report() with the new file's identity
    ("dev:ino") as soon as the file exists, so it can be removed later
    even if this step is stopped. Raises Refused when:

    - `directory` is a symlink, not a directory, another user's, or open
      to anyone else (it is opened without following a symlink and checked
      on the descriptor);
    - anything is already at the file's name (O_CREAT | O_EXCL: a named
      pipe, a symlink or a file there is neither opened nor waited on);
    - after the write, the name no longer holds the file written, or the
      directory's path no longer leads to the directory written in, since
      Probity reads the transcript by its path.

    Raises NoSource, before anything is created, when `source` can't be
    opened or is not a regular file: it is opened without blocking (a
    named pipe there is not waited on) and checked on the descriptor, as
    the old shim's `[ -f ]` check did. Reading a regular file can still
    stall (a held file); the caller bounds this step with a deadline. The
    transcript holds the whole session; a session line over LINE_LIMIT
    bytes, or one the transducer can't read, is skipped."""
    try:
        dir_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as error:
        raise Refused(f"its directory could not be opened ({_os_problem(error)})")
    try:
        dir_info = os.fstat(dir_fd)
        problem = _directory_problem(dir_info)
        if problem:
            raise Refused(problem)
        try:
            src_fd = os.open(source, os.O_RDONLY | os.O_NONBLOCK)
        except OSError as error:
            raise NoSource(f"the session file could not be opened ({_os_problem(error)})")
        try:
            try:
                regular = stat.S_ISREG(os.fstat(src_fd).st_mode)
            except OSError:
                regular = False
            if not regular:
                raise NoSource("the session file is not a regular file")
            try:
                fd = os.open(TRANSCRIPT_NAME, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_NONBLOCK,
                             0o600, dir_fd=dir_fd)
            except FileExistsError:
                raise Refused("something was already at its name")
            except OSError as error:
                raise Refused(f"it could not be created ({_os_problem(error)})")
            written = os.fstat(fd)
            report(identity(written))
            with os.fdopen(fd, "w", encoding="utf-8") as out:
                transduce(_lines(src_fd, LINE_LIMIT), out)
        finally:
            os.close(src_fd)
        try:
            in_place = identity(os.lstat(TRANSCRIPT_NAME, dir_fd=dir_fd)) == identity(written)
        except OSError:
            in_place = False
        if not in_place:
            raise Refused("its file was replaced or removed after it was created")
        try:
            same_dir = identity(os.lstat(directory)) == identity(dir_info)
        except OSError:
            same_dir = False
        if not same_dir:
            raise Refused("its directory was replaced after it was created")
    finally:
        os.close(dir_fd)


def remove_private(directory, written):
    """Removes TRANSCRIPT_NAME from `directory` when it is still the file
    whose identity is `written`, then the directory itself when it is
    empty. A symlink or a file at `directory` is never followed or
    removed, and a file this step did not create is never removed. With
    no `written` (the step never created the file), only an empty
    directory is removed. Never raises."""
    try:
        dir_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return
    try:
        dir_info = os.fstat(dir_fd)
        if written:
            try:
                if identity(os.lstat(TRANSCRIPT_NAME, dir_fd=dir_fd)) == written:
                    os.unlink(TRANSCRIPT_NAME, dir_fd=dir_fd)
            except OSError:
                pass
    except OSError:
        return
    finally:
        os.close(dir_fd)
    # rmdir removes only an empty directory and never follows a symlink.
    try:
        if identity(os.lstat(directory)) == identity(dir_info):
            os.rmdir(directory)
    except OSError:
        pass


def main(argv):
    src = open(argv[1], "r", encoding="utf-8") if len(argv) > 1 else sys.stdin
    try:
        transduce(src, sys.stdout)
    finally:
        if src is not sys.stdin:
            src.close()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
