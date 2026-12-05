# Managed engine switch (same-version release gate)

The Rust daemon now has an explicit `--managed RELEASE_ROOT` mode.
It borrows the positively identified running Chrome from the standard
WebHelm home, verifies the loaded Extension version, and binds the same
private IPC socket and lock as Node. It never launches, kills or reloads
that browser. Its policy process opens the legacy Queue database paths
and configuration-root Credits database, with the existing local and
registry pack layout. An unresolved running-generation receipt blocks
managed startup; no stale lock is automatically removed.

The selection-aware Node client reads engine-selection.json. The
default remains Node; a Rust selection identifies the verified release
root, version and pinned manifest SHA-256. A clean Rust exit is followed
by startup of the selected release on a subsequent CLI request, not
implicit fallback to Node. The independent startup journal blocks
ambiguous starts. The selected package is reverified before launch.

The explicit source operator command is:

```sh
node scripts/rust-engine.mjs status
WEBHELM_ENGINE_SWITCH_APPROVED=1 node scripts/rust-engine.mjs rust RELEASE SHA256
WEBHELM_ENGINE_SWITCH_APPROVED=1 node scripts/rust-engine.mjs node
```

Use only a selection-aware incumbent Node runtime of the same version.
The caller's Node executable and runtime entry are the Node rollback
target. The source operator script is not yet installed as a production
CLI. The existing production launcher and default engine are unchanged.

The transaction requires an idle healthy incumbent and an empty Queue
at preflight, checks the IPC owner PID, serializes against the npm
updater, writes a private switch journal, performs prepare/commit,
and waits for the old PID and IPC ownership to disappear. Rust starts
with a non-expiring activation hold. Its identity and Chrome health
must verify before releasing admission; scheduler, Keep Alive and
Extension control mutations share the gate. Known clean launch
failures roll back to the previous selection; ambiguous ownership or
cleanup preserves the journal and refuses takeover. The legacy npm
updater defers while a switch is in progress or Rust is selected,
including when Rust is stopped.

## Acceptance

The actual Chrome fixture uses a disposable HOME with standard
production directory layout, a separately launched real Chrome, and
real Node/Rust daemons on the same socket. It checks active-Session
deferral, Node-to-Rust and Rust-to-Node switch, identical Chrome PID,
legacy Queue idempotency records, Credits balance and successful paid
Action settlement, a real queued Action, and automatic rollback of
an integrity-valid fixture executable which exits before taking
ownership. No real wallet, login profile, or external message is used.
The failed release is deliberately created only inside the fixture.

## Open production gates

- A managed supervisor that safely handles abrupt Core/Worker exit
  without killing or stealing an independently owned Chrome.
- Cold startup when the managed browser is not running; current
  managed mode requires a verified existing browser.
- Actual production deployment of the selection-aware launcher,
  precise incumbent-version rollback and signed release distribution.
- Version-changing Extension/Runtime upgrades, and full management,
  commerce, statistics and long-running Keep Alive compatibility.
- Real three-node production acceptance, including home98 login.

No permanent production engine activation is authorized by this
document. The tested rollback is for a known clean launch failure;
it is not evidence that an arbitrary crash can safely recover.

## Verified Neo Master fixture receipt, 2026-12-04

The final arm64 release candidate (347 files, bundled Node 22.23.5)
passed all automated tests (18 Rust unit, 11 real Chrome E2E,
274 Node 22 and 274 Node 25) plus the managed-layout E2E.
The same isolated Chrome PID 73632 was retained across original Node,
Rust PID 73660, clean Rust CLI autostart PID 73676, Node PID 73693,
and failed-candidate rollback to Node PID 73711. Queue aliases
survived both directions, the actual fixture DOM delivery occurred
exactly once, and the seeded wallet balance changed from 3 to 2
only for the successful paid Action. The fixture was removed after
cleanup. The candidate was staged without activation:
`~/.local/share/webhelm/rust-releases/2.0.0-arm64-0c5ebd40ddb2e26a21f41c25`.
Manifest SHA-256:
`0c5ebd40ddb2e26a21f41c251c03dc5fd9da43c12e52ec384ff9f073ab5b7059`.
The actual production Node PID 95329 and Chrome PID 45286 remained
healthy, production Queue empty, WeChat Session unchanged.

## Managed Supervisor and clean cold startup

