# Rust Core migration

Baseline: Node.js WebHelm 2.0.0, tag `v2.0.0`, commit `d26c548`.
Neo Master real ChatGPT MVP1/2/3 passed on this baseline, including the
native persistent queue. The Rust development branch is not deployed.

## Phase R1: worker lifecycle and wire transport

- `crates/protocol`: Worker Protocol v1 bounded JSON frames,
  async reader with cancellation-safe partial reads and common wire limits.
- `crates/core/src/worker/process.rs`: actual Node worker process
  with private inherited async and sync sockets, explicit kill and reap.
- `worker/mod.rs`: startup handshake, persistent per-Session worker,
  independent deadlines, cancellation guard and poisoned state.
- `worker/run.rs`: concurrent async and sync capability dispatch, run IDs,
  logs, errors, outgoing frame backpressure and stale reply rejection.
- `worker/broker.rs`: semantic helper contract and effect accounting.

No JavaScript Action modules or Node production runtime are changed.
Rust invokes the real `runtime/action-worker/session-process.mjs`, with
unchanged wire framing. Wire values remain encoded JSON, including tagged
values. The integration tests use synthetic Core helper responses, not CDP.

## Phase R2: shared CDP transport

`crates/core/src/browser` owns a single browser-level WebSocket with
correlated concurrent requests, per-attachment failure, bounded event
broadcast, deadlines and explicit reconnect. No timed-out command is
replayed. Local discovery reads the HTTP body by Content-Length, with
a bounded response and loopback-only endpoint validation. Reconnect
requires the Session owner to reattach and reconcile before further use.

The real disposable Chrome test verifies two attached targets on one
socket, load events, concurrent evaluation, PNG capture and reattachment
after reconnect. No production profile is accessed. This does not yet
provide Session leases or the full semantic browser helper API.

## Phase R3: initial managed Session integration

The new `crates/core/src/session` implementation loads the existing
Extension in an isolated Chrome profile, acquires identity leases through
its privileged service-worker RPC, binds a Rust-owned attachment to a
Node Worker, dispatches an initial semantic helper set, and returns the
same physical tab to idle after worker shutdown and pending-effect drain.
A quarantined lease is not handed out twice. The real Chrome test verifies
two simultaneous managed sessions, Node Action DOM fill/click, Unicode
receipts, cross-target rejection and idle release.

R3 is **partial**. Production Session registry,
reconnect reconciliation,
popup adoption, custom user helpers,
native Split View acceptance, and other helper parity remain outstanding. This is not
selectable as the production runtime.

### R3 helper expansion

Rust now implements attachment-scoped native WebMCP discovery/invocation
and cancellation, bounded one-shot JSON network observation, SHA-256
verified file upload with deep DOM search, and screenshot file output.
The real disposable Chrome fixture exercises native WebMCP list/read/write,
absent tools, JSON matching by origin/path/query and navigation loader,
response size rejection, actual file input upload and PNG output.
URL matching accepts a conservative HTTP URI subset; full WHATWG URL
normalization remains pending. Managed multi-tab ownership now pins each
helper call to its selected attachment. New/switch/list/activate/close
helpers enforce ownership, block close with active pins, and return
physical tabs to idle after removing init scripts. Frame lookup/evaluation
and init-script registration and cleanup are covered by real Chrome E2E.
Unmanaged popup adoption is still pending.

## Phase R4: initial legacy daemon IPC integration

`crates/core/src/ipc.rs` implements the existing unversioned JSON-line
Unix socket protocol, with private directory/owner validation, exclusive
lock, bounded request/response, and inode-checked socket cleanup.
`session/registry.rs` provides a development-only Session registry and
the initial ping/list/start/exec/heartbeat/stop/capacity handlers.

The real Chrome fixture launches the **unchanged existing Node CLI**
against this Rust endpoint and verifies start, list, exec, heartbeat,
snapshot, stop and physical lease cleanup. Unsupported operations fail
explicitly; there is no fallback to another daemon or production profile.

### R4 control and standalone development daemon

The Rust registry publishes Extension ownership snapshots, including
pending identity leases, and handles the real Extension stop mailbox.
It supports Design start/attach/stop/status RPCs, cleanup before lease
release, and ended-design reconciliation. Real Chrome tests verify
heartbeat, popup stop, failed Design start rollback, and preservation
of a caller-owned Session when Design attach fails. Successful native
Split View pairing has not yet been tested.

