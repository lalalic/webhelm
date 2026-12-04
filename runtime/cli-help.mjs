// CLI help is the single agent-facing command reference. Keep it in sync with
// the dispatcher's supported commands and flags.
const common = 'Use \`webhelm COMMAND --help\` or \`webhelm help COMMAND\` for detailed usage.';

const sections = {
  '': `webhelm — operate managed Chrome through persistent browser Sessions and site Actions

Usage:
  webhelm <command> [options]
  webhelm stats status|enable|disable     Manage anonymous statistics reporting
  webhelm credits status                  Read local credit balance and usage
  webhelm credits topup CENTS             Open a prepaid credit Checkout
  webhelm credits refresh                 Import verified payment receipts
  webhelm help [command [subcommand]]

Commands:
  webhelm setup                            Set up managed Chrome and local Actions
  webhelm status                           Report browser and daemon status (JSON)
  webhelm ensure                           Check and recover managed Chrome health
  webhelm upgrade [--force]                Check npm and upgrade the Runtime
  webhelm capacity                         Report available browser capacity (JSON)
  webhelm session start [--url URL | --file HTML_FILE]        Start a persistent browser Session
  webhelm session list                    List CLI-owned Sessions
  webhelm chatgpt identify MARKER         Resolve calling ChatGPT conversation (experimental)
  webhelm session tools ID                Discover native WebMCP tools (JSON)
  webhelm session snapshot ID             Capture current page snapshot (JSON)
  webhelm session exec ID [--code-file F]  Run JavaScript in a Session
  webhelm session heartbeat ID            Keep a Session alive during idle waits
  webhelm session stop ID|--all           Stop a Session or explicitly stop all CLI Sessions
  webhelm design start --url URL          Open reference site with native ChatGPT Split View
  webhelm design attach ID                Split an existing CLI Session
  webhelm design status                   Show active Design Mode Sessions
  webhelm design stop ID                  Unsplit; stop only Design-created Sessions
  webhelm platform list                   List installed website integrations
  webhelm platform profile NAME [ACTION]  Inspect machine-readable Action contracts
  webhelm platform source NAME ACTION     Read the source of an installed Action
  webhelm platform run NAME ACTION [...]  Execute an installed site Action
  webhelm platform sync                   Update installed site Actions
  webhelm platform publish --message MSG  Publish reviewed site Action changes
  webhelm pack install --all              Install all official Actions at latest GitHub commit
  webhelm pack install SLUG VERSION       Verify and install an official Action Pack
  webhelm pack install-public NAME VERSION Install trusted third-party npm Action Pack
  webhelm pack rollback SLUG VERSION      Select a previously installed Pack version
  webhelm stats status|enable|disable     Manage anonymous statistics reporting
  webhelm credits status                  Read local credit balance and usage
  webhelm credits topup CENTS             Open a prepaid credit Checkout
  webhelm credits refresh                 Import verified payment receipts
  webhelm help [command [subcommand]]     Show command help
Options:
  -h, --help                       Show help without running the command
  -V, --version                    Print the installed Runtime version

Output: operational commands emit JSON; platform source prints JavaScript source.
${common}`,
  help: `webhelm help — show command usage without side effects

Usage:
  webhelm --help
  webhelm help [COMMAND [SUBCOMMAND]]
  webhelm COMMAND [SUBCOMMAND] --help

Shows all commands or detailed usage for any available command and subcommand.
Help never initializes Chrome, changes Sessions, or runs site Actions.

Example:
  webhelm help session exec`,
  stats: `webhelm stats — anonymous statistics reporting

Usage:
  webhelm stats status | enable | disable

New installations report published Action counts and ad receipts every 15 minutes. Existing preferences remain unchanged. Disable stops future collection and uploads.
`,
  setup: `webhelm setup — prepare local Actions and managed Chrome

Usage:
  webhelm setup

Initializes or reuses the site Actions checkout, starts or reuses managed
Chrome and its daemon, and registers the login-time health check.
Does not replace an existing Actions checkout with local changes.
Output: JSON with status, Actions checkout path, daemon and browser details.

Example:
  webhelm setup`,
  upgrade: `webhelm upgrade — update the npm Runtime when safely idle\n\nUsage:\n  webhelm upgrade [--force]\n\nChecks npm once. Stages newer Runtime without executing install scripts.\nCutover waits until all Sessions and in-flight queue workers are idle;\notherwise reports deferred and retries on the next hourly LaunchAgent run.\nOld daemons without the upgrade protocol defer safely.\n--force bypasses idle checks and sends SIGTERM to the verified WebHelm\ndaemon (including legacy versions), which is then restarted.\nActive Sessions and in-flight queue work may be interrupted.\nThe hourly updater never uses --force.\nNever updates a source-mode checkout or deliberately restarts Chrome.\n\nOutput: JSON current, upgraded, deferred, or source_checkout.`,
  status: `webhelm status — inspect managed browser and daemon

Usage:
  webhelm status

Output: JSON describing CLI version, installed Actions location, managed
Chrome process and profile, health-check state, and daemon Session count.

Example:
  webhelm status`,
  ensure: `webhelm ensure — verify and recover managed Chrome health

Usage:
  webhelm ensure

Checks the existing daemon and managed browser and attempts a safe recovery.
May defer an incompatible upgrade while active Sessions are running.
Output: JSON health or deferred-upgrade result.

Example:
  webhelm ensure`,
  capacity: `webhelm capacity — inspect browser availability

Usage:
  webhelm capacity

Reports allocatable browser capacity without opening a Session.
Output: JSON capacity information.

Example:
  webhelm capacity`,
  design: `webhelm design — share one native site with the active ChatGPT thread

Usage:
  webhelm design <start|attach|status|stop> [options]

Start creates one managed WebHelm Session and pairs it with an existing
ChatGPT thread Tab in Chrome Split View; attach reuses an existing Session.
The Extension automatically tracks and protects the companion ChatGPT tab.
Sessions in Design Mode are heartbeat-renewed by the daemon.
Stopping Design Mode restores the original ChatGPT tab layout; a Session
created with design start is also stopped.

Examples:
  webhelm design start --url https://mobbin.com/
  webhelm design attach SESSION_ID
  webhelm design status
  webhelm design stop SESSION_ID`,
  'design start': `webhelm design start — open the selected design reference site and split with ChatGPT

Usage:
  webhelm design start (--url HTTPS_URL | --file HTML_FILE)

The native reference URL is selected by the Agent using
skills/webhelm/references/design-mode.md. Requires an existing ChatGPT
conversation tab in WebHelm managed Chrome (Chrome 155+).
No screenshot, iframe aggregator, or duplicate ChatGPT tab is created.
If no suitable thread exists, the new Session is rolled back.
--file serves local HTML and sibling assets on a temporary loopback port.

Example:
  webhelm design start --url https://www.motionlex.online/`,
  'design attach': `webhelm design attach — enable Design Mode on an existing Session

Usage:
  webhelm design attach SESSION_ID

Preserves Session identity and existing site state; opens native Split View.
Repeated calls are idempotent.

Example:
  webhelm design attach SESSION_ID`,
  'design status': `webhelm design status — list shared Design Mode Sessions

Usage:
  webhelm design status

Returns JSON with current session_id, original site URL (when known),
ownership, and heartbeat time. No browser navigation or Session creation.

Example:
  webhelm design status`,
  'design stop': `webhelm design stop — end native Split View

Usage:
  webhelm design stop SESSION_ID

Restores the companion ChatGPT Tab to its original window/group/index.
Only Sessions created with design start are also stopped; attached Sessions
return to ordinary Session lifecycle. Extension icon exit or manual Chrome
Unsplit applies the same ownership rule on the next daemon poll.
A Session stopped or garbage-collected independently also auto-unsplits.

Example:
  webhelm design stop SESSION_ID`,
  demo: `webhelm demo — record an iPhoneHelm-compatible browser demo

Usage:
  webhelm demo SESSION_ID COMMAND [OPTIONS]

Commands:
  step --title TITLE                 Add a numbered step
  spotlight (--ref REF|--label TEXT) [--text TEXT]
  annotate (--ref REF|--label TEXT) --text TEXT
  cursor|highlight (--ref REF|--label TEXT)
  caption|say --text TEXT
  clear|pause|resume|status
  wait --ms 0..30000
  start_recording --output-dir DIR [--fps 1..30]
  stop_recording --output-dir DIR --markcut PATH [--render|--no-render] [--no-voice]

Start uses daemon-owned live CDP screencast frames before Demo events and errors
when actual video is unavailable. stop writes capture.mp4, timeline.json and
Markcut's video.md, events.json, assets/screen.mp4 and rendered video.mp4 by
default. --no-render skips the final composition. Target DOM is never decorated
or input-intercepted.

Examples:
  webhelm demo SESSION_ID start_recording --output-dir /tmp/webhelm-demo --fps 15
  webhelm demo SESSION_ID step --title "Open preferences"
  webhelm demo SESSION_ID stop_recording --output-dir /tmp/webhelm-demo --markcut $(command -v markcut)`,
  session: `webhelm session — manage persistent JavaScript browser Sessions

Usage:
  webhelm session <subcommand> [options]

Subcommands:
  start [--url URL]           Start a Session and receive a session_id
  list                        List active CLI-owned Sessions
  tools ID [--discovery-ms MS] Discover current-page WebMCP tools
  snapshot ID                 Capture current page and element references
  exec ID [--code-file FILE]  Run JavaScript in a persistent Session
  heartbeat ID                Refresh the idle timer for a Session
  stop ID                     Stop one Session and release its tab
  stop --all                  Stop all CLI-owned Sessions (destructive)

Always reuse the returned session_id; stop only Sessions owned by your task.
An idle Session can be reclaimed after five minutes without activity.
Long-running workflows should heartbeat at least every 60 seconds.

Examples:
  webhelm session start --url https://example.com
  webhelm session list
  webhelm session exec SESSION_ID --code-file ./inspect.js
  webhelm session stop SESSION_ID

Run 'webhelm session <subcommand> --help' for detailed usage.`,
  'session start': `webhelm session start — open a persistent browser Session

Usage:
  webhelm session start [--url URL | --file HTML_FILE]

Options:
  --url URL     Optional initial http(s) destination
  --file FILE   Serve local HTML and sibling assets until Session stop
  -h, --help   Show help without opening a browser Session

Output: JSON containing the new session_id. Retain it for exec and stop.

Example:
  webhelm session start --url https://example.com`,
  'session list': `webhelm session list — list CLI-owned Sessions

Usage:
  webhelm session list

Output: JSON with session_count and sessions array, including session_id.
Does not create a Session.

Example:
  webhelm session list`,
  chatgpt: `webhelm chatgpt — ChatGPT convenience commands

Usage:
  webhelm chatgpt identify MARKER

Read-only caller identification using a unique tool-call marker.
Run webhelm chatgpt identify --help for details.`,
  'chatgpt identify': `webhelm chatgpt identify — identify a conversation from a tool-call marker

Usage:
  webhelm chatgpt identify MARKER

MARKER must be a fresh unique 16–128 character token (letters, digits,
hyphens or underscores). Use the exact standalone command in a Neo shell
tool call. Opens an owned temporary Session, examines recent conversation
records for the exact structured call and releases the Session.
Returns only identity evidence (JSON). Inconclusive exits nonzero.
Experimental: current coverage is the first ten ordinary visible Recents
rows; no guarantee that an in-flight call has been persisted.`,
  'session snapshot': `webhelm session snapshot — inspect the current page

Usage:
  webhelm session snapshot SESSION_ID

Runs the existing snapshot helper on the selected tab of a CLI-owned Session.
Returns JSON with session_id, target_id and snapshot text, including element
references. Refresh references after navigation or another snapshot. Does not
navigate or click.

Example:
  webhelm session snapshot SESSION_ID | jq -r '.snapshot'`,
  'session tools': `webhelm session tools — discover native WebMCP tools

Usage:
  webhelm session tools SESSION_ID [--discovery-ms MS]

Options:
  --discovery-ms MS   Discovery window (0–5000 ms; default 500)

Lists tools registered in the selected main frame of an existing CLI-owned
Session. Does not navigate or invoke tools. Output: JSON with session_id,
target_id and tools (names, descriptions, input schemas and annotations).
An empty tools array means no tools were discovered or Chrome does not
support WebMCP. Other unavailable discovery
exits nonzero.

Example:
  webhelm session tools SESSION_ID --discovery-ms 2000`,
  'session exec': `webhelm session exec — run JavaScript in an existing Session

Usage:
  webhelm session exec SESSION_ID [--code-file FILE]
  webhelm session exec SESSION_ID <<'JS'
  console.log(await snapshot());
  JS

Arguments:
  SESSION_ID       ID returned by 'webhelm session start'

Options:
  --code-file FILE Read JavaScript from FILE instead of standard input
  -h, --help      Show help without executing code

The JavaScript context persists across exec calls. Browser helpers are async:
  snapshot, page_info, goto_url, wait_for_response, wait_for_load, wait_for_element,
  fill_input, click, js, new_tab, current_tab, list_tabs,
  switch_tab, activate_tab, close_tab, upload_file, type_text, press_key,
  add_init_script, list_frames, js_in_frame, capture_screenshot, events, wait.
Read 'snapshot()' before using element references and refresh after navigation.
Raw CDP is private; use the semantic helpers. Reviewed local helper modules
can be installed in ~/.local/webhelm/helpers/ (see Skill and developer docs).
Output: JSON with execution status and captured result/stdout.

Example:
  printf 'console.log(await page_info());\\n' | webhelm session exec SESSION_ID`,
  'session heartbeat': `webhelm session heartbeat — keep an active Session alive

Usage:
  webhelm session heartbeat SESSION_ID

Refreshes the Session's idle timer without navigating or changing tabs.
Use at least every 60 seconds during long waits with no browser operations.
Output: JSON heartbeat result.

Example:
  webhelm session heartbeat SESSION_ID`,
  'session stop': `webhelm session stop — release browser Sessions

Usage:
  webhelm session stop SESSION_ID
  webhelm session stop --all

Arguments:
  SESSION_ID    Release one Session owned by the current workflow

Options:
  --all        Stop every CLI-owned Session; use only when explicitly authorized
  -h, --help  Show help without stopping Sessions

Output: JSON release result. Stopping a Session may return its tab to idle.
Do not use --all for ordinary task cleanup.

Example:
  webhelm session stop SESSION_ID`,
  platform: `webhelm platform — use installed website Actions

Usage:
  webhelm platform <subcommand> [options]

Subcommands:
  list                         List installed site platforms
  profile PLATFORM             Report site fields and capabilities
  source PLATFORM ACTION       Print the Action's JavaScript source
  run PLATFORM ACTION [opts]   Execute a site Action in a browser Session
  sync                         Fast-forward local Action definitions
  publish --message MESSAGE    Test, commit and push reviewed Action changes

Examples:
  webhelm platform list
  webhelm platform profile chatgpt
  webhelm platform source z new-turn
  webhelm platform run z new-turn --session-id SESSION_ID --config ./input.json

Run 'webhelm platform <subcommand> --help' for detailed usage.`,
  'platform list': `webhelm platform list — discover installed website platforms

Usage:
  webhelm platform list

Output: JSON array of available site names, read from installed Actions.

Example:
  webhelm platform list`,
  'platform profile': `webhelm platform profile — inspect a website integration

Usage:
  webhelm platform profile PLATFORM [ACTION]

Arguments:
  PLATFORM    Site name from 'webhelm platform list'

Output: JSON platform profile with available Action contracts, or a single
Action contract when ACTION is supplied. Read it before building input.

Example:
  webhelm platform profile chatgpt`,
  'platform source': `webhelm platform source — inspect an installed site Action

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
  webhelm platform run PLATFORM ACTION --session-id SESSION_ID [--config FILE] [--url URL]
  webhelm platform run PLATFORM ACTION --auto-session [--config FILE] [--url URL]
  webhelm platform run PLATFORM QUEUED_ACTION [--config FILE]

Arguments:
  PLATFORM       Site name from 'webhelm platform list'
  ACTION         Action name declared by the site's manifest

Options:
  --session-id ID Reuse a caller-owned Session (normal interactive mode)
  --auto-session  Create and release a Session for one self-contained Action
  --config FILE   Read a JSON object of Action-specific inputs (default: {})
  --url URL       Optional initial URL for a browser Action
  -h, --help     Show help without executing an Action

--session-id and --auto-session cannot be combined. A Platform Policy in
queues/*.mjs makes a no-Session invocation asynchronous and durable; providing
--session-id runs the declared Action directly. No mode flag or config field.
Use webhelm platform run PLATFORM ACTION --help for the Action contract, or
webhelm platform profile PLATFORM ACTION for machine-readable JSON.
Legacy Actions without declared metadata may require platform source.
Output: JSON Action result. An accepted submission may require later verification.

Examples:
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
  pack: `webhelm pack — manage Official GitHub and Public npm Action Packs

Usage:
  webhelm pack install --all
  webhelm pack install SLUG VERSION
  webhelm pack install-public NAME VERSION
  webhelm pack rollback SLUG VERSION
  webhelm pack install --help

Free Packs require no GitHub login. The existing Actions checkout is preserved.
`,
  'pack install': `webhelm pack install — verify and install a registry Action Pack

Usage:
  webhelm pack install --all
  webhelm pack install webhelm-actions COMMIT_SHA

--all resolves the current official GitHub main commit and installs every
platform and shared helper. Repeating it updates the pack or returns already
installed. The daemon automatically checks for new official commits every five
minutes while idle after installation. Local custom Actions are untouched.
No public npm packs are installed.

Fetches the exact public GitHub commit anonymously, verifies Git object
integrity, paths and manifests, then atomically selects the new version under ~/.local/webhelm/registry-packs. Downloads require no account.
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
  webhelm pack rollback webhelm-actions COMMIT_SHA

Compares all installed files to the exact public GitHub commit, then changes only the Pack's current symlink. The Actions Git checkout
and browser Runtime are untouched. Output: JSON rollback result.`,
};

export const helpTopics = Object.freeze(Object.keys(sections).filter(Boolean));
export function cliHelp(topics=[]) {
  const parts = topics.filter(Boolean);
  const key = parts.length>1 && ['session','platform','pack','design','chatgpt'].includes(parts[0])
    ? parts.slice(0,2).join(' ') : (parts[0] || '');
  if (!Object.hasOwn(sections,key)) throw Error(`unknown help topic: ${parts.join(' ')}`);
  return sections[key];
}