The selected Rust launcher now starts `--supervise --managed RELEASE`.
An independent supervisor flock covers the lifetime of both Core
generations. The managed browser must be outside the Core process
group. On a Core crash the supervisor kills and checks its own child
group while its leader PID remains reserved, then verifies that the
original browser still has the same PID, profile and listening port.
It validates the old private owner receipt and stale IPC socket, writes
a recovery fence before removing the old running receipt, and attempts
one new Core generation. The new generation consumes the recovery
receipt only after verifying its supervisor and Chrome identity. It
reclaims the Extension-managed workspace tabs before starting the
policy service. Old Session IDs and JS VM state do not survive.
A second supervisor is refused. An unresolved engine switch, a changed
Chrome identity, outstanding native Design Mode bindings, incomplete
recovery evidence or a second crash fail closed. General escaped
descendant and orphaned-popup cleanup, and Supervisor SIGKILL recovery,
are not proven. The active browser is not killed to recover Core.

A normally stopped selected Rust runtime may cold-launch Chrome when
its saved browser PID is gone and no process is using the same Profile.
The established Node Chrome-launch and extension-staging functions run
under the exclusive Rust IPC lock, with no browser debugger connection
in the bootstrap helper. The launched Chrome is detached from the
Core group. Rust verifies its PID, port, Profile and loaded Extension;
modern Chrome loads the staged Extension through the existing browser
CDP connection, and Chrome 138 uses the startup flags. The initial
profile directory must already exist. An ambiguous live Chrome PID,
incompatible profile state or failed launch is not bypassed. Engine
switch and crash recovery still require the original browser; they
cannot substitute a new one. The Chrome-138 cold path has not been
tested on home98. The test-only headless bootstrap flag is opt-in.

The isolated managed-layout E2E injects SIGKILL into an actual Core
with a CPU-bound Action Worker and a Policy child, verifies the old
group is empty, the supervisor and Chrome unchanged, the old Session
rejected, durable queue receipts and wallet retained, and a new
Session works. It then cleanly switches engines and exercises rollback.
After another successful Rust selection, the fixture cleanly stops
the daemon and Chrome, starts the selected runtime via the ordinary
CLI, and verifies that the new Chrome uses the same Profile and reads
localStorage previously written to a disposable file-origin document.
The earlier HTTP-origin navigation timed out before reaching cold
startup; the local-file fixture provides a repeatable browser-storage
check, not an authentication-restoration test. No production Profile
or Credits database is used in the fault injection.

The first recovery test exposed inherited activation-pause state.
Restart now drops that one-time environment flag only if the previous
engine-switch journal is absent. A successful follow-up test used
Core 79886 -> 79931, Supervisor 79884, Chrome 79848 unchanged.
The cold-start follow-up used Chrome 83354 -> 83744 with the same
profile and retained localStorage. Production deployment remains a
separate gate: integrate the selection-aware CLI and login launchers,
handle managed Supervisor/browser failure beyond the verified cases,
and test authenticated production/profile and cross-version updates.

Final regression: 18 Rust unit tests, 11 real Chrome E2E, and 274
tests each under Node 22 and Node 25 passed. The combined managed
fixture also rejected a competing supervisor, recovered Core
88436 -> 88481 with Supervisor 88435 and Chrome 88408 unchanged,
performed clean Rust restart and verified Node rollback, then
cold-started Chrome 88787 on the original Profile with retained
localStorage. The fixture cleaned its daemon and Chrome before
removing its private HOME. The staged arm64 candidate contains 348
files, bundled Node 22.23.5, and manifest SHA-256
`89550a9bdd10b41e0f205f693ab4395688f4d2a40768111fabfc12cf527b0a91`.
Staging does not activate it.

## CLI and LoginGuard acceptance

The production CLI exposes explicit engine status/stage/switch commands.
The managed Skill launcher uses the staged control CLI, never npm, when
an engine selection or switch journal exists. Same-version login Runtime
staging compares the complete bin/runtime tree. The generated LaunchAgent
command was executed with its actual environment in a disposable HOME
(no production launchd service installed). An initial cold-start failure
revealed that macOS lsof resides in /usr/sbin; absolute lsof lookup and
the LaunchAgent PATH were corrected. The final managed fixture passed
CLI staging and switch, guard health and cold start, npm update deferral,
Core crash recovery, rollback, and preserved browser storage and SQLite.
Full regression: 18 Rust, 11 Chrome E2E, 276 Node22 and 276 Node25.
Candidate: 2.0.0-arm64-61fd6b559420182d8b5957f14, 348 files.
Manifest SHA256: 61fd6b559420182d8b5957f14c4784f8bfffbc67dd573d2069eeb68b99a89821.

