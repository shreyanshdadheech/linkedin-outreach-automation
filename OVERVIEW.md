# LinkedIn Outreach — Tool Overview (single source of truth)

> This file is the context anchor. Read it first when making changes, so you don't have to
> re-derive the whole tool from the codebase or old chat history. Companion docs: `soul.md`
> (the constitution — read before changing anything), `rules.md` (the "God rules"),
> `PACKAGING.md` (build & distribution), `README.md`. Keep this file updated as the tool changes.
> Current version: 0.22.0. Tests: 586 vitest. Verify with `npm run typecheck && npm test`.
> Code: private GitHub repo `shreyanshdadheech/linkedin-outreach-automation` (branch `main`), first pushed at
> 0.17.3. Nothing pushes automatically; commit and push after a change. `.gitignore` keeps out
> `release/` (DMGs exceed GitHub's 100 MB limit), `.env` (holds an API key), `graphify-out/`,
> `.claude/settings.local.json` and the unrelated `.agents/` skills.

## 1. What it is

A macOS desktop app (Electron + TypeScript + React) for **human-paced LinkedIn outreach with
Claude-drafted messaging**. You import prospects you've had calls with (CSV: name, LinkedIn URL,
call transcript). For each, the tool visits the profile, decides whether you're connected, and
either sends a **connection request with a personalized note** (if not connected) or a **message**
(if connected) — drafted by Claude, gated by deterministic validators, sent at human pace under
hard safety limits. Goal of the flagship campaign type: rekindle conversations that got cut off.

## 2. Stack & architecture

- **Main process** (`src/main/`): Node/Electron. **Renderer** (`src/renderer/`): React UI.
  **Shared** (`src/shared/`): `types.ts`, `ipc.ts` (the typed renderer↔main contract).
- **`driver/driver.ts`** — the ONLY module allowed to touch LinkedIn. Drives Electron's own
  Chromium via **trusted `sendInputEvent`** (real mouse/keyboard, no automation fingerprint — NOT
  Playwright), in a `persist:linkedin` session partition. `dryrun.ts` is the no-op test driver;
  `selectors.ts` holds DOM selectors.
- **`governor.ts`** — every action passes through it; enforces caps, pacing, working hours, circuit
  breakers. `limits.ts` holds every tunable number (all researched — see soul.md).
- **`runner.ts`** — the campaign state machine (check → draft → validate → review → send → pace),
  with dynamic re-selection so an approved draft sends in the same run.
