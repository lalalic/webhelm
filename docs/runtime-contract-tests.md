# Shared Runtime Contract Suite

Rust and Node.js implement the same public browser, Session, Action and
Queue semantics. Shared Extension and Action SDK source parity is necessary
but not sufficient. This suite exercises both actual daemons using disposable
Chrome profiles, identical fixture Actions and newline-delimited JSON IPC.
It compares semantic observations and independently asserts invariants;
generated IDs, timestamps, ephemeral URLs, and diagnostic wording are not
required to be identical.

## Run

From a checkout containing this suite, provide both reviewed source trees and
a Rust debug daemon with its sibling native CLI:

```sh
# In each checkout: npm ci --ignore-scripts
# In the Rust checkout: cargo build --locked --bin webhelm-rust-dev --bin webhelm-cli
node test/interop/runtime-contract/run.mjs \
  --rust-repo /absolute/path/to/rust-checkout \
  --rust-bin /absolute/path/to/rust-checkout/target/debug/webhelm-rust-dev \
  --node-repo /absolute/path/to/nodejs-checkout \
  --report /tmp/webhelm-contract.json
```

Use device Node with SQLite support and Chrome. Set WEBHELM_TEST_CHROME for
a different Chrome executable. The report includes every scenario outcome
and each cross-engine difference. A failed assertion, missing scenario,
or unequal semantic result fails the command; no known-gap allowlist.

## Current scope

- Session identity, structured execution result/stdout, error, heartbeat,
  missing IDs, empty WebMCP discovery, capacity, stop and Tab reuse.
- Human-action notification, duplicate/stale request rejection, exactly
  one Resume callback and retained Session.
- Action input validation, structured result and protected receipt fields.
- Deterministic HealAgent provider invoked as a real child process with the
  actual CLI: original Session/target, exactly one live Session during
  recovery, rejection of conflicting execution/stop, independent verify,
  failed verification and original caller-owned cleanup.
- Queue idempotency/conflicting payload rejection, receipt lookup, cancel,
  and exactly-once local fixture DOM delivery and cleanup.
- Local File Server lifecycle; normal and restart-tolerant Workspace
  policies (including pending human action); upgrade admission fence.

Rust may use an internal recovery token; Node uses a borrowed-session
execution marker. Both reuse the original Session and Tab. The suite does
not assert implementation-private mechanics.

The first run identified three differences: Rust Action output overwrote
reserved receipt fields, Node lacked queue-receipt IPC, and Node accepted
Queue requests during the upgrade fence. Both engines now preserve
structured output, expose receipt lookup and block non-maintenance IPC
until the fence is released. Queue records accepted before the gate remain
durable. No external site message is sent.

## CI and limitations

Run the same suite on changes to either engine using both checked-out
branches: Node.js `main` and Rust `rust`. The test files and proof fixture are shared, not maintained as
two independent expectations. The separate per-engine unit tests remain
mandatory. Passing this suite proves its enumerated contracts, not complete
feature parity: native Split View/Design Mode, full CLI inventory, actual
registered WebMCP calls, paid credits/commerce, multi-tab concurrency,
crash/restart and cross-engine live cutover, and real logged-in platform
Actions still require additional contracts or dedicated E2E tests.
