# WebHelm 2.0 Runtime refactor

## Status: Node.js modularization

The 2.0 development branch is intentionally separate from the deployed 1.x
runtime. The initial increment preserves existing CLI and daemon IPC contracts,
browser ownership rules, Extension identity, Action API, and persistent queue
behavior. It does not yet change the process model or introduce Rust.

## Ownership

| Module | Responsibility |
| --- | --- |
| `runtime/node-daemon.mjs` | Composition, browser transport, daemon lifecycle |
| `runtime/core/browser/helpers.mjs` | Session-scoped browser operations and capability checks |
| `runtime/core/session/manager.mjs` | Session and Design Mode lifecycle, lease cleanup |
| `runtime/core/session/action-runner.mjs` | Action orchestration, receipts, credits and cleanup |
| `runtime/action-worker/session-execution.mjs` | Persistent JavaScript VM execution adapter (currently in-process) |
| `runtime/core/control/extension-control.mjs` | Extension command processing and synchronization |
| `runtime/core/demo/session-demo.mjs` | Session demo operations |
| `runtime/protocol/server.mjs` | Existing JSON line IPC framing |
| `runtime/core/ipc/client.mjs` | Compatible IPC client and daemon startup |
| `runtime/extension/workspace-state.mjs` | Workspace configuration, ownership state, orphan recovery |
| `runtime/extension/workspace-adoption.mjs` | Navigation and tab adoption |
| `runtime/extension/workspace-manager.mjs` | Pool allocation, release and public RPC |

The daemon remains the sole CDP owner. Legacy paths and Action modules are
retained; the source layout does not change the installation layout.

## Next migration boundary

Before replacing the Core in Rust, move the Action and persistent VM execution
into supervised Node.js processes. Define a serializable helper capability
protocol, preserve the live Session namespace, enforce operation ownership and
revocation in the Core, and test cancellation and worker death. Queue policy
callbacks must retain transaction/ordering semantics. Do not introduce a second
queue dispatcher or a second CDP owner.

The initial extraction is not an out-of-process worker, fault-isolation
guarantee, or Rust implementation.

## Maintenance and acceptance

Every maintained repository text file must be at most 500 lines. Split by
responsibility, preserve public behavior, and run the line-limit gate,
unit/integration tests, isolated Chrome tests, and package dry run. Keep
release/deployment separate from this development branch.
