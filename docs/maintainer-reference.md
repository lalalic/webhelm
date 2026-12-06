# WebHelm maintainer reference

For installation and everyday use, see the [user README](../README.md). This reference preserves the previous technical README; current source, CLI help and release-specific documentation take precedence where implementation details have changed.

[WebHelm](https://github.com/lalalic/webhelm) is a Rust browser Runtime with a JavaScript CLI, Action Workers, and agent Skill for a visible, managed Chrome instance. One Runtime daemon controls CDP, persistent JavaScript browser Sessions, Chrome Tab Groups, and durable Platform-registered FIFO queues.

## Two repositories, independent releases

| Repository | Contents | Updates |
|---|---|---|
| [`lalalic/webhelm`](https://github.com/lalalic/webhelm) | Native Rust Runtime and CLI (including the Daemon-managed Chrome Extension), Skill (`skills/webhelm`), tests | GitHub Releases; Skill source separately |
| [`lalalic/webhelm-actions`](https://github.com/lalalic/webhelm-actions) | Site manifests, ChatGPT/Z.ai/DeepSeek/XHS/etc. Actions | Git checkout at `~/.local/webhelm` |

The npm Runtime and bundled Chrome Extension use the **same semantic version**. The tagged release workflow builds native bundles, publishes their verified SHA-256 index, and refuses mismatched versions. The Chrome toolbar popup displays the installed Extension version in its header. Use `node scripts/sync-extension-version.mjs --check` to verify the checkout before publishing.

Install the Skill from this repository. Its standalone bootstrap fetches a verified native Core from GitHub Releases. Device Node.js is required and is not bundled. Site Actions are installed separately.

The agent-facing `webhelm` CLI uses only the `WebHelm` Workspace. It intentionally does not accept `--workspace` or expose Workspace management helpers in `session exec`. `session stop --all` only stops WebHelm Sessions. Application services such as Relay provision their own named Workspaces through daemon IPC `workspace-create`, `workspace-resize`, `workspace-configure`, and `workspace-delete`; they may start Sessions via the daemon `start` operation for those pre-provisioned names. To hide a group from the extension toolbar menu without removing its Chrome tab group or Sessions, send `{ "op": "workspace-configure", "name": "WeChat", "show_in_menu": false }`. On creation, `workspace-create` also accepts optional `show_in_menu: false`. The setting is persisted in the Chrome profile; omitted values preserve existing visibility, and the default is visible. `workspace.list` and `workspace.status` still expose hidden groups and their `showInMenu` property; only `workspace.control.status().workspaces` filters hidden groups for the menu. Leasing a missing Workspace fails rather than creating it.

Long-lived application services that can tolerate Session loss on a Runtime restart may explicitly set `block_runtime_restart: false` on `workspace-create` or `workspace-configure`. The default is true. Visibility is independent. All Sessions remain listed; `webhelm restart-state` reports blocking Session and lease counts, and the upgrade admission fence still protects executing Runtime operations, unresolved leases, user-action requests, and queued work. External CDP clients must tolerate interrupted operations and reacquire a Session after restart.

Development may use an explicitly isolated Rust daemon. Production always uses a verified, selected immutable release; the CLI does not automatically start a legacy Node daemon.

## Install and use

Ask your agent to install WebHelm from this repository, or install its Skill
(`skills/webhelm`) and run its setup script from the installed directory.
For a direct installation from a Git checkout:

```sh
git clone --branch rust https://github.com/lalalic/webhelm.git
cd webhelm
sh skills/webhelm/scripts/install.sh
```

Prerequisites: device Node.js with working `node:sqlite`, Chrome, Git and tar.
There is no fixed Node version requirement or bundled Node executable.
Setup downloads and verifies the native Core for the device architecture
from GitHub Releases. It does not require npm or a Rust compiler.

```sh
webhelm status
webhelm capacity
webhelm platform list
webhelm pack install --all
webhelm session start --url https://example.com
webhelm session exec SESSION_ID <<'JS'
console.log(await snapshot());
JS
webhelm session stop SESSION_ID
# Long-running worker managers: session heartbeat SESSION_ID every 60 seconds
```

Use `~/.local/bin/webhelm` if that directory is not on PATH. Public users
install Official Actions with `webhelm pack install --all` or through
Marketplace. `platform sync` is for maintainers with a development checkout.
The native Runtime stages its Extension at `~/.local/webhelm/extension`;
no Chrome Web Store installation is required.

### Local HTML

```sh
webhelm session start --file ./index.html
webhelm design start --file ./index.html
```

Use either `--file` or `--url`. The daemon serves the HTML file and
assets in its parent directory on an ephemeral loopback port, with no
directory listings or caching. Serve only a directory intended for browser
access. Hidden paths and escapes outside the directory are denied. The
server is released when the owning Session stops, including Design Mode.
Refresh the page after editing local files.

### Browser helpers and local extensions

Use semantic built-in browser helpers for navigation, input, tab allocation,
file selection, frame evaluation and page initialization. Raw CDP is internal
to the Runtime. Reviewed local user helper modules can provide additional
diagnostics through a Runtime-enforced, current-tab broker. See
[Browser helper development](browser-helpers.md) for the API, migration
table, policy boundary and test requirements.

### Runtime installation and upgrades (macOS)

WebHelm 3.0 uses Rust for daemon ownership, CDP, Sessions, lease management,
scheduling and recovery. JavaScript Action Workers and the policy process
retain the existing Action API, durable SQLite queue, Credits, media and
marketplace functionality.

`webhelm setup` installs a verified native bundle and the independent health
and update LaunchAgents. The official GitHub Release carries a release index with the
exact platform archive and manifest hashes. Installation verifies both
before activation; the stable `~/.local/share/webhelm/runtime-current` link
selects the immutable release. `webhelm upgrade` checks for a newer release.
Busy Sessions or queued work defer switching. Version-changing activation
restarts the managed Chrome gracefully using the original profile and
validates the Extension version. Failed activation restores the previous
release when ownership is clear. An ambiguous ownership receipt blocks
automatic startup.

Existing 2.x deployments require an explicit verified engine migration.
Keep the exact old Node release outside the new bundle for rollback.
Use `webhelm engine stage RELEASE SHA256` and
`webhelm engine switch rust RELEASE SHA256 --confirm` against an idle
incumbent. Do not delete the old release until the new owner is healthy.
See [3.0 release verification](rust-3-release.md).

ChatGPT `newThread` / `newTurn` accept optional `enforcement_context` for
per-request requirements. WebHelm does not parse the contents or know the
caller's protocol; it wraps the provided text in `<top-instructions>` before
the actual `message`. If the combined text exceeds 2,000 characters, WebHelm
uploads the exact original `message` as `prompt.md` and keeps the optional
context in the visible composer before `Read prompt.md...`. Omitting the
option preserves the old short composer and attachment behavior. Durable
queued `newTurn` queue Policy persists the context and checks it for idempotency.

## WebHelm Chrome Extension control panel

The daemon-managed Chrome Extension is installed from the native Runtime and does not require the Chrome Web Store. Click the WebHelm toolbar icon to see daemon connectivity, each configured workspace's available capacity and current Session count. The toolbar badge shows the number of **active daemon Sessions** across all workspaces (including `0` when idle). `!` means the daemon heartbeat is stale and `?` means the Session count is unknown. The popup separately shows pool availability and idle tabs.

When an Agent needs login, CAPTCHA, consent or other human input, it can call
`webhelm session ask-user SESSION_ID --message "Please sign in"` and end its
turn without stopping the Session. The popup shows the request and a Resume
icon. Optionally supply `--resume-command '["/absolute/path/to/cli","arg"]'`
to notify the original Agent on Resume; otherwise the user notifies it
manually. Callbacks execute only from a trusted local request, with no shell
interpretation. A pending request follows the ordinary five-minute idle
expiry; no waiting code or GC exemption is introduced. The toolbar icon
is gray offline, red for pending user actions, orange for offline Keep Alive
sites, otherwise green.

The compact popup shows daemon connectivity and per-workspace capacity and Session counts, with confirmation before stopping a Session or clearing Sessions in one workspace. The popup does not include a global stop-all action. These actions are executed by the same Rust daemon as the CLI, over the existing CDP-backed Extension RPC. No shell access or HTTP listener is granted to the Extension. Persistent Platform queues are not deleted, and queued work may create new Sessions afterward.

New installations use the default Chrome tab group `WebHelm` and the idle page `helm.html`. Idle URLs use only `workspace` and `role=idle`; Lease URLs use Chrome's actual `tabId` for initial CDP target discovery. There is no separate slot identity. Every newly created WebHelm-managed tab group (default and custom) is placed at the far left of its Chrome window, immediately after pinned tabs. Existing groups retain their user-chosen position during restoration, legacy migration and Session allocation. Chrome-saved tab group shortcuts in the bookmarks bar are separate from active groups and cannot safely be deduplicated through the Extension API. Legacy `Harness` default groups migrate only when their tabs are idle. Custom workspace names are unchanged; the old `workspace.html` path and lease titles remain readable until their Sessions finish. Closing an allocated Session returns its managed tabs to the idle page, retaining physical Chrome targets, while unleased popup children are closed. **A new lease only selects an actual `role=idle` extension tab with no pending navigation, excluding every tab owned by a live or pending daemon Session.** A briefly idle-looking URL is never sufficient to reclaim an active Session; stale Sessions are recovered only after the inactivity timeout. Do not manually remove active managed tabs.

For a real browser integration check on macOS, run `cargo test --locked --workspace -- --ignored` with Chrome and the required test dependencies installed; it creates a temporary isolated Chrome profile and daemon and does not touch the current production Sessions.

### Action Marketplace and local customization

The Extension Advance page includes an Actions tab combining two download registries in one platform-card catalog. Official Actions share one commit-versioned download so shared helper imports remain available. Use the Official, Public or Local tags, category tags, and search. Install or Update downloads the selected pack; no WebHelm account or payment is required.

- **Official:** public [WebHelm Actions GitHub repository](https://github.com/lalalic/webhelm-actions). `webhelm pack install --all` installs or updates every official platform at the latest commit. `webhelm pack install webhelm-actions COMMIT_SHA` downloads the exact public commit anonymously, verifies Git object integrity and Action paths, and atomically selects that version. `webhelm pack rollback webhelm-actions COMMIT_SHA` compares files against the exact commit before reselecting it. Once installed, the daemon checks for the latest official commit at startup and every five minutes while idle, and applies updates automatically. Active Sessions and executing queues defer activation. Local and third-party Actions are never auto-updated by this mechanism. No separate Registry backend or signing service. Stored under `~/.local/webhelm/registry-packs`.
- **Public:** npm packages discovered by the exact keyword `webhelm-actions`. The package must declare `webhelm.platforms` in its package.json, and contain those platform directories, each with a manifest.yaml and actions/*.mjs. Optional `webhelm.tags` and `webhelm.title` supply catalog metadata. `webhelm pack install-public NAME VERSION` downloads and verifies npm SHA-512 integrity, and stores the unpacked version separately under `~/.local/webhelm/registry-packs-public`. No npm lifecycle scripts or dependency installation; public packs must be self-contained and cannot register automatic queues or heartbeats. npm integrity is not an official WebHelm endorsement. Only install and execute code you trust: Actions run with local Runtime permissions.
- **Local:** create or edit `~/.local/webhelm/platforms/<platform>/manifest.yaml` and its Action files. For authorized maintainers, an existing development checkout can be updated with `webhelm platform sync` and published using `webhelm platform publish --message "..."`.

Example public package.json metadata:

```json
{
  "name": "your-webhelm-actions",
  "version": "1.0.0",
  "keywords": ["webhelm-actions"],
  "files": ["platforms"],
  "webhelm": {
    "platforms": ["my-platform"],
    "tags": ["utilities"],
    "title": "My platform"
  }
}
```

Actions from downloaded and local platforms are merged by action name, not by directory. A local manifest entry overrides the same downloaded Action. Other downloaded Actions remain available. Remove the local manifest entry to restore the downloaded implementation; a broken declared local override fails rather than silently executing another implementation. Two downloaded packs defining the same Action are blocked as a conflict unless a local entry resolves it. Pack updates never overwrite the local platforms directory. Source labels are Official, Public, Local, Override and Conflict. Local Action prices default to zero. Use `webhelm credits status` to inspect local credits and usage. The Advance header shows local credits and opens a USD 5 Stripe Sandbox Checkout directly. Usage shows the last 30 UTC days of successful runs and spent credits from the local ledger. Idle tabs display a single linked image; reserve an empty placement with its inline form.

The extension follows Chrome’s UI language: English (default) and Simplified Chinese (zh-CN). Workspace names, page titles, third-party Action metadata and diagnostic messages retain their original content. The toolbar’s workspace trash icon stops all sessions in that workspace only, after confirmation.

## Optional site Keep Alive (Extension)

Use the **+** next to **Keep Alive Sites** to register the active HTTPS tab when its origin is not already registered. A Session in the **WebHelm** Workspace can also use its existing Keep Alive toggle. Registrations retain the **origin, current path and document title** (without URL query or fragment).
There is one site entry per origin, so enabling Keep Alive on another path
updates its saved destination. The website stays in the popup's Keep Alive
Sites list even after the original Session ends. Custom/other Workspace
Sessions have no per-Session Keep Alive toggle. The list persists the last valid document title from matching tabs and successful heartbeats, including legacy registrations; it remains visible after Session release or browser restart. The saved URL is shown only before any valid title has been observed. Titles are display metadata, never a login-state decision. Green means the Platform last confirmed login, red means a failed heartbeat, and gray means pending or unsupported. If any site has a failed heartbeat, the toolbar icon and badge turn red (hover to see the exact status). Click a website to open/focus it in the
existing managed Chrome profile and sign in again. The × control
clears the registration. Credentials, cookies, URL query strings, and browser
Session IDs are never copied into the registry. Site registration does **not**
keep a WebHelm Session or Tab permanently leased.

A Platform only needs a periodic heartbeat if that specific website requires
one. Site Actions opt in **individually**, in their Actions checkout's
`manifest.yaml`, for example:

```yaml
url_patterns:
  - https://creator.example.com/*
actions:
  heartbeat: actions/_heartbeat.mjs
keep_alive:
  action: heartbeat
  interval_minutes: 30
  url: https://creator.example.com/
```

The Platform's heartbeat Action runs with the existing `helpers` and must be
read-only. It returns `{status:'alive'|'login_required'|'unknown'}` after using
site-specific evidence; never infer login solely from HTTP success or page
load. WebHelm schedules only opted-in platforms, using a temporary browser
Session and an idle pool slot. On failure, the UI displays **Check failed**;
non-opted-in sites display **No heartbeat action** and can still be opened for
manual login. Only confirmed login schedules another heartbeat. Every other result pauses checks immediately; failure reasons are diagnostic only. Pause state survives restarts; after signing in, click the resume icon in Keep Alive Sites to request a fresh check. Failed releases retry cleanup of the original Session without allocating a new Tab. Neither
heartbeat nor browser persistence guarantees that the service will extend its
login lifetime. No automatic credential input or challenge bypass occurs.

The Platform Action implementation and its verification belong in
`lalalic/webhelm-actions`, not in this Runtime repository.

## Architecture and compatibility

The Runtime stores the Chrome profile under `~/.local/webhelm/chrome` and the persistent FIFO queues and IPC socket under `~/.config/webhelm/runtime/`. The runtime refuses to start against a conflicting Chrome profile rather than silently replacing an existing login. Session idle GC runs on Node before new Session allocation (5 minutes without operations or explicit heartbeat); no background sweep is started. A timed-out Session refuses subsequent exec, platform Actions and heartbeat, while already-issued browser effects retain tab ownership until settled. A stop that times out while queued cannot execute a late release, and a stop already physically releasing keeps its Session closing until the release finishes. Managed tabs are navigated back to their Extension idle URL instead of closing CDP targets; the Extension does not use `tab.lastAccessed` GC. An async Session execution has a finite deadline: if it expires, its helper capabilities are revoked and the poisoned Session is collected on the next Tab request (or immediately by an explicit stop). Session stop also has a bounded drain/release deadline and cannot leave a permanent closing flag. Client IPC requests have an independent absolute timeout and return an error if the daemon does not respond. These safeguards do not introduce periodic background GC. Only one daemon is permitted to own the queue. A CLI package update does not kill a running daemon or close another agent's tabs; upgrade daemons when idle.

NeoY and Relay can continue using `webhelm` session commands, `result.stdout` JSON receipts, and `admin_helper` returned by `status`. An `admin_helper` inside the installed Skill is a stable connector to the same Node IPC socket. `webhelm capacity` replaces the legacy Python capacity probe.

## Development

```sh
npm ci
npm test
npm pack --dry-run
```

Keep platform-specific code and tests in `lalalic/webhelm-actions`. Runtime tests should use mock CDP or owned, temporary real Chrome tabs; protect other active Sessions. GitHub Actions runs Runtime/Extension CI. The Skill and Extension remain version-controlled together; npm publishing uses the standalone package at the repository root.

### Adding an unsupported platform

For new platforms, follow the canonical [`platforms/NEW_PLATFORM.md`](https://github.com/lalalic/webhelm-actions/blob/main/platforms/NEW_PLATFORM.md) in the installed Actions checkout. Develop local platform code in **`~/.local/webhelm/platforms/<slug>`**. Official maintainer Actions are developed in the authorized Actions checkout; third-party authors may publish self-contained packs to npm with the `webhelm-actions` keyword. The Runtime npm package never bundles those platform sources.

## npm publishing

`.github/workflows/publish.yml` publishes CLI/Runtime changes on `main` using GitHub Actions and npm OIDC trusted publishing. It reuses Agents Relay's bounded-test and publication-report Actions, as the other repositories do. The CI workflow never stores an npm write token or asks for a local 2FA approval. Configure the **webhelm** npm package's Trusted Publisher once: GitHub user `lalalic`, repository `webhelm`, workflow filename `publish.yml` (no environment), with **Allow npm publish** enabled. New configurations otherwise default to staged-only publishing and require individual approvals. A successful publish is verified against the npm registry and reported to Agents Relay. Skill-only and platform Action changes do not trigger npm publication.

Community statistics: new installations report anonymous published Official/Public Action counts and ad view receipts by default every 15 minutes. Existing reporting preferences are preserved. Use `webhelm stats status`, `webhelm stats enable`, or `webhelm stats disable` to manage reporting. No private/local Action names, inputs, URLs, accounts, or credit balances are included. Idle displays public totals; users means reporting installations. Action call statistics do not affect billing. See [Privacy Policy](../PRIVACY.md).

Credits: the daemon checks available funds and holds the price in memory while an Action runs; the wallet balance decreases only after confirmed success. Paid Actions must return true, {ok:true}, {success:true}, or satisfy their queue-defined success predicate. A negative result, exception, timeout or missing success evidence releases the hold without a charge. Explicit heartbeat Actions and automatic Keep Alive calls are free and excluded from new local usage records and community statistics. Existing historical ledger records remain unchanged.

Advance uses local extension-storage snapshots for fast rendering before refreshing live catalog and wallet data. Cached data is display-only; installation, removal and top-up require verified live state. Official Install/Remove controls each platform independently, sharing the verified repository download and retaining selected platforms across automatic updates. Explicit pack install --all enables every platform. Public npm packs support per-platform selection. Downloaded removal retains verified inactive version files and local overrides; explicit Local removal permanently deletes the selected directory. Removal is deferred while Sessions or queued work are active.

Official platform and Action metadata comes from the repository's commit-scoped platforms/_catalog.json index. Each has at most three category tags. Categories follow Local; clicking a platform card opens its Action dialog, including preview metadata for available but uninstalled platforms.

Advertising: sponsor campaigns use a fixed USD $0.02 per confirmed installation-day, prepaid total budget and daily cap (Stripe Sandbox only). The daemon batches enabled Action counters and ad view receipts under the same installation UUID and 15-minute statistics endpoint. One successful visible display per foreground visit; minute refreshes do not count again. Expired/unconfirmed receipts do not consume prepaid budget. There is no automatic refund or unused-budget refund workflow. Existing weekly paid placements retain priority. On Idle, hover over any placement (including an active sponsor) to select a local image up to 5 MiB or an HTTPS image URL. The draft uses the same image element and rendering dimensions as the normal placement. A right-side campaign panel appears only after successful preview; on narrow screens it stacks below the image. Select a UTC start date, days and installations per day to calculate the prepaid budget. Preview does not submit a checkout or record an ad view. Cancel restores normal sponsor loading. The draft is page-local; payment checkout remains explicit.

Advance distinguishes complete local coverage of an Official platform (Local label and Remove Local control), partial local coverage (Install, with a tooltip identifying missing Actions), and an enabled downloaded platform (Remove). Local coverage compares runnable Action names, not source equality; local code retains precedence. When the remote preview index is unavailable, local Actions are identified without claiming complete coverage. Explicit Remove Local permanently deletes only the selected platform folder, including uncommitted files, after confirmation; no Git commit or publish occurs. Downloaded Official/Public removal preserves local folders. Public packages support independent per-platform enable/remove while retaining verified downloaded files.

Platform cards display bundled site favicons, not generated initials. Favicons are sourced from the official site domains through the public Google favicon cache at build time; no third-party favicon service is contacted when users open Advance. Unknown platform icons are omitted. Logos remain the property of their respective owners.
