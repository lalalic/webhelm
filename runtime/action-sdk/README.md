# Public WebHelm Action SDK

MIT-licensed, site-agnostic reusable Action modules. These files are the canonical source for Official builds and Local Action developers. Site-specific implementations do not belong here. The Official development checkout mirrors these three modules for direct source execution; its build rejects any drift and resolves imports from this public directory.

- `_action_helpers.mjs`: timing, logging and generic Action context.
- `_heartbeat_url.mjs`: protected-route login probe, with caller-owned classifier.
- `_publish_guard.mjs`: publish intent validation, file integrity and receipt guards.

For optional reusable platform operations, see the [Platform Action Helpers
contract](../../docs/platform-action-helpers.md). Share implementation functions
within platform adapters; do not add site-specific behavior to this SDK.
