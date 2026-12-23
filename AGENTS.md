# WebHelm repository engineering rules

- The Skill lives in `lalalic/webhelm/skills/webhelm`. The distributed Skill contains user-facing guidance, operational scripts and the stable CLI launcher; maintainers keep developer guides, tests and repository policy outside it. Extension source belongs only in `runtime/extension/` and is deployed by the daemon to `~/.local/webhelm/extension`, never bundled in the Skill. It does **not** own the Runtime or platform Actions.
- The npm Runtime is under the repository's `runtime/` and `bin/` and is published as `webhelm` from Node.js main; do not publish before registry ownership and release approval. The `rust` branch and pinned old npm versions are legacy, not the current release channel. Node.js `main` contains only Node.js Runtime implementation and is the source of truth for shared Extension and Action SDK files. Native Rust sources, build/release tools and Rust-only tests belong on `rust`. Keep JS compatibility for existing Rust installations; cross-engine CI checks out both branches.
- Official site implementations belong in the private `lalalic/webhelm-actions` source checkout and ship as a signed single-file module. Protected Official billing (wallet, receipt verification, reservation and settlement) is part of the signed private bundle. Keep global Statistics in public Runtime and never require billing for Local/Public/free Actions. Public reusable helpers belong in `runtime/action-sdk/`; Local Actions remain under `~/.local/webhelm/platforms`. Keep SDK source mirrors in sync.
- Preserve and migrate the existing signed-in Chrome profile to `~/.local/webhelm/chrome` (compatibility symlink from `~/.config/webhelm/chrome`), extension ID, queue database and Session IPC; never silently switch to a second browser profile or start a parallel queue dispatcher.
- Raw CDP stays private to Runtime. Add semantic helpers for routine operations; reviewed user helpers use the centrally checked broker. Read [Browser helper development](docs/browser-helpers.md) for policy and migration.
- Profiles are user-managed persistent resources: only Extension Advance → Profiles may create/rename/delete them. Agent tests use existing user-authorized Profiles and owned Sessions; never bypass this boundary via Shell or CDP.
- Browser Sessions own their tabs and CDP targets; releases must not close unrelated tabs. Use one CDP WebSocket and explicit independent Session attachments, without a global browser lock. Serialize only shared extension tab lease acquisition.
- Chrome MV3 service workers may be asleep. Use an existing extension page or a temporary task-owned extension page and `chrome.runtime.sendMessage` to wake it; clean up temporary tabs. Do not use the obsolete browser-level CDP ServiceWorker.startWorker command.
- Preserve `result.stdout` JSON and structured `result.value` for NeoY and Relay callers. Expose `webhelm capacity` without a Python process.
- Agent startup commands and npm/Skill releases are independent. Installed Node Skills use their staged Node Runtime or an explicitly reviewed checkout; never resolve the Rust npm package implicitly. neither path may restart a daemon with active Sessions or queued turns.
- After changes, run tests, inspect the npm tarball for accidental bundled Actions/secrets, test real Chrome with owned temporary tabs, and only then push/release. Record verified vs unverified site behavior in the Actions repository.

- For a **new** unsupported site, follow the public guide `skills/webhelm/references/local-actions.md`. All new manifests, Actions, tests, and readme files live only at `$HOME/.local/webhelm/platforms/<slug>/`, never inside this Skill or npm. Keep Local Actions separate from downloaded Official versions.

## Optional ChatGPT end-to-end diagnostics

The ChatGPT three-MVP script is an optional, deliberately authorized live-browser
diagnostic, **not a merge, push, live, or cleanup prerequisite**. When explicitly
requested and permitted, run
`WEBHELM_MVP_ALLOW_SEND=1 npm run test:e2e:chatgpt-mvps` against the intended daemon. The script sends real
messages, so never include it in default `npm test`, retry ambiguous turns,
or disturb unrelated Sessions/tabs. Report unverified behavior accurately.

## Source navigation

- Maintain every repository text file at 500 lines or fewer. Split by responsibility; do not compress implementation code to evade the limit. Chrome-required locale catalogs use one message entry per line. `npm test` enforces the limit before running tests.

Design, Planner, Implementation and Reviewer use this entry and only relevant current references. Use the discovered `code-intelligence` Skill for targeted implementation evidence; use the actual checkout and tests to resolve discrepancies. Do not bulk-read source or historical evidence.

Read [Action contracts](docs/action-contract.md) for manifest metadata, discovery and validation.
Action design should compose general WebHelm Helpers with reusable Platform
Helpers and expose useful semantic operations to HealAgent; see the
[Platform Action Helpers contract](docs/platform-action-helpers.md).
Keep Core site-agnostic and retain general Helper fallback.

Read [Queue integration](docs/QUEUE_INTEGRATION.md) for queue/session work and [Demo engine](docs/demo-engine.md) for demo changes; verify applicable details against current runtime code. Audit/evidence docs are not default context.
