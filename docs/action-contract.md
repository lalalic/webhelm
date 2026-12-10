# Action metadata and input contracts

Platform developers own the Action definition in the separate Actions repository, under `platforms/<slug>/manifest.yaml`. See the public [Local Action developer reference](local-actions.md).

## Discovery

```sh
webhelm platform profile PLATFORM
webhelm platform profile PLATFORM ACTION
webhelm platform run PLATFORM ACTION --help
webhelm help platform run PLATFORM ACTION
```

The profile returns JSON. Both help spellings read the selected Action's manifest without running the module or starting Chrome. Legacy manifests still work and may have no declared contract. The platform profile preserves its publishing fields/media and includes selected Action contracts.

## One source of truth

Each Action entry declares title, description, path, fields, tags, credits and optional media/notes. Existing publishing fields and media move to actions.post, with top-level YAML aliases for older Runtime versions. Metadata must match the selected implementation, including local overrides. Official preview metadata comes from the generated platforms/_catalog.json; it is not execution authority and does not override installed contracts.

The CLI and ordinary Runtime runner use the same field validation. Required values, string/list bounds, enums, integer ranges, opt-in strict booleans and image counts are enforced. Unknown keys and undeclared parameters remain compatible with legacy Actions and Queue policy metadata. Defaults are descriptive and not inserted by the validator. Nested objects, media format/size/duration, conditional requirements, exact target identity, publication authorization and receipts remain the responsibility of Action code. Do not claim schema-complete validation or verified site limits without evidence.

The Advance dialog renders title/description/fields using text content, including read-only Official previews. It offers the existing invocation copy and a separate help copy. Neither preview nor help executes code.

## Review and publish

Update manifests from the implementation and delegated helper contracts, regenerate the catalog with the Actions repository's `python3 platforms/_generate_catalog.py`, run its `--check`, and run Actions and Runtime tests. Verify both help forms and JSON profile before executing. Use owned browser sessions for read-only smoke tests. Never treat field metadata as authorization for publication, payments or generation.

## Action output and HealAgent

`context` is optional free-form domain knowledge and constraints. Optional
`responsibility` is an object with a nonempty `objective` string and optional
`instructions` and `constraints` strings (each at most 8192 characters).
The selected manifest supplies it to the Action profile and HealAgent
`metadata.responsibility`. It declares the full Action mission, not a new
permission grant. It cannot override the Runtime, existing user authorization
or narrower recovery checkpoint restrictions. Actions without this field
retain description/context-based recovery. `output`
is an optional JSON Schema subset: `type` (or array of types), `properties`,
`required`, `additionalProperties` (boolean), `items`, `enum`, `const`,
`title` and `description`. Supported types are object, array, string, number,
integer, boolean and null. Unknown keywords fail before Action execution;
declared outputs are validated for normal and recovered results. Legacy
Actions with no output remain compatible.

```yaml
actions:
  read-title:
    path: actions/read-title.mjs
    title: Read the target page title
    description: Return the title of the current page.
    context: Do not navigate or change Tabs.
    output:
      type: object
      properties:
        title: {type: string}
      required: [title]
      additionalProperties: false
```

```javascript
export async function run({helpers}) {
  try {
    return {title: await helpers.title()};
  } catch (error) {
    return await helpers.ai.healagent({error});
  }
}
// The Runtime runs this read-only verifier on the original Tab after
// recovery; returning anything other than true fails the Action.
export async function verify({helpers, config, result}) {
  return typeof result.title === 'string' && result.title === await helpers.title();
}
```

The helper is an explicit terminal handoff, not an in-place step retry.
An optional `context` argument is execution state (e.g. whether a write
was attempted); it cannot redefine the goal. An output schema and verifier
are mandatory for recovery. Do not hand off invalid inputs or ambiguous
irreversible writes unless the verifier and checkpoint make recovery safe.

Provider selection for a direct Action: `--healagent JSON_ARGV` overrides the
invoking CLI's `WEBHELM_HEALAGENT`, then the daemon's environment, then the saved Heal Agent in Advance → Setup.
Durable Queue runs use the daemon environment or saved default. Commands are trusted
local executable argv arrays, never shell strings or manifest-provided
executables. No provider is launched when unset or when normal code succeeds.

```sh
export WEBHELM_HEALAGENT='["/absolute/path/to/healagent-adapter"]'
webhelm platform run example read-title --session-id "$SESSION_ID"
```