`webhelm-rust-dev --isolated` accepts only an explicitly named new
private runtime directory, launches its own Chrome and profile, loads
the Extension, and serves legacy IPC. It refuses an existing directory
or the default production roots. SIGTERM drains IPC/control handlers,
stops Sessions, closes CDP, and reaps its isolated Chrome. It never
selects the production daemon. Set `WEBHELM_RUST_ONLY=1` on the existing
CLI to reject any legacy fallback. The executable E2E test verifies
these behaviors across actual processes.

R4 remains **partial**. Full CLI/daemon API parity, production Chrome
lifecycle and lock recovery, automatic Session recovery, demo and other control operations are pending.
Action execution and Queue/Credits integration are now described below.
No Rust production cutover is authorized by these fixture results.

## Phase R5: policy compatibility and Rust-owned scheduler

`crates/core/src/services` supervises a private Node policy child using
bounded, correlated JSON messages. The child reuses the existing manifest
resolver, config validator, LocalCredits wallet, PlatformQueueRegistry and
PlatformDeliveryQueue. Browser capabilities, Session lifecycle and actual
Action execution remain in Rust-owned Session Workers.

The Node scheduler is paused. Rust claims work, dispatches claimed items
with bounded concurrency, and drains outstanding jobs before shutdown.
The Node policy child retains the existing SQLite schema and transaction
boundary, including synchronous enqueue-time merge callbacks, idempotency
aliases, FIFO partitions, lease heartbeats, recovery/retry policy and
receipts. This is a deliberate hybrid R5 checkpoint, not a native Rust
SQLite implementation. An uncertain send is never retried by the Rust
bridge. The legacy Node policy retains its original retry contract; the
Rust policy service now enables the conservative fail-closed send mode.
A hung policy child is killed, and its already-dispatched Rust callbacks
are drained before Session cleanup.

The isolated daemon accepts `--platforms-root` for explicitly selected
trusted local Actions; the default is an empty disposable platform root.
All wallet and queue databases are under the newly created private runtime
directory. No downloaded pack overlay or production database is used.

The real Chrome Queue E2E exercises the unchanged Node CLI, manifest
resolution, free Actions and insufficient-credit rejection, FIFO,
idempotency conflicts, enqueue merge/alias, cancellation, actual DOM
delivery and persistent SENT receipts (one attempt per item). This is
not proof of exactly-once delivery after crashes. Production wallet
migration, signed top-up flows, paid settlement through the Rust bridge,
restart/recovery against a production queue, and full policy lifecycle
compatibility remain pending.

### R7 readiness: service lifecycle and recovery

The Rust daemon now starts a separate low-priority Keep Alive tick
using the existing manifest-based Node scheduler. Its Core callbacks
list/report the Extension site registry, check workspace capacity,
execute only trusted zero-credit heartbeat Actions, read the actual
page title before releasing the Session, and retry failed cleanup.
The policy subprocess fixture covers capacity deferral, positive login
status and title propagation, revision changes, pause on login failure,
and rejection of paid/unsupported heartbeats. These are simulated Core
callbacks, not signed-in site acceptance.

Local HTML serving reuses the existing path-validated loopback Node
file server inside the policy process. Rust binds the server resource
to the Session before publishing its ID, closes it after lease release,
and rolls back creation failures. Real Chrome verifies `session start
--file`, loading a relative script and closing the listening port after
stop. Design local-file startup uses the same resource path, but native
Split View success still requires validation.

A subprocess test kills the actual isolated policy service twice after
durable CHECKING claims. It opens the same private fixture database in
the restarted service and advances expired lease deadlines in the test
only. The original IDs, aliases, partition ordering and retry budget
survive; exhausted checks become FAILED and release the next FIFO item.
The SENDING interruption test kills an actual policy process after
dispatch of an Action callback but before its response. The Rust
policy now records FAILED/send_outcome_unknown without replay,
retains the idempotency alias and original attempt count, and lets the
next FIFO item proceed. The new queue-receipt IPC operation exposes a
terminal receipt by ID. A failed Action after entering SENDING is
treated conservatively as uncertain, too. CHECKING retains its original
retry budget. Legacy Node policy behavior is unchanged. No test
establishes exactly-once delivery to an external service.