- **`claude/cli.ts`** — drafting via the **`claude` CLI** (`claude -p --output-format json
  --system-prompt …`), NOT the Anthropic API/SDK. Uses the user's own Claude Code login (no API
  key). `resolveClaudeBin` finds `claude` via common paths + a login-shell probe (works in a
  packaged app's stripped PATH). `claude/validators.ts` = deterministic send/hold decisions.
- **`store.ts`** — JSON persistence (`~/Library/Application Support/linkedin-outreach/data/`).
  `secrets.ts` — OS keychain via Electron `safeStorage`. `csv.ts`, `google.ts` (optional Sheets),
  `humanize.ts` (pacing/typing/scroll models).
- Renderer components: `Setup.tsx`, `NewCampaign.tsx`, `Dashboard.tsx`, `Activity.tsx`,
  `Gauges.tsx`, `Icons.tsx`.

## 3. Setup / onboarding (`Setup.tsx` — "Get connected")

- **Claude CLI check** — verifies `claude` is installed AND logged in (runs `claude --version` +
  an auth probe). Common failure: `401 OAuth token revoked` → user must re-`/login`; each person
  needs their OWN Claude login (shared logins revoke each other).
- **LinkedIn login** — cookie import OR password. `persist:linkedin` partition. Cookie sharing gets
  revoked by LinkedIn; password login preferred.
- **Your name** — the person messages are sent FROM; given to the AI so it signs as the real
  person and never invents a name (fixed a "Mr. Wayne" signature bug).
- **Browser profile** — Chrome or Brave ONLY. Purely sets the User-Agent (the app IS Chromium via
  Electron; browser choice does not launch that browser).
- **Account age** — drives the warm-up ramp for new accounts.

## 4. Campaign creation (`NewCampaign.tsx`)

- CSV upload (name, LinkedIn URL [mandatory], + a personalization column). Auto-detects every
  column, with a **manual column-mapping panel** to override it (§15l). Optional: resolve
  Google-Sheet-link rows against a downloaded dial-sheet CSV.
- **Three types:** **Personalized** (stored as `transcript`) — per row, either a **call transcript**
  or **personalization pointers** for someone never called (see §7b); **Product pitch** (`pitch`) —
  you describe the offer and Claude writes a bespoke message per person from that brief (see §14r);
  and `generic` (a template).
- Per-campaign config: **which CLI drafts** (a green/grey picker above Campaign type — see §15l),
  a single **Campaign context** box filled from a generated prompt (§15s — it replaced the separate
  goal / pitch / tone / post-filter inputs), and per-action panels for the generic templates (§15j) — the Generic connection-note template, the Generic message template for
  existing connections, which posts to like, and which posts to comment on. **Style extraction** from
  example messages. **Dry-run** mode (simulates, records no usage). **Withdraw stale invites**
  option (clears old pending invites before sending).

## 5. Per-prospect flow (`runner.ts` + `driver.ts`)

1. **CHECK (`getProspectState`)** — navigate to profile, browse human-like (randomized: quick
   skim / half-page read / long dwell / back-and-forth; occasional post-Like), then determine
   connection status. Primary signal = the profile's **⋯ menu**: "Remove connection" ⇒ connected;
   "Connect" ⇒ not; "Pending" ⇒ invite already out. Fallbacks: action bar + degree badge.
   Returns one of: `not-connected`, `connected-no-thread`, `connected-with-thread`,
   `connected-unread`, `invite-pending`, `not-connectable`, `unreadable` (retryable), `unreachable`.
2. **Route by state:** not-connected → connection note; connected + empty chat → direct message;
   connected + existing thread → reply drafted to fit the conversation; invite-pending /
   not-connectable / unreachable → **skipped** (with reason, e.g. "awaiting acceptance"); can't
   read a connected chat → `connected-unread` (flag for manual check, never send blind).
3. **DRAFT** — Claude drafts ONE message for the resolved state (never both note+DM). Given the
   sender name, days-since-last-message, the transcript, and any prior thread.
4. **VALIDATE (`validators.ts`)** — deterministic gates: grounding (no invented facts/names — flags
   names not in the transcript), confidence, connection note ≤ 270 chars, no em/en dashes
   (replaced with commas), recipient/sender name checks.
5. **REVIEW gate** — connection notes and thread replies are **held for review** by default;
   the user approves in the dashboard. Continues the campaign meanwhile; an **approved draft jumps
   the queue** and sends next (reopens the profile → straight to invite/message → send).
6. **SEND** — see §6/§7.
7. **PACE** — human gap between prospects (invites/messages 120–180s; general 45–150s; ~1 in 6 a
   longer "stepped away" pause; **every wait capped at 5 min**). Occasional **noise action** (drift
   to feed) between prospects. Runs **every day incl. weekends**.

Statuses shown per prospect: `queued`/`pending`, `sending` (shown as WORKING), `sent`, `skipped`,
`failed`, `blocked`, `needs-review`.

## 6. Connection requests (hard-won specifics)

- The action-bar/⋯-menu "Connect" is an `<a href="/preload/custom-invite/?vanityName=SLUG">` whose
  click only works through LinkedIn's own router — **a synthetic click does NOTHING**. So the tool
  **navigates directly to `https://www.linkedin.com/preload/custom-invite/?vanityName=<slug>`**
  (slug = the `/in/<slug>` from the profile URL). That deterministically opens the invite modal
  (`.artdeco-modal.send-invite`) for both layouts.
- Flow: modal → click **"Add a note"** (a normal button — synthetic clicks work here) → type into
  `#custom-message` → **Send** (label "Send invitation"/"Send now").
- **Never sends without a note.** If the note box can't open after retries → skip (retryable), do
  NOT click "Send without a note".
- Send is **enabled-gated** (waits for the button to become enabled; nudges the textarea so React
  registers text) and **verified** (the invite is only recorded as sent once the modal closes) —
  prevents phantom "sent".
- "Pending" detection ⇒ `invite-pending` ⇒ skip as "connection request already sent — awaiting
  acceptance."

**Never conclude from zero evidence (Aug 2026 — fixed a silent prospect-dropping bug).** The logs
showed **all 6** `not-connectable` outcomes ever recorded were pages the tool simply failed to read
(`Action bar: none found` → no ⋯, no degree badge) — real prospects dropped, not genuine
un-connectable profiles. Now:
- `waitForActionBar` polls for a real affordance before judging (`waitForProfile` only waits for the
  NAME; the top-card buttons hydrate later, and judging early read nothing).
- `findMorePoint` accepts `More` / `More actions` / any `more…` aria-label / a bare `…`/`⋯` glyph.
- `inspectMoreMenu` reports **`opened`** — "the menu offers no Connect" is only a finding if the menu
  actually opened; otherwise it's our failure.
- Zero signals ⇒ new state **`unreadable`** ⇒ runner marks the prospect **`failed` (retryable)** with
  "couldn't read this profile", never `skipped`. Restart re-queues it; the row has Re-queue.
- `describeProfilePage` dumps the real markup (URL, `<main>` presence, top-left button labels, body
  text) to the activity log whenever a read comes back empty — so the next occurrence is diagnosable
  instead of guessed at.

## 7. Messaging & threads

- The Message overlay renders in an **iframe** (`persist`/`/preload/`) + shadow roots; the driver
  pierces them, and falls back to navigating to `/messaging/compose/?recipient=…`.
- **Composer 0×0 fix:** an occluded/background window made LinkedIn's composer render at 0×0.
  Fixed with `backgroundThrottling:false` at window construction + Chromium switches
  (`disable-renderer-backgrounding`, `disable-backgrounding-occluded-windows`,
  `disable-features=CalculateNativeWinOcclusion`, etc.). Never call `setBackgroundThrottling` at
  runtime.
- Guards: recipient match (profile-slug definitive + spelling-tolerant first name — fixed a
  Vivan/Vivaan false-skip), duplicate-send guard, persistent clearing of leftover/minimised message
  boxes before composing — **including answering LinkedIn's "discard unsent message?" confirm
  dialog** (`clickDiscardConfirm`), without which one abandoned draft blocked every later send.
- Threads: reads the existing conversation and drafts a reply that fits; **never auto-sends into a
  thread** — always held for review.
- **Pause is abort-safe (July 2026):** pausing mid-typing instantly aborts AND cleanly discards the
  half-typed draft / closes the invite dialog (`suspendAbort` runs the cleanup with interruption
  suspended). From the first Send click through verification is an **uninterruptible commit
  window** — a pause waits a few seconds rather than create a sent-but-recorded-unsent (double-send
  / uncounted-invite) window. The paused prospect goes back to `pending` **with its draft kept**.

## 7b. Call vs. personalization pointers (per prospect) — July 2026

The **Personalized** campaign type (stored value stays `'transcript'`) accepts **two kinds of
context, decided per row** by *which CSV column the text came from* — never guessed from the text:

- **`transcript` / `call transcript` / `call notes` / `call summary`** → `contextKind: 'call'`.
  We spoke; the message may reference the call. Call-date recency framing applies.
- **`pointers` / `personalization` / `talking points` / `research` / `context` / `notes` /
  `summary` / `why reach out`** → `contextKind: 'pointers'`. **We have NOT spoken.**
- A row with **both** → `'call'`, with the pointers appended as extra grounding.
- An **explicit call-date column** (`last call date`, etc.) or a **dated dial-list name** is itself
  evidence of a call. A vague `date`/`timestamp` header is **not** (it's usually "date added").
- A row with no context at all → `'pointers'` (never fabricates a call).

**Why this matters:** the transcript prompt's spine is *"THE ANCHOR IS THE PHONE CALL — you spoke."*
Before this split, `context`/`summary`/`notes` columns resolved to the transcript field, so
researched prospects would be messaged as if they'd been called. Three layers now prevent that:
1. `draftFromPointers` — a **separate prompt** anchored on the observed fact, which forbids any
   claim of prior contact and omits all call/recency framing.
2. `firstPriorContactClaim` (`validators.ts`) — a deterministic phrase detector
   ("great speaking with you", "as discussed", "you mentioned", "circling back", …).
3. `validateDraft` **hard-blocks** any pointers draft containing such a phrase → held for review.
   Model confidence cannot override it.

The upload preview shows the split (`N with call transcripts / M with personalization pointers`)
so it's verifiable before a run. Legacy prospects with no `contextKind` resolve to `'call'`
(`contextKindOf`) — **re-upload any old sheet whose pointers lived in a `context`/`notes` column.**

## 8. Message tonality rules (baked into the drafting prompt)

- Cold-ish, professional post-call reconnects; **anchor on the call**, not on "did you get a chance
  to see my last message" (only raise a prior thread when genuinely relevant, and merge topics only
  when they fit).
- Extra info (e.g. "they have a dog") is used as **warmth**, never as the obstacle/reason for the
  gap. **Never invent facts.** No em dashes ever (commas instead). Signs as the real sender.

## 9. Safety & governor (`governor.ts`, `limits.ts`)

- **Daily caps:** invites 18, messages 100, profile-views 90, writes 120/day. Sales Navigator lifts
  reads to 180. **Weekly invite cap 80.**
- **Warm-up ramp** for accounts < 90 days: 5 → 10 → 14 → 16 invites/day over the first weeks.
- **Connection note max 270 chars** (raised from 200 in v0.11.3) — regenerate up to 3×, then hold for review; NO deterministic
  trim (would mangle tone).
- **Pacing** (`PACING`): action 45–150s, invite/message 120–180s, ~17% chance of a 180–300s pause,
  hard `maxStepMs` 300000 (5 min), `weekendMode: 'run'`. **Working hours and their time zone are a
  user setting** (Setup → Working hours, §15w); `PACING.workingHours` 0–24 is only the default.
- **Circuit breakers:** CAPTCHA or warning banner → **halt** (persisted; survives restart; user
  clears it). `maxPendingInvites` 400. **Acceptance-rate breaker is DISABLED** — acceptance can't
  be observed (nothing calls `markInviteAccepted`), so it always read ~0% and false-halted every
  campaign at its 20th invite; `maxPendingInvites` is the live guard for the same risk.
- **Invite counter records only on ACTUAL success** (not per attempt) — a failed/aborted send never
  inflates the tally. `db.actions` (success-only) drives the daily/weekly caps; `db.invites`
  (success-only now) drives pending count.
- **Resilience:** rate-limit / usage-cap → **pause** (resumable). Internet drop → pause + **auto-
  resume** when the connection returns (net probe to linkedin.com). `powerSaveBlocker` keeps the
  Mac awake while running (display may sleep); keeps running in the background.

## 9b. Account-safety hardening (Aug 2026 audit — 10 confirmed findings fixed)

Triggered after programmatic navigation of **Sales Navigator** killed the LinkedIn session twice.
LinkedIn runs **PerimeterX** (`li.protechts.net`, `_pxvid`) — active bot detection, not theoretical.
See the `sales-navigator-detection` and `account-risk-first-thinking` memories.

- **Single-instance lock** (`app.requestSingleInstanceLock`). Two copies sharing one session folder
  corrupted the cookie store, destroyed `li_at`, and forced re-logins (each one a flag). A second
  copy now exits and focuses the first. Also removes a two-runners double-send path.
- **`SessionLost` breaker.** `assertNoChallenge` checked `/checkpoint/` and `/authwall` but **not
  `/login`**, so a mid-run logout went unnoticed and the run kept working a dead session. A bounce
  to `/login` now throws `SessionLost` → trips the **persisted** breaker → campaign halts.
  **It never re-authenticates by itself** (repeated re-login is what gets accounts restricted).
  The withdrawal pass and engagement step no longer swallow it. `goto(..., {allowLogin:true})`
  exempts the real login flow.
- **Stop/Restart no longer wipe the breaker.** Both called `clearHalt()`, so pressing the natural
  button after a CAPTCHA silently cleared the safety stop and let the tool walk back into it. Only
  the halt banner clears it now; Restart is gated on it like Start.
- **Network auto-resume is bounded.** Was an immediate, unbounded 15s retry loop, and "internet
  dropped" is inferred from `ERR_CONNECTION_RESET`/`ERR_TIMED_OUT` — exactly what a *throttled*
  client sees. Now: 30s→60s→120s backoff, gives up after 3 consecutive failed resumes and asks the
  human, requires 2 good probes, and treats HTTP **429/999/403 as still-down** (previously any
  response counted as "back", so a throttle reply triggered a resume).
- **`humanType` sends `keydown` → `char` → `keyup`** with a realistic hold. It previously sent only
  `char` for ordinary characters (DOM `keypress` with **no keydown/keyup**) while backspace sent a
  proper pair — impossible on real hardware, and keystroke dynamics is what behavioural detection
  instruments. This path types every note, message, comment **and the account password**.
- **Incidental likes are governed and gated.** `tryLikeAPost` (fires on ~1/3 of profile visits) had
  **no governor check, no ledger record, and no idea what the post said**. It now **fails closed**:
  the driver likes nothing without an `EngagementPermission` hook wired by the runner, which
  enforces the daily cap, records each like, and applies the sensitive-subject gate.
- **Dry run takes zero LinkedIn actions.** The withdrawal pass ran against the **live** driver even
  in a dry run while the UI said "no LinkedIn actions" (violating non-negotiable #6). Now skipped.
- **Withdrawals pass the governor**, metered per withdrawal via `onWithdrawn` rather than reaching
  the driver unbounded.
- **Runner ⇄ invite-cleanup mutual exclusion.** Both drive the same window by coordinate clicks;
  concurrently, a click meant for one control lands on another. Each now refuses to start while the
  other holds the window.
- **User-Agent derives from the real Chromium version.** It hardcoded `Chrome/131` while the build
  ships Chromium 130 — and `Sec-CH-UA` client hints are generated from the real version, so every
  request carried a contradiction checkable server-side with no JS.

**`LI_DEBUG_PORT`** enables CDP for live-DOM inspection. **Off by default and must stay so** — an
open debug port next to PerimeterX exposes a window logged into the user's account.

## 10. UI sections & controls

- **Rail:** Setup, New campaign, Campaigns list, per-campaign Dashboard, Activity, **Tools**, plus
  an always-available **Show/Hide LinkedIn window** toggle.
- **Tools (`Tools.tsx`):** account maintenance that belongs to no campaign — **Clean up pending
  invitations**, **Export your connections**, and the **keyword sweep** over that export (§15k).
  Moved here out of Setup, which is a one-time checklist rather than a place you revisit.
- **Campaigns list:** all campaigns + a **full cross-campaign activity log**.
- **Dashboard (per campaign):** controls (Resume / Pause / Stop / Restart / Refresh), stats
  (`N invites · M messages · Q queued · T total`), the **Prospects** roster, per-campaign
  **Activity** log (with **Copy** — copies the whole log as text), **Export**.
- **Prospects roster (July 2026):** **filter tabs with live counts** — All / Invites sent /
  Messages sent / Queued / Review / Skipped / Failed (/ Blocked when non-zero); clicking filters
  the list (`src/shared/roster.ts` holds the pure helpers). The **All view is grouped**: review
  requests first, then the prospect being worked, then the queue in send order, then
  failed/blocked/skipped; **sent rows collapse into a "Sent · n" section** at the bottom.
- **Prospect row:** status tag; **↑ ↓** reorder (queued rows only — swaps with the nearest queued
  neighbour, skipping sent rows), **Edit draft** (while paused/stopped: rewrite the drafted text;
  saved text is sent **verbatim** on resume via `editProspectDraft` — no re-draft/re-validate, does
  NOT auto-resume), **Add info**, **Remove**, **Re-queue** (skipped/failed/blocked), **LinkedIn ↗**,
  **View note/message** toggle (the exact text sent/drafted). Editing allowed while stopped.
- **Debug log:** campaign-specific when opened from a campaign, full when opened from all-campaigns;
  per-profile "▸ Opened X's profile" segment dividers.
- **Halt banner** (must be cleared by the user). The standalone **withdraw stale invites** cleanup
  now lives under **Tools**; the per-campaign "withdraw stale invites first" option stays in the
  campaign builder's *Before you run* card, since that one is part of a campaign's configuration.

## 11. Packaging & distribution (see `PACKAGING.md`)

- Universal macOS `.dmg` via **electron-builder**. `app.setName('linkedin-outreach')` pins
  `userData` so campaigns/session survive updates. `appId: tech.genetrix.linkedin-outreach` — never
  change.
- **Free path (in use):** `npm run pack:free` (`scripts/pack-free.sh`) → builds, **ad-hoc signs**
  (free), wraps a drag-to-Applications dmg. Recipient runs `xattr -cr "/Applications/LinkedIn
  Outreach.app"` once (clears the download quarantine; un-notarized apps are Gatekeeper-blocked).
- **Manual updates:** edit → bump `package.json` version → `npm run pack:free` → send dmg → drag
  over old app (data persists).
- **Paid path (optional, not set up):** `npm run pack:mac` = signed + notarized (needs a Developer
  ID cert + `APPLE_ID`/`APPLE_APP_SPECIFIC_PASSWORD`/`APPLE_TEAM_ID`); opens with no Terminal step.
- **Every recipient needs:** Claude Code installed + **logged in with their own account** (drafting
  shells out to `claude`; logins can't be shared — they revoke each other) and their own LinkedIn
  login.

## 12. Deliberate deviations / constraints (see `god-rule-deviations` memory)

- "Invoke Firefox" reinterpreted: Electron is Chromium; browser choice only sets the User-Agent.
- India-specific limits are folklore — removed. Weekend pause removed (runs every day).
  Acceptance-rate breaker disabled (§9).

## 13. Tests

`tests/`: `context-kind`, `csv`, `dashes`, `governor`, `humanize`, `roster`, `runner.integration`, `validators`,
`withdraw` (119 passing). Gate every change on `npm run typecheck && npm test`.

## 14. Known issues / not yet fixed

- **"Show all" activity feed WORKS but is virtualised** (v0.6.0–v0.6.1). A **trusted click** on the
  Activity section's "Show all" link opens the full feed (confirmed live). Its `innerText` reads as
  ~15 chars even with posts on screen (heavy virtualisation), so the reader can't rely on a single
  read: `readPostsViaActivityPage` now **scans in steps** — read rendered cards, scroll, repeat,
  deduped by id — until it has `maxPostsToScan` (now 10) or the feed stops yielding new posts. This
  fixed "only 1–2 posts seen" (e.g. Aman's feed). Falls back to the profile preview if the click
  doesn't open the feed.
- **Engagement acts on the post's OWN page, not the feed** (v0.6.1). The virtualised feed can't be
  re-found once we've moved on, so `likePost`/`commentOnPost` navigate to the post's permalink
  (`/feed/update/urn:li:activity:…`, derived from the URN the reader captures on each card) and act
  on the single post there — its Reaction/Comment controls are always present (verified from a live
  single-post inspection). This fixed "Could not find the reaction button / comment control". The
  permalink also flows to `pendingComment.url` → the review queue shows a **"View the post ↗"** link.

## 14b. Engagement behaviour (v0.5.1–v0.6.0)

- **Reposts are skipped entirely**: `gatePost` refuses any card whose actor-context line marks it a
  repost / comment-on / reaction ("<Name> reposted this", etc.) — no like, no comment, only their own
  posts. The reader captures `actorContext` verbatim and the skip reason quotes it, so the log reveals
  the real wording if the phrase list needs tuning. (The old `/^(reshared by|reposted)/` + `/reshared
  this/` never fired — card text starts with the name, and LinkedIn says "reposted".)
- **Engagement-only campaigns (likes/comments, no messaging) do a light visit**: `getProspectState`
  is called with `forMessaging:false` → no ⋯-menu connection dance, **no message overlay**, and the
  profile "personalization" read is skipped (it only feeds messages). They just read posts.
- **Skip reasons are verifiable**: the runner logs a 100-char post excerpt with every keep/skip, and
  the sensitive gate names the exact matched words ("it mentions 'diagnosed with' (illness)"). The
  illness/job-change patterns were narrowed (bare `diagnos`/`hospital`/`joined` matched ordinary
  business posts, producing confident-but-wrong "illness"/"moved companies" skips).

## 14o. Sales Navigator can no longer be opened by the tool (v0.8.0)

- **Reported:** a Sales Navigator window opened while the tool was only trying to open a message box.
  Cause: LinkedIn injects Sales Nav widgets/links onto profiles for Sales Nav users, the Message-button
  finder matched one, and the window had **no `setWindowOpenHandler`**, so a `target="_blank"` /
  `window.open` spawned a real new window. Programmatic Sales Nav loads are what got the session
  revoked before, so this is now guarded three ways:
  1. `navigate()` **throws** on any `linkedin.com/sales/` URL (code-level rule, not convention).
  2. `setWindowOpenHandler` **denies every pop-up** (logged, incl. whether it was Sales Nav).
  3. `messageButtonRect`/`messageComposeUrl` skip `/sales/` hrefs, `target="_blank"`, and
     Sales-Nav-scoped elements.
- **Human-path-first invites:** `sendConnectionRequest` now CLICKS the real Connect control (action
  bar, then the ⋯ menu) and only falls back to the `/preload/custom-invite/` URL when the click
  doesn't open the modal. Messaging already clicked the Message button first (thread URL is a last
  resort), so both flows now behave like a person by default.

## 15a. Signal lists — job posts as personalization (v0.10.2)

A list where each row is something the person PUBLISHED (a job post) rather than a call:
`Location · Date · Posted by · Role / headline · Company · Contact email · Type · Likes · Comments ·
Why it's a lead (AI) · Post text · Profile · Post`.

**Half of it already existed, half of it was thrown away.** The `pointers` path is exactly the right
drafting shape — research about someone we have never spoken to, with the hard never-imply-contact
rules. But the READER didn't know this file: measured against the real headers, only the LinkedIn URL
and the email were found. `name` → null (guessed from the URL slug as "Anita Rao Sfmc"), `title` →
null, `pointers` → null. Every message would have been written from the profile alone, discarding the
entire reason for the campaign.

- **`name`/`title` aliases** widened — signal lists name the column after what the person DID
  (`Posted by`, `Poster`, `Author`, `Shared by`) and carry a LinkedIn headline rather than a job
  title (`Role / headline`, `Headline`, `Designation`).
- **`resolveSignalColumns()`** claims the signal columns LAST, after every other field, and in a
  deliberate order: `Post text` before the bare `Post` (which is the URL), and `Why it's a lead`
  before the vague `pointers` keyword sweep can take it as generic notes.
- **`buildSignalContext()`** assembles them into ONE labelled block rather than concatenating them.
  The drafter is told to ground every specific claim in this text, so it must be able to tell what
  the person actually WROTE from what a scraper concluded ABOUT them — the "why it's a lead" line is
  explicitly marked as *our* inference, to guide the angle and never be quoted back at them.
- **A bare `Date` on a signal list is the POSTING date**, so it is no longer reported as a call date.
  Showing it as one would suggest we had spoken to these people.
- **`SignalKind = 'job-post'`** is deliberately SEPARATE from `ContextKind`. ContextKind answers the
  one safety-critical question — did we speak — and stays a two-way flag; a signal list still
  resolves to `'pointers'`, keeps the hard prior-contact block, and never claims a call.
- **`JOB_POST_GUIDANCE`** in the pointers prompt, written against the three ways this message fails:
  reading as a job application (they are reading replies to a hiring post), sounding surveilled
  (quoting the post, or naming when it went up and how many engaged), and arguing with a hire they
  have already decided on and announced publicly. Falls back to ordinary pointer handling when the
  post is not a hire.
- UI: the Personalized type now names all three sources (a call · research pointers · a signal they
  published), the upload hint lists the signal columns, and the Columns-detected panel shows the
  signal group and stops warning "no transcript or pointers" when one is found.

Tests: `tests/signal-lists.test.ts` (11).

## 15b. Agency vs end company — the angle follows the poster (v0.10.3)

The signal list's `Type` column separates two kinds of job poster, and the same hiring post means
opposite things depending on which it is. `LeadAudience = 'agency' | 'direct'`, read from that
column and used to pick the angle:

- **`direct`** — the company that needs the capability itself. What they feel is TIME: a role posted
  today is someone starting in two or three months, with the project still until then. The message
  speaks to the work getting done. It must NOT offer people — that is their hiring problem handed
  back in a different shape.
- **`agency`** — a consultancy/staffing firm hiring to service its own clients or build bench. Two
  things genuinely help, and naming both in one short line IS the offer: take the delivery, or put
  people into their team. The trap is sounding like a competitor — any hint of dealing with their
  end client directly ends the conversation, so that is forbidden explicitly.

Both blocks describe the AUDIENCE only. What is actually being offered still comes from the campaign
goal and the sender's details; neither may invent a service (`"Only offer what the campaign goal
above actually says you do"`).

- **`classifyAudience()`** is deliberately conservative. It reads the agency family (agency,
  recruiter, staffing, consultancy, headhunter, systems integrator, RPO, MSP, reseller,
  implementation partner) and the direct family (direct, end client, in-house, client-side,
  employer, brand); anything matching BOTH, or neither, returns null and the message keeps its
  neutral angle. A wrong read is worse than no read here.
- The classified audience is also stated plainly in the assembled context block, so it is grounded
  rather than only living in the prompt.
- **Bug fixed in passing:** the same `Type` column was being used as the noun for the post — with
  `Type = Agency` the block read *"They published this agency on LinkedIn"*. It is now only used as
  the noun when it actually reads like a kind of post (`POST_TYPE_WORDS`), and falls back to "post".

Tests: 7 added to `tests/signal-lists.test.ts` — both families, the refusal to guess ("Job post",
"Direct agency", empty), the context wording for each, and the agency-as-noun regression.

## 15c. Replying ON the job post (v0.10.4)

When a signal row carries a `Post` link and the campaign has Comments on, the campaign now also
leaves a short public reply on that post, alongside the message or invite to the person.

A job post is the one place a brief offer is the ON-TOPIC public reply — they asked for something
out loud. Everything else about it is tighter than an ordinary comment, not looser, because it is
public, permanent, under the user's name, and lands in a thread of applicants.

- **`replyToJobPost()`** in the runner, before the general engagement scan and **instead of** it:
  one public touch per person, and the job post is always more relevant than whatever the activity
  feed happens to surface. Governed like any comment (daily cap, touchpoint ceiling). Navigating to
  the post moves us off the profile, so `returnToProfile()` runs before the send step.
- **`draftJobPostComment()`** — a separate prompt from `draftComment`, because the job is different:
  that one reacts to something shared, this one answers a public request. Two sentences, under 240
  chars, must be unmistakable in the first few words that it is offering help rather than applying,
  and it takes the agency/direct angle.
- **`validateJobPostComment()`** — permits the single offering sentence the normal validator forbids,
  and tightens everything else: no links (**including bare domains** — LinkedIn auto-links
  `genetrix.tech/sfmc`), no emails, no phone numbers, no hard CTAs, nothing that reads as applying
  for the job, 240-char cap, no invented numbers, no prior-contact claims.
- **Held for review by default, always.** The "auto-send safe comments" opt-in deliberately does NOT
  cover these — that setting is scoped to short congratulations on good news, and a reply that
  mentions what you can do is a different risk even when it is on topic.
- **`normalizePostUrl()`** validates the link before it is stored, because this URL gets NAVIGATED
  to: it must be a LinkedIn post (activity/share/ugcPost URN, `/feed/update/`, or `/posts/`) or it
  is dropped. A profile URL or another host produces nothing.
- The existing approve/post/regenerate/skip flow is reused unchanged — the reply is stored as a
  normal `pendingComment` with the post's permalink and URN.

Tests: `tests/job-post-reply.test.ts` (14).

## 15d. The job-post flow, and the bug that made it dead code (v0.10.5)

A real dry run showed the job-post reply never firing: the campaign went straight to the generic
activity-feed scan, judged three canned posts, and went to the message.

**Root cause — the same class of bug as the CSV `columns` drop.** `createCampaign` hand-lists the
fields it copies from each accepted CSV row onto the stored prospect, and it did not know about
`signalKind`, `audience` or `signalPostUrl`. The CSV read them correctly; the campaign threw them
away; every prospect then looked like an ordinary cold lead and the whole feature was unreachable.
Pinned by a test that asserts all three survive `addProspects`.

**The flow is now post-first, and it never goes looking.** The row already names the post, so:

1. **Open that post.** `engageWithJobPost()` likes it (if Likes is on) and drafts a short public
   reply (if Comments is on) — both governed, the comment still held for review.
2. **Click through to the profile from the post.** `openAuthorFromPost()` clicks the author's name,
   the trail a person actually leaves. **Verified**: a post page is full of names — commenters,
   reactors, "others you may know" — so the click only counts when we land on the profile we already
   knew we wanted, and anything else falls back to navigating directly. Landing on the wrong person
   and messaging them would be the worst failure this tool has.
3. **Then the connection check and the send**, exactly as before: message if connected, connection
   request if not.

The activity-feed scan is **skipped entirely** for these rows (`!jobPostFlow`), not merely skipped
when a reply happened. The named post is the most relevant thing on their profile by definition, and
hunting for a second one would spend another public action on the same person.

**Dry-run output is no longer mistakable for a real run.** The canned posts read exactly like real
ones in the log — a lead "joining Acme", a bereavement — and were reported through the ordinary skip
messages, which is the second time this has been read as a real run. They now carry
`[SAMPLE POST — invented for the dry run, this person did not write it]`, and the visit line says
`[DRY RUN — SIMULATED, no LinkedIn window opens]`. A dry run opens no LinkedIn window by design: it
takes zero LinkedIn actions.

Tests: `tests/job-post-reply.test.ts` now 17.

## 15e. "Mahesh, as promised." — a false claim of prior contact (v0.10.6)

A real draft to someone never spoken to opened *"Mahesh, as promised."*

**It was blocked.** `validateDraft` with `contextKind: 'pointers'` rejects it outright —
*"The draft says 'as promised', which claims you already spoke to Mahesh Kumar — you have not."*
Nothing was sent; it went to the review queue, which is the net working. But it should never have
been WRITTEN, and the reason it was is a real defect:

**The prompt's banned list and the validator's banned list had drifted.** `PRIOR_CONTACT_CLAIMS` has
matched `as promised` all along. The drafting prompts listed only *"great speaking with you"*,
*"as discussed"*, *"we spoke"*, *"circling back"* — never *"as promised"*. So the model was never
told, and the tool spent a Claude call producing something it always intended to throw away.

- **`PRIOR_CONTACT_EXAMPLES`** is now exported from `validators.ts` and interpolated into both
  drafting prompts, so anything the validator rejects is something the drafter was warned about.
  They cannot drift again.
- **The new job-post flow gave the model a REASON to imply a prior exchange**: the campaign may have
  just left a public comment on the same post saying "happy to share more if useful", which is close
  enough to a promise for a model to follow on from. `JOB_POST_GUIDANCE` now forbids it explicitly —
  the comment may not have been posted, they will not have read it, and it is not a conversation.
- **`contextKindOf()` now returns 'pointers' for ANY row with a `signalKind`**, whatever the stored
  contextKind says or fails to say. The legacy default for a missing value is `'call'`, so a signal
  row that lost its contextKind would have inherited it and been allowed to write exactly this.

Tests: 3 added to `tests/signal-lists.test.ts` — the verbatim draft is blocked, every phrase the
validator rejects appears in the list the prompts show the model, and a signal row can never resolve
to "we spoke".

## 15f. Drift audit — the bug shape behind three separate failures (v0.11.0)

"As promised" was the third time the same shape bit this project, each time silently: **two places
encoding the same knowledge, drifting apart, with nothing failing when they did.**

1. `parseCsv` returned a `columns` report → the IPC handler hand-rebuilt the result and dropped it →
   a whole sheet of dispositions went undetected.
2. `createCampaign` hand-listed the fields it copied onto a prospect → never learned about
   `signalKind` / `audience` / `signalPostUrl` → the entire job-post flow was dead code.
3. The validator rejected "as promised" → the drafting prompt's banned list had never heard of it →
   the model wrote it and a Claude call was spent on something always destined for the bin.

Swept the codebase for the rest. What the audit found:

- **`src/renderer/constants.ts` was a stale duplicate.** It held `CONNECTION_NOTE_MAX_CHARS = 200` —
  correct until the generic template moved to LinkedIn's real 300, after which it was a wrong number
  sitting there waiting to be imported. Nothing referenced it any more. **Deleted.**
- **The CTA bans were prompt-only.** "compare notes", "pick your brain", "touch base" and the rest
  were listed in the prompt and enforced nowhere, so a draft that reached for one went out
  unremarked — a rule with no backstop is a suggestion. Now `BANNED_ASKS` in `validators.ts`,
  interpolated into the prompt AND checked by `firstBannedAsk()`. Raised for **review**, not blocked:
  it is a quality problem, not a false claim, and a human reading the draft settles it.
- **Verified clean:** `publicParse` uses a rest-spread (structurally immune); the builder writes
  every `CampaignConfig` field; the auto-save and named setups both go through `currentDraft()`;
  `stripDashes` covers all seven drafting paths; the three main AI-tells appear in both the prompt
  and the validator.

**`tests/no-drift.test.ts` (10)** now pins each coupling, so the next divergence fails in the suite
instead of in a campaign: every prompt-shown phrase is actually caught, the prompts *interpolate*
those lists rather than restating them, the note limits agree, the renderer keeps no private copy,
`createCampaign` carries every prospect field, and both persistence paths share one shape.

## 16. Posts: writer, feed research, library (v0.22.0)

The user wanted a LinkedIn post generator built into the tool, not bolted on, using what it already
has. So it reuses: the drafting CLI and its AI-writing rules (`AiCli.writePost` shares
`AI_WRITING_EXAMPLES`, `stripDashes`, `rewriteTells`, `lessonsBlock`), Memory (`brain.memoryFor`),
the sender profile, the governor (`profile-view` per page opened), the busy flag and Stop
(`scanAbort` / `stopScanConnections`), and the CSV download.

- **Reader:** `driver/feed-posts.ts` `readPostCards` is self-contained and injected with
  `toString()`, tested in jsdom (`tests/feed-posts.test.ts`). Cards are the outermost element with
  an activity URN; the comments area is excluded from the author, text and counts; counts read
  "1,234" / "1.2K" and stay null when absent.
- **Driver:** `readFeedPosts(max)` (one feed open, human scrolls, stops after 5 dry passes, skips
  sponsored) and `readPostPage(url)`.
- **AI:** `matchPosts` judges the feed in batches of 25; a failed batch matches nothing and the
  rest still runs. `writePost` returns copy only.
- **Store:** `savedPosts` keyed by `postKey` (URN, else a hash of the text) so nothing is saved
  twice; `writtenPosts` keeps the last 20.
- **Shared:** `shared/posts.ts` has `postUrl` (both link shapes → one), `parsePasted`, `engagement`,
  `examplePosts`. Tests: `posts-library`, `posts-writer`.
- **Also fixed:** `tests/schedule.test.ts` hung the whole suite. The runner measured the
  governor's `retryAt` (on the governor's injected clock) against `Date.now()`, so a test clock in
  the past made the wait loop spin forever. The governor now exposes `now`, and the runner uses it.

### 16b. Whole-tool debug and redundancy pass (v0.22.0)

Asked for alongside Posts. An audit of every file, each finding checked before it was changed:

- **Pending invites only ever went up.** Nothing marked an invite accepted or withdrawn, so after
  400 sends in total the breaker refused every invite for good. Now: a prospect seen connected marks
  their invite accepted (runner), a real withdrawal removes it (`store.forgetWithdrawn`, by name, as
  the Sent page shows names), and invites older than 183 days stop counting (LinkedIn expires them).
- **Merging the same person from two lists dropped fields.** `combine()` rebuilt the row from 7
  fields and lost disposition, phones, emails, job post, audience and persona. It now fills every
  field the richer row lacks. `nameKey` is built on `normalizeName`, so "Jane Doe, MBA" meets
  "Jane Doe".
- **A CAPTCHA or logout outside a campaign never set the safety stop**, so the inbox retried an
  approved answer every minute into a checkpoint. The driver's two checks now call
  `onSafetyStop` (wired to `store.halt`) before throwing, which covers every job at the source.
- **One job in the window at a time** was hand-copied in ~10 handlers with gaps (start/restart/
  auto-resume/resume-on-approve ignored sweeps and Posts; the sweep ignored Posts; the invite
  preview ignored a running campaign). One `windowBusy()` now backs every check; `searchBlocked()`
  wraps it.
- **Stop/Pause:** the invite preview had no Stop (now its own AbortController); the runner's
  2–5 minute pre-send pause and the like/comment pauses now end on Pause; Posts research keeps what
  it read when stopped, including during the first page load.
- **approveComment** left the campaign stopped when posting threw; it now resumes (unless the
  safety stop was set).
- **Dial sheet upload / Google resolve** dropped the manual column mapping and the Sales Nav merge;
  all three re-reads now go through one `reparse()`.
- **Profile links compared case-sensitively** (`/in/Jane-Doe/` vs `/in/jane-doe/`): `profileKey()`
  is used for do-not-contact, the inbox block and new-people de-duplication. Stored links are not
  lowercased (member-id links are case-sensitive to open).
- **Removed:** 5 IPC methods the UI never called (googleStatus, extractStyle, stopCampaign,
  savePersona; getAiUsageLive is now called on start so the cost counter isn't blank), the
  recommendations → persona chain, `isLoggedIn`/`detectTier`, 4 unused driver/runner/governor
  methods, 3 unused invite reports, 3 unused limits, 10 unused selectors, unused imports, the
  dry-run driver's unused tier. One `parseAgeDays` (`shared/age.ts`) replaces two, one
  `escapeRegex` replaces three copies, `renderer/format.ts` replaces duplicate formatters.
  About 25 comments that sat on the wrong function were moved or merged.

## 15z. New campaign is a chat; Trellus replaces Apollo (v0.20.0)

The user found the 0.19 Campaign chat "slapped on" next to the New campaign form, and asked why it
needed an Apollo key. Now there is ONE New campaign screen (`CampaignStudio.tsx`): a conversation
on the left, the live campaign brief on the right, then People and Build. The 0.19 Campaign chat
screen, the Apollo client, the Apollo key and `apollo-review.ts` are deleted.

**The conversation** (`shared/brief.ts`, `AiCli.briefTurn`, `CampaignBrain.briefTurn`), stateless
on the main side; the screen holds messages, brief and phase:
- **collect**: the user describes the campaign; Claude records ONLY what they said and asks for the
  missing required fields (name, kind, audience, goal, actions; plus offer and ask for a pitch, the
  ask for a personalised campaign, the templates for a generic one), at most 3 questions a turn.
- **plan**: the user presses "Plan the rest" or says so in the chat (`wantsPlan` → the plan runs in
  the same turn). Claude fills every empty field from memory, Trellus and the list (Opus + web
  search), never overwrites the user's fields, never invents proof, and writes the campaign back as
  a paragraph naming what it inferred.
- **refine**: every later message edits the brief. Fields show "you", "inferred" or "missing".
- `applyBriefUpdate` re-enforces the rules in code: unknown keys and bad shapes dropped; a plan can
  only fill empty fields and marks them inferred; anything the user changes becomes theirs.
- **Build campaign** is enabled only after a plan, with nothing missing and the readiness checks
  passing (`campaignBlockers`). The brief becomes the context box (`briefContextText` →
  `contextToConfig`), so every drafting prompt reads the same fields as before. Dry run is on by
  default. `buildCampaignFromBrief` saves the brief to memory (a persona + campaign intelligence)
  and creates the campaign via `createCampaignWith`, shared with the detailed form.
- The old form (`NewCampaign.tsx`) remains reachable only from "Open in the detailed form" (via
  the chat handoff), for column mapping and per-disposition actions.

**People** come from: a file; a **LinkedIn people search** (`driver/people-search.ts`, one governed
`profile-view` per results page, ≤10 pages, 7–15 s apart; NOT yet verified on the live page, logs a
page description when it reads nothing); your connections; the Sales Navigator list you have open;
or **Trellus** (people with a LinkedIn profile, filtered by last disposition and call date). Every
list is de-duplicated against all campaigns and the do-not-contact list, then matched in Trellus.

**Trellus connector** (`main/trellus.ts`; server side in the trellus-call-analyzer repo,
`api/connector.js`). Plug and play: in Trellus, Share → LinkedIn tool → Create connection code;
paste the `trellus-connect:` code into Setup → Inbox and Trellus. The code holds the Trellus address
and a revocable key (stored hashed by Trellus, encrypted here). Trellus publishes a slim people file
(called contacts only, ten newest calls, notes, no transcripts) whenever a key exists; the API offers
whoami, batch lookup (LinkedIn first, then name + company), list and dispositions.
`mergeTrellus` fills empty fields and adds call history as context. **Only a LinkedIn-profile
match turns a row into a dated call** ("we spoke"); a name-and-company match stays research
pointers with the notes labelled unconfirmed, because calling a stranger a past contact is the worst
thing the tool can send. Live on trellus-call-analyzer.vercel.app (verified: 401 without a key, 401
with a bad one); not yet exercised with a real workspace.

**Lead requests (v0.21.0).** Trellus can queue "find more people at these companies" requests
(`GET /api/connector?requests=1`, claimed with `POST ?requests=1&taken=<id>`): companies (≤ 100),
keywords, instructions, optional Apollo finds. `runTrellusLeadRequest` (main/index.ts) searches each
company through `governedPeopleSearch` — the same governed, paced loop the LinkedIn-search tab uses —
with `leadSearchQuery`, then `leadRequestRows` (trellus.ts, pure, tested) keeps headlines that name the
company, merges Apollo's people and dedupes by profile; `knownToTrellus` drops people Trellus has.

**Kept current (v0.20.1).** Every start or resume (`RunnerDeps.beforeRun` → `refreshTrellus`) looks up
all still-pending prospects in one batch and REPLACES their Trellus details (`trellusPatch`): the
Trellus part of the context sits between `--- From Trellus Call Analyzer (updated …) ---` and
`--- End of Trellus ---`, so a refresh swaps it rather than stacking a copy, and a new call can
upgrade a LinkedIn-matched person to a dated call. The stored disposition is only ever filled when
empty (a campaign may route by disposition; the latest one is in the context text). If Trellus
can't be reached the run carries on with what it had.

Tests: `tests/campaign-brief.test.ts` (15), the studio walked through in `tests/brain-screens.test.ts`.

## 15y. Dark "techno" theme (v0.19.1)

The beige-and-orange look was replaced at the user's request with near-black surfaces, near-white
type and neon accents, for contrast. All of it is the token block at the top of
`src/renderer/styles.css`; the token NAMES were kept (`--amber` is now the main accent, neon cyan
`#00e5ff`), so no component changed. Go / hold / stop are neon green, yellow and red; text on any
neon fill uses `--accent-ink` (near-black), never white. `color-scheme: dark` makes native controls
match, and the main window's `backgroundColor` is the page colour so it never flashes white.
Checked by rendering every screen with mock data in a separate Electron window and screenshotting.

## 15x. Campaign brain: inbox, reply planner, campaign chat, memory (v0.19.0)

Built to the plan in §15a. **Claude plans, the tool executes**: nothing Claude produces reaches
LinkedIn except through the governor and the driver's guarded send. Main-process logic is in
`src/main/brain.ts` (`CampaignBrain`), kept out of `index.ts`, which only wires it.

**1. Inbox scanner.** One `/messaging/` page view reads the conversation list
(`driver/inbox-list.ts`, an injected self-contained reader tested in jsdom: rows are found from
`/messaging/thread/` links, names and previews from class names when present, unread from a row
class, badge or aria-label). `shared/inbox.ts` matches rows to prospects a campaign actually
contacted (`sentAt`), by normalised name, most recently contacted wins. Only unread matches are
opened, at most 8 per check, each through `driver.readThreadFresh(profileUrl)`: profile first,
other composers closed, recipient verified. Not `readThread`, which reads whatever composer is
already open, and on /messaging/ one always is. Everything after our last message is saved to
`store.inbox`, idempotent by a hash of the messages. Every visit asks the governor (`profile-view`,
`thread-read`) and is recorded. Checks run every 3–5 h, jittered, inside working hours: from a
once-a-minute tick when nothing else holds the window, and between prospects during a live run
(`RunnerDeps.betweenProspects`; never in a dry run). The first check after launch waits 10–30 min.
**Not verified against the live page:** if no row can be read, the check logs a description of the
page instead of guessing.

**2. Reply planner.** `AiCli.planReply` (isolated drafting, campaign voice, validators) classifies
and drafts; the fixed rule in `replyRule` decides: interested/question → draft held for review;
not now → no reply, follow-up date (Claude's, else 30 days); not interested → no reply, permanent
**do-not-contact** (`store.doNotContact`); out of office → follow-up in 7 days; wrong person → flag.
Due follow-ups come back as drafts for review. **Any reply stops every queued message to that
person**: `store.contactBlock(url)` is checked first in the runner loop, across every campaign
(skipped with the reason). Approved answers are scheduled by `replySendTime`: at least 2–4 h after
the reply was found, 20–45 min after approval, 1–2 h after the previous inbox send; one per tick,
through the `message` budget and `driver.sendMessage`. A desktop notification says when replies or
follow-ups are waiting.

**3. Campaign chat** (replaced in v0.20.0 by the chat-first New campaign and the Trellus connector, §15z; the Apollo parts below no longer exist). Three ways in, all ending in the normal builder via
`store.chatHandoff` (taken once by `NewCampaign` on mount), dry run on, nothing created or started:
- **CSV**: the existing parser, then people already in a campaign or on the do-not-contact list
  are dropped.
- **Apollo saved list**: members via `contacts/search`; Claude infers who they are (lists store no
  filters).
- **Plain-English ICP**: questions (≤5, suggested answers) → 2–4 personas with Apollo filters →
  free search (`mixed_people/api_search`, ≤3 pages per persona) → per-company cap and title review
  → enrichment (`people/bulk_match`, 1 credit per match) only for ids the user approved, in batches
  sized to sending capacity (default 80), behind a second "Confirm: use up to N credits" click.
- Plumbing decision (ii) from §15a: Claude outputs filter JSON; `sanitizeFilters` keeps only valid
  keys and values; the tool calls Apollo's REST API with a key stored encrypted in `secrets`
  (Setup → Inbox and Apollo). **Endpoints follow Apollo's documented API but have not been called
  with a real key yet.**
- Planning calls (`planQuestions`, `planPersonas`, `inferIcpFromMembers`, `draftCampaignSetup`,
  `summarizeWebsite`) run on Opus with `--allowedTools WebSearch,WebFetch`; drafting still runs
  isolated, with no tools (§15u). The last step fills every section of the context box and marks
  the ones Claude only guessed ("Please check, this is a guess").

**4. Tool memory** (screen: Memory). Company profile (website read by Claude + the user's notes),
persona library (saved from each approved plan, same name replaces), campaign intelligence
(request, answers, personas; linked to the campaign via `CampaignConfig.intelligenceId`), and
outcomes per persona (`personaOutcomes`: sent, accepted, replied, interested, not interested, from
`Prospect.persona`). Planning gets `memorySummary`: the company plus only the past plans and personas
that share words with the request, capped at 3,500 characters; under 20 sends a persona is
"too early to tell"; outcomes are worded as suggestions, never applied.

Mutual exclusion: every LinkedIn job refuses while the brain is using the window; the brain
re-checks `linkedinFree()` right before any LinkedIn action, and the minute tick runs the brain's
work before any auto-resume, never alongside it.

Tests: `tests/campaign-brain.test.ts` (27) and `tests/brain-screens.test.ts` (3, the screens
rendered in jsdom and clicked through).

## 15w. Working hours in your own time zone; campaigns resume by themselves (v0.18.0)

The user works US Eastern hours, which need not be the laptop's zone, and wants a campaign to keep
going through breaks and to carry on after the lid is closed and reopened unless they stopped it.
They ruled out an always-on second Mac (one machine automating while others use LinkedIn elsewhere
felt more suspicious, not less). So the laptop is the only machine, and the tool works around its
sleep instead.

**Time zone + hours (Setup → Working hours).** A zone picker (common zones first, then every IANA
zone, with the current time shown in the chosen zone) and start/end hour selects. Stored in
`secrets` (`scheduleTimeZone`, `workingStartHour`, `workingEndHour`); unset = the laptop's zone and
`PACING.workingHours`, so existing installs behave exactly as before until the user picks. The
governor now reasons entirely in that zone (`src/shared/schedule.ts`, pure and tested): the working
window, its `retryAt`, **daily caps reset at midnight in that zone**, and the daily jitter's day.
Overnight windows (e.g. 22–6) work. Daylight saving and half-hour zones (India) are covered by tests
written in UTC, and the full suite passes with the machine set to India and to California.

**Breaks (screen off, laptop idle).** Already handled before this change: during a run the app holds
`powerSaveBlocker('prevent-app-suspension')`, so the Mac doesn't idle-sleep, and the LinkedIn window
renders while hidden or covered (`backgroundThrottling: false` plus the occlusion switches at the top
of `index.ts`). **Not verified live with the screen locked.**

**Automatic resume.** A campaign the TOOL paused carries a persisted `campaign.autoResume = { at,
why, attempts }`; a pause the user made never does. `why`:
- `sleep`: `powerMonitor` `suspend` (lid closed) stops the run at its next safe checkpoint instead of
  freezing mid-step; on `resume` it waits 1–2.5 min for Wi-Fi, then carries on.
- `quit`: Cmd-Q, logout or shutdown (`before-quit`) mid-run, or a campaign still marked `running`
  at launch (a crash). Resumes 2–4 min after the app opens. Closing the last window is NOT a quit
  (on macOS the app stays alive) and doesn't line up a resume.
- `hours`: the run reached the end of working hours → the next opening.
- `daily-limit`: a daily cap, the held-invites case, the rolling weekly cap or the pending-invite
  ceiling → the first working hour after the zone's midnight. At most one try a day, and the runner
  holds invite-only people at zero cost when the cap is still on.
- `ai-limit`: the drafting CLI's usage limit → 1 h, then 2 h, then 4 h, counting only retries that
  hit the limit again within 30 min of resuming; after 3 it stops and says so.
- The internet dropping keeps its existing bounded watch (`handleNetworkPause`); it is not doubled.

How it stays safe: `CampaignRunner.pauseKind()` returns null whenever `stop()` was called, so a run
the user paused can't be resumed because of a limit it touched earlier, and **Pause** also clears any
lined-up resume. Store clears `autoResume` on `halted`/`stopped`/`done`, so a **safety stop never
resumes by itself**. A once-a-minute check (`checkAutoResume`) resumes the earliest due campaign
only when: nothing else is running or holding the LinkedIn window, logged in, no halt, a main window
is open, inside working hours (otherwise re-timed to the next opening), the internet answers, and the
CLI is present. Launch recovery (`recoverInterruptedRuns`) runs from `startBackgroundResume`, after
the single-instance lock, never in the constructor: a second copy of the app that is about to quit
must not write to the store the first copy is using.

**UI.** The pause notice says "It will resume by itself tomorrow at 9:00 AM (New York time)." instead
of "resume it later". The paused banner shows the same, with a **Keep paused** button that turns it
into a pause of the user's own. Setup has a **Resume campaigns by themselves** switch (on by default)
and **Open this app when I log in** (`app.setLoginItemSettings`, installed app only; disabled in dev,
where it would register the bare Electron binary). Resume log lines avoid "paused/stopped/done",
because the renderer treats those words as "the run ended".

**The limit that remains:** a closed lid is sleep, and nothing runs while the Mac sleeps. The tool
only makes sure the campaign carries on when the laptop wakes.

Tests: `tests/schedule.test.ts` (17): zone arithmetic incl. both DST days, India, overnight and
weekend windows, zone-midnight cap resets, resume wording, pause classification, a run that ends
after hours (paused as `hours`, nobody touched, notice says when), a stopped run reporting no pause
kind, and the store dropping `autoResume` on halt/stop/done.

## 15v. Drafts that read as written by a person (v0.17.3)

The user asked for better drafts at a slight token cost. Installing plugins could not do it, because
drafting calls deliberately load none (15u). So the best rules from two writing guides on the user's
claude.ai account were folded into the tool itself: "humanizer" (the habits that give AI writing
away) and the small-business "outreach-composer" (two self-checks). The sales and Common Room
outreach skills were reviewed and add nothing the prompt did not already do.

Three layers:
1. **The prompt.** `buildSystemPrompt` gains a "WRITE LIKE A PERSON, NOT LIKE AI" section: a list of
   AI words and phrases (delve, crucial, landscape, "serves as", "it's not just X, it's Y"...), plus
   no lists of three, no hype, no tacked-on "-ing" clauses, no flattering their company, no vague
   upbeat closer. It ends with two self-checks: could this go to someone else with only the name
   changed (then use the specific thing, and never invent one), and is there a phrase the sender
   would never say out loud. Both comment prompts get the word list as one line.
2. **One rewrite, only when needed.** After drafting, `draftTells` looks for those words, the stock
   machine phrases (`AI_TELLS`) and the filler asks (`BANNED_ASKS`). A clean draft costs nothing
   more: it is a word match, not a model call. A draft with one gets exactly one targeted rewrite
   naming what to fix (`rewriteTells`). The rewrite is kept only if it has fewer problems, and if
   the call fails the original stands. Applies to every drafting path: transcript, pointers, pitch,
   thread replies, comments and job-post replies.
3. **The validator.** Whatever survives is flagged for review with the words named. Not for a
   generic campaign's hand-written template (`Draft.fromTemplate`, `authoredBy: 'user'`): those are
   the user's own words, and judging them would hold every prospect of the campaign. Comments are
   not given this check: a comment that fails its check is discarded, not held, so its wording is
   fixed at drafting time only.

**Precision is the design constraint**, since each false hit spends a call and can hold a good
draft. The list skips words people really use in DMs ("key", "valuable", "highlight", "robust",
"leverage"). `wordingSources` defines what a draft may echo, shared by the rewrite and the validator:
any word from the prospect's own material (name, title, company, transcript or pointers, extra
info), and a capitalised word that is a name (mid-sentence, or spelled that way in the user's offer,
so a product called "Elevate" is never rewritten away). The tone notes are deliberately NOT a
source: that is where users write "never say crucial", and counting them would excuse exactly the
words they asked to avoid.

**Side fix:** the pointers path called the model directly instead of through `runDraft`, so its
connection notes never got the over-length retry every other note gets. It now goes through
`runDraft` like the rest.

**Measured cost** (a real call through `ClaudeBackend`, same prospect, with and without the new
rules): full-price input unchanged at **943** tokens per draft. The rules add **550** tokens to the
system prompt, which Claude serves from its prompt cache, billed at about a tenth of normal input
while the cache is warm. A rewrite, when one happens, is one more call of about the same size.

Tests: `tests/draft-quality.test.ts` (24), including a set of ordinary human messages that must pass
untouched, the drift check that every word shown to the model is caught, and both runner outcomes.

## 15u. Drafting calls run with none of the user's Claude Code setup (v0.17.2)

Every draft, post check and comment is its own short `claude -p` session, and by default each one
loaded the user's entire interactive setup: every enabled plugin, global skills, MCP servers and
claude.ai connectors, global hooks and the global CLAUDE.md. None of it helps write a LinkedIn
message; some of it actively competes with the drafting prompt (Superpowers injects "check your
skills before answering"). Measured per drafting call, full-price input tokens: **15,669** with the
user's plugins on, **3,793** once plugins were switched off globally, **943** isolated.

`ClaudeBackend.generate` now adds `isolatedDraftArgs(...)`:
- `--setting-sources project,local` — excludes the user settings source, which is what carries
  user-scope plugins, global hooks and `~/.claude/CLAUDE.md` (verified by A/B: with the user source
  on, a drafting call quoted the global CLAUDE.md; with it off, it found nothing). Drafting already
  runs with `cwd: tmpdir()`, so there are no project or local settings either.
- `--strict-mcp-config` (no MCP servers or connectors) and `--disable-slash-commands` (no skills).
- `--settings` carrying ONLY `model`, `effortLevel` and `modelSettings` from the user's settings, so
  the same model and effort write the draft as before. Without this the isolated call silently
  switched to a different Opus variant. The CLI resolves aliases and per-model overrides itself; a
  campaign's own model still wins via `--model`.

Side effect: isolated calls also make a tiny background Haiku call (≈450 tokens, ~$0.0005, likely
session titling) that the non-isolated call didn't; negligible against ~2,850 Opus tokens saved.
Verified with a real call through `ClaudeBackend` (943 input tokens, correct draft returned).

**Per-project plugins (machine-level, not part of the app).** At the user's request, plugins are now
off globally and enabled per project. A user-level SessionStart hook (`~/.claude/hooks/plugin-policy.py`)
gives Claude the policy and cheap project facts the first time a session opens in a project with no
`.claude/plugin-policy.json`, and stays silent otherwise (and in temp folders, home, `~/.claude`). For
this project: Ponytail, Superpowers and frontend-design are enabled in `.claude/settings.local.json`,
and Graphify is installed project-only (hooks in `.claude/settings.json`, a section in `CLAUDE.md`,
`.graphifyignore` limiting the map to `src/`, `tests/`, `scripts/` and root config). The decision and
reasons are in `.claude/plugin-policy.json`.

Tests: `tests/isolated-drafting.test.ts` (5).

## 15t. "Script failed to execute" — an injected function leaned on a name the page doesn't have (v0.17.1)

0.17.0's invitation cleanup stopped immediately with Electron's *"Script failed to execute, this
normally means an error was thrown"*. Cause: `findLoadMoreButton` is injected into the LinkedIn page
as text via `toString()`, but it used `LOAD_MORE_LABEL`, a regex declared at MODULE level. The page
has none of the module's names, so the very first injected call (the Sent-page diagnostic) threw
`ReferenceError: LOAD_MORE_LABEL is not defined`, and the withdrawal stopped at its first step.

Its 11 unit tests passed, because they called the function directly in Node, where the constant is
in scope. That is the lesson, and the fix is structural rather than just moving one regex:

- The regex now lives inside the function.
- Every injected script is composed by an exported builder in its own module —
  `loadMoreFinderScript`, `threadHasMessageScript`, `verifiedPointScript`, `describeTargetScript` —
  and `driver.ts` no longer calls `toString()` anywhere. The driver injects exactly the string the
  tests evaluate.
- `tests/injected-scripts.test.ts` runs those exact strings with `window.eval` inside a jsdom page,
  a separate realm where a free variable fails exactly as it does on LinkedIn. Verified by
  reinstating the bug: the new tests fail with the production error message while the old ones pass.
- Checked against the shipped artifacts too: the six injected functions were extracted from the
  built `out/main/index.js` and run in an isolated page (none references a bundler helper); the same
  check against the installed 0.17.0 bundle reproduces the ReferenceError for the Load-more finder
  and confirms the sent-message check and Send-button click guard were unaffected.

**Rule for any future injected function:** it may use only its parameters, its own locals, and page
globals. Anything else it needs is passed in as an argument (as `click-target.ts` does with its
helpers) — and its script builder gets a case in `injected-scripts.test.ts`.

## 15s. One context box, and the Sent page's "Load more" button (v0.17.0)

**1. One box for campaign context.** The builder asked for context in nine places — a message goal,
four pitch fields (offer, allowed claims, never say, the ask), a tone brief OR pasted examples, a
comment goal, two post filters, and a "use the name as the purpose" toggle — each appearing under a
different combination of type and actions, several overlapping. Now there is a single **Campaign
context** card with two steps: copy a prompt into ChatGPT or Claude, paste its answer back.

- `shared/campaign-context.ts` owns the contract. `buildContextPrompt` is built for THIS campaign
  (sender identity, type, which actions are on), asks only for the sections the campaign will use,
  tells the assistant not to invent facts and to ask up to five questions when notes are thin.
  `parseCampaignContext` reads the answer back by fixed headings, tolerating what assistants
  actually produce: bold/markdown/numbered headings, lowercase, content on the heading line, code
  fences, a chatty opener and sign-off, "None.", paraphrased headings. A heading needs a colon or the
  end of the line, so "Ask them about…" inside a section is not a new section; bare "COMMENTS" is
  deliberately unmatched because it could mean either comment section. `contextToConfig` maps it to
  the SAME config fields as before, so every downstream behaviour (proof whitelist, never-say
  override, grounding, post judgement) is unchanged in shape. A test asserts every heading the
  prompt requests is one the parser reads back.
- **The offer, claims, never-say and ask now reach personalized campaigns too.** Previously they
  could only exist on a pitch campaign, and `buildSystemPrompt` only received them on the pitch
  path. They are now stored as `pitch` on every type and `buildSystemPrompt` defaults to
  `config.pitch`; `pitchBlock` renders the never-say list, claims and ask even without an offer (a
  reconnect campaign has an ask and no product).
- The card shows **what the tool read**, section by section, so an unparsed section is visible before
  it matters, and warns if the prompt itself was pasted back instead of the answer.
- Old campaigns and saved setups are rebuilt into the box by `composeCampaignContext` on open, so the
  editor never shows an empty box that would wipe their context on Save; an old distilled style guide
  becomes TONE AND FORMAT text. `styleGuide` is cleared on save, because it outranks the written tone
  in the prompt and would silently override what the user writes. The examples-capture mode and the
  name-as-purpose toggle are gone from the UI; the Edit settings panel uses the same box.

**Line breaks in AI drafts, two more causes found on the way.** `stripDashes`, which every draft
passes through, ended with `.replace(/\s{2,}/g, ' ')` — and a newline is whitespace, so every
paragraph break in a drafted message was flattened before it was stored. It now squeezes horizontal
whitespace only (and a test caught my first attempt stripping the comma from a "Hi Igor," greeting
line). And the system prompt said "no multi-paragraph body" unconditionally, overruling any tone
instruction asking for line breaks; it now defaults to one paragraph but follows TONE AND FORMAT.

**2. "Load more" on the Sent-invitations page.** LinkedIn replaced infinite scroll there with a
"Load more" button. The withdrawal routine only scrolled, saw no new cards, read that as the end of
the list and stopped after the first page — the NEWEST invitations, the opposite of the stale ones
it exists to withdraw. `loadMoreSentInvites` scrolls first (still works on accounts without the
change), and when that loads nothing presses the button through the verified click, then waits for
new cards. It checks the button exists before clicking, so reaching the true end is not logged as a
failed click. `driver/load-more.ts` chooses WHICH button: exact label only, never inside a list item
(a card's own "…see more" would expand one note and load nothing), never in a dialog, the last match
in document order. Used by both the preview and the live withdrawal; the page diagnostic now reports
whether the button is present.

Tests: `tests/campaign-context.test.ts` (31), `tests/load-more.test.ts` (11).

## 15r. The Send button was inside a shadow root, and the guard could not see into it (v0.16.2)

Found by the tool's own diagnostic in a real run, not by reasoning:

```
Could not get a clear click on the Send button — something else is on top of it:
div#interop-outlet.theme--light (rect 842,1344 58x24 in a 1280x1382 viewport)
```

The Send button was found, at a sane position, fully on screen. Nothing was on top of it.
`#interop-outlet` is the **shadow host** LinkedIn's composer is rendered inside, and
`document.elementFromPoint` stops at a shadow host — it returns the host, never the button within.
So the click guard added in 15m concluded on every run that the button was covered, refused every
click, and fell through to the Enter key. This account has Enter-to-send off, so Enter inserted a
line break into the draft instead. Nothing sent, and the draft was corrupted for the next attempt.
The composer being in a shadow root was already noted in `driver.ts` (the compose-box locator
recurses shadow roots for exactly this reason); the new guard simply had not been written to match.

- The hit-test moved into `driver/click-target.ts`: `deepElementFromPoint` descends through shadow
  roots to the element a pointer would actually reach, and `isWithin` walks up through shadow
  boundaries (via `getRootNode().host`) so a label inside the button is recognised as inside the
  button. Both are serialised into the page with `toString()` and run against jsdom in
  `tests/click-target.test.ts`, whose central fixture is the page from the log — a real shadow root,
  the button at 842,1344 — and which asserts the old helpers return null on it and the new ones do
  not. The diagnostic now reports the real element under the point (a `span` inside the button)
  rather than the host.
- **Enter is no longer a fallback for a refused click.** `clickVerified` distinguishes `'missing'`
  (no Send button at all — Enter-to-send mode hides it, so Enter is right) from `'refused'` (the
  button exists but the point did not verify). A refused click retries after a beat and, if it
  never verifies, is reported as not sent. Pressing Enter at a button that exists is a gamble that
  edits the draft when Enter-to-send is off — the exact thing that happened.
- `countMessageBubbles` recurses shadow roots. It counted zero for an overlay that was plainly open,
  which produced the nonsensical "clicked 1 close control but 0 tabs are still open".

Tests: `tests/click-target.test.ts` (14).

## 15q. The "sent" check matched the draft it was meant to distinguish (v0.16.1)

A regression I introduced in 15p, reported as "continuing to mark the action as sent while it is
not sending", alongside the Send button never being located and a false "5 leftover chats closed".
Three defects again, and the first is the serious one.

**1. The proof-of-send check matched the composer's own wrapper.** The fallback scan accepted the
text appearing in any `div`/`span`/`p` inside a messaging container, excluding only elements that
were themselves editable or sat inside one. But LinkedIn renders each conversation as an `<li>` in
`#msg-overlay` with the composer INSIDE that li — so the li contains the typed draft, is not
editable, and has no editable ancestor. It matched the instant the text was typed, and every
message in the run was recorded as sent while the words sat in the box.

The rule now is: **anything that CONTAINS the composer is disqualified**, and the fallback looks at
list items and message bubbles only, never arbitrary divs. The logic moved out of a template string
into `driver/thread-scan.ts` as a self-contained function — `driver.ts` serialises it with
`toString()` into the page, and `tests/thread-scan.test.ts` runs the same source against jsdom.
This check had been wrong twice in the permissive direction, which is the direction that cannot be
recovered from: a prospect marked messaged is never retried, so a send that never happened
disappears. It is no longer untestable.

**2. The Send button was never located.** 15m required the button to be FULLY on screen before it
could be clicked. The composer sits at the bottom of the viewport, so its Send button is routinely
a few pixels past the fold — the check returned null every time, every send fell through to the
Enter key, and the text stayed put. `verifiedPoint` now clicks within the button's **visible
intersection** with the viewport, which keeps the original protection (never click the centre of a
clipped button, since that point can be off-window) without demanding the whole button.
`clickVerified` now also reports WHY it refused — the element's rect, the viewport size, and what
`elementFromPoint` says is on top of it — because "could not click it" is what sent the last round
of debugging after the wrong cause.

**3. "Closed 5 leftover message tabs" when none closed.** The count added the number of close
controls CLICKED, not the number of overlays that went away. A pass where every close was refused —
which is what happens when the box holds unsent text and the discard prompt is not answered — still
reported five closures. It now counts the actual before/after difference in open bubbles, says
plainly when controls were pressed but nothing closed, stops looping on a stuck overlay instead of
spinning, and reports how many remain open at the end. A log that claims work it did not do is
worse than no log: this one was read as evidence the composer had been cleaned up when it had not.

Tests: `tests/thread-scan.test.ts` (15, jsdom) — a draft in the composer is never a sent message,
including inside the real overlay-list-item shape, with the tag missing, and in a textarea; a
genuinely posted row is still found, including once the composer has been cleared. Verified by
re-introducing the defect and confirming the suite fails.

## 15p. A line break was pressing Enter, which is the Send key (v0.16.0)

Reported as three things — "it typed the message and kept trying to close the chat window", "showed
the tool has sent the message while it hadn't", and "it is not using line breaks even when the line
break is there in the tool". One cause.

**`humanType` delivered every character the same way**, so a `\n` in a template became
`sendInputEvent({ keyCode: '\n' })` — which Chromium turns into an Enter keypress. In LinkedIn's
composer a bare Enter SENDS. So a formatted template did this: type the first paragraph, hit the
newline, **send it**, then carry on typing the rest into a now-empty box. The user's line breaks
never appeared (the message was cut at each one), a partial message went out, and the emptied box
was then read by the send check as proof that the whole thing had posted. The tool's own send path
already used `keyCode: 'Enter'` to send deliberately, which is the confirmation that the two were
the same keystroke.

- `planTyping` now labels each stroke `'char' | 'backspace' | 'newline'` and normalises `\r\n` to
  a single break, so a pasted template cannot smuggle in a second Enter.
- The driver sends a newline as **Shift+Enter**, keyDown/keyUp with no char event — the same shape
  as the Backspace branch, because Chromium performs "insert line break" from the keydown's default
  action and an extra char event would insert it twice.
- A newline never attracts a typo: there is no neighbouring key to mistype it as, and a stray Enter
  is a sent message.

**The false "sent" had a second cause, fixed alongside.** Every composer lookup scanned the whole
document and took the FIRST match, and LinkedIn's message overlays stack — the logs showed ten
leftover tabs closed in one run. So "is the text still in the box?" could be reading an *empty
composer belonging to a different conversation*, which reads as "the message went". The composer we
type into is now tagged (`data-lo-compose`) before a single character goes in, and the text check,
the Send button lookup and the failure reason are all scoped to that one element. `didSend` wants
positive proof — the words visible in the conversation — before accepting an emptied box, and when
it cannot get it the prospect is reported as NOT sent with a reason saying to check the thread
manually. That direction is deliberate: a false "sent" is invisible forever because a messaged
prospect is never retried, while a false "not sent" is caught by the existing thread guard, which
holds a re-send for human review rather than firing it automatically.

Tests: `tests/line-breaks.test.ts` (8) — a newline is its own stroke kind and never a plain
character, multi-paragraph templates keep every break and rebuild exactly, `\r\n` collapses to one,
no typo ever lands on a break, and single-paragraph text is untouched.

## 15m. The send click landed on the wrong control (v0.15.0)

Reported as "the tool keeps hitting the cross button instead of send", with logs showing
*"Typed the message but it did not send — the compose box still holds the text"* and ten leftover
message tabs piling up. Three separate defects, one symptom.

**1. A control that does not send was in the Send selector list.** `msg-form__send-toggle` is the
small dropdown BESIDE Send that switches "press Enter to send" on and off. Clicking it opens a menu
and sends nothing — the text stays in the box, the overlay stays open, the attempt is spent. Removed,
with a test that no selector in that list can resolve to a toggle or a close control.

**2. Nothing checked what the click would actually hit.** The old path measured the button's centre,
then spent 200–700ms moving the mouse along its path, then clicked those coordinates blind. Any
reflow in that window — the overlay finishing its animation, the composer growing as text is typed,
LinkedIn re-stacking the message bubbles — moved the button out from under the point and the click
landed on whatever had taken its place. The measurement also ACCEPTED a partially on-screen element
and returned its centre, which for a half-clipped button in a tiled window is a coordinate outside
the window entirely. Now `verifiedPoint` requires the element fully on screen and confirms with
`document.elementFromPoint` that the point resolves to the button (or a child of it), and
`clickVerified` re-runs that check with the cursor already at the destination, correcting for small
drift and refusing to click at all when it cannot confirm. Refusing is the right failure: the send
falls through to the Enter key, instead of dismissing the composer and discarding the message. The
invite dialog's Send now goes through the same guard — its old in-viewport test checked only the
button's TOP edge and ignored horizontal bounds completely.

**3. A dismissed composer was being recorded as a successful send.** The old check asked only
whether the compose box still held the text, and treated the box VANISHING (`__NO_BOX__`) as
success. So a click that closed the overlay was indistinguishable from a send: the prospect was
marked messaged having received nothing, and because a messaged prospect is never retried, nobody
would ever have found out. `didSend` now wants positive proof — the message appearing in the
conversation — before accepting a disappeared box, and says so in the log when it refuses.

## 15n. Edit a campaign after it has started (v0.15.0)

Everything about HOW a campaign writes was decided once in the builder, and changing your mind meant
abandoning the campaign and rebuilding it against the same list — which means re-importing people
some of whom have already been contacted. **Edit settings** on the campaign screen now opens the
relevant half of the builder in place: goal, tone brief, both generic templates, the pitch brief,
actions, post criteria, comment settings, sender context and dry run.

- Offered only while the campaign is **not sending**. The runner re-reads the config for every
  prospect, so a mid-run edit would split one run across two briefs with nothing recording where the
  change took effect. The IPC refuses it as well as the UI hiding it.
- `name`, `type` and `dispositionActions` are not patchable: they describe the list that was
  imported and what it was drafted against.
- Drafts already written are flagged **stale**, not rewritten — reusing the v0.10.1 mechanism, so
  each offers "Update with new instructions" in the review queue. A draft you have read must not
  change under you. Already-sent people are untouched.
- The dry-run banner used to say "turn it off in the campaign builder", which was a dead end for an
  existing campaign. It now points at this editor.

## 15o. Exports and sweeps are logged as numbered jobs (v0.15.0)

A connections export and a keyword sweep are real work against the account, and the log carried only
loose progress lines with nothing tying them together — after three runs in an afternoon there was
no telling which numbers belonged to which job or what any of them had been asked to look for. Each
now opens and closes with a numbered summary:

```
Export 2 — date range: 01/06/2026 to 30/06/2026, profiles found: 143 (of 500 read).
Sweep 1 — keywords: Salesforce, Marketing Cloud, date range: 01/06/2026 to 30/06/2026,
          profiles opened: 50, profiles found: 31, 2 could not be read.
```

Tests: `tests/edit-running-campaign.test.ts` (13) — the Send list excludes the toggle and anything
close-like; a config patch merges and persists (line breaks in a template survive a reload); name,
type and the disposition map are refused; drafts are flagged stale while sent people are not.

## 15l. Map your own columns, and pick the drafting CLI where you choose everything else (v0.14.0)

**1. Manual column mapping.** Auto-detection handles almost every file and still runs first — this
is the escape hatch for the ones it cannot read: a column named something nobody could guess
("Result" holding dispositions), or a genuinely ambiguous one ("Notes" — a call, or research?).
"Map columns yourself" in the upload preview opens a row per tool field with a dropdown of the
file's real headers.

- `shared/column-map.ts` is the single catalogue of mappable fields, shared by the parser and the
  UI, so a field can never be offered in the dropdown and then ignored by the parser.
- **Three states per field, and the third one is the point:** absent → auto-detect; a header →
  use exactly this; `null` → use nothing, deliberately. Without the third there is no way to say
  "there is no transcript here, stop picking one", which is the most common reason to open it.
- **A manual claim is not shadowed.** A column the user assigns to one field is removed from the
  pool auto-detection may pick from for every other field. Without this, reassigning a column that
  auto-detection had already claimed elsewhere would leave both fields holding it, and the same text
  would reach the drafter twice under two meanings.
- **A stale mapping degrades to auto-detection and SAYS so.** A mapping outlives the file it was
  made for (it is saved with a campaign setup, since the shape of a monthly export is stable even
  though the list never is). `pruneMapping` drops anything naming a column the new file lacks and
  reports it as `mappingDropped`; keeping it would map the field to a column of empty strings, which
  looks exactly like the data being absent.
- `headers` now comes back even on the "no LinkedIn URLs found" rejection, so the panel can open on
  a refused file and the user can point at the column by hand instead of hitting a dead end.
- The two fields whose wrong answer is not merely a blank — the LinkedIn URL (who gets contacted)
  and the transcript (whether a message may say "as we discussed") — carry a red caution at the
  point of choosing, not in a help page.

**2. The drafting CLI is chosen where the campaign is.** It was only on Setup, which is a screen you
finish and stop visiting, while "who writes these messages" is part of the decision you are making
in the builder. A two-button picker now sits directly above Campaign type: **green LED + green
border when that CLI answered the version probe, grey and unclickable when it is not installed**.
New IPC `aiProviderStatus()` probes BOTH backends in parallel (`version()` only — fast, since it
runs on page load), rather than `AppState.claudeCliAvailable`, which only ever described the
selected one. Picking one still runs the full `check()`, because "the binary exists" and "it is
logged in and will answer" are different claims and finding out mid-campaign is the failure this
avoids. Switching clears the model field: 'opus' means nothing to Codex.

Tests: `tests/column-mapping.test.ts` (18) — a manual pick wins and un-claims the column from other
fields, explicit None switches a detected column off, a mapping the file cannot satisfy falls back
and is reported, unmapped fields stay on auto, and mapping the transcript field is what flips
`contextKind` to 'call'.

## 15k. Tools tab, and a keyword sweep over your connections (v0.13.0)

**1. Two jobs moved out of Setup.** "Clean up pending invitations" and "Export your connections" sat
at the bottom of the Setup screen, which is the wrong home for them: Setup is the one-time
get-connected checklist you finish and stop visiting, while those two are recurring chores. They now
have their own **Tools** tab in the rail (`Tools.tsx`), below Activity. What deliberately did NOT
move is the per-campaign *withdraw stale pending invites* option under **Before you run** — that one
configures what a campaign does on its way in, and belongs to the campaign.

**2. A keyword sweep, with provenance.** The export reads one list page and visits nobody. The new
third card takes that list, opens each profile, and keeps the people who mention your keywords —
reporting **which section** each mention is in and a snippet around it, because "Salesforce in their
current headline" and "Salesforce in a 2016 certificate" are different facts and a bare `matched`
column cannot tell them apart.

- `driver.readProfileSections(url)` opens one profile and returns its text labelled `Heading: body`.
  Deliberately broader than `readProfileHighlights` (which feeds a drafter and takes only the richest
  three blocks): a sweep that read only the headline would confidently report "no match" for someone
  who has done nothing but Salesforce for a decade. It scrolls, because Skills and Experience
  lazy-load. A profile that will not load is returned as `ok: false`, never thrown — one bad page
  must not end the run.
- `shared/keyword-scan.ts` is pure and unit-tested. Commas and newlines separate terms, **spaces do
  not**, so "Marketing Cloud" stays a phrase instead of matching every profile that says "cloud".
  Terms are escaped (".NET", "C++" are real skills) and word-boundary anchored, so "SAP" cannot match
  inside "sapphire". One hit per keyword per section, since the same term eleven times in one block
  is one finding.
- **Safety is the whole design constraint here.** This is one real page visit per person, the most
  volume-sensitive thing the tool does. Every visit asks `governor.request('profile-view')` and is
  recorded, so it draws on the same daily read budget (90) as a campaign; it stops and reports when
  that budget is gone rather than pushing through; it paces 9–22s between profiles; and it is
  abortable. The UI says all of this before you press the button, and a partial sweep is returned
  rather than discarded, because those visits have already been spent.
- Distinguishes "read it, found nothing" from "could not read it" (`unread`). Merging the two would
  quietly shrink the list with nobody able to tell which names were dropped by a failed page.

Tests: `tests/keyword-scan.test.ts` (15) — phrases stay phrases, no substring matches, regex-special
terms are literal, per-section attribution, snippets carry context, unlabelled text still matches.

## 15j. One box per action, not one box for all of them (v0.12.0)

The campaign builder asked for **one** template, labelled "Connection message template", and a
Generic campaign sent it to everyone. Two different people received it: the stranger, as a
300-character connection note, and the existing connection, as a direct message — the same text
opening "we haven't met" landing in the inbox of someone already connected. Likes and comments had
no input at all; the only lever over WHICH posts got engaged with was the campaign goal.

**Now each action opens its own panel** under the Actions row, and only while that action is on:

| Action | What it asks for |
|---|---|
| Connection requests | Generic: the invite **note** template, live-counted against LinkedIn's real 300 (merge fields at expanded length). Personalized/pitch: a line saying Claude writes each one. |
| Messages | Generic: a **separate message template** for people you are already connected to. No 300 cap — that belongs to the invite envelope, not to messages. |
| Like posts | **Which posts are worth a like**, in the user's own words. |
| Comment on posts | **Which posts are worth a public comment**, plus the comment goal and the auto-send opt-in, gathered in one place. |

**Routing.** `genericTemplateFor(config, target)` in `shared/types.ts` picks the template from who is
receiving it, and `runner.ts` uses it in the generic branch. `direct-message` falls back to
`genericTemplate` when no message template was written, so a campaign built before the split behaves
exactly as it did. `connection-note` never falls back the other way — pushing a 230-character message
into a 300-character envelope would silently change what a stranger reads. With neither field filled,
an existing connection is skipped as `skip-generic-no-message`, whose reason names the field that is
missing rather than the cold-prospect one.

**The post criteria narrow; they never widen.** `likeCriteria` / `commentCriteria` are handed to
`judgePostRelevance` framed explicitly as a filter that "can rule a post out; it can never rule one
back in". `gatePost` still runs first and still refuses bereavement, layoffs, illness, politics,
job-seeking, engagement bait, stale employers and reposts — a user writing "like anything positive"
cannot talk the model past it. The builder stores each criteria field only while its action is on, so
turning Likes off cannot leave a stale filter shaping what gets commented on.

Also: `.check` had no CSS rule at all, so the auto-send checkbox's hint ran on from its own label as
one sentence. It is now a real flex row with the box aligned to the first line.

Tests: `tests/per-action-setup.test.ts` (10) — the stranger gets the note and the connection gets the
message; a >300-character message sends rather than landing in review; no message template falls back;
no text at all skips with the right field named; the criteria reach the prompt labelled per action,
framed as narrowing, and are absent entirely when unwritten.

## 15i. Connection-note limit raised to 270 (v0.11.3)

A perfectly good 219-character note was held for review: *"19 over the 200 limit."* That 200 was a
house style, not a platform rule — LinkedIn allows 300 — and in practice it produced friction rather
than craft: usable drafts blocked on length alone, and retries spent shaving words off a message
nobody had objected to.

- `CONNECTION_NOTE_MAX_CHARS` and `CONNECTION_NOTE_LIMIT_AI` → **270**, which keeps a real margin
  under LinkedIn's 300 while almost never blocking a draft for length.
- **Every prompt already interpolated the constant**, so the four "ABSOLUTE HARD LIMIT" instructions,
  the "aim for about N−30" guidance and the over-length retry loop all moved with it — nothing to
  hand-edit, which is the anti-drift work from v0.11.0 paying for itself.
- The generic template keeps LinkedIn's real **300**: it is the user's own text and is never rewritten.
- Still no truncation. Over the limit, the model regenerates up to 3× and then the draft is HELD for
  review — a hard cut would send a sentence with its ending missing.
- **Free LinkedIn accounts cap invite notes at 200**, so a 270-character note would be refused at the
  dialog there. Premium/Sales Navigator allow 300.

**One test had to be rewritten, and it is the interesting part:** it asserted the rejection message
contained `'200'` — a hand-copied value, exactly the drift the v0.11.0 suite exists to prevent, sitting
in the tests themselves. It now asserts against `CONNECTION_NOTE_LIMIT_AI`, plus a new case pinning
that the real 219-character draft from the report passes.

## 15h. The roster tabs all showed the same thing (v0.11.2)

Liked, Commented and Invites sent each showed the same row with the same contents: the like block,
the comment block, and the note — regardless of which tab was selected.

**Membership was right; the row was wrong.** `matchesFilter` correctly put a person who was invited,
liked and commented on into all three tabs. The row then rendered everything it had, every time, so
selecting a tab told you nothing you did not already know.

`rowDetailFor(filter)` in `shared/roster.ts` now says what a tab is FOR, and the row obeys it:

| tab | engagements | sent text |
|---|---|---|
| Liked | likes only | hidden |
| Commented | comments only (incl. one awaiting approval) | hidden |
| Invites sent / Messages sent | none | shown, **already open** — the text is the point of the tab |
| All, Queued, Review, Skipped, Failed, Blocked | all | shown, collapsed |

Status tabs keep the whole picture, because they are about where someone STANDS rather than about
one action. Pure and in `shared/`, so the rules are tested rather than living inside JSX — including
a test that every action tab narrows *something*, since one that narrows nothing is just "All" again.

Tests: 5 added to `tests/roster.test.ts`.

## 15g. Restart race, unselectable text, silent pauses (v0.11.1)

**1. A restarted campaign showed "Paused" while it was genuinely running.** Restart stops the old
runner and starts a new one — but the old one only exits at its next checkpoint, which can be
seconds later inside a pacing sleep. Its teardown then wrote the campaign's final status, guarded
only by *"is the campaign still 'running'?"*. That guard cannot distinguish **the run I belong to**
from **a different run that started after me**: the new run had just set 'running', so the old
runner marked the campaign paused underneath it. Pressing Resume then reported the genuinely-live
new run as *"a previous run is still finishing"*.

Fixed by giving each run an identity: `RunnerDeps.isCurrent` (`() => this.runner === thisRunner`).
A superseded runner now writes nothing at all and logs that it stood down. Four tests pin it,
including that behaviour is unchanged when no identity is supplied.

**2. Nothing the tool wrote could be selected or copied.** `body { user-select: none }` was there to
stop the window drag-selecting like a web page, with `user-select: text` only on inputs and the log
box — so every sent note, draft and transcript was uncopyable, and "show a colleague what went out"
was impossible. The ban is now narrowed to the parts you click (`button`, `.btn`, `.seg-opt`,
`.tab`, `.card-num`, `.card-head`, `.eyebrow`) and content surfaces are selectable. The sent-text
panel also gets an explicit **⧉ Copy** button, which is what people actually reach for.

**3. A paused campaign never said why.** The reason was already stored on the campaign
(`haltReason`), and the dashboard only rendered it for a *safety stop*. A run that ended for a
perfectly good reason — the daily invite cap, a Claude usage limit, the connection dropping — was
indistinguishable from one that had died. Now shown as a **Paused — <reason>** notice.

**4. Dry runs are labelled properly.** A dry run looks identical to a real one on the dashboard:
rows move to "sent", counts climb, the log fills. It has been mistaken for a live run twice, so the
campaign page now carries an explicit banner. (Verified again while investigating: `launchRunner`
swaps in `DryRunDriver` wholesale, so a dry run cannot reach LinkedIn at all.)

Tests: `tests/restart-race.test.ts` (4).

## 14z. Email-gated invites, coloured decisions, global vs per-item rewrites (v0.10.1)

**1. "Enter their email to connect" is now a clean skip.** On some profiles LinkedIn puts an email
field in the invite dialog — "to verify this member knows you". We do not have their address, and
typing a guessed one at a verification prompt is useless and exactly the sort of thing that gets an
account flagged. `detectEmailRequired()` reads the DIALOG only (never the page, so an unrelated
email input can't trigger it) and requires BOTH an email field and verification wording. On a hit:
Escape the dialog, send nothing, return `requiresEmail`, and the runner skips them with
*"Requires their email address to send a connection request… send this one manually from LinkedIn."*

**2. The three review decisions are colour-coded.** Approve / Rewrite / Skip were all the same
terracotta, and approving sends real text to a real person — the one misclick here that cannot be
undone. New tokens `--go` (#2f8465), `--hold` (#c99a24), `--stop` (#a94036) with `.btn-approve` /
`.btn-rewrite` / `.btn-skip`: a deep green, a mustard gold and a brick red, pulled toward the crème
palette rather than stoplight primaries. Full-size and filled, on both the message and comment cards.

**3. Rewrites now have a scope, and waiting drafts can catch up.** Every rewrite note used to become
a standing instruction — right for "stop sounding like you scraped my profile", wrong for "mention
the sandbox gap". Worse, the drafts ALREADY written never saw the change, so the same correction had
to be made over and over.

- Two buttons: **★ Update instructions globally** (saves the standing rule AND rewrites this one) and
  **Rewrite this one only** (this draft, nothing else). Both on the message card and the comment card.
- A global update calls `store.markDraftsStale(campaignId, exceptId)`, which flags every OTHER
  waiting draft in that campaign — messages and pending comments, `needs-review` or `pending`, and
  only where a draft actually exists. History (sent/skipped/failed) is untouched; a queued person
  with no draft yet needs no flag, since theirs will be written with the new rules anyway.
- Those cards show **"Written before your latest instruction"** with an **↻ Update with new
  instructions** button → `applyNewInstructions()`, which redrafts against the current standing
  rules (scope `'one'`, so re-running it on ten drafts can't pile ten copies of the same instruction
  into the standing list). **Offered, never applied silently** — a draft you have already read must
  not change under you.

Tests: `tests/review-instructions.test.ts` (7) — flags others but not you, ignores history and
undrafted rows, catches comments as well as messages, never crosses campaigns, survives a reload.

## 14y. Four actions: Connect · Message · Like · Comment (v0.10.0)

`messaging` was one flag covering connection requests AND direct messages, on the reasoning that
"which one a prospect gets is decided by whether you are already connected". That is true, but it is
not the same DECISION — "invite strangers, leave my existing connections alone" and "message the
people I already know, send no new invites" are both things a campaign should be able to say, and
one flag could say neither. Now there are four, campaign-wide and per disposition.

- **`CampaignActions`** gains `connect` and `message`; `messaging` stays in the STORED shape as a
  legacy field that is read but never written.
- **`resolveActions()` / `ResolvedActions`** — every stored shape (new, legacy, absent) normalises
  to all four flags plus a derived **`messaging = connect || message`**. Keeping that derived field
  is what made the change small and safe: the many places that only ask "does this campaign contact
  people?" (visit depth, engagement-only ending, whether a goal is required) kept working untouched,
  and only the routing itself had to learn the difference.
- **Back-compat is pinned by tests.** A campaign saved before the split has `messaging: true`, which
  expands to `connect: true, message: true` — identical behaviour, no silent change on a live campaign.
- **Runner routing.** After the visit resolves the state, `connecting ? actions.connect :
  actions.message` decides whether there is anything to send. Deliberately checked AFTER the visit,
  because until we look we do not know which group they are in. Someone the campaign has no action
  for is finished cleanly — `sent` if engagement happened, `skipped` otherwise — with a reason that
  names the setting ("this campaign does not send connection requests").
- **UI.** Four toggles in the builder, each explaining who it applies to, with a hint that spells out
  the asymmetric combinations. The per-disposition mapping is now four chips per row, so one list can
  invite the never-reached and message the interested. The dashboard shows separate
  "Connection requests" / "Messages" badges, and the Invites / Messages tabs follow their own flag.

Tests: `tests/four-actions.test.ts` (9) — connect-only invites the stranger and skips the
connection, message-only does the reverse, both-on is unchanged, a pre-split campaign still contacts
everyone, and per-disposition routing splits one list two ways. Plus 1 in `dispositions.test.ts`.

## 14x. A generic template is sent word for word (v0.9.9)

The generic path did this to a connection note:

```ts
message: connecting ? filled.slice(0, CONNECTION_NOTE_MAX_CHARS) : filled
```

So a template the user had deliberately written was **chopped mid-sentence at 200 characters** and
the stump was sent. Two things wrong with that:

- **200 was never LinkedIn's limit.** It is the WRITING target the model is prompted to, chosen
  because short notes read better. LinkedIn's actual ceiling is 300 — as the comment on
  `CONNECTION_NOTE_MAX_CHARS` said all along.
- **Nothing should silently cut a person's own words.** Everywhere else in the tool an over-length
  note is *held for review* precisely because "a hard cut mangles the tone". The generic path was
  the one place that did the mangling.

- `noteLimitFor(config)` in `shared/types.ts` — `CONNECTION_NOTE_LIMIT_LINKEDIN_MAX` (300) for a
  generic campaign, `CONNECTION_NOTE_LIMIT_AI` (200) for anything the model writes. Scoped to the
  generic section exactly as asked: AI drafting targets are untouched.
- `validateDraft` takes `noteMaxChars`; the runner, the redraft handler and the draft-save handler
  all pass the campaign's own limit.
- **The `.slice()` is gone.** The filled template is the message. Over 300, it is held for review
  with "…over the 300 limit", the full text intact so a human can shorten it.
- The builder shows a **live character count against 300**, and counts merge fields at their
  expanded length — a template that fits in the box but not once `{{firstName}}` becomes a real
  name would otherwise fail on the wire. The dashboard's editors count against the same limit.

Tests: `tests/generic-note-length.test.ts` (6) — a 250-char template arrives word for word with its
tail intact, an over-length one is held rather than cut, and the 300/200 split holds per type.

## 14w. ~15 strangers were treated as connections (v0.9.8)

A full run produced ~15 message failures. Every one of them had the identical shape in the log:

```
Action bar: Connect, More(⋯)              ← LinkedIn offering to CONNECT
⋯ menu: no connection-related items        ← no "Remove Connection"
Fallback — degree badge: 1st               ← the lone dissenter
Couldn't find the Message button (×3)
No Message button — trying "Message …" in the ⋯ menu
Blocked a pop-up (Sales Navigator): /sales/people/…?msgType=inmail   ← InMail!
The conversation page showed no composer. DIAG url=/messaging/compose/
```

**Root cause: the evidence was ranked wrong.** In `getProspectState` the degree badge was consulted
BEFORE the action bar's Connect button. Three independent signals said *stranger* — a Connect CTA,
no "Remove Connection" in the ⋯ menu, and LinkedIn itself routing to an **InMail** (which it only
offers to non-connections) — and the badge outvoted all three. Everything downstream then behaved
correctly for a premise that was false: it hunted a Message button that never existed, fell through
to "Message …" in the ⋯ menu, and got pushed at Sales Navigator. ~40 minutes of run time per person,
and the people were left as `connected-unread` instead of simply being sent an invite.

Andy Reznik is the control case: same page shape, badge read **3rd**, invite sent, no problem.

Fixes:

- **`src/main/driver/connection-evidence.ts`** — `resolveConnectionEvidence({bar, menu, degree})`,
  extracted from the driver, Electron-free, unit-tested. Ranking, strongest first: Pending → the ⋯
  menu → **a Connect button in the action bar** → the degree badge → a lone Message button
  (tentative only). The rule it encodes: *LinkedIn never offers "Connect" to an existing connection.*
  driver.ts now calls it rather than keeping a second copy of the logic that could drift.
- **`degreeIsProof`** replaces `degree === '1st' || menu.removeConnection` in the InMail guard. A
  badge contradicted by a Connect CTA is not proof, so it no longer overrides the InMail in front of
  it; those people are reclassified to `not-connected` and get a connection request, which is what
  should have happened the first time.
- **Dead URLs are terminal.** Two people (`/in/misssarahmoser`, `/in/sriharsha-prasad-a21a9619`)
  404. The page keeps LinkedIn's nav chrome, so it passed the "did the profile load" check and came
  out `unreadable (retryable)` — re-visited on every single run, forever. `looksLikeDeadProfile()`
  reads the `/404/` URL and LinkedIn's own "This page doesn't exist" and returns `unreachable`, a
  terminal skip.
- **Accents no longer invent ungrounded facts.** `Raul Martin Diaz: held for review — The draft
  names "Espaa"`. The company is *Sofinco España*; `extractProperNouns` stripped every non-ASCII
  character (`[^A-Za-z0-9&'-]`), so "España" became "Espaa" and matched nothing. Now it keeps
  `\p{L}`, and both draft and haystack are compared **accent-folded** — so España/Espana match
  either way round, while a genuinely invented "Telefónica" is still caught. This list is full of
  España / André / Zürich / Álvaro / Tomás, so it was firing constantly.

Tests: `tests/degree-conflict.test.ts` (8) — the exact production shape asserts *not connected*;
`tests/validators.test.ts` (+3) for accent folding.

## 14v. The daily invite cap DIVERTS the campaign instead of ending it (v0.9.7)

A 50-person campaign sent 15 connection requests and stopped. The other 35 were left untouched —
including people who only needed a message, a like, or a comment, none of which the invite cap has
anything to do with. The old behaviour was a deliberate guard (`coldCappedStreak >= 10 → break`) that
existed because classifying someone costs a profile view; but it threw away real work to save reads.

Now the cap diverts:

- **Probed once, up front.** `governor.request('connection-request')` before the loop, so a run that
  starts with the day's invites already spent (a resume later the same day) never navigates to a cold
  prospect to learn what it could have known first.
- **`canProgressWhileInviteCapped(campaign, prospect, probeUnknowns)`** answers, from what is ALREADY
  known, whether there is anything left to do for this person today: the campaign likes/comments for
  them → yes; their stored state is a connected one → yes (a message draws on its own budget); never
  visited → yes while still probing; `not-connected` → no.
- **Parking costs nothing.** The check runs BEFORE the schedule gate and before any navigation, so a
  held person consumes no profile view, no pacing gap, and no LinkedIn traffic. They stay `pending`
  (never `skipped`) with "Connection request held — the daily limit is reached. Still queued: it goes
  out in the next window."
- **No wasted drafting**, because the budget check already sat before the draft — a held invite has
  not spent a Claude call either.
- **The unknown tail is still protected.** After `COLD_CAPPED_STREAK_LIMIT` (10) unvisited people in a
  row all come back cold, it stops probing unknowns — but keeps working anyone already known to be
  connected, instead of ending the run.
- **The closing message says what happened**: "…N connection requests are being held. Everyone this
  campaign could still message, like or comment on has been worked through. Resume tomorrow and the
  held requests go out first."

**Not built (deliberately):** the campaign does not auto-resume overnight when the cap resets. The
only existing auto-resume is the network-reconnect watcher. Resuming unattended would mean LinkedIn
actions firing with nobody watching, which is a different risk decision and the user's to make.

Tests: `tests/invite-cap-divert.test.ts` (6) — messages still send after the cap, cold prospects are
held with zero profile views, engagement campaigns still visit them, the unknown tail stops being
probed without ending the run, the pause message names the invites, and none of it engages while
invites remain.

## 14u. "Create campaign" greyed out with no explanation (v0.9.6)

A list imported cleanly — green, rows accepted — and the Create button stayed grey. Clicking it did
nothing, because a disabled button swallows the click.

**The defect was mine, from v0.9.3.** `ready` gained a pitch-brief gate when the pitch campaign type
was added, but the explanatory hint beside the button did not. It had exactly two branches:

```
!senderReviewed ? 'Confirm the sender details above…' : 'Add a goal and a valid list to continue.'
```

So a pitch campaign with an empty brief fell into the else and told the user to **add a goal and a
valid list** — while both were already fine. Wrong advice, pointing at the wrong fields, on a button
that could not be pressed to learn otherwise. (The form auto-restores `type` from the last session,
so a pitch type tried once comes back on the next launch, which is how it was reached.)

Fixed structurally, not by adding a third branch that would drift the same way:

- **`src/shared/campaign-readiness.ts`** — `campaignBlockers(input)` returns REASONS, not a boolean:
  every gate carries `{ id, what, fix, anchor }`. Pure and outside the component, so tests pin it.
- **The button is never disabled while idle.** Pressing a blocked form now lists what's missing and
  scrolls to the first one; it either creates or explains, never nothing.
- **All blockers are reported at once**, each with a "Take me there" that scrolls to the field and
  flashes it (`blk-list` / `blk-actions` / `blk-sender` / `blk-pitch` / `blk-goal`). The sender card
  is most of a page above the button, so "confirm the sender details above" was unfindable as well as
  vague.
- The collapsed hint names the single blocker when there is only one, with a **What's missing?**
  button otherwise; the pitch brief also flags itself as required at the field.
- Engagement-only campaigns are correctly exempt from both the goal and the pitch brief.
- Tests: `tests/campaign-readiness.test.ts` (10), including the exact pitch-with-no-brief case,
  asserting the reason is the brief and that it does NOT mention the list.

## 14t. Choice of drafting CLI, and named campaign setups (v0.9.5)

**Two assistants, one set of rules.** Drafting has never used an API key — it shells out to a CLI
the user is already logged into, on their own subscription. That works for either vendor, so the
only thing that differs is the invocation:

| | command | prompt | answer | tokens |
|---|---|---|---|---|
| Claude Code | `claude -p --output-format json --system-prompt <s>` | stdin | JSON envelope `.result` | reported |
| ChatGPT | `codex exec --sandbox read-only --skip-git-repo-check --output-last-message <f> -` | stdin | that file (falls back to stdout) | **not reported** |

- `src/main/claude/backends.ts` — `CliBackend` interface + `ClaudeBackend` / `CodexBackend`.
  `ClaudeCli` was renamed **`AiCli`** and now holds a swappable backend: **every prompt, validator,
  governor limit and safety rule is shared**, so a campaign behaves identically either way.
- **Codex is a coding agent, so it is pinned shut**: `--sandbox read-only`, run in a temp directory,
  with `--skip-git-repo-check`. A drafting call can never touch a file. Codex has no
  `--system-prompt`, so the system text is prepended to the prompt; `stripCodexChrome()` reduces
  stdout to the JSON object our prompts ask for, which keeps it robust across CLI versions.
- **Honest about what isn't measured.** Codex's non-interactive mode reports no token counts, so
  `reportsUsage` is false and the AI usage card says so and shows calls only — rather than
  presenting a zero as if it had been measured.
- Setup has a two-way selector; switching **immediately re-checks** the newly selected CLI and
  reports the result, so a switch to something not installed surfaces there rather than mid-campaign.
  Stored in `secrets` as `aiProvider`; **absent ⇒ Claude**, so no existing install silently changes
  assistant. `CODEX_CLI_PATH` mirrors `CLAUDE_CLI_PATH`. Account/plan is read best-effort from
  `~/.codex/auth.json` (the email is a claim in the id_token).
- The campaign builder's model field follows the provider: a dropdown of stable aliases for Claude,
  a free-text box for Codex (its model IDs change too often for a list that would go stale).

**Named campaign setups.** The auto-saved `campaignDraft` is only ever "what you last typed" and is
overwritten as you type. `savedSetups: SavedCampaignSetup[]` adds deliberate, named setups: **Save
these settings** stores the form under a name (saving over the same name updates it in place),
and a chip list at the top of the builder loads or deletes one. Saving needs no prospect list and no
sender review — the whole point is putting a half-finished setup down. **A setup never carries a
prospect list**, same rule as the auto-save: silently pairing months-old settings with the wrong
people is exactly the failure to design out. `currentDraft()`/`applyDraft()` are shared by the
auto-save and the named setups so a field can never be persisted by one path and forgotten by
the other.

Tests: `tests/ai-provider.test.ts` (8), `tests/saved-setups.test.ts` (8).

## 14s. B2B list imports (Apollo / ZoomInfo shape) (v0.9.4)

A real Apollo export was rejected outright — *"No LinkedIn URL column found"* — while every row
plainly contained one. The column was called **`Person Linkedin Url`**, and the file also carried
`Company Linkedin Url`, `Company Name for Emails`, and `Company Phone`. Five fixes:

- **The mandatory-field rule is about the DATA, not the header.** God rule 4 requires a LinkedIn URL;
  it does not require a particular column name. `resolveLinkedInHeader()` now resolves in three
  passes — exact aliases, then any header mentioning "linkedin", then **ignoring names entirely and
  looking at which column's CELLS actually hold `/in/` profiles**. Every pass filters out
  company-level columns via `COMPANY_COLUMN`. And the upload only fails when **no cell anywhere** in
  the file is a profile link or a sheet link to one.
- **Person vs. company columns are now separated everywhere.** `Company Linkedin Url` can never be
  taken as the profile; `Company Phone` is no longer listed as the person's number (in these exports
  it is the corporate mainline, and often wrong — every Salesforce row shares one); `Company Name for
  Emails` is not treated as an email column.
- **The spreadsheet apostrophe is stripped.** Excel/Apollo export `'+1 972-506-3400` to stop the cell
  being read as a formula; that apostrophe was being copied into the dashboard's phone popout.
- **Duplicate rows now MERGE instead of vanishing.** These exports list the same person once per CRM
  record, each row carrying a different email or phone. Dedupe still keeps one prospect, but folds in
  the duplicates' phones/emails and fills any blank title/company/transcript/disposition. (First
  row's values always win — a merge can never overwrite good data.)
- **`repairMojibake()`** fixes UTF-8 that was decoded as Latin-1 upstream (`LÃ¤kare Utan GrÃ¤nser` →
  `Läkare Utan Gränser`), which Excel round-trips produce routinely. It applies to name/title/company/
  transcript — the fields that reach a message — and is deliberately timid: it only fires when the
  repair round-trips byte-for-byte, so genuinely accented text is never touched.
- A list with **no personalization column at all** is accepted (every row research-only, nothing may
  claim a call), and on a **pitch** campaign the "no transcript column" warning is downgraded to a
  plain note — that is the expected shape for an offer-led campaign.
- Tests: 9 added to `tests/csv.test.ts`.

## 14r. Third campaign type: the offer-led "pitch" campaign (v0.9.3)

The two existing types both assume the message's substance comes from the PROSPECT — a call
transcript, or research pointers. Neither fits "here is what we sell, write to this list about it",
which is most cold outreach. `type: 'pitch'` adds that, and the whole design turns on the fact that
a pitch prompt is exactly where a drafter starts embellishing.

- **`CampaignConfig.pitch: PitchBrief`** — four fields, each doing a distinct job in the prompt:
  - `brief` (required) — what the product is, who it's for, the problem it solves, how the user
    wants it explained, what they want said. The UI nudges for length and warns under 250 chars,
    because a thin brief produces thin messages.
  - `proof` (optional) — the **whitelist of claims**: numbers, customers, results. With it, those
    facts are usable; **without it, the drafter is told it has no verified figures at all and must
    not produce any.**
  - `avoid` (optional) — stated as **overriding the brief**. The only way to keep an eager drafter
    off a promise the business can't keep.
  - `ask` (optional) — the CTA, used in the drafter's own words rather than pasted.
- **`pitchBlock()`** puts the offer in the SYSTEM prompt (it frames every draft) and states it as
  the ONLY source of product truth. `buildSystemPrompt` takes it as a 4th arg, amends rule 1 (no
  invented metrics/customers/integrations/pricing/guarantees) and rule 6 (confidence is scored on
  fit and grounding, not on how much we know about the person).
- **`claude.draftFromPitch()`** — a third drafting prompt, not a flag on the other two, because the
  ANCHOR differs: transcript = "the call happened", pointers = "one real thing I noticed", pitch =
  "the offer", with per-person context as the *angle into* it. Explicitly told to pick the ONE part
  of the brief that fits this person rather than summarise it, never to lead with the product name,
  and never to write marketing copy.
- **The never-spoke net still applies.** A pitch list is almost always people we have never called,
  so `contextKind` still governs, the "you have NEVER spoken to this person" block is injected, and
  `firstPriorContactClaim` still caps confidence at 0.3 — plus the validator's existing hard BLOCK.
- **Grounding had to be widened or the campaign would fight itself.** The validator flags proper
  nouns absent from the transcript; on a pitch campaign the product's own name IS the message. So
  `campaignGrounding` (runner) and the redraft handler (`index.ts`) both now include
  `pitch.brief/proof/ask`. Without this every single pitch draft would land in the review queue for
  doing its job.
- **Redrafting routes through the pitch prompt too.** `redraftProspect` previously always called
  `draftFromTranscript`; on a pitch campaign that silently dropped the offer brief, so the "fixed"
  message would have been about nothing.
- **No brief ⇒ skip, never guess.** `pitchBriefIsUsable()` gates it; the runner returns the new
  `skip-no-pitch-brief` sentinel and the person is skipped with "Pitch campaign with no offer brief
  — nothing to pitch, so nothing was sent." The UI won't let one be created in the first place.
- Tests: `tests/pitch-campaign.test.ts` (11) — brief gating, every clause of `pitchBlock`, and four
  end-to-end runner tests (routes to `draftFromPitch`, product name is not flagged, a fabricated
  call is still blocked, an empty brief skips without calling Claude).

## 14q. The engagement step left the driver on the wrong page (v0.9.2)

- **Root cause, from a live DIAG line:** `DIAG url=/feed/update/urn:li:activity:…` with the only
  editable element being `aria="Text editor for creating comme"`. The tool was hunting for the
  Message button ON A POST PAGE, and the box it could see was that post's COMMENT editor.
- Engagement legitimately navigates away (activity feed via "Show all"; a post's own permalink page
  to like/comment — added in v0.6.x). **Nothing navigated back.** `openConversation` then assumed
  "wherever we are IS the profile" (`const profileUrl = wc.getURL()`), failed all 3 Message-button
  tries, and the person was skipped with "Couldn't open the conversation".
- **Fix, two layers:** (1) `openConversation(wc, expectedProfileUrl)` — if we're not on that profile,
  navigate back first; passed from all four call sites (both `getProspectState` branches,
  `readThread`, `sendMessage`). (2) `Driver.returnToProfile(url)` called by the runner right after
  `engageWithPosts` on messaging campaigns, so the profile is restored before drafting/sending.
  Regression test asserts the order `read-posts → return:<profile> → send`.

## 14p. Sender auto-fill from your own LinkedIn (v0.9.1)

- `LinkedInDriver.readOwnProfile()` navigates to `/in/me/` (your own page — the same one the noise
  action already visits; read-only, never Sales Nav), reads the name heading (stripping the degree
  badge) and reuses `readProfileHighlights()` for headline/About/current role.
- `ClaudeCli.distillSenderProfile()` turns that into `{name, role, company, about}` under
  deliberately conservative rules: use ONLY what the profile states, return "" rather than guess,
  and NEVER assume they founded/own/lead the company (the exact failure this feature prevents).
- IPC `readSenderProfile` returns it as a SUGGESTION — nothing is saved until the user presses
  "These are correct". `ready` (campaign creation) is gated on `senderReviewed`, and any manual edit
  clears the confirmation.

## 14o. Sender identity, CTA quality, learning from rewrites (v0.9.0)

- **The "This is Shreyansh" tell was prompt-authored.** `senderBlock` literally instructed the model to
  introduce itself (`e.g. "this is <first>"`). Rewritten: it now FORBIDS self-introduction (LinkedIn
  shows the sender) and lists the banned phrasings.
- **No invented role/ownership.** Given only a company, the model claimed the sender RAN it. New
  `SenderProfile {name, role, company, about}` (AuthState + secrets, asked in the campaign builder,
  saved globally) is the ONLY source of role/company facts; the prompt forbids claiming to own, run,
  lead or found the company, and forbids describing a position when none was given.
- **CTA rules** in `buildSystemPrompt`: bans "compare notes"/"pick your brain"/"quick chat"/"touch
  base"/"15 minutes", requires one concrete, reader-value ask; prefers a one-line question over a
  calendar request.
- **Learning from rewrites.** `Store.writingLessons` (deduped case-insensitively, newest-first, cap
  20) is appended on every `redraftProspect`/`redraftComment` note and injected into EVERY later
  draft via `lessonsBlock()` — so a correction never has to be repeated. Listed + removable in the
  campaign builder; IPC `getWritingLessons` / `removeWritingLesson`.

## 14n. Per-disposition routing, name-as-goal, contact fields, branded DMG (v0.8.0)

- **Per-disposition actions:** `CampaignConfig.dispositionActions` (keyed by `dispositionKey`) +
  `effectiveActionsFor(config, disposition)` route each prospect by their own disposition (e.g.
  "not interested → likes only", "interested → message"), falling back to `actions`. The runner uses
  `effectiveActionsFor` everywhere it used `campaignActionsOf`. NewCampaign lists the sheet's unique
  dispositions after upload with Message/Like/Comment toggles.
- **Name-as-goal:** `CampaignConfig.deriveGoalFromName` → `buildSystemPrompt` tells the AI to infer
  the campaign's purpose from its name (goal optional). Toggle by the name field.
- **Phone/email:** CSV `collectMulti` gathers every phone-like / email-like column into
  `Prospect.phones[]`/`emails[]`; dashboard shows ☎/✉ popouts (click a value to copy) and a 📄
  Transcript reader. Disposition chip shows the RAW sheet value.
- **Branded DMG:** `build/make-dmg-background.py` (Pillow) generates `build/dmg-background.png`
  (+@2x); `electron-builder.yml` dmg uses it with a 600×420 window and positioned app/Applications
  icons.

## 14m. Dispositions as an "emotion card" (v0.7.1)

- A CSV **Disposition** column (aliases: disposition / call outcome / call result / lead status / …)
  is parsed into `Prospect.disposition`. `shared/dispositions.ts` `dispositionCard(raw)` maps it to
  `{label, guidance, impliesCall}`: bad-time-short (reconnect soon), bad-time-long (patient
  re-touch), interested, follow-up-required, not-interested (light re-intro, no push), wrong-number
  (LinkedIn first touch, never mention the phone), or an unknown tag passed through.
- **impliesCall** decides fabrication safety: interested/bad-time/follow-up/not-interested count as a
  real conversation (so a transcript-less row is still a 'call'); **wrong-number and unknown tags do
  NOT** (they stay 'pointers' and their guidance forbids implying prior contact).
- The card's guidance is injected into `draftFromTranscript` (call path) and, for non-call tags,
  `draftFromPointers` — setting the framing while the transcript supplies specifics. Threaded from
  CSV → `createCampaign` → runner/`redraftProspect`. Shown as a chip on each prospect row.

## 14l. Comment review card: summary, rationale, regenerate (v0.7.0)

- A held-comment review card now shows: **"What their post says"** (30–50-word summary), **"Why this
  comment"** (10–20-word rationale), the editable comment, and a **notes box → Regenerate** that
  rewrites the comment with the reviewer's guidance. `draftComment` now returns `postSummary` +
  `rationale` (one Claude call) and takes an optional `revisionNote`; stored on `pendingComment`
  (post text bumped to 1200 chars so a rewrite has context). New IPC `redraftComment(prospectId,
  note)` re-drafts + re-validates (`validateComment`) and updates the held comment.

## 14k. Comment submit button wired from a live inspection (v0.6.9)

- **The comment SUBMIT button is labelled "Comment"** (the blue one under the composer) — the SAME
  text as the post's action-bar "Comment" that only OPENS the box. The old finder took the first
  match (the action-bar one) → nothing posted. New `submitFinder` anchors to the `.ql-editor` we
  typed into and picks the matching button that sits BELOW it, prefers the primary/blue one, nearest
  the box. Combined with v0.6.8's `commentDidPost()` verification, comments should now post AND only
  be reported when actually visible.
- **Like control on the post page is "React Like" / "React Unlike"** (not "Reaction button state: …").
  `firstPostReactionFinder` matches `/^(react\s+)?(un)?like$/i` and `reactionIsLiked` treats
  "unlike"/"unreact" as already-liked.

## 14j. Honest comment verification + engagement-bait skip (v0.6.8)

- **"Said it commented but nothing posted" fixed.** `commentOnPost` used to treat an emptied compose
  box as success — but a box empties on lost focus / re-render / the wrong box too, so it could claim
  a post that never landed. Now `commentDidPost()` confirms our text is actually **rendered outside
  any editor** (a real posted comment) before returning ok; otherwise it honestly reports "could not
  confirm it posted." Submit finder broadened (post/comment/reply/submit) — safe now that success
  requires the visible comment. STILL NEEDS a live inspection of the composer + enabled submit button
  at the user's width to make the POSTING itself reliable (the honesty fix is independent of that).
- **Engagement-bait / lead-magnet posts are skipped** (`ENGAGEMENT_BAIT_PATTERNS` in `engagement.ts`
  + a rule in `judgePostRelevance`): "comment KEYWORD to get the PDF", "DM me for the link", "tag a
  friend", "repost to enter", giveaways. A genuine reply there is off-target. High-precision so a
  normal "curious how others handle it — comment below" is NOT caught.

## 14i. Split-screen window layout (v0.6.7)

- When a **live run starts** or the user **shows the LinkedIn window**, the app auto-tiles: app on the
  LEFT half, LinkedIn on the RIGHT half of the display the app is on (`App.tileWithLinkedIn()` +
  `LinkedInDriver.setWindowBounds()`, using `screen.getDisplayNearestPoint(...).workArea`). Uses
  `showInactive` on run-start so it doesn't steal focus; the toggle focuses LinkedIn (user asked for
  it). **Hiding** LinkedIn calls `restoreAppWindow()` to re-centre the app so it isn't stuck at half
  width. Dry runs don't tile (no LinkedIn actions).

## 14h. Degree-badge detection at the source (v0.6.6)

- **Root cause of the InMail-to-strangers bug (from a live inspection):** a 3rd-degree profile read as
  connected because `readDegreeBadge` missed the ordinal. SDUI renders the name + degree in ONE
  element (`"Christopher Findon • 3rd+"`), so the old leaf-only checks (and stale `.dist-value`
  selectors) found nothing → "no degree badge found" → the Message-button fallback wrongly assumed
  connected.
- **Fix:** `readDegreeBadge` now also matches the degree **embedded** after the name
  (`/[·•‧]\s*([123])(?:st|nd|rd)\+?/`, in a short name-band element). And a **2nd/3rd-degree badge now
  routes straight to a connection request** even when the Connect control can't be found (it's often
  behind a ⋯ that won't open, or the profile only offers Follow) — `sendConnectionRequest` uses the
  invite URL directly and skips gracefully if the person truly can't be connected to. This stops a
  stranger from ever being messaged, at the source (the v0.6.5 InMail-compose guard remains as a net).

## 14g. InMail-to-strangers guard + collapsed-rail alignment (v0.6.5)

- **Account-safety bug fixed:** on a connection campaign the tool was sending **InMails / Open-Profile
  "free messages" to NON-connections**. Cause: an Open-Profile member (a Premium setting) shows a
  "Message" button to anyone, and `getProspectState`'s fallback treated "Message button + no Connect"
  as connected → messaged a stranger. Fix: `looksLikeInMailCompose()` detects the tell — a **Subject
  line** + "Premium · Free message" chrome that a 1st-degree DM never has. When seen, the person is
  reclassified **not-connected → connection request** (both the connected branch and the last-resort
  branch), and `sendMessage` has a **hard net** that refuses to send into an InMail compose.
- **Collapsed rail alignment:** the live token numbers (`.rail-cost`) show when the rail is retracted
  but were left-hanging; now centered in the strip. Status LED and the LinkedIn-window icon are
  centered when collapsed and left-align on hover.

## 14f. Comment posting actually lands (v0.6.4)

- **Root cause (from a live log + inspection):** the post permalink WAS captured and the post page
  DID render (inspection showed Reaction/Comment controls, `visibility=visible`) — but
  `gotoPostPermalink` gave up after ~5s of a single render-signal and returned false, which made
  `commentOnPost` navigate to the **profile** (no comment box) → "could not find a comment box".
- **Fix:** `gotoPostPermalink` now (a) waits up to ~15 steps for ANY of {reaction control, comment
  control, activity-URN marker + real body}, and (b) returns **true for any valid permalink even if
  slow** — we're on the post's own page, the right place; it never bounces to the profile. `likePost`
  retries the reaction finder; `commentOnPost` looks for the composer directly first.
- **Approve mid-run without the manual pause:** `approveComment` now auto-pauses the runner (stops at
  a safe point), posts, and resumes — no more "pause, approve, resume" dance.
- **Inspect writes into the campaign's Activity** (tagged with `campaignId`), not only the global log.
- **Collapsed rail fixed:** the signed-in-account line is now a `.rail-text .rail-account`
  (single-line, ellipsis) so it hides cleanly when the rail retracts instead of wrapping vertically.

## 14e. Comment posting, Inspect, roster scroll (v0.6.3)

- **Approving a held comment now `ensureVisible()`s the window first.** An occluded window suspends
  layout → every control measures 0×0 → "Could not find a comment box". `approveComment` in
  `index.ts` brings the window up before `commentOnPost`.
- **commentOnPost tries the composer directly** on a permalink page (it's usually already present)
  before clicking "Comment"; logs whether it's on the post's own page or falling back. The engagement
  path now logs the captured **post link** (so a run reveals whether the URN→permalink capture
  worked), and `gotoPostPermalink` logs when a link is missing/didn't render.
- **Inspect never goes silent**: logs "Inspecting… : <url>" immediately and races
  `describeCurrentPage` against a 20s timeout so a wedged page can't hang it with no output. New
  `LinkedInDriver.currentUrl()` mirrors describeCurrentPage's window selection.
- **Roster scroll is sectioned**: a roster with >8 visible rows gets its own `max-height:60vh;
  overflow-y:auto` box (Dashboard), so a big list scrolls inside itself and the page still reaches
  the Activity/usage sections below.

## 14d. Account tier & invite notes (v0.6.2)

- **Note-sending is NOT tier-gated** anymore. The old code stripped the personalized note for any
  account detected as `free` (`canSendNotedInvitesFreely` in the runner) — and since tier detection
  is a fragile nav-badge read, a Premium/Business account read as `free` and lost its note. Now the
  runner always passes the note; `sendConnectionRequest` adds it whenever the invite dialog's note
  box is present, and falls back to a **note-less** invite ONLY when LinkedIn shows the real
  monthly-limit wall (`SELECTORS.noteQuotaWarning`) — driven by `effectiveNote`, not by tier. (Free
  accounts CAN add notes, just ~5/month.) If the note box never opens with no wall shown, it still
  skips + re-queues rather than guess.
- **Manual plan override**: `Secrets.accountTierOverride` ('auto' | free | premium | sales-navigator),
  set in Setup ("Your LinkedIn plan"). `index.effectiveTier(detected)` applies it; `detectedTier` is
  kept so the override reflects instantly with NO LinkedIn navigation. Exposed via
  `AppState.accountTierOverride`, IPC `setAccountTier`. Safe because invite caps are identical across
  tiers — only sales-nav raises the profile-view cap (`SALES_NAV_DAILY_CAPS`), so sales-nav detection
  is kept deliberately narrow to avoid a false-positive over-read.

## 14c. Claude model & account (v0.6.0)

- **Per-campaign model**: `CampaignConfig.model` (a CLI alias — `opus`/`sonnet`/`haiku` — or blank
  for the CLI default) is chosen in the New-campaign form; the runner calls `claude.setModel(...)`
  per prospect and the generation path passes `--model` to `claude -p`.
- **Account display**: `ClaudeCli.account()` reads `~/.claude.json` → `oauthAccount`
  (`emailAddress`, `displayName`, `organizationType`→plan) and it's surfaced in Setup and the rail,
  so you can confirm WHOSE Claude subscription is drafting.

- **Runner can hang if a driver step hangs** (e.g., LinkedIn logs the session out mid-step — a
  prospect gets stuck in `sending`/WORKING, and Resume shows "previous run is still finishing").
  Diagnosed: `stop()` only aborts *between* prospects, and a hung `executeJavaScript` on a dead
  page never returns. **Fix planned:** a per-prospect timeout backstop (race `processOne` against a
  generous cap → abort + pause), plus clean logout detection that pauses with a clear message.
- **Pending-detection fallback:** if the ⋯ menu fails to open on a narrow-window pending profile
  (which shows "Message", not "Pending", in the action bar), it could be misread as connected and
  attempt an InMail. Fix offered (retry the menu / don't assume connected on a lone Message button),
  not yet applied.

## 15. Planned / future

- **Campaign brain** — BUILT in v0.19.0 (§15x). Still open from its plan: a phone (not desktop)
  notification, and verifying the inbox-list reader and the Apollo endpoints against the live
  services.
- **Acceptance detection** — scrape `/mynetwork/invitation-manager/sent/`, call
  `store.markInviteAccepted`, then re-enable a *meaningful* acceptance-rate breaker.
- **True auto-update** — electron-updater + GitHub Releases (deferred; user chose manual updates;
  smooth Mac auto-update needs the paid Apple cert).
- **Windows build** — only if a recipient is on Windows (NSIS target).
- **Custom app icon** — swap the generated amber "send" icon if the user supplies a Genetrix logo.
- **Anthropic API-key drafting** — optional alternative to the `claude` CLI for easier distribution
  (offered; not built).
- Apply the two §14 fixes when the tool is next idle for a deploy.

## 15a. Campaign brain: the plan (agreed 2026-10-13; built in v0.19.0, see §15x)

**Principle: Claude plans, the tool executes.** Claude produces three kinds of output — Apollo
filter sets, campaign settings, and reply classifications + drafts. None of it reaches LinkedIn
except through the existing runner → governor → driver path. Claude never gets a send action,
never changes limits or pacing, and only picks from settings the builder already offers. Two human
checkpoints stay: you approve the campaign before Start (dry run on by default), and replies are
held for review by default.

**Build order:** 1 → 2 → 3. Steps 1–2 close the loop on campaigns already running; step 3 is
convenience (campaigns can already be built by hand from Apollo CSVs).

### 1. Inbox scanner (build first)
- Visit `/messaging/` (governor-gated; counts as a page view) and read the conversation list:
  participant, preview, unread marker, timestamp.
- **Only campaign prospects.** Match each conversation's participant against prospects in any
  campaign (normalised profile URL). Everyone else — clients, friends, recruiters — is ignored,
  never opened, and left unread.
- Open only matched unread threads and read every message after our last sent one. **Opening a
  thread marks it read and shows the sender "Seen"**, so the tool's queue becomes the record of
  what's unanswered.
- Save to a dated **unread queue** in `store.ts`, idempotent per message, so a re-scan never
  duplicates.
- Runs a few times a day inside working hours, jittered. The DOM-reading part is a self-contained
  function tested against jsdom, the same pattern as `thread-scan.ts`.
- **Before coding:** capture a real `/messaging/` DOM dump with *Inspect current page* so the
  selectors are grounded in the live markup, not guessed.

### 2. Reply planner
- **The tool triggers it right after a scan.** No file-watching by an outside agent.
- Classifies each reply, then applies a fixed rule:

  | Reply | Rule |
  |---|---|
  | Interested / asks a question | Draft an answer with the campaign's ask; hold for review |
  | Not now | No reply or a short thanks; schedule a follow-up date |
  | Not interested | No reply; **permanent do-not-contact** across all campaigns |
  | Out of office | Wait, then retry |
  | Wrong person / referral | Flag for the user |

- **Any reply stops every queued follow-up to that person.**
- Drafts go through the existing isolated CLI drafting + validators. Replies are paced hours
  apart, never seconds after theirs.
- Implemented as a **reply campaign** that reuses the runner (the connected-with-thread → thread
  reply path already exists).

### 3. Campaign chat — three ways in
A chat panel in the app. Whatever the source, the chat ends by filling the normal campaign form
(Campaign context box + fields), which passes `campaign-readiness.ts`; the user presses Start.

- **a) CSV upload** — the existing importer.
- **b) Apollo saved list** — fetch members by list id. **Apollo lists don't store the filters that
  built them** (verified: the list endpoint returns only id, name, size, link), so Claude works out
  the ICP from the members themselves.
- **c) Plain-English ICP → Apollo search** (e.g. "Salesforce partner companies in South America
  under 500 people, the right titles to talk partnership"). This is a **planning conversation**,
  not a one-shot translation into filters:
  1. **Claude thinks first, with context.** Planning calls run on the strongest model at high
     effort, with web search allowed (planning only; drafting stays isolated and cheap). Inputs:
     the company profile and saved personas (§4), relevant memory from past campaigns (§4), the
     user's request, and quick web research where it helps (what kind of companies these are,
     which titles own the decision there).
  2. **A short round of questions, answers pre-filled.** At most ~5 per round, skipping anything
     memory already answers. Typical: how many people per company; example titles or personas to
     focus on (with Claude's proposal to edit); who to exclude (competitors, current clients and
     partners, past prospects); seniority; total list size. Each question shows a suggested answer
     the user can accept with one click.
  3. **Claude proposes the plan:** 2–4 named personas (title cluster, seniority, company type and
     size, region, why they'd care, the angle), the Apollo filters per persona, the total count and
     a sample. The user edits or approves. Search costs no credits.
  3. **Search results have no LinkedIn URL and mask last names** (verified 2026-10-13). The URL
     needs **enrichment at 1 credit per matched person**. A test search ("salesforce consulting /
     partner" tags, South America HQ, ≤500 staff, senior) found **134 people**, but all 3 sample
     rows came from one company and were titled "Product Owner" despite the seniority filter. So
     the plan needs a **per-company cap** and a **title review** before any credits are spent.
  4. **Enrich in batches sized to sending capacity** (~80 invites/week), not the whole result, so
     credits aren't spent on data that goes stale before it can be used. Show the credit total
     before each batch.
  5. Enriched people → the existing importer (Apollo shape already supported) → dedupe against
     every past campaign.
- After the list, the chat asks only what it can't infer (goal, offer, allowed claims, the ask,
  actions) and pre-fills the rest.
- **Open plumbing question:** (i) chat runs through `claude -p` with the Apollo connector enabled
  for chat calls only (drafting stays isolated), or (ii) Claude outputs filter JSON and the tool
  calls the Apollo REST API with a stored key. **Leaning (ii)**: deterministic, and credit spend is
  controlled by code, not by the model. Needs an Apollo plan with API access; confirm that first.

### 4. Tool memory — company profile, personas, campaign intelligence
Stored in the app (`store.ts`), viewable, editable and deletable from a Memory screen. Three layers:

- **Company profile** — built once, then edited: the existing sender identity, plus the company
  website read by Claude, plus the user's notes (what we sell, to whom, proof points, who we never
  approach). Every planning call starts from it.
- **Persona library** — the personas from each approved plan, saved by name and reusable ("the
  South America partner-director persona").
- **Campaign intelligence** — saved per campaign: the request, the questions and the user's
  answers (people per company, excluded titles, …), the personas and filters used, and once the
  inbox scanner and acceptance detection exist, **outcomes per persona** (sent, accepted, replied,
  interested, not interested), recurring objections, and the messages that got positive replies.
  The existing rewrite instructions (§3 "learns from your rewrites") stay as they are.

Rules for using it:
- At planning time, Claude gets a **compact summary of only the relevant entries** (matched by
  persona, industry, region), not the whole history, so prompts stay small.
- **Memory is suggested, never applied silently:** "Last campaign, partnership directors replied
  4 of 30 and CTOs 0 of 25. Leave CTOs out?"
- **Small samples are labelled.** Under ~20 sends for a persona, a result is shown as "too early
  to tell", not as a finding.
- Choices (answers, personas) can be remembered from the first chat. **Outcomes depend on steps
  1–2 and acceptance detection**, which is another reason they come first.

### 5. Running while you're away — BUILT in v0.18.0 (§15w)
Decided 2026-10-13: no second always-on machine; the laptop runs campaigns whenever it is awake.
Built: time zone + working hours, automatic resume after sleep / quit / off-hours / daily limits,
open at login. **Still to do:** a way to clear the review queue while away from the laptop (a
phone notification when replies are waiting), which matters once the reply planner (§2) exists.

### Not covered by the inbox
The inbox only sees people who replied. No-reply follow-ups (timed bumps) and acceptance detection
(above) are separate pieces.

---
*Update this file whenever a feature is added, changed, or planned. It is the map future sessions
read instead of the full history.*