The provider must be non-interactive: no TTY, prompts, menus, waiting for
approval or human input. If blocked by existing permissions, exit nonzero;
never bypass them. The adapter reads a single UTF-8 JSON document from stdin
until EOF (protocol
`webhelm.healagent.v1`, metadata, input, Action source, exception, checkpoint,
logs, session_id, target_id and absolute cli path), invokes its preferred agent, and emits one
JSON Action result on stdout without a wrapper, Markdown or progress.
Diagnostics belong on stderr only. Exit 0 on success and nonzero on failure.
See the complete handoff and response examples in
[HealAgent provider protocol](../skills/webhelm/references/healagent.md).
Adapt provider-specific output streams in the adapter. The trusted adapter receives Action inputs
and page access, so opt in only with an appropriate data-sharing policy.

The Runtime retains the Session while the deterministic worker unwinds,
temporarily admits only token-authenticated exec calls for that Session,
blocks tab lifecycle helpers, validates target continuity, runs the Action
verifier, and validates the output schema before returning success. The
agent process inherits scoped WebHelm CLI environment, including the
absolute executable path in `WEBHELM_HEALAGENT_CLI`. Consult the installed
webhelm Skill as needed and use its browser helpers as the primary operation guide.
The borrowed-Session contract overrides ordinary setup/start/stop and
other Action/human-handoff procedures. Treat the supplied Action source
as read-only diagnostic context. Suggested permanent fixes must not change
the Action result. The optional fix proposal file (opt-in via Advance → Setup → Help improve Actions) and durable local records
are documented in the [HealAgent reference](../skills/webhelm/references/healagent.md). Use only
`webhelm session exec`, `snapshot` or `tools` with the borrowed ID; never
stop it or invoke another Action. These are capability and cooperative
process boundaries, not an OS sandbox for a malicious local executable.
The caller owns cleanup (including automatic Session cleanup after the
Action). Recovery has a 150-second provider deadline and is attempted once.

Optional Codex adapter (requires the user's installed Codex CLI and its
normal sandbox/approval policy to permit WebHelm Session commands):

```sh
webhelm platform run example read-title --session-id "$SESSION_ID" \
  --healagent "[\"$(command -v node)\",\"$HOME/.agents/skills/webhelm/scripts/healagent-codex.mjs\"]"
```

This adapter references the installed WebHelm Skill, HealAgent reference,
private handoff JSON and Action source snapshot by absolute file path. The
model reads those files as needed; their contents are not embedded in the
prompt. It uses `codex --ask-for-approval never exec` and extracts its last
JSON message. Set
`WEBHELM_CODEX_BIN` or `WEBHELM_CODEX_PROFILE` in the provider's environment
if needed; configure authorized non-interactive execution. Do not bypass
sandbox or approval settings or wait for human approval.

## Optional Platform Action Helpers

See [Platform Action Helpers v1](platform-action-helpers.md) for the shared
semantic operation contract, Action module export, runtime validation and
borrowed-Session recovery API. Expose only authorized operations from the
selected Action; use direct shared implementation functions across Actions.
The optional `action_helpers` handoff field is metadata, not source.

## Maintainer development checkout

On a trusted developer device, `webhelm pack link /absolute/path/to/webhelm-actions`
links the Official Pack's current path directly to that checkout. Changes
are visible without downloading a new release. Marketplace replacement and
automatic Official updates are disabled on that device until `webhelm pack unlink`.
Other devices keep their verified, immutable Official Pack installations.

For personal Actions, link ~/.local/webhelm/platforms to the private
checkout's platforms directory. Local Actions take precedence over Official
Actions. Platform sync/publish resolve the linked checkout and use its
actual Git origin. To publish from the Official developer checkout explicitly,
set WEBHELM_ACTIONS_HOME to that checkout; the existing review and real
ChatGPT delivery gates still apply.

### Editable HealAgent CLI templates

Use the Advance → Setup starter templates (Codex, Claude Code, Pi) or enter
a custom command with `{system_prompt}` and `{user_prompt}`. The runtime
adds the mandatory recovery contract to the system prompt and Action
context to the user prompt. The optional extra instructions are prepended to the user prompt; the system contract is runtime-owned. Legacy prompt preferences are preserved as user-level instructions.
Commands execute as argv, without a shell; the CLI returns one JSON result
or a single JSON code fence. Existing JSON argv/stdin adapters stay supported.
For per-Action overrides, pass a template string or a JSON object with
`template` and `instructions` to `--healagent`.

Prefer restricting the agent to the WebHelm Skill with read access to its
documentation and a single WebHelm code execution tool. Neo.app provides
such a scoped adapter. Implementations should bind execution to the borrowed
Session in the runtime; never let the model choose another Session. The
existing Session execution API is the common implementation boundary.
