# WebHelm

**You browse. Agents deliver.**

**MISSION FIRST.** Browser automation built to deliver the outcome.

Self-healing. Non-intrusive. Concurrent. Collaborative.

WebHelm gives AI agents more than the ability to click through websites. It gives them the tools to pursue a goal, adapt when a workflow breaks, and verify the outcome — while you keep using your browser.

## Mission-first by design

![WebHelm mission-first product value structure: self-healing, user experience and open ecosystem](docs/images/product-value.svg)

## Our goal: 100% mission completion

Success means delivering the requested outcome, not merely executing the requested steps. **100% mission completion is our design goal, not a measured success rate or a guarantee.**

### Self-healing — the goal matters more than the steps

Websites change. Buttons move. Unexpected pages appear. A fixed sequence of clicks can break, but the user's goal has not changed.

WebHelm combines five complementary capabilities to prevent avoidable failures and recover when they occur:

![Mission-first recovery loop: prepare, execute, verify, recover or report a blocker](docs/images/mission-recovery.svg)

*Conceptual mission lifecycle, not measured performance. Recovery requires supported Actions, appropriate permissions and a configured HealAgent.*

| Capability | Why it matters |
| --- | --- |
| **Keep Alive** | Keep important websites ready for the next task. Periodic sign-in checks on supported sites surface authentication problems early, so you can resolve them before an agent needs access. |
| **Marketplace Actions** | Install ready-made website workflows so agents can use repeatable, site-specific capabilities instead of rediscovering every step. |
| **Code** | Agents can execute JavaScript in a persistent browser session, inspect the live page, and adapt their approach instead of following a fixed sequence of clicks. Reusable Actions make proven workflows repeatable. |
| **Extensible helpers** | Agents can use a rich set of browser tools and trusted custom helpers to handle tasks that ordinary clicking and typing cannot solve reliably. |
| **HealAgent** | When a supported Action encounters a recoverable failure, a configured recovery agent can take over the same session, understand the original goal and failure, and find another way to finish. |

WebHelm checks the recovered result before accepting success. With **Help improve Actions** enabled, HealAgent can also record diagnoses and proposed fixes locally so future maintenance can prevent the same failure.

For example, if a website changes its layout and a reusable Action can no longer find a button, HealAgent can inspect the new page, locate the appropriate control and attempt to complete the original task without starting over.

Add your important websites under **Keep Alive Sites** in the Chrome toolbar, and set up a trusted HealAgent in **Advance → Setup**. Recovery is goal-driven, not a guarantee of success: permissions, website restrictions and uncertain external writes must be respected. Proposed code fixes are reviewed before they are applied.

## Actions Marketplace — a growing library of agent capabilities

Give your agent more than generic browser controls. Install reusable Actions for the websites you use, including AI services such as ChatGPT, DeepSeek and Z.ai, and content platforms such as Xiaohongshu.

Browse the Marketplace in WebHelm's **Advance → Actions** page. Choose Official Actions, community-published packs or your own local Actions. Install only code you trust.

![Actions Marketplace: install, run, recover, propose a fix, review and improve](docs/images/marketplace-loop.svg)

Each reviewed improvement can make the next mission more reliable. Fix proposals stay local unless deliberately reviewed and published; recovery does not automatically modify or publish Actions.

Explore the [Official Actions repository](https://github.com/lalalic/webhelm-actions).

## Your browser, shared without getting in each other's way.

### Non-intrusive — your browser is still yours

Ask an agent to do a task on the web, then carry on with your own work. Agents operate in their dedicated Chrome tabs, without taking focus away from your active tab during normal operations.

- Watch a video while an agent researches a topic.
- Write an email while agents work on several websites.
- Switch to an agent's tab to see its progress, then return to your own work.

No need to watch every click or wait for an agent to finish before using your browser again.

### Concurrent — multiple agents, one browser

Don't make agents wait in line for the browser. WebHelm gives them independent browser sessions so they can work on different tasks at the same time.

- Let one agent research a topic while another prepares a report using web sources.
- Run several website workflows concurrently while you continue browsing.
- Follow each task in its own tabs without mixing up its browser context.

Concurrency depends on available browser capacity and website limits. Tasks targeting the same shared resource may need to run in sequence.

### Collaborative — work on the same page

When you want to work together, switch to Design Mode. Your ChatGPT conversation and the live website sit side by side in Chrome Split View.

- **See together:** explore the real website, not just screenshots.
- **Discuss together:** point out what you want to change and give feedback in the conversation.
- **Act together:** let the agent operate the shared page, then interact with it yourself.
- **Take over when needed:** sign in, review a form or respond to a request for help.

When you're done collaborating, return to working independently.

## Try it yourself

**Independent work**

> Use WebHelm to research this topic on three websites while I continue browsing. Summarize the results when you're done.

**Collaborative work**

> Open this website in Design Mode. Let's explore it together and refine the design.

**Human-in-the-loop work**

> Prepare this form. Let me review it before submitting.

## Get started

### 1. Ask your agent to install WebHelm

If your agent supports Skills and local tools, copy this prompt into your agent:

> Install WebHelm from https://github.com/lalalic/webhelm. Set it up on this computer and verify that it is ready to use.

The agent can install the [WebHelm Skill](skills/webhelm) and set up the browser environment for you.

You need Google Chrome, Node.js with SQLite support, Git and tar. Native release downloads are available for macOS and Linux (Intel and ARM64). Check the [Releases](https://github.com/lalalic/webhelm/releases) for available builds.

Prefer to install it yourself?

```sh
git clone https://github.com/lalalic/webhelm.git
cd webhelm
sh skills/webhelm/scripts/install.sh
```

### 2. Open Chrome and sign in to the sites you use

WebHelm manages its own Chrome profile, which keeps your sign-ins between sessions. Open the WebHelm browser and sign in normally. You do not need to give WebHelm your passwords.

### 3. Give your agent a task

Try a simple, read-only task first:

> Use WebHelm to open https://example.com and tell me what the page says.

Then ask it to research, compare, or complete a real workflow on a website you use.

## More ways to work

WebHelm's Chrome toolbar lets you see agent sessions, stop work and respond to requests for help.

- **Real browser sessions:** use your existing sign-ins in the WebHelm Chrome profile instead of starting from scratch for every task.

Design Mode requires compatible Chrome Split View support and an active ChatGPT conversation in the WebHelm profile. Available Actions depend on the website and your permissions. Website login and consent requirements still apply; Keep Alive cannot guarantee continued sign-in.

## Privacy and cost

Browser sessions and workspace configuration are managed locally. Limited pseudonymous product statistics are enabled by default on new installations and can be disabled. See the [Privacy Policy](PRIVACY.md) for details.

Official Actions can be installed without a WebHelm account or payment. Some Actions may carry usage charges; third-party websites and AI services may have their own fees.

## Learn more

- [WebHelm Skill](skills/webhelm/SKILL.md) — install and use with your agent.
- [Official Actions](https://github.com/lalalic/webhelm-actions) — explore supported websites.
- [Releases](https://github.com/lalalic/webhelm/releases) — downloads and updates.
- [Report an issue](https://github.com/lalalic/webhelm/issues) — feedback and troubleshooting.

For developers: [maintainer reference](docs/maintainer-reference.md), [browser helpers](docs/browser-helpers.md), [Action contracts](docs/action-contract.md), and [adding a new website](https://github.com/lalalic/webhelm-actions/blob/main/platforms/NEW_PLATFORM.md).
