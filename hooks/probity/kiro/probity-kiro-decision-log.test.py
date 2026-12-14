#!/usr/bin/env python3
"""The Kiro shim's port of the decision-log appender (issue #267).

Run: python3 hooks/probity/kiro/probity-kiro-decision-log.test.py

The shim writes a decision line itself only for outcomes the hook wrapper
never sees (its own timeout, a call it can't translate, a missing
install), through `probity-kiro-decision-log.py`, a port of
`scripts/decision-log.mjs`. The port must find the same log as the Node
module for the same checkout, and append to it under the same checks:
the judged agent runs as the same user and can put a FIFO, a symlink or a
hard link at any path the shim opens. Every case that could block runs in
a child process with a timeout of its own, so old or wrong code fails
instead of hanging the suite.
"""
import datetime
import importlib.util
import json
import os
import pathlib
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unicodedata

_HERE = pathlib.Path(__file__).resolve().parent
_MODULE = _HERE / "probity-kiro-decision-log.py"
_NODE_MODULE = _HERE.parent / "scripts" / "decision-log.mjs"
_KEYS = _HERE.parent / "scripts" / "decision-log-keys.json"

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("kiro_decision_log", _MODULE)
dl = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(dl)

failures = []


def check(name, condition, detail=""):
    print(f"  {'ok' if condition else 'FAIL'}: {name}")
    if not condition:
        failures.append(name)
        if detail:
            print(f"      {detail}")


NOW = datetime.datetime(2026, 12, 8, 10, 15, 2, 123000, tzinfo=datetime.timezone.utc)
CHILD_LIMIT_S = 5


def in_child(code, *args, env=None, limit=CHILD_LIMIT_S, cwd=None):
    """`code` run in a fresh Python with the module loaded as `dl`, its
    argv after the script being `args`; gives its stdout parsed as JSON, or
    a dict with `blocked` when it ran past `limit` seconds."""
    script = (
        "import importlib.util, json, sys, time\n"
        "sys.dont_write_bytecode = True\n"
        f"spec = importlib.util.spec_from_file_location('dl', {str(_MODULE)!r})\n"
        "dl = importlib.util.module_from_spec(spec); spec.loader.exec_module(dl)\n"
        + code
    )
    try:
        env = dict(os.environ if env is None else env, PYTHONDONTWRITEBYTECODE="1")
        res = subprocess.run([sys.executable, "-c", script, *map(str, args)], capture_output=True, text=True,
                             timeout=limit, env=env, cwd=cwd)
    except subprocess.TimeoutExpired:
        return {"blocked": True}
    if res.returncode != 0:
        return {"error": res.stderr[-2000:]}
    return json.loads(res.stdout)


def mode(path):
    return stat.S_IMODE(os.stat(path).st_mode)


GIT_ENV = None


def git(cwd, *args):
    subprocess.run(["git", *args], cwd=cwd, env=GIT_ENV, check=True, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL)


def repository(base, name="project"):
    project = base / name
    (project / "src").mkdir(parents=True)
    (project / "src" / "Main.kt").write_text("fun main() {}\n")
    git(project, "init", "-q", "-b", "main")
    git(project, "add", ".")
    git(project, "commit", "-q", "-m", "init")
    return project


def inside_git(path):
    for at in [path, *path.parents]:
        if (at / ".git").exists():
            return True
    return False


