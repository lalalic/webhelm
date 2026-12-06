# WebHelm Worker Protocol v1

The Core spawns one lazy Node.js worker per Session. The same worker runs
Actions and persistent Session JavaScript. Core retains browser leases,
CDP, credits, queue transactions, deadlines and capability authority.

## Transport

The worker entry is `runtime/action-worker/session-process.mjs`. Inherit
two private full-duplex sockets: descriptor 3 (async) and descriptor 4
(sync). Stdout and stderr are independent of protocol traffic. The
production Node supervisor uses `spawn`, and the Rust probe uses Unix
socket pairs and inherited descriptors. Neither requires Node's private
IPC or V8 serialization.

Each UTF-8 message is one JSON object followed by LF:

```json
{"v":1,"message":{"type":"ready"}}
```

Each frame, including LF, is bounded to 64 MiB on fd 3 and 2 MiB on fd 4.
Frames may be split across arbitrary reads; a read may contain several
frames. Wrong versions, invalid UTF-8, invalid envelopes and oversized
frames are rejected. Both channels use the same envelope.

## Async messages (fd 3)

| Direction | Message | Fields |
| --- | --- | --- |
| Worker → Core | ready | type |
| Core → Worker | run | type, run, kind, names, execution fields |
| Worker → Core | helper | type, run, id, name, args |
| Core → Worker | helper-result | type, run, id, value or error |
| Worker → Core | log | type, run, line, stream |
| Worker → Core | result | type, run, ok, value or error |

For `kind: "exec"`, execution fields are sessionId, code, timeout.
For `kind: "action"`, fields are platform, action, config, resolved.file.
The Core chooses and validates the Action path; the worker loads it.

A run identifier is unique within the supervisor. One run per worker can
be active. Helper call IDs correlate async requests and responses. Names
advertise the permitted ordinary helper functions; the WebMCP namespace
uses explicit `webmcp.tools` and `webmcp.tool` dispatch. A result error
includes name, message and optionally terminal; a helper error is a
string. Core rejects stale capabilities and does not retry uncertain
Action side effects automatically.

## Sync messages (fd 4)

A worker requests `{run,name,args}`; Core replies with `{value}` or
`{error}`. No concurrent sync calls are issued by the worker. Only
`events()`, `target_id`, and `targetId` are synchronous. Blocking I/O is
confined to the worker, preserving legacy Action behavior.

## Value encoding

Plain JSON objects, arrays, strings, booleans, finite numbers and null
are passed normally. Reserved object key `$wh` denotes extended values:

| Tag | Value |
| --- | --- |
| undefined | omitted |
| bigint | decimal string |
| number | "-0", "NaN", "Infinity", "-Infinity" |
| buffer, ArrayBuffer, DataView | base64 bytes |
| date | encoded milliseconds since Unix epoch |
| map | array of encoded key/value pairs |
| set | array of encoded values |
| regexp | object with source and flags |
| TypedArray constructor name | encoded numeric element array |
| object | encoded object containing literal reserved key |

An ordinary object with its own `$wh` key is wrapped in the object tag.
Functions, symbols and cyclic object graphs cannot cross the boundary.
Object reference identity and custom prototypes do not cross. Persistent
VM state stays inside the worker; normal Action receipts are still JSON.
The frame limit also bounds large transfers; it does not restrict native
Node.js filesystem or subprocess APIs inside Actions.

## Reproduce

On macOS/Linux with Node installed, from the repository root:

```sh
npm test
WEBHELM_WORKER_ONLY=1 npm run test:e2e:extension
npm run test:e2e:extension
npm pack --dry-run
```

The optional Rust interop probe is maintained on the [rust branch](https://github.com/lalalic/webhelm/tree/rust), where `npm run test:interop:worker` requires Cargo. The executable talks to the actual production worker without
a Node Core, exercising persistent VM state and an Action with sync and
async helper calls, UTF-8, undefined, WebMCP dispatch and native imports.
It uses synthetic helper responses, not a live Rust-owned browser.
