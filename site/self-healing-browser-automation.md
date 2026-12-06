# Self-healing browser automation: recovery that serves the task

A browser workflow can break when a site changes its layout, a session expires, a request fails, or a control is no longer available. **Self-healing browser automation** aims to detect a failure, select a safe recovery path and verify that the intended outcome was reached.

Recovery is not synonymous with retrying the same click indefinitely. A system should understand whether a previous operation may already have succeeded, whether it needs new information, and when it should stop.

## The recovery loop

1. **Prepare:** define the expected result, choose an authorized browser session and identify available site-specific Actions.
2. **Execute:** attempt the next step and capture enough state to judge the outcome.
3. **Verify:** inspect the relevant website state or output contract. Do not infer success solely from the absence of an error.
4. **Recover:** diagnose a supported failure, try a safe alternative or ask for human intervention.
5. **Finish or report:** mark the mission completed only after verification; otherwise return an explicit blocker.

This is the mission recovery model described in [WebHelm's README](https://github.com/lalalic/webhelm#mission-first-built-to-deliver).

## Common failure cases

| Situation | Safer behavior |
| --- | --- |
| Page markup or selector changed | Reinspect the page and adapt the target |
| Site logged out | Ask the user to sign in; do not bypass authentication |
| Network response times out | Check whether the requested operation happened before retrying |
| Duplicate submission risk | Check for an existing result before any retry |
| Human review is required | Pause for approval, then resume with the same goal |
| No trustworthy verification | Report partial progress rather than claiming success |

## How WebHelm approaches recovery

WebHelm combines **HealAgent** for supported Action failures with reusable Actions, programmable helpers and session continuity. Agents can run in dedicated Chrome sessions, and the human can intervene when necessary. Keep Alive can detect sign-in problems early, but cannot guarantee that authentication persists.

Recovery depends on available Actions, configured providers, actual page behavior and safe verification. Human consent and site restrictions still apply. **100% mission completion is a product goal, not a measured reliability claim.**

For a broader explanation of the available approaches, see [What is browser automation?](https://webhelm.qili2.com/browser-automation/).

## Evaluating self-healing claims

A useful comparison measures completed tasks, recovery success on known failures, wrong or repeated actions, human interventions and evidence quality. Test against real workflows with a documented task set, rather than judging tools only by screenshots or short demos.

[Install and use WebHelm](https://github.com/lalalic/webhelm#readme).