## Managed Supervisor loss while Core is alive

Managed Core must be launched by its actual supervisor with an explicit
expected parent PID and its own process group. It captures that PID
before startup, records it in the owner receipt, and reports the
captured identity (never a newly inherited parent). It checks parent
identity at startup and every 200 ms while serving. Loss of the parent
stops new IPC admission and enters the existing orderly shutdown path:
drain admitted requests and queue/keepalive work, stop Sessions, release
leases, shut down the policy service, and clear ownership only after
successful cleanup. The independent Chrome is preserved. LoginGuard
then starts the same selected release. Until the old ownership markers
are cleared, autostart continues to fail closed.

A real fixture kills the supervisor with SIGKILL after a trusted
zero-credit Action writes a marker proving it is executing in its
worker. The finite Action finishes; Core drains and releases the
Session, Worker and IPC ownership, and the generated LoginGuard
command launches a new supervisor and Core. The old supervisor
3046 and Core 3047 are replaced by 3084 and 3085; Chrome PID 2937
remains unchanged, zero old workers, queue receipt and wallet retained.
An earlier probe killed the supervisor before IPC admission and was
correctly refused; the corrected marker-based probe distinguishes
admitted work from unaccepted requests. The complete managed fixture
also passes normal switch, rollback, Core crash recovery and cold
startup, with no duplicate fixture delivery.

This is graceful orphan-Core recovery, not recovery of a simultaneously
dead supervisor and Core, a permanently hung Core, or a failed Chrome.
Uncertain cleanup still blocks takeover. No production launchd domain,
profile or wallet was changed during this fault injection.

## Final migration checkpoint: idle managed Chrome loss

If browser CDP closes while the managed Runtime has no admitted work,
no Session and no held lease, the Core fences admissions and drains
the scheduler and Policy service. Only after the recorded Chrome PID
is gone, the exact Profile has no live process, and there is no
unresolved engine switch does it clear the running receipt and exit
cleanly. The existing LoginGuard then starts the selected Rust release
and cold-launches Chrome on the same Profile. Disconnection alone
does not authorize browser replacement. Active or uncertain ownership
fails closed; this is not recovery of all arbitrary browser crashes.

Final real managed-layout test: idle Chrome 8409 was SIGKILLed.
LoginGuard recovered Chrome 8494, Core 8376 -> 8461, with the same
Profile, localStorage, durable SENT receipt and wallet balance.
The combined managed fixture passed same-version engine switch,
rollback, Core crash, Supervisor loss, clean restart, cold start and
idle Chrome loss. Final Rust regression: 18 unit tests and 11 real
Chrome E2E passed. Node runtime was unchanged in this last checkpoint;
the preceding complete Node 22/25 regression passed 276 each.
Candidate manifest SHA-256:
`eb604515d85b252644fbc9e5b740304ff8d8c3ca7551cb24f4ecb9a5323c0bfd`.

Migration closes as a locally verified release candidate, not a
production rollout. Actual production remains Node 2.0.0 with an
active WeChat Session. Version-changing signed distribution, production
activation, authenticated three-node acceptance, active-browser failure,
simultaneous Supervisor/Core failure and ambiguous ownership recovery
remain deferred release gates.


## Silent version upgrades

For a version-changing Rust-to-Rust cutover the original managed Chrome PID
is mandatory throughout activation and rollback. The verified upgrade bundle
advertises `extension_refresh: 1`. After the incumbent drains, the short-lived
Rust maintenance process owns the supervisor, runtime and IPC locks. It reuses
the Node staging implementation and the browser-level Extension load command
to update the existing stable unpacked directory. Legacy Chrome may reload its
own extension worker; if verification fails the transaction restores the
previous verified release or retains the journal, never restarts Chrome.
The new Core verifies the live Extension version and Chrome health before
releasing admission. Same-version content changes are covered too.
A legacy updater must be migrated using the new release's CLI, not its old
installed upgrade command.

