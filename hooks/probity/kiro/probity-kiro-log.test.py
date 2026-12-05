#!/usr/bin/env python3
"""The Kiro shim's log can't be redirected through another user's files (#216).

Run: python3 hooks/probity/kiro/probity-kiro-log.test.py

The log lives in <tmpdir>/probity-kiro-judge, a shared directory on most
systems. Another local user could create that directory first, or plant a
symlink at it or at the log file, and have the shim append to a file of
their choosing.
"""
import importlib.util
import pathlib
import stat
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


with tempfile.TemporaryDirectory() as tmp:
    base = pathlib.Path(tmp).resolve()
    log_dir = base / "probity-kiro-judge"
    translate.write_log(str(log_dir / "shim-log.jsonl"), {"outcome": "allow"})
    check("write_log creates the log directory with mode 0700",
          log_dir.is_dir() and stat.S_IMODE(log_dir.stat().st_mode) == 0o700, oct(log_dir.stat().st_mode))
    check("...and writes the record", (log_dir / "shim-log.jsonl").read_text().strip() == '{"outcome": "allow"}')

    elsewhere = base / "elsewhere"
    elsewhere.mkdir()
    (base / "linked-dir").symlink_to(elsewhere)
    translate.write_log(str(base / "linked-dir" / "shim-log.jsonl"), {"outcome": "allow"})
    check("write_log doesn't write through a symlinked log directory", not any(elsewhere.iterdir()))

    target = base / "target.txt"
    target.write_text("keep\n")
    (log_dir / "linked.jsonl").symlink_to(target)
    translate.write_log(str(log_dir / "linked.jsonl"), {"outcome": "allow"})
    check("write_log doesn't follow a symlinked log file", target.read_text() == "keep\n", target.read_text())

    real_getuid = translate.os.getuid
    translate.os.getuid = lambda: real_getuid() + 1
    try:
        translate.write_log(str(log_dir / "other.jsonl"), {"outcome": "allow"})
    finally:
        translate.os.getuid = real_getuid
    check("write_log doesn't write into a log directory another user owns", not (log_dir / "other.jsonl").exists())

if failures:
    raise SystemExit(f"{len(failures)} check(s) failed")
print("all checks passed")
