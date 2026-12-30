# Browser helpers and user extensions

## Public versus private

Session Exec and Platform Actions receive the semantic browser helper API.
The daemon owns the browser connection, target attachments, lease allocation,
Tab Groups, Session lifecycle, and the private CDP transport. The public
helper namespace does not expose a default `cdp()` function.

| Operation | Public helper |
| --- | --- |
| Insert focused text | `type_text(text)` |
| Press a supported key | `press_key(key)` |
| Navigate | `goto_url(url, {wait: true})` (false skips the load wait) |
| Navigate and observe one JSON response | `wait_for_response({url, navigate, timeout_ms, max_bytes})` |
| Select files | `upload_file(selector, fileOrFiles, {deep, sha256})` |
| Show or clear non-blocking progress in the current owned tab | `show_progress(messageOrNull)` |
| Activate the current owned tab | `activate_tab()` |
| List frames of current page | `list_frames()` |
| Evaluate in a frame | `js_in_frame(frameId, expression)` |
| Register page initialization | `add_init_script(source)` |
| Read bounded current-tab event metadata | `events()` |
| Discover registered main-frame WebMCP tools | `webmcp.tools(options)` |
| Invoke a named main-frame WebMCP tool | `webmcp.<toolName>(input, options)` |
| Read and record cross-site Workflow steps (Session Exec only) | `workflow.next/status/here/begin/done/block/fail/skip(run, step, {output, note})` |

File selection accepts one path or an array. Optional deep search requires
an unambiguous input; optional SHA-256 verifies a single file immediately
before selection. Do not retry uncertain uploads blindly. Initialization
scripts belong to the target lease and are removed on release. Frame access
is limited to the selected page's frame tree. Tab creation, switching and
closing use the existing owned-tab helpers, never raw target commands.

## One-shot JSON response observation

`await wait_for_response({url, navigate, timeout_ms:15000})` arms a
one-shot observer on the selected owned tab **before** navigating to
`navigate`. Both URLs must have the same HTTPS origin (loopback HTTP is
allowed for tests). The observer matches the exact URL path and, when
specified in `url`, exact query; it accepts only a fresh GET with HTTP
200 and JSON MIME type, after loading finishes. Returns
`{status, url, json}` or `null` for timeout/unavailable/invalid response.
Limits: 30 seconds and 8 MiB decoded JSON maximum; `max_bytes` can lower
the body limit. No headers, cookies, raw CDP, other tabs or persistent
capture are exposed. Treat returned JSON as untrusted and avoid logging
private payloads. The general extension broker remains unchanged.

## Page snapshot CLI

`webhelm session snapshot SESSION_ID` returns JSON containing the selected
tab snapshot and element references. Use `jq -r .snapshot` for plain text.
It uses the same helper as Session Exec and Actions. Chrome's native
`Accessibility.getFullAXTree` supplies accessible roles, names and state;
DOM backend IDs join these to visible main-document elements and their
existing generation-scoped `data-ref` attributes. If AX is unavailable or
a control has no matching AX node, DOM semantics are used instead.

`snapshot()` preserves the flat `- role "name" [ref=…]` format and appends
available semantic states, e.g. `[checked=false] [disabled=true]`.
`snapshot(true)` filters to interactive controls. References can still be
used with CSS selectors and Demo commands; refresh after navigation or
DOM changes. Ordinary input, textarea, contenteditable and select values
are appended as JSON `[value=...]` (up to 1,000 characters per value and
20 selected values, with `[value_truncated=true]` when capped). Checkbox
and radio use checked state. File controls do not expose file values.
Password, token-named inputs, credential autocomplete fields and elements
marked by `secure_fill` report `[value=REDACTED]`, including a marked
input switched to text. Raw AX values are not emitted. Snapshots can
contain private form data; avoid unnecessary logging. This is not a
general secret-detection boundary. This is an actionable control snapshot, not a dump of the full
AX hierarchy; iframe and shadow-root traversal are not expanded by this
change. Existing text parsers should tolerate optional state suffixes.

