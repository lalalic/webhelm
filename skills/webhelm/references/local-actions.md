# Local Actions

WebHelm Core, its Action SDK and this authoring contract are public. Official site implementations ship as an independently signed, read-only JavaScript bundle. To create or repair site behavior yourself, install a Local Action; it overrides an Official Action of the same name without editing the bundle.

Create `~/.local/webhelm/platforms/example-site/manifest.yaml` and `actions/inspect.mjs`:

```yaml
platform: example-site
display_name: Example Site
description: Inspect the current page URL and title.
actions:
  inspect:
    path: actions/inspect.mjs
    title: Inspect current page
    description: Read the page URL and title.
    fields: {}
    output:
      type: object
      properties:
        url: {type: string}
        title: {type: string}
      required: [url, title]
```

```js
export async function run({helpers}) {
  const {url, title} = await helpers.page_info();
  return {url, title};
}
```

Use `webhelm platform list`, `webhelm platform profile example-site inspect` and `webhelm platform run example-site inspect --help` to inspect the contract. Test read-only behavior in a caller-owned Session, then stop only that Session. Declare exact inputs, output schema, optional credits, and a `verify({helpers,result,config})` export for Actions that invoke HealAgent. Never retry an uncertain write or bypass the browser Session boundary.

The public reusable helpers are in [Core Action SDK](https://github.com/lalalic/webhelm/tree/main/runtime/action-sdk): action context/timing, URL-based keep-alive and publish authorization. They can be imported from a trusted public SDK checkout or copied as MIT-licensed source into a Local Action package. Official builds consume this same source, not a private fork. Site-specific selectors, delivery workflows and recovery behavior remain Official or Local implementation details.

See the public [Action contract](https://github.com/lalalic/webhelm/blob/main/docs/action-contract.md), [Browser Helpers](https://github.com/lalalic/webhelm/blob/main/docs/browser-helpers.md), and [Queue integration](https://github.com/lalalic/webhelm/blob/main/docs/QUEUE_INTEGRATION.md). Keep secrets, user files and browser records out of source control.

## Optional Platform Action Helpers

Prefer composing general WebHelm Helpers and reusable semantic Platform
Helpers in Action code. Keep Actions mission-level, and share site
operations across Actions and Heal Agent rather than duplicating them.
For reusable semantic operations, share implementation functions within
the platform and export an `actionHelpers` object from each Action module
with only the operations relevant to its authority. Each definition has
`description`, `effect: "read" | "write"`, `outputSchema`, optional
`inputSchema` (closed empty object by default), and
`execute(context, input)`. Both schemas use the Action JSON Schema subset.
The deterministic Action and Heal Agent use `helpers.action.tools()` and
`await helpers.action.invoke(name, input)`. Recovery inherits the original
config and borrowed Session; general Helpers remain available if a
semantic Helper fails. Never return secrets or blindly retry a write.
See the complete [Platform Action Helpers contract](https://github.com/lalalic/webhelm/blob/main/docs/platform-action-helpers.md).
Each exported Helper must work independently of previous Helper calls:
own its navigation, state inspection, preconditions and postcondition;
report unmet business prerequisites without silently executing other
registered Helpers. Do not depend on shared mutable workflow state.
Test standalone invocation, including after a different Helper fails. Require a local-only native WebHelm browser acceptance case for each Helper; use signed-in Profiles explicitly, fresh owned Sessions, and verified automatic teardown even on failure. No authenticated live tests in CI; block writes without safe teardown.
This feature requires a supporting Runtime; existing Actions remain valid.

## Action responsibility (optional)

When an Action may hand off to HealAgent, describe the full mission in its
manifest rather than relying on the recovery checkpoint to define the goal:

```yaml
responsibility:
  objective: Return the requested page title.
  instructions: |
    Read the current page and verify the title.
  constraints: |
    Do not navigate or modify the page.
```

Place this object under the relevant `actions.<name>` entry. The objective
is required when the object is present; instructions and constraints are
optional nonempty strings, each limited to 8192 characters, as is the
objective. The Action profile and HealAgent receive the selected manifest's
responsibility. If omitted, recovery uses the existing description and
context. Specify the real authorized operations, target resources and
observable completion criteria. The declaration does not grant permission:
the caller's authorization, borrowed-Session limits and any narrower
execution checkpoint restrictions still apply. Use the same metadata for
JavaScript and TypeScript Actions. See [HealAgent](healagent.md).

## TypeScript authoring (optional)

Existing JavaScript Local Actions remain supported. To author in TypeScript, keep a separate source platform directory with `manifest.yaml` and `actions/inspect.mts`; use the same input fields/description metadata, but omit `output`. For example:

```ts
export async function run({helpers}: {helpers: {page_info(): Promise<{url: string; title: string}>}}) {
  const {url, title} = await helpers.page_info();
  return {url, title};
}
```

From your authoring project, install development-only dependencies (`npm install -D typescript@5.9.3 esbuild @types/node`), and run the public Core SDK's `node /path/to/webhelm/runtime/action-sdk/build-local.mjs SOURCE NEW_OUTPUT` (Core checkout must have `npm ci` installed). The build checks TypeScript and derives the return schema from the exported async function, emitting a normal JavaScript platform with `manifest.yaml` and `.mjs` actions. Inspect/test the new output before replacing a Local platform. It must be a fresh output directory; existing platforms are not overwritten. No TypeScript compiler is needed on the deployed device. Use explicit return types at dynamic browser boundaries; top-level `any`, void, or empty object returns are rejected. Existing input metadata remains in the manifest; it also carries descriptions, defaults, limits, and other constraints not represented by the return type.

An output contract verifies the JSON receipt, not an external side effect. `verify()` is only required for Actions which invoke HealAgent; do not auto-retry an unconfirmed write.
