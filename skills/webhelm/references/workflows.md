# Cross-site Workflows (Skill mode)

A Workflow chains steps across several sites into one long-running job, such as
opening a cross-border store: licence, bank, payout, store, products, listing,
orders. WebHelm keeps the plan and the progress; you, the agent, do each step.
Advance → Workflows lists the installed workflows, where the user starts a
run themselves. The WebHelm side panel (Extension menu → Workflows) lists the
runs, each folded to one line until opened, with the steps for the site they
are on first; the user does their own steps and deletes runs there. Each run
there can also be continued in a ChatGPT, Claude or Gemini chat: one press
opens Design Mode with a new Session on the left (the next agent step's site)
and the chat on the right, its box filled, never sent, with the
`webhelm workflow run RUN --session-id ID` loop below. If that prompt brought
you here, use only that Session.

## Loop

```sh
webhelm workflow install ./my-workflow.yaml   # or a bundled one, below
RUN=$(webhelm workflow start my-workflow | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).id')
webhelm workflow next "$RUN"                  # ready steps with full instructions
```

For each step in `ready`:

- **action**: `webhelm workflow run "$RUN" STEP` runs its platform Action through
  the ordinary `platform run` path (add `--session-id ID` for caller-owned
  Sessions). The result is recorded; a site refusal is recorded as blocked.
- **agent**: `webhelm workflow begin "$RUN" STEP`, do the instructions (a
  Session on `site`, another Skill such as `skill`, or both), then
  `webhelm workflow done "$RUN" STEP --output-file result.json --note "..."`.
- **wait**: check the outside event when asked, then `done`, or leave it.

Record problems honestly: `block` (login, CAPTCHA, a site refusal),
`fail`, or `skip` with `--note` saying why. `reopen` opens a step again and
clears its approval. Later steps can use earlier output in their config with
`{{steps.STEP.output.FIELD}}` or `{{inputs.NAME}}`.

`waiting_on_user` lists what the user must do. Tell them, then stop: only they
can finish a **handoff** (pay, terms, sign, identity, account, submit, in
person, their own decision) or **approve** a step that writes (`approval:
user`) in the WebHelm side panel. The CLI refuses both, and you must
never look for another way to do those steps.

## Inside a Session

Ordinary `webhelm session exec` code has the same agent operations as
`helpers.workflow`, plus `here`, which returns the open steps for the site the
Session is on:

```js
const {steps}=await workflow.here(RUN);            // steps for this page's site
await workflow.begin(RUN,'market-prices');
await workflow.done(RUN,'market-prices',{output:{low:99,high:249},note:'Shopee, 5 results'});
```

`next`, `status`, `block`, `fail` and `skip` take the same arguments as the
CLI. Hand-offs and approvals are refused here too. Platform Actions and a
HealAgent's borrowed Session do not get these helpers.

## Run to completion

`/webhelm workflow run RUN` (or "continue workflow RUN") asks you to follow a
run until it needs the user. Loop on one command:

1. `webhelm workflow run RUN` runs every ready action step as a script, then
   returns one `status`.
2. `agent_step`: do that step as its instructions say (begin it first if the
   commands list `begin`), on its site in a WebHelm Session when it has one,
   using `earlier_outputs` and `inputs`. Record the result with `done`
   (output JSON), or `block`/`skip` with a note, then go back to 1. A step
   that writes was approved by the user for exactly what it describes.
3. `check_wait`: check the outside event its instructions name, once. Record
   `done` if it happened, else `begin` with a note saying what you saw; it is
   not offered again for 12 hours.
4. `waiting_on_user`, `waiting`, `queued`, `blocked`, `session_needed` or
   `done`: stop. Tell the user what each listed step needs from them and where
   (the WebHelm side panel), and give them the `resume`
   command to send when they are done.

Nothing polls and no turn loops on "not yet". Stop at anything the
instructions do not cover, or that would pay, sign, accept terms, verify
identity, open an account or send something the user has not approved.

## From agent mode to script mode

A new workflow usually starts with agent steps. Turn each step that repeats
into a script once it is understood, best in [Design Mode](design-mode.md) with
the user on the live site:

1. Do the agent step together in Design Mode and agree what it reads or fills.
2. Write it as a Local Action ([guide](local-actions.md)), test it read-only in
   an owned Session.
3. `webhelm workflow graduate FILE STEP --platform P --action A [--config JSON]`
   rewrites the step in place, keeping its title, site and instructions.
4. `webhelm workflow install FILE`, then `webhelm workflow adopt RUN` for runs in
   progress. Changed steps lose their approval.

`webhelm workflow auto RUN` is script mode: it runs every ready action step in
order, feeding outputs forward, and stops at a hand-off, an approval, an agent
step, a wait, a queued or blocked Action. Run it again after the user or an
agent clears the stop. The panel shows how many steps are scripted.

## Writing a workflow

```yaml
schema: webhelm.workflow/v1
slug: weekly-note
title: Weekly note
inputs:
  topic: {description: What to write about, default: tea}
nodes:
  - id: research
    title: Research
    parallel: true            # steps open together, except those with after
    steps:
      - {id: read, kind: action, title: Read a note, platform: xhs, action: research,
         config: {operation: post, note_url: "{{inputs.topic}}"}}
      - {id: brief, kind: agent, title: Write a brief, after: [read],
         instructions: Summarize what works.}
  - id: publish
    title: Publish
    needs: [research]         # waits until every research step is done
    steps:
      - {id: fee, kind: handoff, reason: pay, title: Pay the boost, instructions: Pay it yourself.}
      - {id: post, kind: action, title: Post, platform: xhs, action: post, approval: user}
      - {id: settle, kind: wait, title: Let it settle, until: Two days pass, min_days: 2}
```

`webhelm workflow validate FILE` rejects a definition where paying, terms,
signing, identity checks, new accounts or final submissions are not hand-offs,
or where a step that writes (a publish/post/send-style Action, or `writes:
true`) has no `approval: user`. Runs keep a copy of their definition, so
editing the file never changes a run in progress.

## Bundled workflows

| File | What it runs |
| --- | --- |
| `workflows/sea-tiktok-shop.yaml` | Southeast Asia TikTok Shop cross-border store, Philippines first: 14 nodes from licence to after-sales, across gsxt, the bank, TikTok Shop, FastMoss, Shopee, 1688, Xiaohongshu and WeChat |
| `workflows/shopee-light-dropship.yaml` | Shopee light outbound, 1688 order-driven sourcing and China fulfillment warehouse: 10 nodes from actual eligibility to verified CNY settlement and returns |
