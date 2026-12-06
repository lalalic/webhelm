# WebHelm Skill distribution

The canonical skill is [skills/webhelm/SKILL.md](../skills/webhelm/SKILL.md) in this repository.
The source of truth for product positioning is the root [README.md](../README.md).
Do not duplicate or fork the Skill across registries unless their publishing rules require a versioned copy; keep review and security findings visible.

## Verified installer

Public source: https://github.com/lalalic/webhelm/tree/main/skills/webhelm

```sh
npx skills add lalalic/webhelm --skill webhelm
```

For agents that can install Skills from GitHub directly, use the source URL above.
Review the instructions, scripts, runtime setup, and browser account permissions before installation.

## Distribution snapshot — December 6, 2026

| Platform | Status | Evidence / next requirement |
| --- | --- | --- |
| [skills.sh](https://skills.sh/lalalic/webhelm/webhelm) | Available | Official `npx skills add lalalic/webhelm --skill webhelm` returned `installed` in a disposable Codex project; source and detail page returned HTTP 200. Temporary installation was removed. |
| [Skillstore](https://skillstore.io/submissions/7d93b5c5-a955-46cb-a96a-518c01509b79) | Submitted, pending review | Anonymous official GitHub URL submission was accepted; 1 skill estimated and security review pending. Do not claim publication until the status page confirms it. |
| [agentskill.sh](https://agentskill.sh/submit) | Request initiated, unconfirmed | GitHub repository submitted via `Analyze & Import`; UI remained processing with no receipt or skill page. Avoid duplicate resubmission until state is checked. |
| [ClawHub](https://clawhub.ai/skills/publish) | Not published | Local `clawhub whoami` reported not logged in. OAuth from managed Chrome requested a GitHub sign-in; no credential entry was attempted. Requires account authentication and then `clawhub publish ...`, followed by registry security review. |
| [Skills Directory](https://www.skillsdirectory.com/submit) | Not submitted | Web form requires sign-in. Google OAuth returned `access_denied`; email-link login also needs account verification. |
| [SkillMD](https://skillmd.com/publish) | Not submitted | Publishing requires signing in. |
| [SkillsMP](https://skillsmp.com/) | No verified listing | GitHub-indexed catalog; no official manual submission receipt found. This repository had zero stars when inspected. |
| [theskills.directory](https://theskills.directory/submit) | Not submitted | The submission page displayed `Deployment Paused`; its GitHub contribution policy expects an Apache-2.0 licensed contribution. |

## Security and licensing review

The skills.sh directory's scan returned **Gen Agent Trust Hub: High Risk** and **Snyk: Medium Risk** during the December 6, 2026 test install. The report flagged dynamic installation, access to logged-in Chrome sessions, and possible credential exposure. These findings are not cleared. The Skill explicitly forbids exporting authentication data and limits routine helper access, but source-level verification is needed before describing these warnings as false positives. Do not hide them to improve directory rankings.

The Runtime's `package.json` declares MIT, while the repository currently lacks a standalone LICENSE file. Before copying the Skill into third-party catalogs that require relicensing, confirm the intended distribution license explicitly; do not silently grant terms on the author's behalf.

## Publish/verification checklist

1. Revalidate `npx skills add lalalic/webhelm --list --yes` and a disposable project install. Avoid modifying active agent installations.
2. Check the exact, public listing URL and the platform's approval/security status separately.
3. Before publishing to versioned registries, review `scripts/`, browser permissions, installation flows and third-party usage terms; record version/owner and review receipt.
4. Preserve the repository as canonical. Never claim Skillstore or ClawHub publication solely from a submission or CLI invocation.
5. When the Skill changes, verify registries update from GitHub (or publish a new approved version if needed).
