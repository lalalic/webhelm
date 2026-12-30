# Secure input and consent

Never put a password, one-time code or key in chat, Session code, Action
source or logs. Use one of these Helpers instead.

## secure_fill({vault, selector}): fill a Vault entry

Each Profile has a Vault the user fills in Extension **Advance → Vault**:
named values such as an email, a phone number or a password. List the
entries, pick the one a field needs by its name and title, and ask WebHelm
to type it. You never see values:

```js
const entries = await vault_entries();   // or: webhelm vault list [--profile NAME]
// [{name:'work-email', title:'Work email', sites:[], anySite:true, kind:'text'},
//  {name:'taobao-login', title:'Taobao password', sites:['https://login.taobao.com'], anySite:false, kind:'secret'}]
await secure_fill({vault: 'work-email', selector: '#email'});
// {filled: true, vault: 'work-email', kind: 'text'}
```

- An entry with sites fills only on those (and their subdomains when the
  user allowed them); one with no sites (`anySite`) fills on any HTTPS page.
- A `secret` goes only into a password or one-time-code input; a `text`
  entry may also go into a plain text, email, phone or URL input.
- The field must be one visible, enabled, empty input.
- After the fill, `js` and `js_in_frame` are off in the Session until that
  page navigates or its tab closes. Submit with `click`, then continue on the next page.
- If the entry you need is missing, or not for this site, ask the user to
  add it (or the site) in Advance → Vault of the right Profile. You cannot add, change or delete entries, and the
  user should never paste a secret into chat. Agreeing to terms is never a
  Vault entry: use `require_user_agree` after the user's yes to that agreement.

## secure_fill(file): fill a one-time secret file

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
