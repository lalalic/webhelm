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
