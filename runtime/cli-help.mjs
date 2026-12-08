import {platformHelp} from './cli-platform-help.mjs';
// CLI help is the single agent-facing command reference. Keep it in sync with
// the dispatcher's supported commands and flags.
const common = 'Use \`webhelm COMMAND --help\` or \`webhelm help COMMAND\` for detailed usage.';

const sections = {
  '': `webhelm — operate managed Chrome through persistent browser Sessions and site Actions

Usage:
  webhelm <command> [options]
  webhelm stats status                    Show automatic statistics status
  webhelm credits status                  Read local credit balance and usage
  webhelm credits topup CENTS             Open a prepaid credit Checkout
  webhelm credits refresh                 Import verified payment receipts
  webhelm help [command [subcommand]]

Commands:
  webhelm setup                            Set up managed Chrome and local Actions
  webhelm profile list                     List Chrome Profiles (default is current)
  webhelm profile create NAME              Create an isolated Profile
  webhelm profile start NAME               Optional: start a Profile before use
  webhelm profile status NAME              Inspect Profile without starting it
  webhelm profile stop NAME                Stop idle named Runtime; keep Chrome open
  webhelm engine status                    Show persistent engine selection (offline)
  webhelm engine stage RELEASE SHA256      Verify and stage a local Rust candidate
  webhelm engine switch node --confirm     Explicitly switch to Node
  webhelm engine switch rust RELEASE SHA256 --confirm   Explicitly switch to Rust
  webhelm status                           Report browser and daemon status (JSON)
  webhelm footprint                        Read all local Profile footprints (JSON, no Session)
  webhelm ensure                           Check and recover managed Chrome health
  webhelm extension upgrade                Reload Extension independently
  webhelm upgrade [--force] [--from DIR]    Upgrade Node Runtime (not Extension)
  webhelm restart-state                    Report restart-blocking Sessions and leases (JSON)
  webhelm capacity                         Report available browser capacity (JSON)
  webhelm session start [--url URL | --file HTML_FILE]        Start a persistent browser Session
  webhelm session list                    List CLI-owned Sessions
  webhelm chatgpt identify MARKER         Resolve calling ChatGPT conversation (experimental)
  webhelm session tools ID                Discover native WebMCP tools (JSON)
  webhelm session snapshot ID             Capture current page snapshot (JSON)
  webhelm session exec ID [--code-file F]  Run JavaScript in a Session
  webhelm session heartbeat ID            Keep a Session alive during idle waits
  webhelm session stop ID|--all           Stop a Session or explicitly stop all CLI Sessions
  webhelm design resolve --active         Resolve the foreground Chrome Tab ID
  webhelm design resolve --url URL        Resolve exactly one matching Tab URL
  webhelm design resolve --session ID     Resolve a Session-owned Tab ID
  webhelm design bind SESSION_ID TAB_ID  Pair leased Session and user Tab
  webhelm design unbind SESSION_ID       Restore the companion Tab
  webhelm design start --url URL --tab-id ID  Create Session and bind
  webhelm design attach ID --tab-id ID    Bind an existing CLI Session
  webhelm design status                   Show active Design Mode Sessions
  webhelm design stop ID                  Unsplit; stop only Design-created Sessions
  webhelm platform list                   List installed website integrations
  webhelm platform profile NAME [ACTION]  Inspect machine-readable Action contracts
  webhelm platform source NAME ACTION     Read Local source or compiled Official contract
  webhelm platform run NAME ACTION [...]  Execute an installed site Action
  webhelm platform sync                   Update installed site Actions
  webhelm platform publish --message MSG  Publish reviewed site Action changes
  webhelm pack install --all              Install all official Actions at latest GitHub commit
  webhelm pack install SLUG VERSION       Verify and install an official Action Pack
  webhelm pack install-public NAME VERSION Install trusted third-party npm Action Pack
  webhelm pack rollback SLUG VERSION      Select a previously installed Pack version
  webhelm stats status                    Show automatic statistics status
  webhelm credits status                  Read local credit balance and usage
  webhelm credits topup CENTS             Open a prepaid credit Checkout
  webhelm credits refresh                 Import verified payment receipts
  webhelm help [command [subcommand]]     Show command help
Options:
  --profile NAME                   Route a command to a named Profile (default: current Chrome)
  -h, --help                       Show help without running the command
  -V, --version                    Print the installed Runtime version

Output: operational commands emit JSON; platform source prints Local JavaScript or Official contract JSON.
${common}`,
  footprint: `webhelm footprint — read every local Chrome Profile footprint (read-only)

Usage:
  webhelm footprint

Emits JSON with all configured Profile names, running flags,\nExtension observations and freshness. No profile is silently selected.
Does not start Chrome, create a Session or collect chat messages.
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
  webhelm stats status

All non-heartbeat Action counts are uploaded automatically every 15 minutes. Advertisement receipts retain their separate consent.
`,
  engine: `webhelm engine — explicit managed runtime selection

Usage:
  webhelm engine status
  webhelm engine stage RELEASE SHA256
  webhelm engine switch node --confirm
  webhelm engine switch rust RELEASE SHA256 --confirm

Status reads persistent selection without starting Chrome.
Stage verifies the trusted manifest digest and installs a local candidate
alongside the existing Runtime. It does not activate the candidate.
Switch requires the same Runtime version, a healthy incumbent, no active
Sessions or pending Queue work, and explicit --confirm. Failed clean launch
rolls back; uncertain ownership blocks takeover. Chrome is not restarted.
The npm updater defers when Rust is selected; no remote Rust upgrade yet.
`,
  profile: `webhelm profile — manage isolated Chrome user-data directories

Usage:
  webhelm profile list
  webhelm profile create NAME
  webhelm profile start NAME
  webhelm profile status NAME
  webhelm profile stop NAME
  webhelm --profile NAME session start --url URL
  webhelm platform run PLATFORM ACTION --profile NAME --auto-session

Default is the existing managed Chrome, unchanged. Named Profiles use independent
Chrome, Sessions, Queues and Extension storage. Actions, settings, credits and
statistics are shared. Stop named Runtimes before shared maintenance; Chrome and
its login state remain open. Named Profiles start automatically on their first browser command. Ports are allocated and saved automatically.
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
  upgrade: `webhelm upgrade — update the npm Runtime when safely idle\n\nUsage:\n  webhelm upgrade [--force]\n\nChecks npm once. Stages newer Runtime without executing install scripts.\nCutover waits until all Sessions and in-flight queue workers are idle;\notherwise reports deferred and retries on the next hourly LaunchAgent run.\nOld daemons without the upgrade protocol defer safely.\n--force bypasses ordinary Session blockers while preserving restart-tolerant\nSessions through handoff. Ordinary Sessions may be stopped. If protected\nownership cannot be handed off safely, the upgrade is deferred.\nThe hourly updater never uses --force.\nNever updates a source-mode checkout or deliberately restarts Chrome.\n\nOutput: JSON current, upgraded, deferred, or source_checkout.`,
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
  design: `webhelm design — platform-neutral native Chrome Split View

Usage:
  webhelm design <resolve|bind|unbind|start|attach|status|stop> [options]

Design Mode MUST belong to a live WebHelm Session. Its first Tab is
the Session's currently leased Tab in a configured WebHelm-managed group.
The Agent supplies the second user-owned Tab after identifying it via
self or a platform Action. WebHelm remains platform-neutral.

Commands:
  resolve --active                    Return the foreground Tab ID now
  resolve --url EXACT_HTTP_URL        Find exactly one existing Tab
  resolve --session SESSION_ID        Find the owned Session's Tab
  bind SESSION_ID TAB_ID             Pair an existing leased Session and Tab
  unbind SESSION_ID                  Restore the user Tab; keep Session running
  start (--url URL|--file FILE) --tab-id TAB_ID  Create Session and pair
  attach SESSION_ID --tab-id TAB_ID    Pair existing Session with exact Tab
  status                              List active Session-owned bindings
  stop SESSION_ID                     Restore and stop only Design-created Session

Do not guess when the agent identity or target URL is ambiguous.`,
  'design resolve': `webhelm design resolve — resolve an existing Chrome Tab ID

Usage:
  webhelm design resolve --active
  webhelm design resolve --url EXACT_HTTP_URL
  webhelm design resolve --session SESSION_ID

Read-only. An exact URL must match one Tab. The foreground Tab is a
time-sensitive observation and should be resolved before switching away.
Session resolution validates ownership of the selected CLI Profile.

Example:
  webhelm design resolve --url https://chatgpt.com/c/THREAD_ID`,
  'design bind': `webhelm design bind — pair one leased Session with a user Tab

Usage:
  webhelm design bind SESSION_ID TAB_ID [--expect-url EXACT_URL]

The first pane is always obtained from an active, CLI-owned WebHelm Session
whose physical Tab is leased in its configured managed Chrome group.
The second pane is the explicit caller-owned Tab ID. Raw Tab-to-Tab
binding is refused. --expect-url verifies the companion URL before binding.
No platform is inferred; neither pane is navigated or closed.

Example:
  webhelm design bind SESSION_ID 456 --expect-url https://chatgpt.com/c/THREAD_ID`,
  'design unbind': `webhelm design unbind — restore the companion Tab

Usage:
  webhelm design unbind SESSION_ID

Unsplit and restore the user Tab's original window, group and index.
The Session and its leased managed Tab remain running.

Example:
  webhelm design unbind SESSION_ID`,
  'design start': `webhelm design start — create Session, bind an explicit Tab

Usage:
  webhelm design start (--url HTTPS_URL | --file HTML_FILE) --tab-id TAB_ID

The Agent must resolve the companion Tab ID first. The new Session is
rolled back on failure. --file serves local HTML/assets on loopback.

Example:
  webhelm design start --url https://www.motionlex.online/ --tab-id 456`,
  'design attach': `webhelm design attach — bind Session to an explicit Tab

Usage:
  webhelm design attach SESSION_ID --tab-id TAB_ID

Preserves Session identity and existing site state. Repeated calls with
the exact same Tab ID are idempotent.

Example:
  webhelm design attach SESSION_ID --tab-id 456`,
  'design status': `webhelm design status — inspect active Tab bindings

Usage:
  webhelm design status

Returns Session-owned bindings with session_id, tab1_id, tab2_id,
binding_id and ownership. Read-only, no browser navigation.

Example:
  webhelm design status`,
  'design stop': `webhelm design stop — stop a Session-based Design Mode

Usage:
  webhelm design stop SESSION_ID

Restores original Tab layout; stops only Design-created Sessions.
Use design unbind for ordinary pairs or to keep an attached Session.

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
  ...platformHelp,
};

export const helpTopics = Object.freeze(Object.keys(sections).filter(Boolean));
export function cliHelp(topics=[]) {
  const parts = topics.filter(Boolean);
  const key = parts.length>1 && ['session','platform','pack','design','chatgpt'].includes(parts[0])
    ? parts.slice(0,2).join(' ') : (parts[0] || '');
  if (!Object.hasOwn(sections,key)) throw Error(`unknown help topic: ${parts.join(' ')}`);
  return sections[key];
}
