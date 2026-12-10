# Platform Action Helpers (v1)

Platform authors may share semantic operations between multiple public
Actions and expose selected operations to HealAgent. A Helper is an
implementation detail, not a public Action, WebMCP tool, or page script.
Core knows nothing about platform-specific objectives. Helpers are optional.

## Preferred Action design

Actions should compose two layers: **WebHelm Helpers** (generic browser
primitives and Session operations) and **Platform Helpers** (reusable,
semantic site operations). Prefer existing WebHelm Helpers over raw
page scripts where possible. Extract platform-specific navigation,
state inspection, mutations and verification into shared functions
when useful to more than one Action or to recovery. Keep public Actions
thin and focused on orchestration, authorization and the final receipt.
Expose independently useful Platform Helpers for HealAgent rather than
forcing it to reproduce the same site logic. Do not create trivial
wrappers around every browser primitive or a parallel recovery-only
implementation. Use general Helpers to adapt when a Platform Helper fails.

## Export contract

Export an `actionHelpers` object from the selected Action module (Local or
Official). Re-export a subset of shared platform definitions where needed.
The same implementation can be called directly by deterministic Actions
or through the registered interface; never duplicate site logic for healing.

```js
// helpers/account.mjs — shared within the platform
async function inspectAccount({helpers, config}) {
  // Navigate/inspect the exact configured account; return verified state.
  const page = await helpers.page_info();
  return {url: page.url, name: config.account};
}

export const inspect_account = {
  description: "Inspect the configured account; read only",
  effect: "read",
  inputSchema: {type: "object", properties: {}, additionalProperties: false},
  outputSchema: {
    type: "object",
    properties: {url: {type: "string"}, name: {type: "string"}},
    required: ["url", "name"],
    additionalProperties: false
  },
  execute: inspectAccount
};
```

```js
// actions/check-account.mjs
import {inspect_account} from "../helpers/account.mjs";
export const actionHelpers = {inspect_account};

export async function run({helpers}) {
  try {
    return await helpers.action.invoke("inspect_account");
  } catch (error) {
    return await helpers.ai.healagent({error, context: {step: "inspect"}});
  }
}
export async function verify({helpers, config, result}) {
  const observed = await inspect_account.execute({helpers, config});
  return result.url === observed.url && result.name === observed.name;
}
```

- Names are lowercase snake_case (letter first, up to 64 characters).
  Maximum 64 Helpers; description is required (up to 2,000 characters).
- Each definition has `description`, `effect` (`read` or `write`),
  `outputSchema`, and `execute(context, input)`. Optional `inputSchema`
  defaults to a closed empty object. Both schemas use the Action output
  contract's supported JSON Schema subset; input must be an object.
  Metadata, arguments and results must be JSON, each limited to 64 KB.
- Runtime validates schema declarations before normal Action execution,
  and validates input and output for every registered invocation. Exported
  metadata contains no executable implementation. Effect labels describe
  behavior; they are not authorization or a substitute for code review.
- Execution receives the original Action config, current Session browser
  helpers and log callback. Do not take target identity, endpoints,
  credentials, security-input paths, or authorization from agent input
  when they already belong to the original config. Use trusted secure
  input mechanisms; return redacted evidence only.
- Bind each operation to the authorized target and verify preconditions
  and postconditions. Prefer independently callable, cross-document
  operations that locate their own UI. Do not rely on page-local globals
  or the deterministic Action's stack. Same borrowed Tab only during
  recovery; no new/switch/activate/close Tab, nested Action, billing,
  or nested HealAgent. Direct internal functions can call one another;
  do not call another registered Helper recursively.
- For writes, require explicit authorization from the original Action.
  Prefer idempotent reconciliation. If outcomes are ambiguous, expose
  `effect: "unknown"` in a structured receipt (or throw); never silently
  repeat. Use explicit unsupported/unknown results for unavailable features.
- Public Actions remain mission-level entry points with their own schema,
  authorization, billing, and verification. Platform adapters may share
  a common interface and orchestration across sites. Export only the
  operations appropriate to each Action, not the entire platform module.

## Recovery API

The handoff includes `action_helpers` (array of names, descriptions, effect
labels, input/output schemas); old Actions supply an empty array.
During recovery, in the original borrowed Session:

```js
await helpers.action.tools()
await helpers.action.invoke("inspect_account", {})
```

Both calls are also available to the exporting deterministic Action.
During recovery the namespace is only usable inside an active borrowed
Session exec. It survives navigation and expires after recovery; it does
not register WebMCP or expose tools to unrelated Sessions/Actions. Helpers
run in the same worker with the original config, sequentially per
invocation. An expired lease or unknown name fails. Always await calls.
The existing recovery deadline, Tab restrictions, original result schema,
and independent verifier remain authoritative. No Helper directly
completes the original Action.

## Tests and rollout

Test valid/invalid inputs and outputs, missing/unsupported Helpers,
uncertain writes, cross-document navigation, recovery fallback, and scope
revocation. Use a disposable browser fixture before real-site validation.
Old Actions need no changes; use the namespace only with a supporting
Runtime. The `action` namespace is reserved; rename any conflicting
custom user helper. The Node Runtime implements this optional contract; other
engines must implement equivalent scope and verification before use.
