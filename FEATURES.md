# LinkedIn Outreach — Feature Map

A concise, complete inventory of everything the tool does. Built as a **context reducer** — read this
instead of re-deriving from the code. For deep architecture/rationale see `OVERVIEW.md`; for the
constitution see `soul.md`/`rules.md`.

> **Maintenance convention:** when asked for "a markdown of this sort" in future, update THIS file —
> reference it, add newly-built features, bump the "Last updated" line. Don't start a fresh one.

**Last updated:** app v0.22.0.

---

## 1. What it is
- Electron + TypeScript + React **macOS desktop app** for human-paced LinkedIn outreach with
  Claude-drafted messaging, plus optional **likes/comments** engagement.
- Drafting runs through the user's **local `claude` CLI** (their own Claude login) — **no API key**.
- All LinkedIn actions happen in one automation window via **trusted input events** (`sendInputEvent`).
- Ships as a **signed macOS .dmg** (`npm run pack:free`).

## 2. Setup / onboarding
- **Login:** password (recommended — session minted locally) OR cookie import (Edit This Cookie).
- **Browser profile:** Chrome or Brave (User-Agent matched).
- **Which AI drafts — your choice:** **Claude Code** (`claude -p`) or **ChatGPT / Codex CLI**
  (`codex exec`). Both run on your own login, no API key. Switching re-checks the new CLI immediately.
  Everything else is identical either way: same prompts, same validators, same sending limits. Codex
  runs **read-only in a temp folder** (it's a coding agent — a drafting call can never touch a file)
  and reports no token counts, which the usage card says plainly instead of showing a zero.
  Presence/login check; shows the **signed-in account** (email + plan) in Setup and the rail.
- **Drafting runs isolated from your Claude Code setup.** Each draft is its own background `claude -p`
  call; it now loads none of your plugins, skills, MCP connectors, hooks or global instructions, and
  keeps only your chosen model and effort. Measured: 943 full-price tokens per draft instead of
  15,669, and nothing from your coding setup can steer a message.
- **Sender identity** — name, role, company, what the company does (asked in the campaign builder,
  saved globally). **"Fill from my LinkedIn"** reads your OWN profile (`/in/me/`) and proposes all
  four; you then **review and confirm** them, and a campaign can't be created until you have. The AI states ONLY these facts: it never guesses a role, never claims you own or
  run the company, and **never introduces itself by name** in a message (LinkedIn already shows it).
- **Account age** (feeds the governor's warm-up).
- **LinkedIn plan override:** Auto-detect / Free / Premium-Business / Sales Navigator (detection is a
  fragile nav-badge read, so this is the reliable fix).
- Secrets encrypted via the OS keychain.

## 3. Campaign creation
- **Column mapping:** every column is auto-detected as before, and **"Map columns yourself"** in the
  upload preview lets you override any of it — a dropdown per tool field listing the file's real
  headers, with **Auto** (naming the column it picked) and **None** ("this file genuinely has no
  such column"). A column you assign by hand is taken away from auto-detection for every other
  field, so your choice can't be shadowed by a guess. Mappings are saved with a named setup; one
  naming a column next month's file doesn't have falls back to auto and says which.
- **Prospect list:** CSV (name, LinkedIn URL, + call transcript OR "personalization pointers", + an
  optional **Disposition** column); **Sales Navigator saved-list import** (read-only — the user
  navigates, the tool reads the open page); Reset import; CSV↔Sales-Nav merge/dedup.
- **B2B exports (Apollo / ZoomInfo) work as-is:** the LinkedIn column is found by name *or by what
  the cells actually contain*, so it can be called anything; the **company's** LinkedIn page, phone,
  and name-for-emails are never mistaken for the person's; the spreadsheet `'` on phone numbers is
  stripped; **duplicate rows merge their emails/phones** instead of being dropped; and Latin-1
  mangled text (`LÃ¤kare` → `Läkare`) is repaired before it can reach a message. A file is only
  refused when **no row anywhere** has a personal profile link.
- **Disposition = "emotion card":** the outcome tag from the last contact ("bad time short/long",
  "interested", "follow up required", "not interested", "wrong number removed", …) shapes the tone
  and the ask of the message alongside the transcript. Conversational tags mark the row as a real
  call; "wrong number" and unknown tags never fabricate a conversation. Shown as a chip on each row.
- **Type — three of them:**
  - **Personalized** — Claude drafts from that person's own context, from any of three sources:
    a **call** you had (may reference it), **research pointers**, or a **signal they published** —
    a job-post export is read as-is (`Posted by`, `Role / headline`, `Post text`, `Why it's a lead`,
    `Location`, `Date`, `Post`) and assembled into one labelled context block. The last two never
    claim you spoke. A hiring post gets its own guidance: say up front you're not applying, reference
    it once and plainly, and never argue with a hire they've already announced. A `Type` column
    saying **agency** or **direct** picks the angle — an end company hears about the work getting
    done (never "we have candidates"), an agency hears you can take delivery *or* add people to
    their team (and never that you'd approach their client). Anything ambiguous stays neutral.
    When the row has a **`Post` link** and Comments are on, the campaign also leaves a **short public
    reply on that job post** — two sentences, obviously offering help rather than applying, no links
    or contact details of any kind, held for your approval like every comment. The order is
    **post first**: open that post, like it, draft the reply, then click the author's name to reach
    their profile (verified — a mis-click falls back to navigating directly), and only then check
    the connection and send. It **never scans their profile for other posts** — the row already
    named the one that matters.
  - **Product pitch** — you describe the offer and Claude writes a bespoke message per person from it:
    a long **brief** (what it is, who it's for, how you want it explained, what to say), plus optional
    **allowed claims** (the only numbers/customers it may cite — leave empty and it uses none),
    **never say** (overrides the brief), and **the ask**. Per-person context, where the sheet has any,
    picks *which part* of the offer to lead with. Every never-spoke rule still applies.
  - **Generic** — hand-written templates; AI used only where a conversation is already going.
- **Campaign context — one box.** Copy the prompt the builder generates for this campaign (it already
  knows who you are, the campaign type and the actions) into ChatGPT or Claude, add your notes, and
  paste the answer back. It covers the goal, what you offer, claims you may make, what to never say,
  the ask, tone and format (line breaks included), and which posts to like or comment on. A
  "What the tool read" panel shows each section it understood. Plain text without headings also
  works (read as the goal, or the offer on a pitch campaign). The offer, never-say and ask now apply
  to personalized campaigns too, not just pitch ones. Replaces the old goal, pitch, tone/examples,
  comment-goal and post-filter fields and the name-as-purpose toggle; old campaigns and saved setups
  are converted into the box automatically.
- **Who drafts, chosen here:** a two-button picker above Campaign type — **green when that CLI is
  installed and answered, grey and unclickable when it isn't**. Same choice as Setup, surfaced where
  you make every other campaign decision. Switching runs the full check and resets the model field.
- **Name-as-purpose toggle:** the AI can infer what the campaign is about from its **name** (goal then optional).
- **Actions — four, any combination:** **Connection requests** (to people you're not connected to) ·
  **Messages** (to people you already are) · **Likes** · **Comments**. Connect and Message are
  separate, so "invite strangers only" and "message existing connections only" are both possible.
  **Also settable per disposition** — after upload, unique dispositions are listed and you pick
  Connect/Message/Like/Comment for each; each person is routed by their own disposition, falling
  back to the campaign actions. Someone the campaign has no action for is skipped with a reason
  naming the setting. Campaigns made before the split keep working (their single flag = both).
- **Per-action setup — one box per action you turned on, and nothing for the ones you didn't.**
  Ticking an action opens its own panel directly under the Actions row, because the four actions
  send different things to different people and one shared box could only ever describe one of them:
  - **Connection requests** → on a Generic campaign, the **note template** sent with every invite
    (`{{firstName}}` / `{{name}}`). **Sent word for word** — never rewritten, never truncated.
    Counted live against **LinkedIn's real 300-character** limit (merge fields counted at their
    expanded length); over it, the campaign holds it for review rather than cutting it. The **270**
    target applies only to notes the AI writes. On Personalized/Product-pitch the panel says who
    writes it instead.
  - **Messages** → on a Generic campaign, a **separate message template** for people you are
    ALREADY connected to. No 300-character limit — that one belongs to the invite envelope, not to
    messages. Left empty it falls back to the connection note (so campaigns built before the split
    are unchanged); with connection requests off and this empty, existing connections are skipped
    with a reason naming the field. Anyone already mid-conversation still gets a Claude-written
    reply, so the thread makes sense.
  - **Like posts** → **which posts are worth a like**, in your own words.
  - **Comment on posts** → **which posts are worth a public comment**, plus the comment goal and
    the auto-send-safe-congratulations opt-in, all in one place.

  Both post-criteria boxes are handed to the relevance judgement as a filter that can only
  **narrow** what qualifies. They can rule a post out; they can never rule one back in. The
  deterministic gate (bereavement, layoffs, illness, politics, job-seeking, engagement bait, stale
  employers, reposts) runs first and is not negotiable, whatever the box says. Empty = judged
  against the campaign goal alone, as before. Criteria are stored only while their action is on, so
  turning Likes off can't leave a stale filter shaping what gets commented on.
- **Phone / email columns** (any number of columns) are read and shown per prospect in the dashboard.
- **Message goal** (if connecting or messaging), sitting with those two panels.
- **Tone:** written brief OR a style-guide extracted from example messages.
- **Model for drafting:** follows the chosen CLI — Default/Opus/Sonnet/Haiku for Claude, a free-text
  model name for Codex.
- **Save these settings:** store the builder's state as a **named setup** and load it back later,
  without creating a campaign. Saving over the same name updates it. A setup is settings only — it
  never carries a prospect list.
- **Sender context** (one line about what you do — for occasional mild comment nods).
- **Learns from your rewrites:** every note you give when redrafting a message or comment becomes a
  standing instruction applied to ALL future drafts (deduped, capped at 20, removable in the builder).
- **CTA quality rules:** bans filler asks ("compare notes", "pick your brain", "quick chat", "touch
  base", "15 minutes of your time") and requires one concrete ask worth the reader's time. The ban
  list is **one list**, shown to the AI and enforced by the validator — a draft that uses one anyway
  is flagged for review rather than slipping out.
- **Writes like a person, not like AI (v0.17.3):** the prompt bans the words and habits that give AI
  writing away (delve, crucial, landscape, "serves as", "it's not just X, it's Y", lists of three,
  hype, flattering openers) and ends with two self-checks (could this go to anyone else with the
  name changed; would the sender ever say this phrase). After drafting, a free word check catches
  any that slipped through and asks for **one** targeted rewrite, kept only if it is better. Covers
  messages, notes, thread replies, comments and job-post replies. Anything left is flagged for
  review, except in your own hand-written templates. The prospect's own words and product or
  company names are never counted. Adds 550 cached prompt tokens per draft; full-price input is
  unchanged.
- **Auto-send safe comments** (opt-in, OFF by default).
- **Withdraw stale pending invites** (age threshold).
- **Create tells you why it won't go:** the button is never a dead grey rectangle — pressing it on an
  incomplete form lists everything missing (list, actions, sender confirmation, pitch brief, goal),
  each with a "Take me there" that scrolls to and flashes that field.
- **Dry run** (ON by default): runs the whole pipeline, takes **zero** LinkedIn actions, uses a
  simulated driver (canned data — its "posts" are fake on purpose).

## 4. Per-prospect flow
1. **CHECK** connection status — evidence is **ranked**: Pending → ⋯ menu → **a Connect button in
   the action bar** → degree badge → a lone Message button (tentative). LinkedIn never offers
   "Connect" to an existing connection, so that button overrules a degree badge that says otherwise.
   A 404 profile is a permanent skip, not an endless retry. States:
   not-connected, connected-no-thread, connected-with-thread, connected-unread, invite-pending,
   not-connectable, unreadable (retryable), unreachable.
2. **Engagement-only campaigns do a LIGHT visit:** no ⋯-menu check, **no message box**, no
   personalization read — just read their posts.
3. **ENGAGE** (if likes/comments on) — see §5. Engagement navigates away (activity feed / a post's
   own page), so the tool **returns to the profile** before messaging or connecting.
4. **Route** by state → connection note / direct message / thread-aware reply / skip (with reason).
5. **Personalize** from the offer brief (pitch campaigns) OR transcript OR pointers OR the profile itself (headline/About/recommendations)
   when context is empty. **Never claims a call happened** for pointer-only people.
5b. **Never claims contact that didn't happen.** A prospect from research or a signal is hard-blocked
   from saying "as promised", "as discussed", "we spoke" and the rest — the drafter is shown the same
   list the validator enforces, and a signal row can never resolve to "we spoke" even if its context
   flag goes missing.
6. **DRAFT** (Claude, with one rewrite if it reads as AI-written) → **VALIDATE** (deterministic:
   grounding/no invented names, ≤270-char note, no em/en dashes, AI-writing words, confidence) → **REVIEW gate** (notes & thread-replies held by default) → **SEND** →
   **PACE** (human gaps + noise actions).

## 5. Engagement (likes & comments)
- Reads recent posts from the **full activity feed** via a **trusted "Show all" click** (the feed is
  virtualised → read in **scroll-steps**, deduped, up to **10 posts**).
- Reads **TEXT only** (post text, age, repost marker, permalink). **No images/video/docs/polls.**
- **Skips reposts / comments-on-others / reactions entirely** (only their own posts).
- **Deterministic gate:** skips already-engaged, already-liked, empty, **sensitive** (bereavement,
  illness, job-loss, politics, tragedy…), **engagement-bait / lead-magnets** ("comment X to get Y",
  "DM me for the link", giveaways), **>60 days old**, **job-move to a non-current company**,
  low-substance. Commenting needs **≥120 chars** of substance (or clear good news).
- **Comment posting is verified for real:** a comment is only marked "posted" when its text actually
  appears in the post's comments — an emptied compose box is NOT treated as proof (that used to make
  it claim a post that never happened).
- **LLM relevance judge:** among survivors, picks **at most one** post genuinely worth engaging vs the
  campaign goal; default is **"none"** (strict by design).
- **Acts on the post's own permalink page** (`/feed/update/urn:li:activity:…`) where the Reaction/
  Comment controls are reliable. Likes verified by the button state flipping.
- **Comments held for review by default** (public + permanent). Comment validator blocks salesy/CTA/
  links. **Auto-send** only for short safe congratulations on good news (opt-in + high confidence).
- **Per-prospect ceilings:** ≤2 likes, ≤1 comment, ≤3 total touchpoints (a message counts as one).
- Approving a held comment **auto-pauses → posts → resumes** the running campaign; the review card
  has a **"View the post ↗"** link.

## 6. Dashboard
- **Action badges** (Connect & message / Likes / Comments) reflect the campaign's actions.
- **Filter tabs w/ counts:** All, Invites, Messages, Liked, Commented, Queued, Review, Skipped,
  Failed, Blocked (tabs adapt to the enabled actions).
- **Each tab shows only its own thing:** Liked shows likes, Commented shows comments, Invites/Messages
  show the exact text that went out (already open). The status tabs keep the full picture.
- **Grouped order:** review → working → queue → retryables → sent (collapsed).
- **Per prospect:** status, **disposition chip** (raw value), LinkedIn link, exact sent text
  (View note/message), a **📄 Transcript** reader, **☎ phone(s)** and **✉ email(s)** popouts (click a
  value to copy), engagement display (👍/💬 with post link + excerpt + comment text), pending-comment
  note, **revision-note redraft**, draft editing, queue reorder, re-queue, remove, extra-info note.
- **Review queue:** held drafts + held comments. The three decisions are colour-coded and full-size —
  **green** Approve/Post, **gold** Rewrite, **red** Skip — so approving is never a misclick from
  skipping. Rewrites have two scopes: **★ Update instructions globally** (a standing rule for every
  future draft) or **Rewrite this one only**. A global update flags every other waiting draft with
  **"Written before your latest instruction"** and an **↻ Update** button — offered, never applied
  silently. A held-comment card shows a **30–50-word summary of
  the post**, a **one-line "why this comment"** rationale, the editable comment, a **"View the post"**
  link, and a **notes box → Regenerate** that rewrites the comment with your guidance ("mention X",
  "make it longer") through the same public-comment validator.
- **Long rosters** get an internal scroll box so the page still reaches the Activity/usage sections.
- **AI usage card:** tokens per campaign + per lead (tokens only — no dollar figures).
- **Activity log** (per-campaign + global) with Copy, Export, and **Inspect current page** (read-only
  DOM dump, written into the campaign's activity).
- **Everything the tool wrote is selectable and copyable**, and sent notes/messages have a **Copy**
  button. A paused campaign says **why** it paused; a dry-run campaign carries a banner saying
  nothing is being sent.
- **Edit settings** on a paused/stopped campaign — change the goal, tone brief, templates, actions,
  post criteria, comment settings or dry run **without rebuilding the campaign**. Applies to
  everyone still queued; already-sent people are untouched; drafts written before the change are
  flagged so you can rewrite them from the review queue rather than having them change under you.
  Name, type and the prospect list stay fixed. Hidden while the campaign is sending.
- **Version** shown in the rail.
- **Tools tab** (in the rail, below Activity) — account maintenance that belongs to no campaign:
  - **Clean up pending invitations** — withdraws old pending requests in one go, up to 80 a run, and
    presses LinkedIn's **"Load more"** button to reach older invitations now that the Sent page no
    longer loads them by scrolling,
    with a Preview that withdraws nothing and a downloadable list of what went. (Moved here from
    Setup. The per-campaign *withdraw stale invites first* option stays in the campaign builder.)
  - **Export your connections** — one list page, scrolled, newest first: name, headline, when you
    connected, profile link. Optional connected-from/to date window. Visits nobody's profile.
  - **Find keywords in those profiles** — give it terms ("Salesforce, Marketing Cloud") and it opens
    each exported connection's profile, reads it, and keeps the ones that mention them, saying
    **which section** each mention is in with a snippet around it. Commas and newlines separate
    terms; **spaces do not**, so a phrase stays a phrase. Whole-word, case-insensitive matching, so
    "SAP" never matches "sapphire". CSV export of matches only or the whole sweep, with a
    could-not-read marker kept distinct from a genuine no-match.
    **This one really visits profiles** — one page per person — so every visit is counted against
    the daily profile-view budget, paced 9–22 seconds apart, stops itself when the budget runs out
    and says how far it got, and can be stopped at any point without losing what it already found.
- **Split-screen layout:** starting a live run or showing LinkedIn auto-tiles the app to the left half
  and the LinkedIn window to the right half; hiding LinkedIn re-centres the app.

## 7. Safety & governor
- **Every action gated by the governor.** Daily caps: invites 18, messages 100, profile-views 90
  (Sales-Nav 180), likes 30, comments 10, writes/day 120. Weekly invite cap 80. Circuit breakers.
- **Hitting the invite cap diverts the campaign, it doesn't stop it.** People who could only receive
  a connection request are **held** (still queued, marked "goes out in the next window") at zero
  cost — no profile view, no draft, no pacing gap — while the run carries on with everyone who can
  still be messaged, liked, or commented on. It pauses only once there is genuinely nothing left to
  do today, and says how many invites are waiting. Resume the next day and those go out first.
- **Human pacing:** 120–180s between invites/messages, 45–150s general, ~1-in-6 long "stepped away"
  pause, every wait capped at 5 min; occasional **noise actions** (drift to feed); runs daily.
- **Notes are NOT tier-gated:** decided from the **live invite dialog** — free accounts can add notes
  (~5/month); falls back to a note-less invite only when LinkedIn shows the real monthly-limit wall.
- **Email-gated invites are skipped, not guessed at:** when LinkedIn demands the person's email to
  verify you know them, nothing is sent and they are skipped as "requires their email address" for
  you to do by hand.
- **Never messages non-connections:** an Open-Profile member shows a "Message" button to anyone, so
  the tool checks the compose — a Subject line / "Free message" chrome means it's an InMail to a
  non-connection → it reclassifies them to a **connection request** and refuses the InMail send.
- **Sales Navigator is never navigated programmatically** (that revokes the session) — read-only.
- **Challenge/forced-logout = STOP** (never auto-relogin). Single-instance lock. A 10-finding
  account-safety audit is applied.
- **Dry run:** simulated driver, zero real actions.

## 7b. Working hours & automatic resume (v0.18.0)
- **Time zone picker + working hours** in Setup. The tool acts only inside those hours, in the zone
  you pick (not necessarily the laptop's), and **daily limits reset at midnight in that zone**.
  Overnight windows work. Default stays the laptop's zone, all day.
- **Breaks:** while a campaign runs the Mac doesn't idle-sleep and the LinkedIn window keeps working
  with the screen off.
- **Resumes by itself** (switch in Setup, on by default) when the TOOL paused it: a minute or two
  after the lid opens, a few minutes after the app reopens, when working hours start, the morning
  after a daily limit, and after an AI usage limit (1 h / 2 h / 4 h, then it stops trying). A pause
  or stop you made, and any safety stop, always wait for you.
- The pause notice and the paused banner say **when** it resumes; **Keep paused** cancels that.
- **Open at login** (installed app only).
- A closed lid is still sleep: nothing runs until the laptop wakes.

## 7d. Look (v0.19.1)
- Dark theme: near-black background, white text, neon cyan accent; green / yellow / red for approve,
  rewrite and skip.

## 7c. Campaign brain (v0.19.0)
- **Inbox** (screen): a few times a day inside working hours, and between prospects during a run,
  reads the LinkedIn messages list and opens only unread conversations with campaign prospects.
  Each reply is sorted (interested, not now, not interested, out of office, wrong person) and,
  where it deserves one, answered in a draft you approve or edit. Approved answers go out hours
  later through the normal limits. "Not now" and out-of-office come back as drafted follow-ups on
  their date. **Not interested → do-not-contact for every campaign.** Anyone who replied is skipped
  by every campaign. Desktop notification when replies wait. "Check inbox now" button.
- **New campaign is a chat (v0.20.0):** describe the campaign; the AI builds a detailed brief, asks
  only for what is missing and never guesses. "Plan the rest" fills the gaps from memory, Trellus and
  the list and writes the campaign back as a paragraph, marking what it inferred. Change anything in
  the chat, then **Build campaign** (dry run on). The detailed form is still one click away.
- **People** from a file, a **LinkedIn people search**, your connections, an open Sales Navigator
  list, **Trellus**, or a **Trellus lead request** (v0.21.0). Every list skips people already contacted or on do-not-contact, and is
  matched in Trellus.
- **Trellus connector:** paste a connection code from Trellus (Share → LinkedIn tool). Each person's
  calls, dispositions and latest notes plan the campaign and personalise their message. Only a match
  on the LinkedIn profile counts as "we spoke"; a name match is background only. Revocable in Trellus.
  **Every start or resume pulls the latest from the Analyzer** for everyone still waiting, replacing
  the old Trellus details, so new calls and notes reach the next message.
- **Trellus lead requests (v0.21.0):** in Trellus, filter Companies or Contacts to ≤ 100 companies and
  press **Find more people** with job titles/keywords and instructions in your own words (optionally
  with people Apollo already found there). Here, **People → From Trellus request** lists waiting
  requests; **Find these people** runs one LinkedIn people search per company
  (`Company ("Title A" OR "Title B")`, 1–3 pages each), keeps only results whose **headline names the
  company** (keyword search also matches past jobs), adds Apollo's finds, drops anyone Trellus already
  has (by profile), marks the request picked up, and puts its instructions into the chat box. Every
  results page is a governed profile view and pages/companies are paced 7–15 s apart, so a 100-company
  request is about two days of the 90-view daily cap (180 on Sales Navigator). A failure partway
  keeps whoever was already found.
- **Memory** (screen): company profile (reads your website), saved personas, past plans and how each
  persona did ("too early to tell" under 20 sends). Planning sees only the relevant parts.
- **Setup → Inbox and Trellus**: inbox-check switch and the Trellus connection code (stored encrypted).

## 7e. Posts (v0.22.0)
One screen (rail → **Posts**), three parts sharing one library. Nothing is ever published: you copy
a written post and post it yourself.
- **Write a post:** your instructions, plus two switches: *use what the tool knows about me and my
  company* (Memory: company profile, relevant past campaign chats, personas, and your sender profile)
  and *learn from my saved posts* (the 8 most engaged, shown as examples of shape and hook, never to
  copy). Same AI-writing rules as messages (no AI words, no dashes, one rewrite if it slips, your
  writing lessons apply). **Rewrite** with a note ("shorter, lead with the number"). The last 20
  written posts are kept under *Earlier posts*.
- **Research my feed:** say what to look for; the tool opens your home feed and scrolls it like a
  person until it has read up to N posts (default 150, 10–300), skipping sponsored ones. The AI keeps
  only the posts that fit, each with a one-line reason. One feed open counts as one governed page
  view. Stop works.
- **Add posts:** paste post links (each opened and read, one governed page view each, 5–12 s apart)
  and/or copied post text (saved straight away; separate several with a line of `---`). From pasted
  text the tool picks out the author line, a headline line, and "1,234 reactions / 56 comments" lines.
- **Library:** author, author's LinkedIn, headline, full text, reactions / comments / reposts (blank
  when LinkedIn shows none, never 0), up to two visible comments, where it came from and why it fit.
  Search, sort by engagement or newest, open the post or the author, copy, delete, download CSV.
  Saved once: the same post by link or by text is never added twice.
- *Not yet checked against the live feed:* if a read finds nothing, the Activity log shows what the
  page looked like.

## 7f. Fixes in v0.22.0
- The "too many pending invites" stop no longer sticks forever: accepted, withdrawn and expired
  (6 months) invites stop counting.
- A person in both your file and a Sales Navigator list keeps their disposition, phones, emails and
  job post.
- A CAPTCHA or logout during any job (inbox, sweep, Posts, cleanup) sets the safety stop.
- Only one job uses the LinkedIn window at a time, everywhere. Pause takes effect at once; the
  invite preview has a working Stop.
- Dial-sheet upload keeps your column mapping. Profile links match regardless of letter case.

## 8. Connections exporter
- Export the **last N** connections OR a **date range**: name, connected date, LinkedIn link, headline.
  Has a working Stop button.

## 9. Packaging
- macOS **universal .dmg** via electron-builder, ad-hoc signed. Build: `npm run pack:free`.
  Recipient runs `xattr -cr` once.

## 10. Known limitations
- **Posts are read as text only** — no understanding of image/video/document/poll content (an
  image-first post can be wrongly skipped as "too thin"). *Image-aware engagement is feasible, not yet
  built.*
- **Activity feed is virtualised** — reading is best-effort in scroll-steps.
- **Tier auto-detection is fragile** — hence the manual plan override.

## 11. Planned (not built)
- **Phone notification** when replies are waiting (a desktop notification exists).
- **Live verification** of the inbox-list reader and the LinkedIn people-search reader (built against
  documented markup; untested on the live pages), and of the Trellus connector with a real workspace.
