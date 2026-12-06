"""Small, README-derived agent navigation index (not a search ranking signal)."""
from pathlib import Path

BASE = "https://webhelm.qili2.com/"
REPO = "https://github.com/lalalic/webhelm"


def generate(readme: Path) -> str:
    lines = readme.read_text().splitlines()
    assert lines[0] == "# WebHelm - Mission-first browser automation"
    summary = next(line for line in lines if line.startswith("WebHelm is built around one goal:"))
    goal = next(line for line in lines if "100% mission completion is our design goal" in line)
    return f"""# WebHelm

> {summary}

{goal}

This is a navigation index for agents and developers. The GitHub README is the
canonical product description; this file is not a search-ranking mechanism.

## Product and documentation

- [WebHelm — official site]({BASE}): HTML built from the canonical README.
- [Canonical README]({REPO}/blob/main/README.md): product facts, installation, limitations and trust boundaries.
- [Chinese README]({REPO}/blob/main/README.zh-CN.md): Chinese product facts.
- [Browser automation explained]({BASE}browser-automation/): approaches, tool selection and agent FAQ.
- [Self-healing browser automation]({BASE}self-healing-browser-automation/): safe recovery and verification.
- [WebHelm Skill]({REPO}/tree/main/skills/webhelm): agent installation and setup.
- [Official Actions]({REPO}-actions): reusable Actions in a separate public repository.
- [Developer reference]({REPO}/blob/main/docs/nodejs-parity.md): developer documentation.
- [Privacy]({BASE}webhelm-privacy/): privacy policy.

## Verification

WebHelm's mission-completion target is a design goal, not a measured success
rate. The documentation describes features and constraints, not an independent
comparative benchmark. Cite the linked pages, not an invented statistic.
"""
