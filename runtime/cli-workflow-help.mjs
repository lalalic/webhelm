// Help text for `webhelm workflow`; kept import-free so help has no side effects.
export const workflowHelp=`webhelm workflow — chain Actions and steps across sites (Skill mode)

Usage:
  webhelm workflow list                         Installed workflows and runs
  webhelm workflow validate FILE                Check a workflow YAML file
  webhelm workflow install FILE                 Install it to ~/.local/webhelm/workflows
  webhelm workflow show NAME                    Print an installed workflow (JSON)
  webhelm workflow start NAME [--title T] [--inputs FILE] [--input K=V]...
  webhelm workflow status RUN                   Every node and step with its state
  webhelm workflow next RUN                     Steps you can do now, with instructions
  webhelm workflow run RUN [--session-id ID] [--max N]
                                                One agent turn: run ready Action steps, then
                                                return the one step to do or why the run stopped
  webhelm workflow run RUN STEP [--session-id ID]   Run an action step's Action
  webhelm workflow begin RUN STEP               Mark an agent step as started
  webhelm workflow done RUN STEP [--output JSON|--output-file F] [--note T]
  webhelm workflow block|fail|skip RUN STEP --note TEXT
  webhelm workflow reopen RUN STEP              Open a finished or blocked step again
  webhelm workflow auto RUN [--session-id ID] [--max N]   Script mode: run ready Action steps in order
  webhelm workflow graduate FILE STEP --platform P --action A [--config JSON|FILE]
                                                Turn an agent step into an action step
  webhelm workflow adopt RUN                    Move a run onto the installed definition
  webhelm workflow remove RUN                   Delete a run's local record

Step kinds: action (an installed platform Action), agent (instructions for you,
optionally on a site or with a Skill), handoff (only the user does it: pay,
terms, sign, identity, account, submit, in person) and wait (an outside event,
optionally at least min_days after the previous step).
Steps of a node run in order; in a node with parallel: true they all open at
once, except a step's after: [earlier step ids].
Hand-offs and approvals for steps that write are done by the user in the
WebHelm side panel (Extension menu → Workflows). This CLI cannot mark or
approve them.
Reopening a step clears its approval. Output: JSON.

From agent mode to script mode: a step starts as an agent step. Build a Local
Action for it with the user in Design Mode, graduate the step, install the
file again and adopt the run. auto then runs the scripted steps and stops at
anything that still needs the user or an agent. Adopting clears approvals of
changed steps.

Run to completion (the /webhelm workflow run RUN slash command): call
webhelm workflow run RUN, do the step it returns, record it with done,
block or skip, and call it again. Stop when it returns waiting_on_user,
waiting, queued, blocked or done, tell the user, and give them the resume
command. Nothing polls; the next /webhelm workflow run RUN continues.

Examples:
  webhelm workflow install ./sea-tiktok-shop.yaml
  webhelm workflow start sea-tiktok-shop --input market=PH
  webhelm workflow next RUN_ID
  webhelm workflow run RUN_ID
  webhelm workflow done RUN_ID price-research --output-file ./prices.json`;
