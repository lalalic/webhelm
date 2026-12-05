# Runtime and Extension upgrades

The normal `webhelm upgrade` is an idle-gated, signed Runtime-only
replacement. It **must not** load/reload Chrome Extension, activate a Tab,
restart Chrome, or change the installed Extension release. Reuse the
existing `restart-state` policy: Workspaces with
`blockRuntimeRestart: false` (such as WeChat) are exempt when quiescent.
Do not replace that policy with a blanket `session_count > 0` check.

Use `webhelm engine status` to inspect separate Runtime/Extension selections.

## Explicit force

```sh
webhelm upgrade --force
webhelm engine switch rust RELEASE SHA256 --force
# For developers invoking the selector directly:
node scripts/rust-engine.mjs rust RELEASE SHA256 --force
```

`--force` skips Session, Queue, and restart-state readiness checks,
including when an older Rust daemon lacks the force handshake.
It can stop old Sessions, interrupt Queue work, and navigate browser Tabs.
It is **not** the zero-focus/no-navigation path. Never automatically use
force in a scheduled upgrade. It still requires a signed, verified release,
a matching Chrome owner/IPC lock, exclusive switch ownership, and rollback
fencing.

## Independent Extension update

Only update Extension when explicitly requested. The version-changing
Runtime-only path does not modify it.

```sh
WEBHELM_EXTENSION_UPDATE_APPROVED=1   node scripts/rust-engine.mjs extension RELEASE SHA256
# Extension-only updates never stop the Runtime or its active Sessions.
# --force is unnecessary for bypassing Runtime Session readiness.
node scripts/rust-engine.mjs extension RELEASE SHA256 --force
```

A normal Extension update stages verified files and calls
`chrome.runtime.reload()` directly, with **no** `Extensions.loadUnpacked`
refresh and no parking. **One-time v3.0.14 migration only:** verified,
non-active Extension-origin Idle Tabs are navigated to the stable per-Profile
loopback HTTP origin (configured by `idlePort` in `settings.json`; legacy Profiles retain 19481), retaining Tab and Group IDs;
subsequent reloads do not touch them. The Worker reload may still close
other Extension-origin pages. Check activation/focus, Tab and Group IDs,
Session continuity, and the HTTP ad-message bridge. A disposable Chrome
profile must have Developer Mode explicitly enabled; default OFF can
disable an unpacked Extension on its next reload.
For full implementation and E2E test instructions, read
`docs/rust-managed-engine.md` in the development repository.

### Resident Session continuity (v3.0.9+)

Normal Runtime upgrades inherit restart-tolerant single-tab Sessions with
the **same Session ID and Tab ID**, without calling `Page.navigate`.
The old Runtime must support this handoff; initial migration from 3.0.8
may still use its legacy shutdown. Never use `--force` to test continuity:
force deliberately bypasses this protection.


From v3.0.13, the Extension command uses a **separate** transaction that
does not stop, prepare, commit, or relaunch the Runtime. It reloads only the
existing MV3 worker through an independent Chrome CDP connection and checks
the new manifest version. It acquires the Runtime auto-update lock to avoid
concurrent hot swaps, but does not require the Session restart-state gate.
Chrome can still close extension-origin tabs during a reload.
