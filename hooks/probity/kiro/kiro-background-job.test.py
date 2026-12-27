#!/usr/bin/env python3
"""A Kiro background job, through Probity's own transcript reader, at the
commit gate and the characterization marker (#344, #371, #375).

Run: python3 hooks/probity/kiro/kiro-background-job.test.py
Needs the package's `npm ci`. The other converter test checks the events
the converter emits; this one checks what the rules make of them.
"""
import json
import pathlib
import subprocess
import sys
import tempfile

_HERE = pathlib.Path(__file__).resolve().parent
_PACKAGE = _HERE.parent

GATES = """
const { readTranscript } = await import(process.argv[2])
const { GRADLE_TEST_COMMAND, requireGreenTestRun, withCharacterizationTest } = await import(process.argv[3])
const { readFileSync } = await import('node:fs')
const marked = 'class ATest {\\n  // probity: characterization\\n  @Test\\n  fun `rejects ids`() {}\\n}\\n'
const commit = requireGreenTestRun({ command: GRADLE_TEST_COMMAND })
const release = withCharacterizationTest(async () => ({ kind: 'pass' }), { filePattern: /Test\\.kt$/ })
const verdicts = {}
for (const [name, file] of Object.entries(JSON.parse(readFileSync(process.argv[4], 'utf8')))) {
  const history = (await readTranscript(file)).map((event) =>
    event.tool === 'Bash' ? { kind: 'command', command: event.input.command, output: event.output }
      : event.tool === 'Write' ? { kind: 'write', path: event.input.file_path, content: event.input.content }
        : event)
  const ctx = { history: async () => history, rawHistory: async () => [], readFile: async () => ({ kind: 'present', content: marked }) }
  verdicts[name] = {
    commit: (await commit({ kind: 'command', command: 'git commit -m x' }, ctx)).kind,
    release: (await release({ kind: 'write', path: 'src/test/ATest.kt', content: marked.replace(/ *\\/\\/.*\\n/, '') }, ctx)).kind,
  }
}
console.log(JSON.stringify(verdicts))
"""


def session(command, result=None, code=0, during=()):
    """A command Kiro moved to the background, and how it ended (`result`), if it did."""
    payloads = [
        {"type": "tool_call", "toolCallId": "c", "toolName": "execute_bash", "args": {"command": command}},
        {"type": "tool_result", "toolCallId": "c", "success": True,
         "content": "Still running after 60s, so it moved to the background as job c."},
        *during,
    ]
    if result is not None:
        payloads.append({"type": "session_metadata", "key": "job", "value": {
            "event": "ended", "jobId": "c", "status": "completed",
            "details": {"kind": "shell", "exitCode": code, "signal": None}, "result": "Output:\n\n" + result}})
    return "".join(json.dumps({"id": str(i), "timestamp": "t", "payload": p}) + "\n" for i, p in enumerate(payloads))


EDIT = {"type": "tool_call", "toolCallId": "w", "toolName": "fs_write",
        "args": {"path": "src/main/kotlin/A.kt", "text": "class A"}}
RED = "ATest[jvm] > rejects ids[jvm] FAILED\nBUILD FAILED in 1m 9s"
# name -> (session, commit gate, marker release)
CASES = {
    "a green job": (session("./gradlew check", "BUILD SUCCESSFUL in 2m"), "pass", "violation"),
    "a red job piped to tail, so exit 0": (session("./gradlew check | tail -12", RED), "violation", "pass"),
    "a job still running": (session("./gradlew check"), "violation", "violation"),
    "code written while a green job ran": (
        session("./gradlew check", "BUILD SUCCESSFUL in 2m", during=[EDIT]), "violation", "violation"),
}

failures = []
with tempfile.TemporaryDirectory() as tmp:
    base = pathlib.Path(tmp)
    files = {}
    for number, (name, (lines, _, _)) in enumerate(CASES.items()):
        source, target = base / f"{number}.kiro.jsonl", base / f"{number}.jsonl"
        source.write_text(lines)
        with target.open("w") as out:
            subprocess.run([sys.executable, str(_HERE / "kiro-transcript-to-claude.py"), str(source)], stdout=out, check=True)
        files[name] = str(target)
    (base / "files.json").write_text(json.dumps(files))
    (base / "gates.mts").write_text(GATES)
    run = subprocess.run(
        [str(_PACKAGE / "node_modules" / ".bin" / "tsx"), str(base / "gates.mts"),
         (_PACKAGE / "node_modules/@nizos/probity/dist/vendors/claude-code/transcript.js").as_uri(),
         (_PACKAGE / "rules" / "kotlin.ts").as_uri(), str(base / "files.json")],
        capture_output=True, text=True, cwd=str(_PACKAGE))
    if run.returncode != 0:
        raise SystemExit(run.stderr)
    verdicts = json.loads(run.stdout)

for name, (_, commit, release) in CASES.items():
    expected = {"commit": commit, "release": release}
    ok = verdicts[name] == expected
    print(f"  {'ok' if ok else 'FAIL'}: {name}: commit {commit}, marker release {release}")
    if not ok:
        failures.append(name)
        print(f"    got {verdicts[name]}")

if failures:
    raise SystemExit(f"{len(failures)} check(s) failed")
print("all checks passed")
