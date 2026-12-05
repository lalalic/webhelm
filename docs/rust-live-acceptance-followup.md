# Rust live acceptance follow-up — 2026-12-04

Baseline: fa9def0. Neo Master, original Chrome PID 45286, Node 22.23.5
bundle, release Rust candidate. No new ChatGPT sends.

## Verified

- Registered Keep Alive: one eligible registration, YouTube Studio.
  The actual scheduler checked it on the borrowed Chrome, persisted
  alive status and the document title in Extension storage, preserved
  registration revisions, and released its Session. Other five existing
  registrations were paused and were not resumed. This is a scoped tick,
  not a long-duration timer soak. Evidence:
  live-keepalive-20261204-192045/keepalive-live.json.
- The first no-send gate failed before cutover because its unrelated
  ChatGPT login/composer check had not completed. The no-send Keep
  Alive path now omits that check and preserves normal ownership,
  production queue and Chrome health preflight.
- Paid Action settlement through the actual isolated Rust daemon,
  Policy service and browser: fixture wallet seeded with three test
  credits while stopped, successful Action charged one, failed Action
  released its hold, balance two, SQLite history verified. No real
  payment, signed top-up, or production wallet modification.
- Dedicated ChatGPT test thread 6b135663-5dc8-83e9-9130-f330baa25b35:
  exact four synthetic prompts and four corresponding ACKs, one each
  in rendered history. The additional B text was in the ProseMirror
  textbox draft, not a second history message. Old author-role
  selectors no longer match this UI. Evidence: thread-structure.json,
  thread-ack-verdict.json in live-full-20261204-191003. No further send.
  This validates the observed thread only, not general exactly-once.

## Failed release gate

cargo test -p webhelm-core --test popup_gap_chrome -- --ignored --nocapture

Actual browser popup is grouped by Extension but absent from Rust
Session list_tabs. On Session stop the popup remains at about:blank
rather than being closed or returned to idle. The fixture cleans its
own target before failing. This is a real release blocker, not an
accepted regression. Do not bypass the ownership broker to fix it.
The previously passing isolated Chrome suite was rerun excluding only
this new known-failing gate.

## Remaining

Popup Session ownership/release, residual composer draft behavior,
long-duration Keep Alive soak, production supervisor/install/update
integration, signed top-up/payment, authenticated home98 MVP. The
production Node runtime was restored after the test: PID 82546,
Chrome PID 45286, healthy, empty queue; no permanent Rust activation.