The development daemon supports explicit `--resume` following a clean
shutdown (bundle launcher: `WEBHELM_DEV_RESUME=1`). A stable advisory
runtime ownership lock and single-use clean shutdown receipt prevent
concurrent resume. The platform root must match, and stale socket/lock
files are never removed automatically. Each generation uses a fresh
isolated Chrome profile; SQLite queue and wallet paths are reused.
Real Chrome tests leave a pending queue item across two daemon
generations, preserve original idempotency aliases, deliver the
pending item, and verify SENT items are not replayed. There is no persistent Session VM recovery. The ordinary --resume
path still requires a clean shutdown. The supervised crash path below
adds a separately verified recovery receipt for isolated profiles only.
On policy failure the daemon drains already-dispatched callbacks before
enumerating Sessions and releasing their leases.

## Phase R6: standalone development bundle

`scripts/build-rust-dev-bundle.sh NEW_OUTPUT_DIRECTORY` builds the
host release Rust executable, downloads the pinned official Node 22 LTS
archive (v22.23.5), verifies its checked-in SHA-256, and installs only the
locked production JavaScript dependencies. It includes Node's license
and copies the worker, policy service, CLI and Chrome Extension unchanged.

The two bundle launchers explicitly require a private runtime directory.
`webhelm-dev-daemon` starts the supervised isolated daemon with
the bundled Node executable, including on explicit clean resume. The bundled `webhelm` CLI disallows
production install/update/pack/payment commands and cannot fall back
to a legacy Node daemon.

Example (macOS; use a short socket path):

```sh
scripts/build-rust-dev-bundle.sh /tmp/webhelm-rust-dev-bundle
export WEBHELM_DEV_RUNTIME=/tmp/wh-rust-demo
export WEBHELM_DEV_CHROME='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
/tmp/webhelm-rust-dev-bundle/bin/webhelm-dev-daemon
# In another terminal, with the same WEBHELM_DEV_RUNTIME:
# /tmp/webhelm-rust-dev-bundle/bin/webhelm session list
```

To exercise the actual package, run:

```sh
/tmp/webhelm-rust-dev-bundle/bin/node scripts/test-rust-dev-bundle.mjs /tmp/webhelm-rust-dev-bundle
```

The darwin-arm64 development bundle was built and verified on Neo Master
(macOS 26.2). It occupies approximately 114 MiB (Node 108 MiB, Rust
executable 3.7 MiB). Both Mach-O binaries declare macOS 11.0 as the
minimum deployment version and link only system libraries; this is not
a runtime compatibility guarantee for home98. The packaged smoke test
uses PATH=/usr/bin:/bin with no system Node, operates a real Chrome
Session, runs a real fixture queue Action, checks its SQLite SENT
receipt, and verifies graceful cleanup. The existing 263 Node tests
pass under Node 25.6.0 and the bundled Node 22.23.5.

This is a development bundle only. Official installation/update
integration, Linux/x64 builds, old macOS runtime verification,
distribution signatures, npm/release artifacts and production deployment
remain pending.

## Ownership and remaining integration work

The future Rust Session manager must serialize runs per Session, retain
the worker's pending-effect counter until all issued effects settle,
and refuse to release a tab with unresolved side effects. A timed-out
worker is poisoned and not reused. No automatic retries of uncertain
external sends. The broker must enforce target ownership and implement
all semantic capabilities; it is not an arbitrary CDP forwarding API.
Synchronous broker calls must use immediate cached values.

The first worker component pumps messages while executing a run. Idle
unsolicited traffic is handled at the next run, not by a persistent idle
actor yet. Before production integration, add the idle lifecycle pump,
continuous process-health handling, bounded outgoing/log queues, and
full lease/cancellation integration. The worker is not a sandbox.

## Migration order

1. Worker process and wire protocol (implemented, fixture-tested).
2. Shared CDP transport, request correlation, event routing and reconnect (implemented, real Chrome tested).
3. Session/lease ownership, browser helpers, Extension management (initial real Chrome path implemented; full parity pending).
4. Existing public daemon IPC and CLI adapter (initial real CLI path tested; full parity pending).
5. Durable queue and JavaScript queue policy boundary (Rust scheduler and JS transaction boundary implemented; restart/production acceptance pending).
6. Node executable bundling, packaging and OS compatibility (isolated macOS arm64 bundle verified; production packaging and other hosts pending).
7. Isolated Chrome, real ChatGPT MVP1/2/3, Design Mode and three-node
   acceptance before selecting a Rust Core in production.