In v3.0.7, the new verified helper is selected for Extension refresh. Before
committing the old Core, an independent read-only Chrome preflight rejects
active, loading, or non-idle WebHelm Extension pages. During a permitted
cutover, the exclusive helper temporarily navigates background WebHelm idle
tabs to a loopback-only neutral page, preventing Chrome's unpacked Extension
reload from destroying their native Tab and Group identities. It restores
their original URLs without activating any tab; a private journal covers
failed refresh and rollback. If the candidate helper is unstartable, the
verified incumbent helper performs the rollback. The new Core wakes a
sleeping Service Worker through CDP without creating an Extension Tab.
Real isolated Chrome E2E now asserts uninterrupted foreground focus,
visibility, original Tab IDs, Group IDs, tab ordering, and rollback. A
potentially visible Extension page causes a safe defer, not a reload.
Headless-only tests use mock-keychain/basic password store to avoid
macOS Keychain dialogs; production Chrome flags are unchanged. Cold startup remains available for a truly stopped
browser. Workspace restoration preserves the user's group expansion state.


### Runtime hot replacement versus Extension update (v3.0.8+)

Runtime replacement and Chrome Extension update are **separate transactions**.
A normal `rust-engine.mjs rust RELEASE SHA256` upgrades the verified Runtime
without calling `Extensions.loadUnpacked`, `chrome.runtime.reload`, staging
Extension files, or navigating/activating Chrome tabs. New Runtime startup
validates the **currently installed** Extension manifest version, which may
be older than the Runtime. The independent Extension owner is pinned in the
private `~/.config/webhelm/extension-selection.json` receipt on first swap;
subsequent Runtime upgrades never update that receipt or the installed
Extension folder.

The separate command is opt-in and must target a verified release with the
same version as the running Runtime:

```bash
WEBHELM_EXTENSION_UPDATE_APPROVED=1 node scripts/rust-engine.mjs extension RELEASE SHA256
```

This explicit Extension operation uses a version-verified, exclusive refresh
helper. Starting with v3.0.11, it stages the Extension at the existing
installed path, calls chrome.runtime.reload() through the installed worker,
and verifies the new worker's manifest. It no longer inspects Idle URLs,
parks Chrome Tabs or uses Extensions.loadUnpacked for updates.
Chrome may still invalidate extension-origin pages; live acceptance must
observe actual activation and focus events. The Runtime selection remains
unchanged by Extension updates.

Resident Session readiness follows the existing per-Workspace
`blockRuntimeRestart: false` policy, including WeChat. The upgrade
admission fence rechecks it before stopping the old Runtime. Starting
with v3.0.9, eligible quiescent single-tab Sessions retain their original
Session, native Tab, and URL via the explicit handoff receipt. Unsafe or
non-quiescent ownership is deferred; `--force` may still interrupt it.

`webhelm upgrade --force`, `webhelm engine switch rust RELEASE SHA256 --force`,
and `rust-engine.mjs rust RELEASE SHA256 --force`
explicitly bypass Session/Queue readiness and the `upgrade-prepare`
restart-state policy, as does `rust-engine.mjs extension RELEASE SHA256 --force`
for Extension-specific page checks. Force may terminate active work and
navigate or re-group tabs. It does not bypass release signature/hash
integrity, Chrome identity/lock validation, or upgrade rollback fencing.
The automatic hourly updater never uses force. The Skill reference
`skills/webhelm/references/runtime-upgrades.md` documents the commands.

### Quiescent resident Session handoff (v3.0.9)

An ordinary Runtime-only upgrade now preserves eligible single-tab Sessions
whose Workspace has `blockRuntimeRestart: false`. After the admission gate
establishes quiescence, the old Runtime writes a private, fsynced handoff
receipt containing Session ID, Workspace, Tab ID and Target ID. It drains
the worker **without** calling `Page.navigate`, closing the Tab, activating
the Group or reloading Extension. After exclusive process ownership moves,
the new Runtime verifies the same Chrome PID, target URL and leased Tab ID,
then attaches to the existing Tab and restores the original Session ID.

Sessions with pending effects, multi-tab or popup ownership, Design Mode,
local file resources, or a Workspace blocking restart are deferred. A
corrupt or mismatched handoff fails closed. An explicit `--force` skips
the handoff and may still interrupt Sessions or navigate browser Tabs.

The first upgrade **from a Runtime older than v3.0.9** cannot retrospectively
change that old Runtime's shutdown logic; only upgrades initiated by a
v3.0.9+ Runtime use the handoff protocol. The isolated test
`scripts/test-session-handoff.mjs` verifies Chrome/Group/Tab identity,
foreground focus/visibility events, continued Session ID and actual
helper execution after the cutover. Runtime-only updates never touch the
installed Chrome Extension.


### Direct Extension reload (v3.0.11)

