# Profile Vault

Each WebHelm Profile has its own Vault of named values the user keeps there,
such as an email, a phone number or a password. The user adds,
changes and deletes entries only in **Extension Advance → Vault** of that
Profile's Chrome. Agents and Actions see entry names, titles and sites, never
values, pick the entry a field needs, and ask `secure_fill({vault, selector})`
to type it. Sites are optional: an entry with sites fills only there, one
without fills on any HTTPS page, since the same email or phone is used on
many sites. Listing sites is the safer choice for passwords, because a
look-alike page cannot then receive them.

## Why an encrypted file with its key in the Keychain

Three places were compared.

| Option | For | Against |
| --- | --- | --- |
| macOS Keychain item per entry | OS-encrypted, locked when the user logs out | macOS only; listing names and sites means a process per item; per-Profile grouping and renames are awkward; any process of the same user can read an item `/usr/bin/security` created |
| Extension storage (`chrome.storage.local`) | Lives next to the Advance UI | Stored as plain LevelDB in the Chrome Profile folder; the daemon would still have to fetch values over CDP to type them; any extension page code could read it |
| **Encrypted file per Profile, key in the Keychain (chosen)** | One AES-256-GCM file per Profile with names, sites and values all encrypted; the key is kept apart from the file (macOS login Keychain, elsewhere a 0600 key file in the Profile's config folder); fast listing and atomic saves; works on every platform | Same-user processes that can run `security` can still get the key |

The chosen design keeps the useful part of the Keychain (the key is not in
the Profile's folders, so copies, backups, `grep` or `cat` of
`~/.local/webhelm` show only ciphertext) and avoids its costs. Extension
storage was ruled out because it is plain text on disk.

No option stops a program that runs as the same OS user with a shell: it can
read the Keychain or drive Chrome's debugging port. The Vault's guarantee is
that WebHelm itself never hands a value to an agent: no Helper, CLI command,
IPC call, log or Action result returns one, and no agent-reachable path
writes the Vault.

## Layout

- `<local>/vault/vault.json` (directory 0700, file 0600): `{version, id, iv,
  tag, data}`. `id` is random; it names the key and is the cipher's
  associated data, so a Profile rename keeps its Vault.
- Key: Keychain service `WebHelm Vault`, account = `id` (written through
  `security -i` stdin, never on a command line). Elsewhere, or with
  `WEBHELM_VAULT_KEYSTORE=file`, `<config>/vault.key` (0600).
- Deleting a named Profile also removes its Vault key.

## Saving from Advance

The Advance page seals a typed value before it leaves the page: AES-256-GCM
under a fresh key, wrapped with RSA-OAEP (SHA-256) to a key pair that exists
only in this daemon's memory (its public key rides on the daemon's mailbox
poll). The Extension mailbox, `chrome.storage.session` and any error carry
only ciphertext, and `status()` never returns it. Requests are accepted only
from a user-owned Advance tab with a trusted click, and the Extension refuses
an Advance page opened in a tab a Session owns, as for Profiles and
Workflows. Leaving the value empty while editing keeps the saved value; the
page never shows a value again.

## Filling

```js
await vault_entries();               // [{name, title?, sites, anySite, subdomains, kind, ...}]
await secure_fill({vault: 'example-login', selector: '#password'});
// {filled: true, vault: 'example-login', kind: 'secret'}
```

- With sites listed (up to 20), the page must be one of them: the exact
  origin, or with "Also their subdomains", a host under one on the same
  scheme and port. With none, any HTTPS page. Sites are HTTPS, or http on
  localhost for development.
- `secret` entries go only into a password or `autocomplete="one-time-code"`
  input; `text` entries may also go into a single-line text input, which is
  then drawn masked. The field must be visible, enabled and empty.
- The field is marked so snapshots report `[value=REDACTED]`.
- After a fill, `js`, `js_in_frame` and custom Helper CDP are refused in the
  whole Session until that page navigates (a submitted form, `goto_url`) or
  its tab closes, so a Session cannot read the value back, also not through
  another same-origin tab. Clicks, snapshots and screenshots still work.
- An unacknowledged insert is checked by a boolean only and never retried.

`webhelm vault list [--profile NAME]` prints the same names, titles and
sites. There is no command to add, change or delete an entry.

Agreeing to terms is not a Vault entry. A stored yes would let an agent
accept any site's terms unseen, so agreements stay a per-agreement step
(`require_user_agree` after the user's yes).