Never start a second CDP owner or queue dispatcher against a production
profile. Keep all maintained repository text files at most 500 lines.

## Verification

From the repository root on macOS/Linux with Node and Rust installed:

```sh
cargo fmt --all -- --check
cargo test --locked --workspace
cargo test --locked --workspace -- --ignored --nocapture
cargo clippy --locked --workspace --all-targets -- -D warnings
npm test
```

The Rust suite launches actual Node workers and exercises VM persistence,
Action imports, sync/async helpers, WebMCP dispatch, UTF-8/undefined,
backpressure, stale capabilities, crash/timeout isolation, process
reaping and pending-effect accounting. Rust-owned live Chrome and
macOS 11 compatibility are not yet verified.


## R7: Neo Master real ChatGPT live gate (2026-12-04)

The development daemon can explicitly borrow an existing Chrome using
`--live-test-port`, `--live-test-pid`, `--live-test-profile` and
`--live-test-owner-dir`. It validates the local Chrome identity and
listening PID, acquires the incumbent runtime's exclusive IPC lock, and
rejects production requests while serving its separate test socket.
The test does not reload the installed Extension, start Keep Alive,
handle popup control requests, or terminate the borrowed Chrome.
The test policy root contains only the selected ChatGPT platform and
writes separate SQLite files. A competing daemon causes startup failure.
This is a supervised temporary live test, not a production installation
or a crash-recovery mechanism.

On Neo Master the real gate passed MVP1 (new thread), MVP2 (direct turn)
and MVP3 (native Rust scheduler FIFO on private SQLite). Both queued
items were SENT with send-clicked receipts and one attempt each. The
Rust daemon (PID 8526) returned all leases; Chrome PID 45286 was retained.
Evidence: WEBHELM_MVP_MX9LMFL7_2F76BB6A.json, stored in the local
webhelm-2-refactor/live-rust-mvp-20261204-181220 evidence directory.
The gate verifies sending, not all model ACK texts.

The initial manual rollback inherited isolated environment overrides
and started a stray Node daemon and isolated Chrome. Both were
identified and stopped. The actual Node 2.0 production daemon was
restored (PID 10762), original Chrome remained healthy, WeChat Session
was re-established, and production queue was empty. The repeatable
`scripts/rust-live-mvps.mjs` separates parent production environment
from child test environment and polls the final Chrome health state.
The wrapper was syntax/preflight checked but not used to repeat the
four external messages.

Remaining release blockers: complete production IPC/installation and
lifecycle parity, actual authenticated Keep Alive, native Design Mode
success, restart/recovery of existing Chrome Session state, and
Worknode/home98 verification. Keep the production Node 2.0 selection
until these are addressed.


### Three-node release gate (2026-12-04)

Built checkpoint 10b1231 release binaries for aarch64-apple-darwin
and x86_64-apple-darwin with MACOSX_DEPLOYMENT_TARGET=11.0.
Transferred candidate runtime archives with SHA-256 verification;
all nodes used official Node v22.23.5. No production installation was
replaced. Each live gate used a separate test queue database.

| Node | Browser | Evidence | Result |
|---|---|---|---|
| Neo Master arm64 | Existing Chrome PID 45286 | MX9MFPRE_EB47C6B0 | MVP1/2/3 PASS |
| Worknode arm64 | Existing Chrome PID 38468 | MX9MERXI_E48D7A61 | MVP1/2/3 PASS |
| home98 x86_64, macOS 11.7.9 | Chrome 138 PID 62448 | MX9MG4HZ_0B601C3D | Rust live startup PASS; MVP1 FAIL |

Both arm64 nodes persisted ordered SENT/send-clicked queue receipts,
each with one attempt; all Rust leases returned to idle. Worknode
rollback passed. Neo Master rollback initially reported not_checked
after the 30-second deadline; the production Node daemon subsequently
passed webhelm ensure with the original Chrome PID. All production
queues were empty. home98 initially had a stale loaded Extension 1.0.76
despite staged 2.0.0 files. With no active Sessions or queued items,
the managed Chrome was restarted on the original profile and health
became healthy. The x64 Rust candidate and bundled Node ran, but
ChatGPT did not assign a durable thread ID after Send. No retry.
A separate read-only Node production Session confirmed Log in and
Sign up controls, no history links, and no composer. Authentication
must be restored before the three-MVP gate can pass on home98.
Its production daemon was restored and healthy.

