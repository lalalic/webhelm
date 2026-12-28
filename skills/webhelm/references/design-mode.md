# Design Mode — explicit Tab-to-Tab Chrome Split View

Use for visual collaboration with an original site, app, or demo.
The Agent identifies its existing WebHelm Session and the user-owned
companion Tab. The first Tab MUST be leased and managed by that Session;
unmanaged pairs are forbidden. This is independent of the chat platform.
All operations must remain on one Neo Node and WebHelm Profile.

## Pick a starting site

The Agent chooses the closest **original site**, not a local term catalog.
These are examples, not a required set; follow the user's named URL/site and
verify availability before claiming that any specific search/demos work.

| User intent | Default site | Alternative (different focus) |
|---|---|---|
| Web UI motion / effects | https://www.motionlex.online/ | https://vibe-dictionary.picamoji.com/ (interactive effect terms) |
| Web page layouts and patterns | https://www.awwwards.com/ | https://www.figma.com/community |
| iPhone / iOS app UI | https://mobbin.com/ | https://screenlane.com/ (mobile screen patterns) |
| General app / desktop UI | https://mobbin.com/ | https://www.figma.com/community |
| App button animation / interaction | https://www.motionlex.online/ | https://rive.app/community/ (interactive animation) |
| Video / camera transitions / shot language | https://eyecannndy.com/ | https://vincentwei1021.github.io/video-shotcraft/ |
| Motion graphics / Lottie | https://lottiefiles.com/ | https://rive.app/community/ |

For "app UI", use Mobbin by default. Prefer a motion demo site if the user
specifies button behavior, animation, or micro-interactions. For iPhone native
apps, the reference website is viewed through Chrome; actual iOS UI execution
still requires a phone-testing tool.

## Agent workflow

1. Select the working Neo Node and WebHelm Profile with the user Footprint.
2. Ask the user to focus the ordinary Chrome Tab they want beside the design
   site; no provider, self, chat-ID or Web Chat identification is needed.
3. Start or reuse a managed WebHelm Session:
   `webhelm --profile PROFILE session start --url https://mobbin.com/`.
4. Invoke the Helper from that Session:

   ```js
   await helpers.design_mode.enter()
   ```

   It captures the focused user Tab at invocation, then pairs it with the
   Session's verified managed leased Tab. If the browser is not focused or
   its active Tab is managed, fail closed. Do not guess from history.
5. The same Session supports:

   ```js
   await helpers.design_mode.status()
   await helpers.design_mode.exit()
   ```

   The Extension menu also provides **Exit Design Mode** for active Sessions.
6. Session Stop, GC or manual Chrome Unsplit restores the user Tab.

## Toolbar quick start (user-started)

The Extension menu has a **Design Mode** row, so the user can start a pair
without asking an Agent first:

- On a ChatGPT, Claude or Gemini chat: **Start in this chat**. A new managed
  Session opens `about:blank` on the left; the chat stays on the right.
- On any other HTTP(S) page: pick **ChatGPT**, **Claude** or **Gemini**. A new
  managed Session reopens that page's URL on the left and a new chat opens on
  the right. The user's own Tab stays where it was (the left side is a reload,
  so unsaved form input is not carried over).

The chat's composer is prefilled, never sent, with the Session ID and the
command `webhelm [--profile P] session exec SESSION_ID`. An Agent that receives
that prompt uses **that** Session; it must not start another one. The Session
is owned by Design Mode: Exit, Unsplit or closing either Tab stops it, and the
chat Tab is kept.

## Invariants

- Enter has no arguments and never accepts a caller-provided Tab ID.
- Anchor is always the current Session's verified lease in its configured
  managed group. The companion is the ordinary active user Tab **at entry**.
- No web chat recognition, provider action, exact-thread matching or cached
  activity determines the companion.
- Managed/leased/pinned/already-split/unfocused Tab candidates fail closed.
- The user's Tab is never navigated or closed; original window, group and
  index persist through Extension reload and restore on exit.
- Enter is idempotent for an active Session. Exit is idempotent and keeps the
  Session alive. Only Session Stop releases the lease.
- For active pairs the toolbar offers **Exit Design Mode**; the quick start
  row only ever pairs a new Session with a user-owned chat Tab.
- Operations are confined to one Node and WebHelm Profile.

## Example

```sh
webhelm session start --url https://www.figma.com/
webhelm session exec SESSION_ID <<'JS'
await helpers.design_mode.enter()
JS
webhelm session exec SESSION_ID <<'JS'
await helpers.design_mode.exit()
JS
webhelm session stop SESSION_ID
```
