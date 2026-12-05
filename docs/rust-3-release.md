# WebHelm 3.0 release verification

## Ownership and compatibility

Rust is the only production browser daemon in the 3.x bundle. It owns CDP,
Sessions, leases, scheduler admission, extension control, IPC, recovery and
upgrade fencing. Node 22 remains bundled for JavaScript Actions, the IPC
client, policy/SQLite, Credits, marketplace and FFmpeg/Markcut processing.
The superseded Node daemon and implementation-only tests were removed.
The 2.0 Git tag and exact previous installed release retain rollback code.

The tagged release workflow builds native archives and a versioned manifest
index; actual publication depends on CI completing all platform builds.
Version-changing activation deliberately restarts Chrome (rather than
reloading a running MV3 worker). The original Profile and databases remain
in place. Migration requires a healthy incumbent, no Sessions and an empty
delivery queue. On activation failure the selector attempts to restore the
exact previous release. Uncertain ownership fails closed.

## Local acceptance, December 4, 2026

- Rust fmt, clippy, 19 regular tests and 11 real Chrome tests passed.
- Node 22 and Node 25: 231 tests passed on each. Duplicate legacy daemon
  tests were replaced by the Rust suites, not silently counted as passes.
- Isolated 2.0 -> 3.0 switch: profile storage, Credits balance, queue
  idempotency and Extension version verified; early and late injected
  activation failures restored 2.0.
- Real H.264 Demo recording (1.3 seconds), snapshot reference, captions,
  Markcut verify, parallel Session and recording cleanup passed.
- Stats settings, invalid commerce requests and active management
  admission fence verified; existing policy tests cover Credits and packs.
- Independent native bundle with bundled Node: durable SENT receipt, no
  system Node or source runtime dependency, zero held leases.
- Managed fresh installation, release switch, Core and Supervisor
  termination recovery, cold start and retained Profile passed.
- Actual download integrity verified against a local HTTP response fixture.

## Limits

Real paid purchases, full narrated video rendering, remote marketplace
installation against every provider, all-platform CI publication, and
production node migration are distinct from isolated acceptance. Do not
infer them from the local tests. A logged-out website remains logged out
after migration; the upgrade preserves the Profile, not authentication.

## Worknode abandoned-owner hotfix, December 5, 2026

The Worknode 3.0 startup failure left an owner receipt, socket and lock
after the recorded supervisor, Core and Chrome had all exited. The
selected Runtime now requests cold recovery under its private startup
journal. The supervisor holds both native lifetime locks and validates
the receipt, original Profile and platform root, absent recorded PIDs
and Core group, refused IPC connection, vacant CDP port, and unopened
Queue/Credits databases. It archives the old IPC artifacts and keeps a
pending recovery fence until workspace recovery and policy startup are
complete. Live, malformed, mismatched or partially recovered ownership
remains blocked. This does not recover a live wedged browser or
unresolved native Design bindings.

Real isolated test: Core 74684 -> 74778; Chrome 74717 -> 74811,
after simultaneous supervisor/Core-group/Chrome termination.
LoginGuard started the same selected release, the original Profile
retained localStorage, and old ownership records were archived.
Other independent Runtime process groups were deliberately preserved.
The launcher now retargets the known managed global CLI symlink to
an owned stable wrapper using bundled Node; the installed Skill and
unrelated global launchers are not overwritten. No npm fallback is
permitted from this wrapper.
