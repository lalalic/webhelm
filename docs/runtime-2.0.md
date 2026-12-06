# WebHelm 2.0 Runtime refactor

## Status: isolated Node.js workers and Worker Protocol v1

The Node.js worker architecture originated in the v2.0.0 refactor.
The default Node.js Runtime is maintained on main; the alternative Rust
implementation is maintained on the rust branch. Both preserve the public
CLI, IPC, Extension identity, Action API and persistent queue contracts.
Actions and persistent Session VM execution run in supervised Node.js child
processes.

## Ownership

| Module | Responsibility |
| --- | --- |
| `runtime/node-daemon.mjs` | Composition, browser transport, daemon lifecycle |
| `runtime/core/browser/helpers.mjs` | Session-scoped browser operations and capability checks |
| `runtime/core/session/manager.mjs` | Session and Design Mode lifecycle, lease cleanup |
| `runtime/core/session/action-runner.mjs` | Action orchestration, receipts, credits and cleanup |
| `runtime/core/session/execution.mjs` | Core-side Session execution receipts and serialization |
| `runtime/core/worker/session-supervisor.mjs` | Child process lifecycle, deadlines and capability revocation |
| `runtime/action-worker/session-process.mjs` | Session-scoped worker entry and message dispatch |
| `runtime/action-worker/session-execution.mjs` | Persistent JavaScript VM |
| `runtime/action-worker/action-module.mjs` | Dynamic Action module import |
| `runtime/action-worker/helper-sdk.mjs` | Worker-side compatible helper namespace |
| `runtime/protocol/worker-wire.mjs` | Versioned JSON value and frame codec |
| `runtime/protocol/sync-channel.mjs` | Synchronous capability transport |
| `runtime/core/control/extension-control.mjs` | Extension command processing and synchronization |
| `runtime/core/demo/session-demo.mjs` | Session demo operations |
| `runtime/protocol/server.mjs` | Existing JSON line IPC framing |
| `runtime/core/ipc/client.mjs` | Compatible IPC client and daemon startup |
| `runtime/extension/workspace-state.mjs` | Workspace configuration, ownership state, orphan recovery |
| `runtime/extension/workspace-adoption.mjs` | Navigation and tab adoption |
| `runtime/extension/workspace-manager.mjs` | Pool allocation, release and public RPC |

The daemon remains the sole CDP owner. Legacy paths and Action modules are
retained; the source layout does not change the installation layout.

## Shared worker boundary

The worker isolates blocking Action/VM execution from Core. It is not a
security sandbox for trusted Node modules. Both runtimes reuse the worker
protocol and Action SDK. Native source and the Rust interoperability probe
are maintained only on the [rust branch](https://github.com/lalalic/webhelm/tree/rust).
See [Worker Protocol v1](worker-protocol-v1.md) and the
[shared Runtime Contract Suite](runtime-contract-tests.md).

## Maintenance and acceptance

Every maintained repository text file must be at most 500 lines. Split by
responsibility, preserve public behavior, and run the line-limit gate,
unit/integration tests, isolated Chrome tests, and package dry run. Keep
release/deployment separate from this development branch.
