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

## Mandatory independence

Every exported Action Helper must be independently callable from any
starting document in the original authorized Session, including after
another Helper failed or partially completed. Its only required inputs are
the bound Action context and its own declared input. It must not require
another registered Helper to have run first, share mutable workflow
state, depend on a previous page/DOM reference, or invoke another
registered Helper or Action. It may reuse private stateless implementation
functions and general WebHelm Helpers. This does not extend the original
Session lease or permit bypassing authentication or consent.

Each Helper must locate or navigate to its own target, inspect current
state, validate authorization and semantic preconditions, perform its own
operation, and verify its own postcondition. Independence does not remove
real business prerequisites: if a connector must exist before it can be
connected, the connect Helper must detect its absence and return an
explicit unmet-precondition result, not silently create it or assume the
create Helper already ran. A write already satisfied should return
verified success without repeating the mutation. Unknown effects require
reconciliation before any retry. A Helper must not take over orchestration
or perform unrelated writes to satisfy missing prerequisites.

Actions and HealAgent own sequencing and decide how to satisfy missing
preconditions. They may invoke any suitable authorized Helper directly,
without replaying earlier steps. An ordinary Helper failure must not prevent other
Helpers from being invoked while the Session remains valid; recovery may use general WebHelm Helpers to
replace the failed operation. Document preconditions, postconditions,
unsupported states and uncertain effects in the individual Helper contract.

## Export contract

Export an `actionHelpers` object from the selected Action module (Local or
Official). Re-export a subset of shared platform definitions where needed.
The same implementation can be called directly by deterministic Actions
or through the registered interface; never duplicate site logic for healing.

```js
// helpers/page.mjs — shared within the platform
async function inspectPage({helpers, config}) {
  // Example: inspect an authorized, configured page from any starting page.
  if ((await helpers.page_info()).url !== config.url) {
    await helpers.goto_url(config.url);
  }
  const page = await helpers.page_info();
  if (page.url !== config.url) throw Error("Configured page not reached");
  return {url: page.url, title: page.title};
}

export const inspect_page = {
  description: "Inspect the configured page; navigate if needed; read only",
  effect: "read",
  inputSchema: {type: "object", properties: {}, additionalProperties: false},
  outputSchema: {
    type: "object",
    properties: {url: {type: "string"}, title: {type: "string"}},
    required: ["url", "title"],
    additionalProperties: false
  },
  execute: inspectPage
};
```

```js
// actions/check-page.mjs
import {inspect_page} from "../helpers/page.mjs";
export const actionHelpers = {inspect_page};

export async function run({helpers}) {
  try {
    return await helpers.action.invoke("inspect_page");
  } catch (error) {
    return await helpers.ai.healagent({error, context: {step: "inspect"}});
  }
}
export async function verify({helpers, config, result}) {
  const observed = await helpers.page_info();
  return observed.url === config.url &&
    result.url === observed.url && result.title === observed.title;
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
  and postconditions; follow Mandatory independence above. Same borrowed
  Tab only during recovery; no new/switch/activate/close Tab, nested Action, billing,
  or nested HealAgent.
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
await helpers.action.invoke("inspect_page", {})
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

The independent Action verifier receives optional `helperReceipts`, a
Runtime-owned map of the latest schema-validated result for each Helper
invoked during this borrowed recovery. It is not supplied by the agent,
is cleared after verification, and is not available as workflow state to
Helpers. Use it only as corroborating evidence of operations which
independently verified their external results. Compare it against the
candidate and independently recheck relevant external state. A fabricated
candidate or missing evidence must fail closed; never repeat an ambiguous
write to verify it. This is optional for legacy verifiers. Normal Actions
can check `helpers.ai.available === true` before handing off a safe failure.

## Tests and rollout

Test each Helper independently (no preceding Helper calls), from an
unrelated starting document and after another Helper failed. Cover unmet
preconditions, already-satisfied state, valid/invalid inputs and outputs,
missing/unsupported Helpers, uncertain writes, cross-document navigation,
recovery fallback and scope revocation. Use a disposable browser fixture
before real-site validation.

Require an independent WebHelm-native live-browser acceptance case for
every exposed Helper. Authenticated provider acceptance runs only on a
local signed-in WebHelm Profile, explicitly opted in by a maintainer; never
put provider credentials or live authenticated tests in CI. Use a freshly
acquired owned Session for each case and invoke the actual registered
implementation. Do not replace the Runtime with Playwright or duplicate
Helper logic in tests.

Every local acceptance run must exercise every read-only Helper for the
selected platform, including runs filtered to a modifying Helper. Make
read-only acceptance the default. Run modifying Helpers only through an
explicit happy-path test with disposable fixtures and verified teardown.
Check each write's actual business precondition, successful receipt, and
independent postcondition; a no-op or already-satisfied state is not proof
of a successful mutation. Missing-prerequisite tests are supplemental, not
positive acceptance. A blocked happy path must remain explicitly
incomplete rather than reporting full acceptance.

Every live test must automatically release its own Sessions and child tabs
and remove its temporary files/registrations in a finally path. For writes,
establish exclusive ownership of disposable fixtures before mutation,
restore settings and delete only test-created artifacts, then independently
verify teardown. If cleanup is uncertain, fail the test, retain a private
redacted reconciliation journal, and do not retry uncertain writes.
Never run a positive write test without an implemented safe teardown.
A skipped/blocked or negative prerequisite case does not constitute
positive-path acceptance.
Old Actions need no changes; use the namespace only with a supporting
Runtime. The `action` namespace is reserved; rename any conflicting
custom user helper. The Node Runtime implements this optional contract; other
engines must implement equivalent scope and verification before use.
