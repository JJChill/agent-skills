#!/usr/bin/env python3
"""Pins the permission rules in kiro-agent.template.json (issue #261).

Run: python3 hooks/probity/kiro/kiro-agent-template.test.py

kiro-cli 3.x loads a skill through a `load_resource` call that a
non-interactive run refuses unless a `skill` allow rule exists. It also
rewrites an agent file that has no `permissions` into its V3 format,
turning `toolsSettings` allowedPaths into fs_read/fs_write rules, but
leaves a file that has `permissions` as it is. So the template carries
all three rules itself, or adding the skill rule loses the read and
write rules.
"""
import json
import pathlib

_HERE = pathlib.Path(__file__).resolve().parent
failures = []


def check(name, condition):
    print(f"  {'ok' if condition else 'FAIL'}: {name}")
    if not condition:
        failures.append(name)


agent = json.loads((_HERE / "kiro-agent.template.json").read_text())
rules = agent.get("permissions", {}).get("rules", [])


def allows(capability, pattern):
    return any(
        r.get("capability") == capability
        and r.get("effect") == "allow"
        and pattern in r.get("match", [])
        for r in rules
    )


check("a skill allow rule lets a headless run load skills", allows("skill", "*"))
for tool, capability in (("read", "fs_read"), ("write", "fs_write")):
    for path in agent.get("toolsSettings", {}).get(tool, {}).get("allowedPaths", []):
        check(f"{tool} allowedPaths {path} has a matching {capability} rule", allows(capability, path))
check(
    "skills come from .kiro/skills",
    "skill://.kiro/skills/**/SKILL.md" in agent.get("resources", []),
)

if failures:
    raise SystemExit(f"{len(failures)} failure(s)")
print("kiro agent template OK")