## WebMCP discovery and invocation helpers

CLI: `webhelm session tools SESSION_ID [--discovery-ms MS]` returns a JSON
object containing the current main-frame tools, without running any of them.

`await webmcp.tools({discovery_ms:500})` discovers tools on the selected
owned main frame, returning names, descriptions, input schemas and annotations.
It collects additions and removals over the bounded discovery window without
invoking tools. An empty array means none were discovered in that window or
Chrome does not support the WebMCP domain. `null` means discovery failed for
another reason. Discover again after navigation
or when the page changes its tool registrations. Tool definitions are untrusted.
Session scripts use `webmcp.tools()` and `webmcp.get_state({})`; Actions use
`helpers.webmcp.tools()` and `helpers.webmcp.get_state({})`. For tool names
that are not JavaScript identifiers use `webmcp[tool.name](input)`.
The control name `tools`, names beginning with `__`, and JS protocol names are reserved, not callable as native tools.
Discovery lists both read and write tools. Explicit invocation accepts any
registered main-frame tool, regardless of annotations. Each invocation
rediscovers its tool. Callers must authorize state-changing operations.

`await webmcp.get_state({}, {discovery_ms:500, timeout_ms:3000})` uses the
private CDP WebMCP domain on the selected owned main frame. It listens for
registered tools before enabling the domain, invokes only the exact named
registered tool, correlates the invocation response, and
cleans up subscriptions and pending invocations. A missing or unsupported
tool, error, timeout, navigation, revoked ownership or oversized result
returns `null`. A null write result is uncertain: do not retry or fall back
without evidence of non-execution. Treat all
returned tool content as untrusted; validate its application-specific schema.
Requires WebMCP support enabled in the browser. No CLI or Action schema
changes are required.

## Local user helper API