The live wrapper now probes login before stopping production and
explicitly checks restored Chrome health via guard-check, with a
longer retry window. These wrapper changes are syntax checked, not
retested by sending additional messages.


### R7: supervisor, maintenance and conservative send recovery

The standalone isolated launcher now uses `--supervise --isolated`.
The supervisor creates a dedicated child process group, waits for the
daemon's exit without reaping its PID, kills remaining group members,
and verifies that the previous group and exact Chrome profile have
no live processes. Only then can it remove the stale IPC files after
checking ownership, expected PID and socket type, and create a
single-use crash recovery receipt. It automatically attempts one
restart with the same isolated Profile and policy database. It refuses
borrowed production Chrome. Normal --resume still starts a new
profile; crash recovery uses the previous verified profile. A killed
supervisor itself or escaped descendants are not generally recoverable;
ambiguous ownership or missing evidence blocks recovery.

The real Chrome SIGKILL fixture leaves an actual CPU-bound Node Worker
and policy child alive while killing Core. It verifies old process
group cleanup, new daemon generation, retained previously flushed
localStorage, stale Session ID rejection, new Session execution and
clean shutdown. Site data not committed before a crash may be lost.
Initial test failures exposed an MV3 worker readiness race and macOS
empty process-group signaling behavior; the fix uses a read-only
workspace.list readiness probe and checks the group before signaling.
Authentication and recovery with a production profile are not tested.

The Registry now implements the legacy capacity receipt shape and
Workspace create/configure/resize/delete through the existing
Extension RPC. Destructive deletion is refused while leases exist,
including force deletion. Workspace mutations serialize with lease
allocation. Five-minute idle GC uses an admission counter so admitted
or queued Worker operations and pending effects are never reaped.
A real Chrome test verifies these contracts and idle release.

Production installation/upgrade, production supervisor integration,
live authenticated Keep Alive, successful native Design Mode, popup
adoption, full API parity and paid-credit settlement remain open.


### R7: Neo Master extended live gate (2026-12-04)

The 900b463 release candidate was tested by exclusively borrowing the
existing signed-in Chrome 158 (PID 45286), with bundled Node 22.23.5 and
an isolated queue/wallet. Production SQLite and Keep Alive registrations
were not modified. The actual ChatGPT MVP1/2/3 passed, in test thread
6b135663-5dc8-83e9-9130-f330baa25b35. FIFO queue receipts were SENT /
send-clicked; cumulative attempts were 2 and 1. The first full wrapper
failed its overly strict attempts==1 assertion and a Design companion
activation precondition. Read-only queue-receipt IPC subsequently
confirmed both terminal receipts. Attempts include CHECKING failures,
not just send clicks. An additional conversation DOM readback matched
zero messages with its selectors, so actual ACK/content deduplication
was not established by that readback. No extra messages were sent.

Local HTML relative-script execution and temporary Workspace
create/resize/lease-protected-delete passed on the live Chrome.
Free Heartbeat Actions all completed and charged zero: YouTube Studio
alive, XHS login_required, TikTok login_required, X unknown, WeChat
Channels unknown. These are direct Action probes, not a scheduled
Keep Alive registry/report acceptance test. The isolated wallet balance
was zero and all six usage records were zero-credit. No real purchase,
credit settlement, or production-wallet mutation was attempted.

The test-only Design companion diagnostic now creates and activates its
own tab using Chrome's native tabs API through the sole browser CDP
connection. It is available only on the borrowed-browser test socket,
not on the regular daemon. It validates the dedicated thread, verifies
active companion identity, checks native Split View and Agent execution,
restores the companion, and closes only the test-created tab. The
design-only retest (send opt-in disabled) passed with splitViewId
899218143. Both borrow tests drained every lease and restored the
production Node daemon without restarting the original Chrome.
Final restored daemon PID 75480, healthy, queue empty.

Local evidence directories: live-full-20261204-191003 and
live-design-retest-20261204-191342 under webhelm-2-refactor. The combined
full wrapper was not rerun after the harness assertion/focus corrections.
Production supervisor integration/installation/auto-upgrade, popup
adoption, full scheduled Keep Alive, paid settlement, and authenticated
home98 MVP acceptance remain unverified. Do not treat this as permanent
Rust production activation.
