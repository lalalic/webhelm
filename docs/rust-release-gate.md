# Rust release staging and upgrade gate

The legacy npm Runtime remains the default production launcher. The
Rust candidate is explicitly installed alongside it, not over it.
Do not infer production activation from successful staging.

## Build and stage

```sh
scripts/build-rust-dev-bundle.sh /absolute/new/bundle
# Save the manifest digest printed by the trusted build pipeline.
node scripts/rust-release.mjs verify /absolute/new/bundle EXPECTED_SHA256
node scripts/rust-release.mjs stage /absolute/new/bundle EXPECTED_SHA256
```

The sealed manifest inventories all regular files, file sizes, executable
bits, SHA-256 digests, package/Extension version, implementation, pinned
Node version, platform and architecture. It rejects symbolic links,
extra files and wrong-host binaries. The npm .bin directory is not
needed by the bundled runtime and is excluded before sealing.
Verification requires an independently trusted expected manifest hash;
a self-issued checksum is not publisher authentication or a signature.

Staging uses a private same-filesystem temporary directory, verifies
the copied payload, then renames it into a content-addressed version
directory in ~/.local/share/webhelm/rust-releases. The staged directory
must be reverified before use. Existing verified versions are reused
without replacement; different contents have different paths. This
does not select a release, install a LaunchAgent, overwrite the
existing npm pointer or touch production data.

## Daemon protocol

The Rust isolated daemon implements the existing upgrade-prepare,
upgrade-release and upgrade-commit handshake. The admission barrier
covers IPC operations, queue claims and in-flight queue jobs, and
Keep Alive ticks. Prepare defers if any operation, Session or lease
is active. Once prepared, new operations are rejected except ping and
the upgrade handshake; even a ready queue item will not dispatch.
Pending queue items are retained in SQLite. The gate expires after
60 seconds if the installer disappears. Release reopens admission;
commit is irreversible and initiates the regular graceful shutdown.
The Rust supervisor exits on successful child shutdown. The existing
legacy npm upgrade path defers when IPC identifies a Rust engine,
instead of replacing it with an npm Node-only bundle.

Real isolated Chrome tests verify rejection with an active Session,
prepare/blocked IPC/paused scheduler/release/commit, and durable
pending task delivery after explicit clean resume. This validates
the upgrade protocol but not a fully automated production engine
switch. No production crash is injected.

Remaining gates: dedicated production launcher and persistent engine
selection, same-production-profile shutdown/recovery, actual atomic
engine switch with incumbent ownership fencing and health-verified
rollback, automatic verified Rust release distribution, and complete
production CLI/control compatibility. The explicit isolated --resume
still creates a fresh Chrome profile; it must not be mistaken for
signed-in production session preservation.

## Neo Master stage receipt (2026-12-04)

The sealed arm64 candidate with bundled Node 22.23.5 was staged at
`~/.local/share/webhelm/rust-releases/2.0.0-arm64-4138490d5db6145f6148c3cd`.
Manifest SHA-256:
`4138490d5db6145f6148c3cdcca22272b3acd74668e470aa58151d2b6cc563d5`.
The 345-file installed bundle passed real isolated Chrome and packaged
CLI/Worker/Queue smoke with system Node removed from PATH and no
source Runtime. Queue receipt SENT, attempts 1, held leases 0.
The production pointer was not activated.
