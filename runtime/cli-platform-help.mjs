export const platformHelp = {
  'platform list': `webhelm platform list — discover installed website platforms

Usage:
  webhelm platform list

Output: JSON array of available site names, read from installed Actions.

Example:
  webhelm platform list`,
  'platform profile': `webhelm platform profile — inspect a website integration

Usage:
  webhelm platform profile PLATFORM [ACTION]
  webhelm platform profile --all

Arguments:
  PLATFORM    Site name from 'webhelm platform list'

Output: JSON platform profile with available Action contracts, or a single
Action contract when ACTION is supplied. --all returns a JSON array of all
installed platform profiles in a single read-only source snapshot. Read the
contract before building input.

Example:
  webhelm platform profile chatgpt`,
  'platform source': `webhelm platform source — inspect Local Action source or Official Action contract

Usage:
  webhelm platform source PLATFORM ACTION

Arguments:
  PLATFORM    Site name from 'webhelm platform list'
  ACTION      Action name defined by the site's manifest

Output: JavaScript source text (not JSON). Inspection has no browser effect.

Example:
  webhelm platform source z new-turn`,
  'platform run': `webhelm platform run — execute an installed site Action

Usage:
  webhelm platform run PLATFORM ACTION --session-id SESSION_ID [--config FILE] [--url URL] [--healagent TEMPLATE_OR_JSON]
  webhelm platform run PLATFORM ACTION --auto-session [--config FILE] [--url URL] [--healagent TEMPLATE_OR_JSON]
  webhelm platform run PLATFORM QUEUED_ACTION [--config FILE]

Arguments:
  PLATFORM       Site name from 'webhelm platform list'
  ACTION         Action name declared by the site's manifest

Options:
  --session-id ID Reuse a caller-owned Session (normal interactive mode)
  --auto-session  Create and release a Session for one self-contained Action
  --timeout-ms MS   Direct Action deadline (1000–1200000); default unchanged
  --config FILE   Read a JSON object of Action-specific inputs (default: {})
  --healagent TEMPLATE_OR_JSON  Trusted recovery CLI for this direct invocation; overrides WEBHELM_HEALAGENT
  --url URL       Optional initial URL for a browser Action
  -h, --help     Show help without executing an Action

--session-id and --auto-session cannot be combined. A Platform Policy in
queues/*.mjs makes a no-Session invocation asynchronous and durable; providing
--session-id runs the declared Action directly. No mode flag or config field.
Use webhelm platform run PLATFORM ACTION --help for the Action contract, or
webhelm platform profile PLATFORM ACTION for machine-readable JSON.
Legacy Actions without declared metadata may require platform source.
HealAgent runs only if the Action explicitly calls helpers.ai.healagent().
The provider must be non-interactive: no TTY, prompts or waiting for approvals.
JSON_ARGV and WEBHELM_HEALAGENT are JSON arrays, e.g. ["/path/to/provider","--flag"], not shell strings.
The flag overrides the CLI environment, then the daemon environment, then
the saved Global HealAgent in Advance > Setup.
stdin: one JSON document followed by EOF, protocol webhelm.healagent.v1.
Fields: protocol, cli, instructions, platform, action, session_id, target_id,
metadata (including output schema), input, source, exception, context, logs.
stdout: exactly one JSON value matching metadata.output; no wrapper or logs.
stderr: diagnostics only. Exit 0 on success, nonzero on failure. Deadline: 150s.
Use the webhelm Skill (SKILL.md and references/healagent.md) as the primary
browser operation guide. Use the supplied CLI and inherited environment on
the original Session/Tab; no setup, start, switch, activate or stop.
The borrowed-Session contract overrides normal Skill lifecycle instructions.
The original caller owns cleanup. Optional fix proposal: write diagnosis,
solution, evidence and optional test strings to WEBHELM_HEALAGENT_FIX_FILE.
Local records: ~/.config/webhelm/healagent-fixes/ (not applied automatically).
Queued Actions use the daemon environment or the saved Global HealAgent.
Output: JSON Action result. An accepted submission may require later verification.

Examples:
  webhelm platform run example read-title --session-id SESSION_ID --healagent '["/path/to/provider"]'
  webhelm platform run z new-turn --session-id SESSION_ID --config ./turn.json
  webhelm platform run chatgpt new-turn --config ./turn.json
  webhelm platform run chatgpt new-turn --session-id SESSION_ID --config ./turn.json`,
  'platform sync': `webhelm platform sync — update installed site Actions

Usage:
  webhelm platform sync

Fetches and fast-forwards the Actions checkout. Refuses to overwrite local
changes or a diverged checkout. Does not update the browser Runtime.
Output: JSON sync status and revision.

Example:
  webhelm platform sync`,
  'platform publish': `webhelm platform publish — publish verified site Action changes

Usage:
  webhelm platform publish --message "DESCRIPTION"

Options:
  --message DESCRIPTION  Required commit description (8–250 characters)
  -h, --help             Show help without publishing

Runs the independent Actions tests, stages site Action files, commits, and
pushes without force. Use only for reviewed, authorized changes. Do not
publish account data, secrets or browser traces.
Output: JSON publish status and revision.

Example:
  webhelm platform publish --message "fix(z): update composer selector"`,
  pack: `webhelm pack — manage signed Official GitHub releases and Public npm Action Packs

Usage:
  webhelm pack install --all
  webhelm pack install SLUG VERSION
  webhelm pack install-public NAME VERSION
  webhelm pack rollback SLUG VERSION
  webhelm pack install --help
  webhelm pack link CHECKOUT             Link a trusted Official developer checkout
  webhelm pack unlink                    Restore previous immutable pack (if any)

Free Packs require no GitHub login. The existing Actions checkout is preserved.
Developer links are device-local and suspend automatic Official Pack replacement.
`,
  'pack install': `webhelm pack install — verify and install a registry Action Pack

Usage:
  webhelm pack install --all
  webhelm pack install webhelm-actions VERSION

--all resolves the current signed Official release and installs every
platform and shared helper. Repeating it updates the pack or returns already
installed. The daemon automatically checks for new signed releases every five
minutes while idle after installation. Local custom Actions are untouched.
No public npm packs are installed.

Downloads the single compiled module anonymously, verifies its Ed25519
signed manifest and SHA-256 digest, then atomically selects the new version under ~/.local/webhelm/registry-packs. Downloads require no account.
The Actions Git checkout is untouched. Action usage prices are local.
Output: JSON install result.`,
  'pack install-public': `webhelm pack install-public — install a public npm Action Pack

Usage:
  webhelm pack install-public NAME VERSION

The package must have keyword webhelm-actions and declare webhelm.platforms.
No lifecycle scripts or dependencies are installed. SHA-512 integrity is checked.
Actions execute with local Runtime privileges; install only trusted packages.
`,
  'pack rollback': `webhelm pack rollback — select an installed Pack version

Usage:
  webhelm pack rollback webhelm-actions VERSION

Compares installed files to the exact signed versioned release, then changes only the Pack's current symlink. The Actions Git checkout
and browser Runtime are untouched. Output: JSON rollback result.`,
};
