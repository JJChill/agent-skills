#!/usr/bin/env python3
"""Pins the permissions in kiro-agent.template.json (issue #261).

Run: python3 hooks/probity/kiro/kiro-agent-template.test.py

kiro-cli 3.x loads a skill through a `load_resource` call that a
non-interactive run refuses unless a `skill` allow rule exists. It also
converts `toolsSettings` into permission rules only for an agent file
with no `permissions`, so the template writes those rules out itself.
The test pins the exact rule list, so a widened or extra rule fails as
well as a missing one, and checks the rules still mirror `toolsSettings`.
"""
import json
import pathlib

_HERE = pathlib.Path(__file__).resolve().parent
failures = []


def check(name, condition, detail=""):
    print(f"  {'ok' if condition else 'FAIL'}: {name}")
    if not condition:
        failures.append(name)
        if detail:
            print(f"    {detail}")


READ_ALLOWED = ["./**"]
READ_DENIED = ["./.env", "./.env.*", "./**/.env", "./**/.env.*"]
WRITE_ALLOWED = ["./**"]
# The hooks that judge the agent, its own agent file, git hooks and the
# Probity config: an agent must not be able to rewrite them.
WRITE_DENIED = [
    "./.kiro/**",
    "./**/.kiro/**",
    "./.git",
    "./.git/**",
    "./probity.config.*",
    "./**/probity.config.*",
]

EXPECTED_RULES = [
    {"capability": "fs_read", "match": READ_ALLOWED, "effect": "allow"},
    {"capability": "fs_read", "match": READ_DENIED, "effect": "deny"},
    {"capability": "fs_write", "match": WRITE_ALLOWED, "effect": "allow"},
    {"capability": "fs_write", "match": WRITE_DENIED, "effect": "deny"},
    {"capability": "skill", "match": ["*"], "effect": "allow"},
]

agent = json.loads((_HERE / "kiro-agent.template.json").read_text())
rules = agent.get("permissions", {}).get("rules")
settings = agent.get("toolsSettings", {})

check(
    "permissions.rules are exactly the intended rules",
    rules == EXPECTED_RULES,
    f"got {json.dumps(rules)}",
)
check(
    "toolsSettings.read is what the fs_read rules mirror",
    settings.get("read") == {"allowedPaths": READ_ALLOWED, "deniedPaths": READ_DENIED},
    f"got {json.dumps(settings.get('read'))}",
)
check(
    "toolsSettings.write is what the fs_write rules mirror",
    settings.get("write") == {"allowedPaths": WRITE_ALLOWED, "deniedPaths": WRITE_DENIED},
    f"got {json.dumps(settings.get('write'))}",
)
check(
    "skills come from one level below .kiro/skills, no deeper",
    [r for r in agent.get("resources", []) if r.startswith("skill://")] == ["skill://.kiro/skills/*/SKILL.md"],
)

if failures:
    raise SystemExit(f"{len(failures)} failure(s)")
print("kiro agent template OK")
