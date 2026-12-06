# What is browser automation?

Browser automation uses software to interact with websites: navigating pages, filling forms, reading information, and performing repetitive tasks. AI agents can combine these operations with reasoning to pursue a user's goal.

## Browser automation approaches

- **Scripted automation:** tools such as Playwright and Selenium execute explicitly programmed browser interactions. This is useful for repeatable tests and predictable workflows.
- **AI agent automation:** agents select operations based on the current task and page state. This can help with workflows where the path is not known in advance.
- **Mission-first automation:** WebHelm combines programmable browser capabilities with reusable Actions, recovery for supported failures, verification and human intervention.

## Choosing an approach

Consider whether your task has a stable sequence of steps, requires an existing authenticated session, needs human approval, or must recover from a changed website. Evaluate completion of the actual task rather than the number of successful clicks.

For example, a research mission is complete when the required information has been collected and checked, not merely when the browser has navigated to a search results page.

## Getting started

Read the [WebHelm product overview](https://lalalic.github.io/webhelm/) or [install the WebHelm Skill](https://github.com/lalalic/webhelm/tree/main/skills/webhelm). Use automation only on sites and accounts where you have permission.
