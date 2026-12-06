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
