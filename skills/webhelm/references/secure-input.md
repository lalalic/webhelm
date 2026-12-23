# Secure input and consent

Never put a password, one-time code or key in chat, Session code, Action
source or logs. Use one of these Helpers instead.

## secure_fill(file): fill a secret without seeing it

A trusted local program (Neo.app or the owner) writes a private one-time
file `~/.local/webhelm/security-inputs/neo-<random>.json` (directory 0700,
file 0600). The Agent passes only the path:

```js
const r = await secure_fill('/Users/me/.local/webhelm/security-inputs/neo-....json');
// r = { filled: true, consumed: true, purpose: 'page_secret' }
```

Version 2 (`page_secret`) works on any HTTPS page:

```json
{ "version": 2, "purpose": "page_secret",
  "origin": "https://example.com", "path": "/signup",
  "selector": "#password", "value": "<secret>",
  "expires_at": "<ISO time, at most 10 minutes ahead>",
  "delete_after_use": true, "session_id": "<optional>" }
```

The Runtime fills only when the current page has that exact origin and path
and the selector matches one visible, enabled, empty password or
`autocomplete="one-time-code"` input. The file is claimed once and destroyed
whether the fill succeeds or fails; only status flags return. Version 1
(`oauth_authorization`) is Neo's OAuth code flow and is unchanged.

## prepare_secure_input({origin, path, selector}): hand the field to the user

Focuses the password field on a visible HTTPS page and returns
`{status: 'user_input_required', filled: false}`. Stop and let the user or a
password manager type; do not read the value.

## require_user_agree(selector): consent checkbox

Ticks exactly one visible, enabled native checkbox. Call it only after the
user explicitly agrees to that specific checkbox in the current run; plan
approval is not consent. It never submits the form.