The explicit Extension update path no longer inspects Idle page URLs, parks
Idle tabs on a localhost URL, invokes `Extensions.loadUnpacked` for a live
reload, or restores page URLs. It stages verified files at the existing
installed path and invokes `chrome.runtime.reload()` from the installed
MV3 worker, then checks the new worker's manifest version. Runtime-only
upgrades remain a separate operation and never reload the Extension.

**Chrome may close extension-origin tabs when the unpacked extension reloads.**
WebHelm does not promise those tabs remain alive simply because the reload
did not explicitly navigate them. The extension's normal startup workspace
reconciliation can create a replacement if a group was actually destroyed.
Track `chrome.tabs.onActivated`, `chrome.windows.onFocusChanged`,
foreground focus/visibility, Tab IDs, Group IDs and URLs to establish the
observed effect. Do not automatically activate any user tab afterward.


### Repeated handoff regression (v3.0.12)

The previous shutdown condition incorrectly required that the exiting Core
had **not** itself been restored from a prior handoff. It caused the next
ordinary upgrade to run `stop-all`, navigate a WeChat Session back to Idle,
and activate the Tab. Every normal upgrade must instead rely on the *current*
upgrade-commit signal and fresh session-handoff receipt. The isolated
`scripts/test-session-handoff.mjs` test now performs **two consecutive**
Runtime swaps and verifies the same resident Session ID, Tab ID, Chrome PID,
Group identity, and uninterrupted foreground focus.


### Extension reload without stopping Runtime (v3.0.13)

The explicit `rust-engine.mjs extension RELEASE SHA256` command no longer
calls `switchEngine()`, `upgrade-prepare` or `upgrade-commit`. It verifies
the signed target bundle and incumbent Runtime/Chrome ownership, serializes
against Runtime updates via `auto-upgrade.lock`, then stages the Extension
at the known installed directory. A separate CDP connection requests
`chrome.runtime.reload()` from the MV3 worker, checks the new manifest
version, and atomically pins the independent Extension release receipt.
The old Runtime, its Sessions, Chrome process and foreground user tab are
never stopped or explicitly navigated. If reload fails, the previous verified
Extension files are restored and reloaded. An uncertain rollback retains a
private journal for manual recovery.

Chrome may independently unload extension-owned pages during reload;
this is distinct from WebHelm actively navigating them. Live acceptance
must check focus/activation events and the actual Tab/Group state.


### Persistent Idle Pages (v3.0.14)

The Rust managed Runtime serves a strict allowlist of Idle/Lease HTML, JS,
SVG and locale resources at the fixed loopback origin
the configured loopback origin (legacy Profiles retain port 19481). It exposes no Chrome-management RPC endpoint;
HTTP methods other than GET/HEAD are rejected, static assets are no-store,
and cross-origin framing/scripts are restricted. Runtime handoff preserves
this URL; transient listener restarts do not navigate a Chrome Tab.

The **first** explicit Extension update from a legacy
`chrome-extension://.../helm.html?role=idle` page migrates each verified,
**inactive** Idle Tab to the new HTTP origin without changing Tab ID or Group
ID. It refuses active/loading/ambiguous tabs, records the old URL, and can
roll the migration back if the Extension transaction fails. Subsequent
Extension reloads neither park nor navigate Chrome tabs and never rebuild
an intact Workspace. Lease identity URLs use the same independent origin;
Workspace URL parsing accepts both URL formats during migration.

The HTTP page's advertising functionality talks to the Extension via
`externally_connectable`. The Extension's `onMessageExternal` authorizes the
exact sender URL, Tab ID, configured Workspace and Group title before
handling only the allowlisted ad messages and remote commerce requests.
No general browser-control API is exposed. The browser profile must allow
unpacked extensions (Chrome Developer Mode ON): a fresh headless profile
with Developer Mode OFF can temporarily load an unpacked Extension but
**disable** it on a subsequent reload (`unsupportedDeveloperExtension`).
The isolated E2E explicitly configures Chrome Developer Mode via its
`chrome://extensions` control before testing reloads.

Acceptance: `scripts/test-silent-upgrade.mjs` checks the one-time Idle URL
migration, stable foreground focus/Tab/Group identities, HTTP page assets,
functional authenticated ad-message bridge, and **two successive** direct
`chrome.runtime.reload()` calls without `Extensions.loadUnpacked`, parking,
or browser Tab activation. `scripts/test-session-handoff.mjs` separately
verifies two consecutive Runtime swaps with the same resident Session.
