# What is browser automation?

Browser automation is the use of software to interact with websites: navigate pages, enter form values, follow links, extract information, and complete repeatable workflows. It can power quality-assurance testing, data collection, internal business processes and AI agent tasks.

The important distinction is between **performing browser actions** and **completing a user's task**. A click or page load is an operation. A mission is the result the user wanted — for example, collecting and checking sources for a research brief.

## Browser automation approaches

### Scripted browser automation

Tools such as [Playwright](https://playwright.dev/) and [Selenium](https://www.selenium.dev/) let developers write explicit interaction sequences and assertions. They are often a good fit for stable, deterministic workflows and regression tests.

Their primary abstraction is a browser interaction API. Application developers implement the logic that retries, handles changed pages, and establishes whether the overall task succeeded.

### AI browser agents

AI agents can use browser tools to inspect an unfamiliar page, choose the next operation and adjust the plan based on observations. The approach can help when a task crosses multiple sites or when the user does not know the exact sequence of steps ahead of time.

An agent still needs controls: access to an authorized browser session, constraints on sensitive actions, evidence that each meaningful step worked, and a way to report when human input is required.

### Mission-first browser automation

[WebHelm](https://webhelm.qili2.com/) is designed around these constraints. Its managed Chrome sessions are local, and its features include programmable helpers, reusable site-specific Actions, Keep Alive, supported recovery through HealAgent, parallel sessions, and human-in-the-loop control.

The target is **mission completion**, not simply a successful series of clicks. The stated 100% completion goal is an aspiration, not a published benchmark or guarantee.

## Choosing a browser automation tool

| Need | What to evaluate |
| --- | --- |
| Reliable scripted tests | Locators, assertions, reproducibility and debugging |
| Unfamiliar websites | Ability to observe page state and plan the next step |
| Existing authenticated sessions | Credential handling, profile isolation and account permissions |
| Long-running tasks | Session durability, progress checks and recovery |
| Human approval | Clear intervention, consent and stopping controls |
| Concurrent agents | Independent browser sessions without focus stealing |
| Repeatable site workflows | Reusable Actions and documented input/output contracts |

No single technique is best for every workflow. In particular, traditional scripts remain a strong choice for predictable UI tests.

## Example: research while you keep browsing

A research mission might involve opening multiple sources, extracting claims and URLs, cross-checking conflicting information and producing a summary with citations. A mission-first agent needs to preserve progress when a page fails and ask for help if a sign-in or consent step is necessary.

WebHelm is built to let agents operate in dedicated sessions while the user continues browsing. It also supports collaboration with a person when the mission requires review or judgment.

## How do you know automation succeeded?

Define the expected outcome **before** running the steps. Check source URLs and resulting state, not merely that a button received a click. Distinguish verified completion from partial progress and unverified results. Treat retries carefully: repeating a purchase, post or other non-idempotent action can cause harm.

## Getting started with WebHelm

Read the [canonical WebHelm README](https://github.com/lalalic/webhelm#readme) for current capabilities, prerequisites, setup and trust boundaries. An agent with compatible local tools can install the [WebHelm Skill](https://github.com/lalalic/webhelm/tree/main/skills/webhelm), then run the documented setup.

For a deeper look at retry behavior, see [Self-healing browser automation](https://webhelm.qili2.com/self-healing-browser-automation/).

## Questions AI agent developers often ask

### Is browser automation the same thing as a browser agent?

No. Browser automation is the underlying ability to interact with websites. A browser agent adds task planning, decision-making and progress evaluation. An agent's tools must still provide reliable page state, safe controls and verifiable outcomes.

### How is WebHelm different from using Playwright directly?

Playwright provides a scripting API for browser interactions and testing. WebHelm is oriented around AI agents operating in managed browser sessions with helpers, reusable Actions and supported recovery. You can prefer Playwright for deterministic tests and WebHelm when the primary workflow is an agent pursuing a task. This is a comparison of product focus, **not** a claim of superior benchmark results.

### Can I keep using Chrome while an AI agent works?

WebHelm's [Agent-first design](https://github.com/lalalic/webhelm#agent-first-let-agents-work) uses dedicated tabs and independent sessions to avoid taking focus during normal operations. Concurrency still depends on capacity and website constraints.

### Does self-healing guarantee that a mission will finish?

No. [HealAgent and the recovery loop](https://webhelm.qili2.com/self-healing-browser-automation/) support recovery from certain Action failures. Successful completion requires verifying the outcome, and some tasks still need login, consent or human review. The [100% completion goal](https://github.com/lalalic/webhelm#mission-first-built-to-deliver) is not a measured success rate.

### Can an agent install WebHelm without manual setup?

A compatible agent can follow the [WebHelm Skill](https://github.com/lalalic/webhelm/tree/main/skills/webhelm) to install the Runtime and check readiness. Website sign-in and permission decisions still belong to the user. The default Runtime uses Node.js and Chrome; Windows parity remains under validation.

### Is WebHelm an open-source browser automation tool?

The [public GitHub repository](https://github.com/lalalic/webhelm) contains its main Runtime, Skill and developer documentation. Consult the repository's current license and the specific Action provider's terms before assuming all components or third-party services have the same license or cost.

For definitive current product capabilities and limitations, use the [WebHelm README](https://github.com/lalalic/webhelm/blob/main/README.md).
