# Node.js / Rust shared product surface

Node.js `main` is the source of truth for the Extension and Action SDK.
The `rust` branch tracks the same Extension version, Action worker,
manifest/output contracts, marketplace modules, and Action settings.
Actual platform Actions remain in the single lalalic/webhelm-actions repository.
Never create engine-specific copies of platform Actions.

Before merging or releasing Node.js changes, fetch origin and run
`node scripts/check-shared-parity.mjs origin/rust`.
Port shared changes unchanged; implement engine-specific adaptations in Core.
Extension source parity does not establish behavioral parity.

The main branch contains no native Rust implementation or build toolchain.
Both branches use test/fixtures/policy-platforms; cross-engine CI checks
out rust separately. Legacy installation detection and verified engine
selection remain in JavaScript for existing users.

The initial synchronization targeted the former Rust main at c7e6f42 (3.0.14).
This branch is private for npm publication until a separate release channel
and engine migration/upgrade strategy are verified.
Human-action ask/resume is implemented in Node Core, CLI and control mailbox.
Local regression tests cover callback success/failure, duplicate requests and
normal idle expiry. Disposable Chrome acceptance verified the Extension
resume mailbox and callback on the original Session.
HealAgent reuses the original Session ID with no new token in Node Core.
The Action lock is released before the provider runs; Session/Tab ownership
changes are refused during recovery, and output is independently verified.
Disposable Chrome acceptance verified recovery through the CLI, DOM changes,
and independent Action verification, first with a deterministic provider and
then with the actual Codex provider using its existing authenticated profile.
Do not deploy this branch as a drop-in 3.0.14 replacement before equivalent production acceptance.

## Runtime and distribution follow-up

- Restart policy and single-root Session handoff implemented; local tests
  verify repeat adoption, blocked leases and identity mismatch rejection.
  On Neo Master, real disposable Chrome passed two successive immutable
  Runtime upgrades with synthetic version labels 3.0.14/15/16: same Session,
  CDP target, Tab, group, active state, page value and browser PID. The
  Extension was unchanged across upgrades. These are isolated fixture
  releases, not published versions or a production cutover.
- Independent Extension reload, one-time Idle migration, stable HTTP Idle
  host and rollback implemented; mock CDP tests and real MV3 reload with
  preserved daemon and Tabs pass. Real legacy Idle migration remains open.
- Explicit `upgrade --from DIR` stages immutable Node Runtime generations;
  the candidate independent npm package is `webhelm-nodejs`, not
  `webhelm`; both engines can share one product version. The package
  stays private until registry ownership and publication are approved.
- Branch CI checks shared parity, builds a platform-neutral npm artifact,
  and includes macOS Chrome E2E and Windows IPC checks. Local Windows named
  pipe transport is implemented; native Windows CI execution, full Chrome
  discovery, installation and background services remain unverified.
- Current Rust 3.0.14 bundle integrity verified; cross-engine selection
  now checks prepared activation and rolls back control pointers. Fixed Idle-port conflict resolved with shared settings.json; full live
  engine-switch acceptance remains pending. Current
  authenticated browser Actions, native Design Mode, and full production no-focus
  cross-version hot-swap/Extension reload are not yet certified. Do not deploy without
  completing these checks.

## Independent development

Node.js main is developed and verified independently. Rust alignment is a
separate maintenance task. Run the shared source check and dispatch the
cross-engine contract workflow explicitly when aligning Rust; differences
are not a gate on routine Node.js development.
