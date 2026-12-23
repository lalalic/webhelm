# WebHelm - Mission-first browser automation

English | [简体中文](README.zh-CN.md) | [Website](https://webhelm.qili2.com/)

**You browse. Agents deliver.**

**Mission-first. Agent-first. Human-in-control.**

WebHelm is built around one goal: enable AI agents to complete the user's mission, not just operate a browser. Every capability — from self-healing and concurrent execution to human collaboration and control — serves that goal.

![WebHelm mission-first product value structure: self-healing, user experience and open ecosystem](docs/images/product-value.svg)

*100% mission completion is our design goal, not a measured success rate or a guarantee.*

## Mission-first: built to deliver

The goal stays the same, even when the execution path changes.

![Mission-first recovery loop: prepare, execute, verify, recover or report a blocker](docs/images/mission-recovery.svg)

- **Keep Alive** — keep supported websites ready and detect sign-in problems early.
- **Code + Extensible Helpers** — give agents programmable, adaptable browser capabilities.
- **Marketplace Actions** — reuse site-specific workflows instead of reinventing each task.
- **HealAgent** — diagnose and recover from supported Action failures in the same browser session, then verify the result.

Enable **Keep Alive Sites** in the Chrome toolbar and configure a trusted HealAgent in **Advance → Setup**.

## Agent-first: let agents work

- **Non-intrusive** — agents work in dedicated tabs without stealing focus during normal operations.
- **Concurrent** — multiple agents work in independent browser sessions at the same time.
- **Agent-agnostic** — use compatible agents and extend their capabilities with code, helpers and Actions.

## Human-in-control: collaborate to complete the mission

Agent autonomy does not mean removing the human. When a mission needs judgment, login, consent or review, the user can step in.

- **Human-in-the-loop** — inspect progress, respond to requests for help, intervene or stop.
- **Collaborative** — use Design Mode to pair an owned browser Session with a selected user Tab in native Split View.

Humans and agents work independently when possible, and together when necessary.

## Actions Marketplace

Install reusable Official, community or local Actions in **Advance → Actions**. Configure sponsored placements in **Advance → Sponsor**; the Idle page only displays the approved image or the default promotion and usage statistics. With **Help improve Actions** enabled, HealAgent can preserve local fix proposals for review and share filtered Official Action feedback with maintainers, helping improve future missions.

![Actions Marketplace: install, run, recover, propose a fix, review and improve](docs/images/marketplace-loop.svg)

[Install Official Actions](https://github.com/lalalic/webhelm/releases/tag/official-actions-current) · [Build your own Actions](docs/local-actions.md)

Official Actions are distributed as a signed compiled module. The Runtime, Action SDK and Local Actions authoring interfaces remain open source.

## Get started

[Find WebHelm on skills.sh](https://skills.sh/lalalic/webhelm/webhelm) or install its Skill with `npx skills add lalalic/webhelm --skill webhelm`. Review the Skill and the directory's security findings before granting it access to signed-in browser sessions. The Skill installer is separate from Runtime setup below.

Ask your agent:

> Install the [WebHelm Skill](https://github.com/lalalic/webhelm/tree/main/skills/webhelm), then run its setup and verify that WebHelm is ready to use.

Then give it a mission:

> Use WebHelm to research this topic while I continue browsing. Summarize the results.

WebHelm uses Node.js with SQLite support, Google Chrome, Git and npm. No WebHelm native executable or compilation toolchain is required. Windows installation and full production parity remain under validation.

Install the Skill using your agent's Skill installer. From the installed Skill directory:

```sh
sh scripts/install-global-cli.sh
export PATH="$HOME/.local/bin:$PATH"
webhelm setup
webhelm status
```

Setup installs the Node.js Runtime from the public `webhelm` npm package; no manual repository checkout is needed. Sign in to your websites in the WebHelm Chrome profile.

### Multiple Chrome profiles

Your existing Chrome remains the default. To isolate another account, the user creates a named Profile in any WebHelm Extension’s **Advance → Profiles**, then selects it:

```sh
webhelm profile list
webhelm session start --profile work
```

Creating a named Profile immediately starts Chrome and its Runtime. Idle named Profiles can be renamed in Advance → Profiles; Chrome restarts with preserved data. Named Profiles retain their own sign-ins and ports, and share the installed Actions and wallet. Groups are titled `WebHelm - NAME`; the default remains `WebHelm`. Local usage is per Profile; uploads aggregate by installation ID. Reuse `--profile work` for subsequent commands on that Session. Shared maintenance currently requires idle named Runtimes to be stopped with `webhelm profile stop work`; their Chrome windows remain open. To permanently remove a named Profile, use **Delete Profile** in any WebHelm Extension’s Advance → Profiles list after all Sessions and Queues are idle. The default Profile cannot be deleted through WebHelm.

## Trust and boundaries

Recovery depends on supported Actions, a configured provider and safe verification. Login and consent requirements still apply; Keep Alive cannot guarantee continued sign-in. Fix proposals require review before application or publication. Concurrency depends on available capacity and site limits. Design Mode uses a leased WebHelm Session and pairs it with the user’s currently focused ordinary Chrome Tab through a Session Helper; Chrome Split View support is required.

Browser sessions are local. Limited pseudonymous Action and advertisement display statistics are reported automatically. Official Actions can be installed without payment; some Actions and third-party services may have usage fees. Each installation receives 1,000 welcome credits. Paid Actions deduct credits only after success; the planned top-up rate is USD 1 per 100 credits. Checkout requires a verified production payment service. Install only trusted Actions and providers.

[Privacy Policy](PRIVACY.md) · [WebHelm Skill](skills/webhelm/SKILL.md) · [Releases](https://github.com/lalalic/webhelm/releases) · [Issues](https://github.com/lalalic/webhelm/issues) · [Developer reference](docs/nodejs-parity.md) · [Browser helpers](docs/browser-helpers.md) · [Action contracts](docs/action-contract.md)