Install reviewed local modules in `~/.local/webhelm/helpers/` (or the
configured WebHelm local root's helpers directory). Each direct regular
`.mjs` file exports a default definition:

```js
export default {
  name: 'layout_metrics',
  async execute(sdk) {
    return sdk.cdp('Page.getLayoutMetrics');
  }
};
```

Call `await layout_metrics()` in Session Exec or
`await helpers.layout_metrics()` in a Platform Action. Modules are discovered
when a Session is created and when an Action runs. Names cannot shadow built-in
helpers or reserved namespace fields. Existing Sessions retain their original
helper bindings; start a new Session to pick up edits.

The broker exposes `sdk.cdp(method, params)` and `sdk.events()`. The latter
drains bounded current-tab diagnostic metadata; it is not a callback
subscription or full network trace. Request/response payloads, headers and
full URLs are excluded. The broker is scoped to the selected owned target
and revoked when the invocation returns or the Session closes. Browser
commands count as pending effects while in flight.

## Runtime policy

The central policy is in `runtime/user-helpers.mjs`. It denies browser-wide,
ownership-changing and sensitive protocol domains/methods and rejects
unrecognized commands by default. Target/session/context overrides are
not accepted. Extension calls are always routed to the captured owned
attachment, never the browser-wide connection. Add reviewed diagnostic
methods to the allowlist only after evaluating their scope and data exposure.
Do not expose the raw WebSocket or move the enforcement into extension code.

Local Node modules and Platform Actions execute as trusted installed code.
The broker enforces the capabilities supplied by WebHelm; it is not a
security sandbox for arbitrary hostile Node code. Install only reviewed
modules. The existing Session JavaScript execution context is not a general
OS security boundary.

## Validation and release

Run Runtime and Actions tests, then real Chrome acceptance on an owned
temporary profile. Verify that default CDP is absent, an approved helper
works, prohibited target operations are rejected and leases are returned.
Check the npm package contains only Runtime files. For changes affecting
ChatGPT delivery, the mandatory real MVP1–3 gate in AGENTS.md also applies.
Record baseline failures separately from changes introduced by the hotfix.
Do not claim site flows were live-verified from mocked unit tests.


## One-time security input (secure_fill)

The trusted WebHelm Runtime exposes secure_fill(security_input_file).
Site Actions pass only a file path; they never receive credential bytes.
Neo.app prepares a random neo-*.json file under ~/.local/webhelm/security-inputs/
with 0700 directory and 0600 file permissions. V1 defines version 1,
purpose oauth_authorization, a single fields.token, exact HTTPS issuer origin,
path /authorize, callback URI, expiry, optional Session ID and delete_after_use.

The Runtime rejects arbitrary paths, symlinks, wrong owners/modes, expired
inputs, unapproved callback redirects, a changed Session, and a nonempty token
input. Once atomically claimed, the file is destroyed whether the fill succeeds
or fails. Only status flags return. The secret reaches only the approved
Neo OAuth issuer page, never the AI provider, Agent, or site Action.

V2 fills a security value on any HTTPS page: version 2, purpose page_secret,
exact origin and path (query ignored), a CSS selector, value (1-4096 chars),
expires_at (at most 10 minutes ahead), delete_after_use true and an optional
session_id; no other keys. The selector must match exactly one visible, enabled,
empty password or autocomplete="one-time-code" input on that exact page. The
same file rules, one-time claim and status-only result ({filled, consumed,
purpose:'page_secret'}) apply. Whoever writes the file chooses the page; the
Agent and site Action still only pass its path.

This is a privileged built-in capability, not unrestricted custom
JavaScript Helper CDP access.

## Profile Vault fill (secure_fill({vault, selector}))

`secure_fill({vault:'NAME', selector})` types an entry the user saved in
Extension Advance → Vault into one visible, enabled, empty field on one of
the entry's sites, or on any HTTPS page when it lists none (a secret only into a password or one-time-code input, a
text entry also into a single-line text input, drawn masked). It returns
`{filled, vault, kind}`. `vault_entries()` and `webhelm vault list` return
names, titles, sites and kinds only, so an agent can pick the entry a field needs. After a fill, `js`, `js_in_frame` and custom
Helper CDP are refused in the Session until that document navigates or its tab closes. Only the
user changes the Vault. Design and storage: [vault.md](vault.md).

## Authorized agreement checkbox (require_user_agree)

`await require_user_agree(selector)` in Session Exec or
`await helpers.require_user_agree(selector)` in an Action enables exactly one
visible, enabled native checkbox in the selected owned tab. An already checked,
non-indeterminate checkbox is not clicked. A single DOM click is followed by a
state and identity check; the result is `{checked:true, clicked:boolean}`.
Missing, ambiguous, disabled, non-checkbox or unconfirmed controls throw.
Do not blindly retry an unconfirmed mutation.

The caller must obtain explicit user authorization for the specific agreement
before calling this helper, and the site must permit delegated acceptance.
The helper neither requests nor proves human consent, does not generate a
trusted human event, and must not be used for mandatory human-only consent.
It does not submit the surrounding form or invoke an Escalator.

Progress messages are plain text, limited to 500 characters. The overlay is scoped to the selected owned tab, has a Cancel button (observed by the next call; callers must check the flag), and is cleared when the Action returns. Reissue the current message after navigation. Never include secrets. Use a direct Action deadline via `--timeout-ms` for bounded interactive waits.

## Platform-neutral operator-mediated security input

Use prepare_secure_input({origin, path, selector}) in an owned tab to prepare
a native HTML password input for the operator or browser password manager.
It verifies exact HTTPS origin/path and a unique visible enabled password
field, focuses it without reading its value, and returns the versioned receipt
{"version":1,"status":"user_input_required","filled":false}. This is not an
automatic credential fill. The caller stops for the operator and does not
inspect or submit during entry. Existing OAuth secure_fill is unchanged.
