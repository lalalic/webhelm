# Design Mode — explicit Tab-to-Tab Chrome Split View

Use for visual collaboration with an original site, app, or demo.
The caller, not WebHelm, identifies both tabs. This allows ChatGPT,
Claude, Grok, or two ordinary web tabs to use the same mechanism.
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

1. Locate the working Node and Profile via Neo working_node footprint.
   Do not use current ChatGPT tab selection as proof of working location.
2. Identify the caller's actual Web Chat conversation using its native
   self identity tool or a platform identify Action. With the verified
   exact URL, resolve its Chrome Tab:
   `webhelm --profile PROFILE design resolve --url EXACT_THREAD_URL`
   If an exact identity is unavailable, capture the intended foreground
   Tab immediately via `webhelm --profile PROFILE design resolve --active`.
   Its returned tab_id must be saved before any time-consuming work.
   Ambiguity or missing identity means do not bind by guess.
3. Create or locate the reference-site Session separately:
   `webhelm --profile PROFILE session start --url https://mobbin.com/`
   Then resolve its Tab:
   `webhelm --profile PROFILE design resolve --session SESSION_ID`.
4. Call `webhelm --profile PROFILE design bind TAB1_ID TAB2_ID` with
   both explicit IDs. TAB1 is the reference Session Tab, TAB2 is the
   caller's existing web-chat tab. Pass --expect-url EXACT_THREAD_URL
   if self/identify provided a verified conversation URL, so a changed
   Tab fails closed. Neither ID may be inferred at bind time.
   Alternatively: `webhelm design attach SESSION_ID --tab-id TAB2_ID`.
5. Interact with the reference site using the existing WebHelm Session,
   avoiding navigation while the user inspects it. Keep the same Session
   and binding for the full discussion.
6. End with `webhelm --profile PROFILE design unbind BINDING_ID`,
   followed by `webhelm --profile PROFILE session stop SESSION_ID`.
   For a Session created by `design start`, `design stop SESSION_ID`
   also stops that Session. A generic pair never creates or closes a Session.

## Invariants

- No platform detection, thread guessing, screenshot substitute, iframe
  replacement, new AI chat, or browser-wide tab-content tracking.
- Caller supplies both exact tabs. The resolver checks real Chrome Tab IDs,
  URL uniqueness and Session ownership inside the specified Profile.
- Two existing ordinary user Tabs can be bound without a WebHelm Session.
- WebHelm saves the original second Tab window, group and index; the pair
  is restored on unbind, Chrome unsplit, Session GC, and Extension reload.
- Session-owned Tabs retain their existing lease and heartbeat lifecycle.
  Unbinding a previously existing Session does not stop it.
- Pairing cannot move another WebHelm-owned Session/idle Tab out of its group,
  reuse already-paired tabs, or silently consume a conflicting Split View.
- The Extension popup may use the currently focused user Tab when a person
  explicitly clicks its Split button; agent-driven CLI binding never does.
- In Neo Cluster, run every resolve/bind/unbind/status on the same Node
  and Profile; do not silently fall back to Neo Master or default Profile.

## CLI

```sh
webhelm design resolve --active
webhelm design resolve --url https://chatgpt.com/c/THREAD_ID
webhelm design resolve --session SESSION_ID
webhelm design bind TAB1_ID TAB2_ID
webhelm design status
webhelm design unbind BINDING_ID
webhelm session stop SESSION_ID
```

Use `webhelm help design` and per-command help for installed-runtime syntax.
