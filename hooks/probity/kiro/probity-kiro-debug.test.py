#!/usr/bin/env python3
"""End-to-end test: PROBITY_DEBUG turns on Probity's debug log under Kiro (issue #300).

Run: python3 hooks/probity/kiro/probity-kiro-debug.test.py

The shim's run line is fixed, so the only way to pass `--debug <path>`
used to be an edit to the copied shim, which `/probity-update` then had to
put back. probity-claude reads PROBITY_DEBUG, and the shim passes its
environment on, so a prefix on the hook command in the project's own agent
file is enough. A relative path lands under the project root, where the
shim runs. With nothing set, no debug log is written.

Lines in the decision log from a Kiro session are labelled `kiro`: the
translated payload has no `hook_event_name`, but the shim exports
PROBITY_KIRO_HOOK_STARTED, and probity-claude takes a well-formed value of
it as the sign of a call from the shim. PROBITY_HARNESS, when set, still
wins.
"""
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import time

_HERE = pathlib.Path(__file__).parent
_PACKAGE = _HERE.parent.resolve()
_PACKAGE_MODULES = _PACKAGE / "node_modules"

# The rule says whether Probity was given --debug, so a default run can show it was not.
CONFIG = """export default { rules: [function probe() {
  return { kind: 'violation', reason: 'debug=' + process.argv.includes('--debug') }
}] }
"""

# The hook command from kiro/kiro-agent.template.json, with the setting as a prefix.
TEMPLATE = json.loads((_HERE / "kiro-agent.template.json").read_text())
HOOK_COMMAND = TEMPLATE["hooks"]["preToolUse"][0]["command"]

failures = []


def check(name, condition, detail=""):
    print(f"  {'ok' if condition else 'FAIL'}: {name}")
    if not condition:
        failures.append(name)
        if detail:
            print(f"    {detail}")


def install(tree):
    """A node_modules holding Probity and this package's probity-claude bin."""
    modules = tree / "node_modules"
    (modules / ".bin").mkdir(parents=True)
    (modules / "@nizos").symlink_to(_PACKAGE_MODULES / "@nizos", target_is_directory=True)
    (modules / "jiti").symlink_to(_PACKAGE_MODULES / "jiti", target_is_directory=True)
    (modules / ".bin" / "probity").symlink_to(_PACKAGE_MODULES / "@nizos" / "probity" / "dist" / "bin.js")
    (modules / ".bin" / "probity-claude").symlink_to(_PACKAGE / "scripts" / "probity-claude.mjs")


def lines(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def wait_for_line(path, deadline_s=15):
    """The decision log's lines once there is one; the writer is a child the hook does not wait for."""
    end = time.time() + deadline_s
    while time.time() < end:
        found = lines(path)
        if found:
            return found
        time.sleep(0.05)
    return lines(path)


with tempfile.TemporaryDirectory() as tmp:
    base = pathlib.Path(tmp).resolve()
    project = base / "project"
    hooks = project / ".kiro" / "hooks"
    hooks.mkdir(parents=True)
    for name in ("probity-kiro.sh", "probity-kiro-translate.py", "kiro-transcript-to-claude.py"):
        shutil.copy(_HERE / name, hooks / name)
    (project / "probity.config.mjs").write_text(CONFIG)
    (project / "src").mkdir()
    (project / ".probity").mkdir()
    install(project)
    debug = project / ".probity" / "debug.jsonl"

    def shim(prefix="", **env_extra):
        event = {"hook_event_name": "PreToolUse", "session_id": "sess_debug", "cwd": str(project),
                 "tool_name": "fs_write", "tool_input": {"path": str(project / "src" / "A.kt"), "text": "class A\n"}}
        env = {k: v for k, v in os.environ.items()
               if k not in ("KIRO_SESSION_ID", "NODE_PATH", "PROBITY_DEBUG", "PROBITY_HARNESS", "PROBITY_KIRO_TIMEOUT_S")}
        env.update({"HOME": str(base / "home"), "PROBITY_KIRO_LOG": "off", "PROBITY_DECISION_LOG": "off", **env_extra})
        return subprocess.run(["sh", "-c", f"{prefix}{HOOK_COMMAND}"], input=json.dumps(event),
                              capture_output=True, text=True, cwd=str(project), env=env)

    res = shim()
    check("by default the call is judged with no --debug", res.returncode == 2 and "debug=false" in res.stderr, res.stderr)
    check("...and no debug log is written", not debug.exists() and list((project / ".probity").iterdir()) == [])

    res = shim("PROBITY_DEBUG=.probity/debug.jsonl ")
    check("PROBITY_DEBUG on the hook command: the call is judged as before", res.returncode == 2 and "debug=true" in res.stderr, res.stderr)
    entries = lines(debug)
    check("...and one entry lands in the named file, relative to the project root", len(entries) == 1, entries)
    check("...holding the translated request and the trace",
          bool(entries) and entries[0]["request"]["tool_name"] == "Write" and entries[0]["trace"][0]["rule"] == "probe", entries)

    # The decision log's harness label for a Kiro session.
    log = base / "decisions.jsonl"
    shim(PROBITY_DECISION_LOG=str(log))
    found = wait_for_line(log)
    check("a Kiro call's decision line says harness kiro with nothing set, from the shim's own marker",
          len(found) == 1 and found[0]["harness"] == "kiro", found)
    log.unlink(missing_ok=True)
    shim("PROBITY_HARNESS=other ", PROBITY_DECISION_LOG=str(log))
    found = wait_for_line(log)
    check("...and PROBITY_HARNESS on the hook command still wins", len(found) == 1 and found[0]["harness"] == "other", found)

if failures:
    raise SystemExit(f"{len(failures)} check(s) failed")
print("all checks passed")
