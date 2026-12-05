# Node.js / Rust shared product surface

Rust `main` is the source of truth for the Extension and Action SDK.
The `nodejs` branch tracks the same Extension version, Action worker,
manifest/output contracts, marketplace modules, and Action settings.
Actual platform Actions remain in the single lalalic/webhelm-actions repository.
Never create engine-specific copies of platform Actions.

Before merging or releasing Node.js changes, fetch origin and run
`node scripts/check-shared-parity.mjs origin/main`.
Port shared changes unchanged; implement engine-specific adaptations in Core.
Extension source parity does not establish behavioral parity.

The initial synchronization targets main c7e6f42 (3.0.14).
This branch is private for npm publication until a separate release channel
and engine migration/upgrade strategy are verified.
Human-action ask/resume is implemented in Node Core, CLI and control mailbox.
Local regression tests cover callback success/failure, duplicate requests and
normal idle expiry; real Chrome acceptance is still pending.
HealAgent reuses the original Session ID with no new token in Node Core.
The Action lock is released before the provider runs; Session/Tab ownership
changes are refused during recovery, and output is independently verified.
Local integration covers a real provider and CLI over isolated IPC with
fixture browser helpers; real Chrome and model acceptance remain pending.
Remaining Core work includes silent upgrade/lease recovery. Do not deploy this branch as a
drop-in 3.0.14 replacement before equivalent live acceptance.