with tempfile.TemporaryDirectory() as tmp:
    base = pathlib.Path(tmp).resolve()
    home = base / "home"
    home.mkdir()
    GIT_ENV = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    GIT_ENV.update(HOME=str(home), GIT_CONFIG_NOSYSTEM="1", GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t",
                   GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t", GIT_ALLOW_PROTOCOL="file")
    counter = [0]

    def scratch():
        counter[0] += 1
        path = base / f"s{counter[0]}"
        path.mkdir()
        return path

    # --- Where the log goes -------------------------------------------------
    check("log_file_name is one file per UTC month",
          dl.log_file_name(NOW) == "2026-12.jsonl"
          and dl.log_file_name(datetime.datetime(2026, 12, 31, 23, 30, tzinfo=datetime.timezone(datetime.timedelta(hours=-5))))
          == "2027-01.jsonl")

    check("PROBITY_DECISION_LOG set to off, 0, false, no or none, in any case, turns the log off",
          all(dl.decision_log_target(env={"PROBITY_DECISION_LOG": value}, home="/h", project_dir="/p", now=NOW) is None
              for value in ("off", " OFF ", "0", "false", "False", "no", "NO", "none", "None")))

    check("a PROBITY_DECISION_LOG ending in .jsonl names the file",
          dl.decision_log_target(env={"PROBITY_DECISION_LOG": "/logs/all.jsonl"}, home="/h", project_dir="/p", now=NOW)
          == {"base": "/logs", "levels": [], "file": "/logs/all.jsonl"})
    check("any other PROBITY_DECISION_LOG path names a directory of monthly files",
          dl.decision_log_target(env={"PROBITY_DECISION_LOG": "/logs/probity/"}, home="/h", project_dir="/p", now=NOW)
          == {"base": "/logs/probity", "levels": [], "file": "/logs/probity/2026-12.jsonl"})
    check("a leading ~/ is the home directory, and with no home it is refused",
          dl.decision_log_target(env={"PROBITY_DECISION_LOG": "~/logs"}, home="/h", project_dir="/p", now=NOW)
          == {"base": "/h/logs", "levels": [], "file": "/h/logs/2026-12.jsonl"}
          and all(dl.decision_log_target(env={"PROBITY_DECISION_LOG": "~/logs"}, home=h, project_dir="/p", now=NOW)
                  == {"problem": "PROBITY_DECISION_LOG: no home directory for ~/"} for h in ("", "relhome")))

    project = scratch()
    refused = [dl.decision_log_target(env={"PROBITY_DECISION_LOG": value}, home="/h", project_dir=str(project), now=NOW)
               for value in ("logs", "logs/all.jsonl", "./logs", "..", "~", "~other/logs", "offline")]
    check("a PROBITY_DECISION_LOG that is not an absolute path is refused, and appending to it creates nothing",
          all(target == {"problem": "PROBITY_DECISION_LOG: not an absolute path"} for target in refused)
          and all(dl.append_line(target, "x\n") == "PROBITY_DECISION_LOG: not an absolute path" for target in refused)
          and list(project.iterdir()) == [], refused)

    reserved = [dl.decision_log_target(env={"PROBITY_DECISION_LOG": value}, home="/h", project_dir="/p", now=NOW)
                for value in ("/logs/errors.jsonl", "/logs/x.errors.jsonl")]
    check("an errors file's name is refused for the log, with another name to suggest",
          all(target.get("problem") == dl.RESERVED_NAME and target.get("instead") == "/logs/decisions.jsonl"
              for target in reserved), reserved)

    # The same settings through Node's decisionLogTarget: `~//` keeps the
    # home (Node's join), and JavaScript's trim, not Python's strip, decides
    # what is "off" (U+0085 and U+001C are not trimmed; NBSP and BOM are).
    forms = ["~//x.jsonl", "~//tmp/d.jsonl", "~/a//b/", "~/../x.jsonl", "\x85off", "\x1coff", "\u00a0off\ufeff",
             "\ufeffoff", " off\u2028", "/logs/./a/../b.jsonl"]
    node = subprocess.run(
        ["node", "--input-type=module", "-e",
         f"import {{ decisionLogTarget }} from {json.dumps(_NODE_MODULE.as_uri())}\n"
         "const now = new Date('2026-12-08T10:15:02.123Z')\n"
         "process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).map((value) =>"
         " decisionLogTarget({ env: { PROBITY_DECISION_LOG: value }, home: '/h', projectDir: '/p', now }) ?? 'off')))\n",
         json.dumps(forms)], capture_output=True, text=True, timeout=30)
    node_targets = json.loads(node.stdout) if node.returncode == 0 else node.stderr
    python_targets = [dl.decision_log_target(env={"PROBITY_DECISION_LOG": v}, home="/h", project_dir="/p", now=NOW) or "off"
                      for v in forms]
    check("PROBITY_DECISION_LOG forms give the target Node gives: ~// keeps the home, and only JavaScript's spaces are trimmed",
          python_targets == node_targets and python_targets[0]["file"] == "/h/x.jsonl"
          and python_targets[1]["file"] == "/h/tmp/d.jsonl" and python_targets[4] != "off" and python_targets[5] != "off"
          and python_targets[6] == "off" and python_targets[7] == "off",
          list(zip(map(repr, forms), python_targets, node_targets if isinstance(node_targets, list) else [])))

    # A target that is a problem gets no errors note anywhere.
    quiet = scratch()
    problem = in_child("import os\nos.chdir(sys.argv[1])\n"
                       "print(json.dumps(dl.append_decision_line({'v': 1}, env={'PROBITY_DECISION_LOG': 'rel/errors-test.jsonl'})))\n",
                       quiet, cwd=quiet)
    check("a target that is a problem writes no errors note, and nothing else",
          problem == "PROBITY_DECISION_LOG: not an absolute path" and list(quiet.iterdir()) == [], (problem, list(quiet.iterdir())))

    repo = repository(scratch())
    key = dl.repository_key(str(repo))
    default = dl.decision_log_target(env={}, home="/h", project_dir=str(repo), now=NOW)
    check("by default the log is in the per-user state directory, keyed by repository",
          default == {"base": "/h/.local/state", "levels": ["probity", "decisions", key],
                      "file": f"/h/.local/state/probity/decisions/{key}/2026-12.jsonl"}
          and dl.decision_log_target(env={"PROBITY_DECISION_LOG": "  "}, home="/h", project_dir=str(repo), now=NOW) == default,
          default)
    check("...an absolute XDG_STATE_HOME moves it, and a relative one is ignored",
          dl.decision_log_target(env={"XDG_STATE_HOME": "/state"}, home="/h", project_dir=str(repo), now=NOW)["file"]
          == f"/state/probity/decisions/{key}/2026-12.jsonl"
          and dl.decision_log_target(env={"XDG_STATE_HOME": "state"}, home="/h", project_dir=str(repo), now=NOW)["base"]
          == "/h/.local/state")
    check("with no usable home and no XDG_STATE_HOME there is nowhere to write, and the target says so",
          all(dl.decision_log_target(env={}, home=h, project_dir="/p", now=NOW) == {"problem": "no home directory"}
              for h in ("", "relhome", "./relhome"))
          and dl.decision_log_target(env={}, home="/h", project_dir="", now=NOW) == {"problem": "no working directory"})
    work = scratch()
    child_cwd = scratch()
    homes = [in_child("import os\nos.chdir(sys.argv[1])\n"
                      "print(json.dumps(dl.decision_log_target(env={}, project_dir='/p')))\n",
                      work, env=dict(os.environ, HOME=h, PYTHONDONTWRITEBYTECODE="1"), cwd=child_cwd)
             for h in ("relhome", "")]
    check("a HOME that is relative or empty gives no default log, and creates nothing",
          homes == [{"problem": "no home directory"}] * 2 and list(work.iterdir()) == [], homes)

    gone = scratch() / "gone"
    result = in_child("import os, shutil\nos.mkdir(sys.argv[1]); os.chdir(sys.argv[1]); shutil.rmtree(sys.argv[1])\n"
                      "print(json.dumps({'target': dl.decision_log_target(env={'XDG_STATE_HOME': '/nowhere-state'}, home='/h'),"
                      " 'key': dl.repository_key('.'), 'relative': dl.repository_key('a/b')}))\n", gone)
    check("with the working directory removed, the target and the key answer without raising",
          result.get("target") == {"problem": "no working directory"}
          and isinstance(result.get("key"), str) and result.get("relative", "").startswith("b-"), result)

    # --- The repository key ---------------------------------------------------
    vectors = json.loads(_KEYS.read_text())["vectors"]
    wrong = [(v["note"], dl.key_for_path(v["path"], v["git"]), v["key"]) for v in vectors
             if dl.key_for_path(v["path"], v["git"]) != v["key"]]
    check(f"the key of a canonical path matches every vector the ports share ({len(vectors)})",
          len(vectors) >= 10 and not wrong, wrong)

    # The same checkouts keyed by Node and by Python.
    shared = scratch()
    plain = repository(shared, "plain")
    (plain / ".gitignore").write_text("nested/\n")
    git(plain, "worktree", "add", "-q", str(plain / "nested"), "-b", "nested")
    git(plain, "worktree", "add", "-q", str(shared / "sibling"), "-b", "sibling")
    bare = shared / "shop.git"
    git(shared, "clone", "-q", "--bare", str(plain), str(bare))
    git(bare, "worktree", "add", "-q", str(shared / "bare-one"), "main")
    holder = shared / "holder"
    holder.mkdir()
    git(holder, "clone", "-q", "--bare", str(plain), ".bare")
    (holder / ".git").write_text("gitdir: ./.bare\n")
    unsafe = repository(shared, "a b:c\u00e9 \u65e5")
    nogit = shared / "no git here"
    nogit.mkdir()
    linked = shared / "linked"
    linked.mkdir()
    (linked / ".git").symlink_to(plain / ".git")
    orphan = shared / "orphan"
    orphan.mkdir()
    (orphan / ".git").write_text(f"gitdir: {shared / 'nowhere' / '.git' / 'worktrees' / 'orphan'}\n")
    # A .git that is a symlink to a regular `gitdir:` file: Node never
    # follows the link to read it, so the folder is keyed as it stands.
    via_file = shared / "via-file"
    via_file.mkdir()
    (shared / "gitfile").write_text(f"gitdir: {plain / '.git'}\n")
    (via_file / ".git").symlink_to(shared / "gitfile")
    case = shared / "plain" / "SRC"
    case_root = shared / "PLAIN"
    case_nogit = shared / "NO GIT HERE"
    nfd = shared / unicodedata.normalize("NFD", "a b:c\u00e9 \u65e5")
    paths = [plain, plain / "src", plain / "nested", plain / "nested" / "src", shared / "sibling", bare,
             shared / "bare-one", holder, unsafe, unsafe / "src", nogit, linked, orphan, shared / "does-not-exist"]
    via_file_at = len(paths)
    paths.append(via_file)
    case_at = len(paths)
    if case_root.exists():
        paths += [case_root, case_nogit]
    if case.exists():
        paths.append(case)
    if nfd.exists():
        paths.append(nfd)
    node = subprocess.run(
        ["node", "--input-type=module", "-e",
         f"import {{ repositoryKey }} from {json.dumps(_NODE_MODULE.as_uri())}\n"
         "process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).map((p) => repositoryKey(p))))\n",
         json.dumps([str(p) for p in paths])], capture_output=True, text=True, timeout=30)
    node_keys = json.loads(node.stdout) if node.returncode == 0 else node.stderr
    python_keys = [dl.repository_key(str(p)) for p in paths]
    check(f"Node's repositoryKey and the port give the same key for {len(paths)} checkouts and folders "
          "(plain, nested and sibling worktrees, bare, .bare, unsafe characters, no git, a .git symlink, an orphan)",
          node_keys == python_keys, list(zip(map(str, paths), python_keys, node_keys if isinstance(node_keys, list) else [])))
    check("...a worktree shares its repository's key, and a bare repository's worktree is named without .git",
          python_keys[0] == python_keys[2] == python_keys[4] and python_keys[6].startswith("shop-")
          and python_keys[7].startswith("holder-"), python_keys)
    if case_root.exists():
        check("...a repository or a plain folder spelled in another case gets the key of the folder on disk",
              python_keys[case_at] == python_keys[0] and python_keys[case_at + 1] == python_keys[10], python_keys)
    check("...and a .git symlink to a gitdir file keys the folder itself, as Node does",
          python_keys[via_file_at].startswith("via-file-") and python_keys[via_file_at] != python_keys[0], python_keys)
    if case.exists():
        check("...a path spelled in another case gets the key of the folder on disk", python_keys[-1 - nfd.exists()] == python_keys[0])
    else:
        print("  skip: this file system is case-sensitive, so the case of a path cannot differ for one folder")
    if nfd.exists():
        check("...and a name spelled in NFD gets the key of the NFC folder", python_keys[-1] == python_keys[8])
    else:
        print("  skip: this file system tells NFC and NFD names apart")

    # Nothing at .git or commondir that could block is read.
    no_git_base = scratch()
    if inside_git(no_git_base):
        print("  skip: the temp directory is inside a git repository")
    else:
        for where, kind in ((".git", "fifo"), (".git", "zero"), ("commondir", "fifo"), ("commondir", "zero")):
            case_dir = scratch()
            tree = case_dir / "tree"
            gitdir = case_dir / "gitdir"
            tree.mkdir()
            gitdir.mkdir()
            swapped = (tree if where == ".git" else gitdir) / where
            decoy = case_dir / "decoy"
            decoy.write_text(f"gitdir: {gitdir}\n")
            if where == "commondir":
                (tree / ".git").write_text(f"gitdir: {gitdir}\n")
            if kind == "fifo":
                os.mkfifo(swapped)
            else:
                swapped.symlink_to("/dev/zero")
            # os.stat and os.lstat report the swapped path as a small regular
            # file, as a look by name does when a swapper puts the real file
            # back for an instant, so a read that trusted a look would meet
            # the FIFO or the device every time.
            result = in_child("import os\nswapped, decoy = sys.argv[2], sys.argv[3]\n"
                              "def lie(real):\n"
                              "    return lambda path, *a, **k: real(decoy if str(path) == swapped else path, *a, **k)\n"
                              "os.stat, os.lstat = lie(os.stat), lie(os.lstat)\n"
                              "started = time.time()\nk = dl.repository_key(sys.argv[1])\n"
                              "print(json.dumps({'key': k, 'ms': (time.time() - started) * 1000}))\n",
                              tree, swapped, decoy, limit=3)
            expected = "tree-" if where == ".git" else "gitdir-"
            check(f"a {'FIFO' if kind == 'fifo' else 'symlink to /dev/zero'} at {where} is never read, and the key "
                  "comes at once", result.get("key", "").startswith(expected) and result.get("ms", 9999) < 1000, result)

    # --- The appender ---------------------------------------------------------
    def state_target():
        state = scratch() / "state"
        state.mkdir(mode=0o700)
        levels = ["probity", "decisions", "project-0123abcd"]
        return state, {"base": str(state), "levels": levels, "file": str(state.joinpath(*levels, "2026-12.jsonl"))}

    def make_levels(target, count=None):
        directory = pathlib.Path(target["base"])
        for level in target["levels"][:count]:
            directory = directory / level
            directory.mkdir(mode=0o700)
        return directory

    def append_in_child(target, text='{"v":1}\n'):
        return in_child("started = time.time()\nproblem = dl.append_line(json.loads(sys.argv[1]), sys.argv[2])\n"
                        "print(json.dumps({'problem': problem, 'ms': (time.time() - started) * 1000}))\n",
                        json.dumps(target), text)

    state, target = state_target()
    first, second = dl.append_line(target, '{"n":1}\n'), dl.append_line(target, '{"n":2}\n')
    check("append_line creates the levels 0700 and the file 0600, and appends",
          first is None and second is None and pathlib.Path(target["file"]).read_text() == '{"n":1}\n{"n":2}\n'
          and mode(state / "probity") == mode(state / "probity" / "decisions") == 0o700
          and mode(pathlib.Path(target["file"]).parent) == 0o700 and mode(target["file"]) == 0o600, (first, second))

    made = scratch()
    flat = {"base": str(made / "a" / "b"), "levels": [], "file": str(made / "a" / "b" / "all.jsonl")}
    first = dl.append_line(flat, "x\n")
    (made / "link").symlink_to(made / "a" / "b")
    second = dl.append_line({"base": str(made / "link"), "levels": [], "file": str(made / "link" / "all.jsonl")}, "y\n")
    check("a missing base is created 0700, and the base may be a link the user made",
          first is None and second is None and mode(made / "a" / "b") == 0o700
          and (made / "a" / "b" / "all.jsonl").read_text() == "x\ny\n", (first, second))

    _, target = state_target()
    make_levels(target)
    os.mkfifo(target["file"])
    result = append_in_child(target)
    check("a FIFO with no reader at the log path is refused at once instead of blocking",
          result.get("problem") == "open failed: ENXIO" and result.get("ms", 9999) < 1000, result)

    reader = os.open(target["file"], os.O_RDONLY | os.O_NONBLOCK)
    try:
        result = append_in_child(target)
        try:
            read = os.read(reader, 65536)
        except BlockingIOError:
            read = b""
    finally:
        os.close(reader)
    check("a FIFO with a reader at the log path gets nothing",
          result.get("problem") == "log file: not a regular file" and result.get("ms", 9999) < 1000 and read == b"",
          (result, read))

    state, target = state_target()
    make_levels(target)
    elsewhere = state / "elsewhere.jsonl"
    os.symlink(elsewhere, target["file"])
    first = dl.append_line(target, "x\n")
    created = elsewhere.exists()
    elsewhere.write_text("mine\n")
    second = dl.append_line(target, "x\n")
    check("a symlink at the log path is refused and its target neither created nor written",
          first == second == "open failed: ELOOP" and not created and elsewhere.read_text() == "mine\n", (first, second))

    state, target = state_target()
    make_levels(target)
    other = state / "other.txt"
    other.write_text("mine\n")
    os.chmod(other, 0o600)
    os.link(other, target["file"])
    result = dl.append_line(target, "x\n")
    check("a hard link at the log path is refused and the other file left alone",
          result == "log file: links" and other.read_text() == "mine\n", result)

    results = []
    for bits in (0o666, 0o644, 0o640, 0o604, 0o610):
        _, target = state_target()
        make_levels(target)
        pathlib.Path(target["file"]).write_text("mine\n")
        os.chmod(target["file"], bits)
        results.append((oct(bits), dl.append_line(target, "x\n"), pathlib.Path(target["file"]).read_text(), mode(target["file"])))
    check("a log file with any group or other permission bit is refused and left as it is",
          all(problem == "log file: open to others" and text == "mine\n" and kept == int(bits, 8)
              for bits, problem, text, kept in results), results)

    _, target = state_target()
    make_levels(target)
    os.mkdir(target["file"])
    result = dl.append_line(target, "x\n")
    check("a directory at the log path is refused", result == "open failed: EISDIR", result)

    results = []
    for index in range(3):
        state, target = state_target()
        parent = make_levels(target, index)
        away = state / "elsewhere"
        away.joinpath(*target["levels"][index + 1:]).mkdir(parents=True, mode=0o700)
        (parent / target["levels"][index]).symlink_to(away)
        results.append((dl.append_line(target, "x\n"), away.joinpath(*target["levels"][index + 1:], "2026-12.jsonl").exists()))
    check("a symlink at any level the appender creates is refused, and nothing is written through it",
          results == [("log directory: not a directory", False)] * 3, results)

    results = []
    for index, bits in ((2, 0o720), (2, 0o702), (0, 0o777)):
        _, target = state_target()
        make_levels(target)
        os.chmod(os.path.join(target["base"], *target["levels"][:index + 1]), bits)
        results.append((dl.append_line(target, "x\n"), os.path.exists(target["file"])))
    _, target = state_target()
    os.chmod(target["base"], 0o770)
    results.append((dl.append_line(target, "x\n"), os.path.exists(target["file"])))
    check("a log directory, a level above it or the base that another user can write to is refused",
          results == [("log directory: writable by others", False)] * 3 + [("base directory: writable by others", False)],
          results)

    unusable = scratch()
    levels = ["probity", "decisions", "k"]

    def under(state_home):
        return {"base": str(state_home), "levels": levels, "file": str(pathlib.Path(state_home).joinpath(*levels, "2026-12.jsonl"))}

    sticky = unusable / "shared"
    sticky.mkdir()
    os.chmod(sticky, 0o1777)
    (unusable / "file").write_text("")
    os.mkfifo(unusable / "fifo")
    results = {
        "sticky": dl.append_line(under(sticky), "x\n"),
        "file": dl.append_line(under(unusable / "file"), "x\n"),
        "below a file": dl.append_line(under(unusable / "file" / "below"), "x\n"),
        "fifo": append_in_child(under(unusable / "fifo")).get("problem"),
    }
    check("an XDG_STATE_HOME that is unusable drops the line: shared, a file, below a file, a FIFO",
          results["sticky"] == "base directory: writable by others" and list(sticky.iterdir()) == []
          and all(str(results[k]).startswith("mkdir failed: E") for k in ("file", "below a file", "fifo")), results)

    _, target = state_target()
    results = [dl.append_line(target, text) for text in ("a\nb\n", "\n\n", "no newline", "", "a\n\n", "\nx")]
    nothing = not os.path.exists(os.path.join(target["base"], target["levels"][0]))
    check("append_line takes exactly one line: one newline, at the end",
          results == ["text is not one line"] * 6 and nothing and dl.append_line(target, '{"n":1}\r\n') is None
          and dl.append_line(target, "\n") is None and pathlib.Path(target["file"]).read_bytes() == b'{"n":1}\r\n\n', results)

    tmpdir = tempfile.gettempdir()
    results = [dl.append_line(t, "x\n") for t in (None, {}, {"base": 1}, {"base": "/", "levels": [], "file": ""}, "x", 3)]
    results += [dl.append_line({"base": "/", "levels": "x", "file": "/x"}, "x\n"),
                dl.append_line({"base": tmpdir, "levels": [".."], "file": os.path.join(tmpdir, "never.jsonl")}, "x\n"),
                dl.append_line({"base": tmpdir, "levels": [], "file": os.path.join(tmpdir, "never.jsonl")}, 42)]
    check("append_line never raises on a bad target or text, and says what was wrong",
          results == ["no target"] * 6 + ["bad levels", "bad levels", "text is not a string"], results)

    state, target = state_target()
    make_levels(target)
    os.mkdir(target["file"])
    problem = dl.append_line(target, '{"secret":"do-not-echo"}\n')
    import re
    check("a reason never holds the text or the path",
          isinstance(problem, str) and "do-not-echo" not in problem and str(state) not in problem
          and re.fullmatch(r"[a-z][a-z .:-]*(: E[A-Z0-9]+)?", problem) is not None, problem)

    probe = scratch()
    (probe / "f").write_text("")
    os.chmod(probe / "f", 0o600)
    uid = os.getuid()

    def changed(info, **fields):
        values = list(info)
        names = {"st_mode": 0, "st_ino": 1, "st_nlink": 3, "st_uid": 4}
        for name, value in fields.items():
            values[names[name]] = value
        return os.stat_result(values)

    directory_info, file_info = os.lstat(probe), os.stat(probe / "f")
    check("directory_problem and file_problem name what is wrong, owner included",
          dl.directory_problem(directory_info, uid) is None
          and dl.directory_problem(changed(directory_info, st_uid=uid + 1), uid) == "owner"
          and dl.directory_problem(changed(directory_info, st_mode=directory_info.st_mode | 0o020), uid) == "writable by others"
          and dl.directory_problem(file_info, uid) == "not a directory"
          and dl.file_problem(file_info, uid) is None
          and dl.file_problem(changed(file_info, st_uid=uid + 1), uid) == "owner"
          and dl.file_problem(changed(file_info, st_nlink=2), uid) == "links"
          and dl.file_problem(changed(file_info, st_mode=file_info.st_mode | 0o004), uid) == "open to others"
          and dl.file_problem(directory_info, uid) == "not a regular file")

    def patched(name, wrap, run):
        real = getattr(os, name)
        setattr(os, name, wrap(real))
        try:
            return run()
        finally:
            setattr(os, name, real)

    _, target = state_target()
    problem = patched("fstat", lambda real: lambda fd: (lambda info: changed(info, st_uid=uid + 1) if stat.S_ISREG(info.st_mode) else info)(real(fd)),
                      lambda: dl.append_line(target, "x\n"))
    check("a log file another user owns is refused end to end, and gets nothing",
          problem == "log file: owner" and pathlib.Path(target["file"]).read_text() == "", problem)

    def owner_of(name_or_fd, at_level):
        def wrap(real):
            def look(path, *args, **kwargs):
                info = real(path, *args, **kwargs)
                return changed(info, st_uid=uid + 1) if str(path) == at_level else info
            return look
        return wrap

    _, target = state_target()
    level_problem = patched("stat", owner_of("stat", target["levels"][-1]), lambda: dl.append_line(target, "x\n"))
    level_clean = not os.path.exists(target["file"])
    _, target = state_target()
    base_problem = patched("stat", owner_of("stat", target["base"]), lambda: dl.append_line(target, "x\n"))
    check("a level or a base another user owns is refused end to end, and nothing is opened below it",
          level_problem == "log directory: owner" and level_clean and base_problem == "base directory: owner"
          and not os.path.exists(os.path.join(target["base"], target["levels"][0])), (level_problem, base_problem))

    _, target = state_target()
    name = os.path.basename(target["file"])

    def other_inode(real):
        def look(path, *args, **kwargs):
            info = real(path, *args, **kwargs)
            return changed(info, st_ino=1) if str(path) == name and kwargs.get("follow_symlinks") is False else info
        return look
    problem = patched("stat", other_inode, lambda: dl.append_line(target, "x\n"))
    check("a log file swapped after the open is refused, and nothing is written to it",
          problem == "log file moved" and pathlib.Path(target["file"]).read_text() == "", problem)

    # A level swapped for a symlink after it is opened: the file is reached
    # through the descriptor of the level that was checked, never by name.
    state, target = state_target()
    last = make_levels(target)
    away = state / "away"
    away.mkdir(mode=0o700)
    moved = state / "moved"
    real_open = os.open
    swaps = []

    def swapping(path, flags, *args, **kwargs):
        fd = real_open(path, flags, *args, **kwargs)
        if str(path) == target["levels"][-1] and flags & os.O_DIRECTORY and not swaps:
            swaps.append(True)
            os.rename(last, moved)
            os.symlink(away, last)
        return fd
    os.open = swapping
    try:
        problem = dl.append_line(target, "x\n")
    finally:
        os.open = real_open
    check("a level swapped for a symlink after its open: the line lands in the level that was checked, "
          "not through the symlink", swaps and problem is None and list(away.iterdir()) == []
          and (moved / "2026-12.jsonl").read_text() == "x\n", (problem, list(away.iterdir())))

    # A level swapped between its look and its open: a symlink is not
    # followed, and another real directory is caught by the check on what
    # was opened.
    def swap_before_open(make):
        state, target = state_target()
        last = make_levels(target)
        moved = state / "moved"
        swaps = []

        def swapping(path, flags, *args, **kwargs):
            if str(path) == target["levels"][-1] and flags & os.O_DIRECTORY and not swaps:
                swaps.append(True)
                os.rename(last, moved)
                make(last, state)
            return real_open(path, flags, *args, **kwargs)
        os.open = swapping
        try:
            return swaps, dl.append_line(target, "x\n"), state
        finally:
            os.open = real_open

    def to_symlink(last, state):
        (state / "away").mkdir(mode=0o700)
        os.symlink(state / "away", last)

    swaps, problem, state = swap_before_open(to_symlink)
    check("a level swapped for a symlink between its look and its open is not followed",
          swaps and problem in ("open failed: ELOOP", "open failed: ENOTDIR") and list((state / "away").iterdir()) == [], problem)
    swaps, problem, state = swap_before_open(lambda last, state: os.mkdir(last, 0o700))
    check("...and one swapped for another real directory is refused as moved, and nothing is written in it",
          swaps and problem == "log directory moved"
          and list(pathlib.Path(state, "probity", "decisions", "project-0123abcd").iterdir()) == [], problem)

    elsewhere_base = scratch()
    checked, other_dir = elsewhere_base / "checked", elsewhere_base / "elsewhere"
    other_dir.mkdir(mode=0o700)
    results = [dl.append_line({"base": str(checked), "levels": [], "file": str(other_dir / "x.jsonl")}, "x\n"),
               dl.append_line({"base": str(checked), "levels": [], "file": str(checked / "sub" / "x.jsonl")}, "x\n")]
    check("a file that is not directly in the last checked directory is refused and not created",
          results == ["file not in the log directory"] * 2 and list(other_dir.iterdir()) == []
          and (not checked.exists() or list(checked.iterdir()) == []), results)

    _, target = state_target()
    problem = patched("write", lambda real: lambda fd, data: real(fd, data[:len(data) // 2]),
                      lambda: dl.append_line(target, '{"n":1}\n'))
    check("a write that stops short is reported", problem == "short write"
          and pathlib.Path(target["file"]).read_text() == '{"n"', problem)

    # The whole call is bounded: a stalled file system costs at most 0.5 s.
    _, target = state_target()
    started = time.time()
    problem = patched("mkdir", lambda real: lambda *a, **k: (time.sleep(5), real(*a, **k))[1],
                      lambda: dl.append_line(target, "x\n"))
    took = time.time() - started
    check("a call that stalls is cut off by its 0.5 s timer, and says so",
          problem == "timed out" and took < 1.5, (problem, took))
    repo_target_env = {"XDG_STATE_HOME": str(scratch())}
    started = time.time()
    problem = patched("open", lambda real: lambda *a, **k: (time.sleep(5), real(*a, **k))[1],
                      lambda: dl.append_decision_line({"v": 1, "id": "0" * 16}, env=repo_target_env,
                                                      project_dir=str(repo), now=NOW))
    took = time.time() - started
    check("...and so is append_decision_line, the repository key lookup included",
          problem == "timed out" and took < 1.5, (problem, took))

    # The caller's SIGALRM handler is back after a bounded call, whether
    # the call finished or ran out of time.
    import signal
    mine = lambda signum, frame: None
    previous = signal.signal(signal.SIGALRM, mine)
    try:
        _, quick = state_target()
        dl.append_line(quick, "x\n")
        after_success = signal.getsignal(signal.SIGALRM)
        _, slow = state_target()
        overrun = patched("mkdir", lambda real: lambda *a, **k: (time.sleep(5), real(*a, **k))[1],
                          lambda: dl.append_line(slow, "x\n"))
        after_overrun = signal.getsignal(signal.SIGALRM)
    finally:
        signal.signal(signal.SIGALRM, previous)
    check("the caller's SIGALRM handler is back after a bounded call, on success and on overrun",
          after_success is mine and overrun == "timed out" and after_overrun is mine, (after_success, overrun, after_overrun))

    # 8 processes at once leave only whole lines. The 0.5 s bound is raised
    # to 30 s in the children: under load a process can wait longer than
    # 0.5 s for the CPU or the file system, and this test is about whole
    # lines, not the bound, which the stall tests above pin.
    _, target = state_target()
    start_at = time.time() + 1.0
    writer = (
        "dl.APPEND_LIMIT_S = 30\n"
        "target, writer, start = json.loads(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3])\n"
        "while time.time() < start: pass\n"
        "failed = []\n"
        "for n in range(40):\n"
        "    size = 1024 + (n * 7919 + writer * 104729) % 3000\n"
        "    head = json.dumps({'writer': writer, 'n': n, 'pad': ''}, separators=(',', ':'))\n"
        "    line = head[:-2] + 'x' * (size - len(head)) + '\"}\\n'\n"
        "    problem = dl.append_line(target, line)\n"
        "    if problem is not None: failed.append(problem)\n"
        "print(json.dumps(failed))\n"
    )
    script = ("import importlib.util, json, sys, time\nsys.dont_write_bytecode = True\n"
              f"spec = importlib.util.spec_from_file_location('dl', {str(_MODULE)!r})\n"
              "dl = importlib.util.module_from_spec(spec); spec.loader.exec_module(dl)\n" + writer)
    children = [subprocess.Popen([sys.executable, "-c", script, json.dumps(target), str(i), str(start_at)],
                                 stdout=subprocess.PIPE, text=True) for i in range(8)]
    outputs = []
    for child in children:
        try:
            outputs.append(child.communicate(timeout=60)[0].strip())
        except subprocess.TimeoutExpired:
            child.kill()
            outputs.append("blocked")
    lines = pathlib.Path(target["file"]).read_text().split("\n") if os.path.exists(target["file"]) else []
    whole = lines[-1:] == [""] and len(lines) == 8 * 40 + 1
    seen = set()
    for line in lines[:-1]:
        try:
            parsed = json.loads(line)
            seen.add((parsed["writer"], parsed["n"]))
        except (ValueError, KeyError):
            whole = False
    check("8 processes appending 40 lines of 1 to 4 KB each at once, with no levels in place, leave every line whole",
          outputs == ["[]"] * 8 and whole and len(seen) == 320, (outputs, len(lines)))

    # The same open, retried only for ENOENT: any other error fails at once.
    _, target = state_target()
    make_levels(target)
    os.symlink(scratch() / "elsewhere.jsonl", target["file"])
    opens = []

    def counting(real):
        def opening(path, flags, *args, **kwargs):
            if str(path) == os.path.basename(target["file"]):
                opens.append(path)
            return real(path, flags, *args, **kwargs)
        return opening
    problem = patched("open", counting, lambda: dl.append_line(target, "x\n"))
    check("only ENOENT is retried on the file's open: a symlink there fails at the first open",
          problem == "open failed: ELOOP" and len(opens) == 1, (problem, len(opens)))

    # --- The line, and a dropped line's note ----------------------------------
    entry = {"v": 1, "id": "5f0c2a9e1b7d4c36", "at": "2026-12-08T10:15:02.123Z", "harness": "kiro", "tool": "Edit",
             "decision": "deny"}
    check("a line under the cap is the entry as compact JSON plus a newline",
          dl.format_decision_line(entry) == json.dumps(entry, separators=(",", ":")) + "\n")
    big = dict(entry, by="probity-kiro:timeout", ms=55012, pad="x" * 5000, more="y" * 100)
    line = dl.format_decision_line(big)
    parsed = json.loads(line)
    check("an over-long line is cut to the cap from the end, keeping the identity and marked",
          len(line.encode()) <= 4096 and line.endswith("}\n") and line.count("\n") == 1 and parsed.get("truncated") is True
          and all(parsed.get(k) == big[k] for k in ("v", "id", "at", "decision", "by", "ms")) and "pad" not in parsed, parsed)
    check("an entry that is not a JSON object gives no line",
          dl.format_decision_line([1]) is None and dl.format_decision_line({"x": float("nan")}) is None
          and dl.format_decision_line({"x": object()}) is None)

    # A line of exactly the cap is kept, and one byte more is cut, as the
    # Node port does.
    def at_size(size):
        head = {"v": 1, "id": "5f0c2a9e1b7d4c36", "decision": "deny", "pad": ""}
        return dict(head, pad="p" * (size - len(json.dumps(head, separators=(",", ":"))) - 1))
    sized = [at_size(4096), at_size(4097)]
    node = subprocess.run(
        ["node", "--input-type=module", "-e",
         f"import {{ formatDecisionLine }} from {json.dumps(_NODE_MODULE.as_uri())}\n"
         "process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).map((e) => formatDecisionLine(e))))\n",
         json.dumps(sized)], capture_output=True, text=True, timeout=30)
    node_lines = json.loads(node.stdout) if node.returncode == 0 else node.stderr
    python_lines = [dl.format_decision_line(e) for e in sized]
    check("a line of exactly 4,096 bytes is kept and one of 4,097 is cut, each as formatDecisionLine gives it",
          len(python_lines[0].encode()) == 4096 and "truncated" not in python_lines[0] and '"truncated":true' in python_lines[1]
          and node_lines == python_lines, (node_lines, [len(x.encode()) for x in python_lines]))

    log = scratch() / "mine.jsonl"
    env = {"PROBITY_DECISION_LOG": str(log)}
    first = dl.append_decision_line(entry, env=env, project_dir="/p", now=NOW)
    check("append_decision_line writes one line to the named log", first is None
          and [json.loads(x) for x in log.read_text().splitlines()] == [entry], first)
    os.chmod(log, 0o644)
    problem = dl.append_decision_line(entry, env=env, project_dir="/p", now=NOW)
    note = log.parent / "mine.errors.jsonl"
    notes = [json.loads(x) for x in note.read_text().splitlines()] if note.exists() else []
    check("a dropped line is noted beside the named log, with the reason and never the line or a path",
          problem == "log file: open to others" and len(notes) == 1 and notes[0]["problem"] == problem
          and set(notes[0]) == {"at", "problem"} and notes[0]["at"] == "2026-12-08T10:15:02.123Z", (problem, notes))
    check("the errors file is named as errorsFileFor names it",
          dl.errors_file_for({"file": "/s/probity/decisions/k/2026-12.jsonl", "levels": ["probity", "decisions", "k"]})
          == "/s/probity/decisions/k/errors.jsonl"
          and dl.errors_file_for({"file": "/l/2026-12.jsonl", "levels": []}) == "/l/2026-12.errors.jsonl"
          and dl.errors_file_for({"file": "/l/errors.jsonl", "levels": []}) is None
          and dl.errors_file_for({"file": "/l/x.errors.jsonl", "levels": []}) is None)
    state_home = scratch()
    off = dl.append_decision_line(entry, env={"PROBITY_DECISION_LOG": "off", "XDG_STATE_HOME": str(state_home)},
                                  project_dir=str(repo), now=NOW)
    check("with the log off, append_decision_line writes nothing", off is None and list(state_home.iterdir()) == [], off)
    defaulted = dl.append_decision_line(entry, env={"XDG_STATE_HOME": str(state_home)}, project_dir=str(repo), now=NOW)
    written = state_home / "probity" / "decisions" / key / "2026-12.jsonl"
    check("...and by default it writes under the repository's key in the state directory",
          defaulted is None and written.exists() and json.loads(written.read_text()) == entry, defaulted)

if failures:
    raise SystemExit(f"{len(failures)} check(s) failed")
print("all checks passed")
