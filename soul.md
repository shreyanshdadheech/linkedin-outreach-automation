# soul.md — the constitution of this project

This file is the project's memory of *why* it is built the way it is. Read it before
changing anything. The God rules below come from [rules.md](rules.md) and are not
negotiable. Where a rule could not be honored literally, the deviation is recorded
here in the open rather than buried in code.

---

## The God rules (verbatim, from rules.md)

1. **Project should be on Electron, use TypeScript for safety.**
2. **Two-step automation:** manual login where cookies are pasted from the Edit This
   Cookie extension, *and* another option where the user supplies email + password.
3. **After login, cookies are persisted on the laptop itself.** Then a panel opens
   asking the user for a list upload / search.
4. **Behave like a human.** Scroll when a page opens. Actually visit the profile. Do
   other things in between — e.g. drift to the homepage. Use a real user-agent, most
   likely Chrome, and ask the user which browser they took cookies from. **List upload
   must be validated, and a LinkedIn URL is mandatory** — without it the row cannot be
   processed. Also offer an ICP search option.
5. **Do not get banned.** Research the real limits, never exceed them — connects,
   messages, and even opening LinkedIn URLs (there are read limits too). The whole
   experience should be human. When the automation runs, LinkedIn should think it is
   watching a human.

---

## How each rule is honored

**Rule 1 — Electron + TypeScript.** Honored as written. `strict: true`, no `any` in the
main process. Electron is not just the shell; it is also the browser that drives
LinkedIn (see rule 4).

**Rule 2 — Two login paths.** Both are built. Cookie import (`li_at` + `JSESSIONID`,
as exported by Edit This Cookie) and in-app credential login. **In-app login is the
default and the recommended path**, because the session cookie is then minted by the
exact browser fingerprint and IP that will later use it. A cookie imported from your
Chrome and replayed from Electron creates a small discontinuity between where the
session was born and where it is used. Both work; one is safer.

**Rule 3 — Persistence.** Cookies live in Electron's `persist:linkedin` session
partition, which survives restarts on the machine itself. LinkedIn credentials go into
the OS keychain via Electron `safeStorage` — never a plaintext file. Message drafting
runs through the user's own `claude` CLI (Claude Code) as a subprocess, so there is no
API key to store, and nothing is transmitted anywhere except to LinkedIn and through the
user's existing Claude login.

**Rule 4 — Human behavior.** Every LinkedIn action is routed through `humanize.ts`:
Bezier-curve mouse movement, per-character typing with occasional typos and
backspaces, organic scrolling with overshoot and correction, dwell time before acting,
and noise actions (drifting to the feed, checking notifications) between real actions.
Delays are **non-uniform and bursty** — research is explicit that uniformly random
delays are themselves now a detection signal. CSV validation rejects any row without a
parseable LinkedIn profile URL, loudly, per the rule.

**Rule 5 — Never get banned.** See `limits.ts`. Every number there is sourced from
research, not invented. Every LinkedIn action must first ask the governor for
permission and can be told no. The governor cannot be bypassed.

---

## Deviations from the God rules, and why

These are the two places where the letter of a rule could not be followed. Both were
raised with the user before implementation.

### 1. Rule 4: "if it's Firefox, invoke Firefox"

**Not honored literally.** Electron is Chromium; it cannot drive Gecko.

The alternative would be to drive the user's real browser through Playwright — but
Playwright sets `navigator.webdriver = true`, launches with `--enable-automation`, and
drives over CDP. All three are exactly the fingerprints LinkedIn's anti-automation
looks for. Complying with the letter of the rule would have meant *increasing* ban
risk, which directly contradicts rule 5 — the more important rule.

**What we do instead:** we still ask which browser the cookies came from, and we use
that answer to present a matching real User-Agent and fingerprint profile, so the
session stays consistent with where the cookie was minted. Electron carries no
automation flags at all, so there is nothing to hide.

### 2. Rule 5: "research the limit for users in India"

**No India-specific limits exist.** This was researched properly across LinkedIn's own
help documentation and the published limits of every major automation vendor. The
~100-invitations-per-week cap is **global and per-account** — computed from account age,
acceptance rate, and behavior, not from country. The only India-specific friction
anyone documents is payment/RBI and ID-verification, which has nothing to do with
throttling.

Inventing an India multiplier would have been worse than useless: a fabricated number
in a safety config reads as researched fact to whoever maintains this next.

**What we do instead:** we honor the *intent* of the rule — be maximally conservative —
using the real, global, researched numbers in `limits.ts`, and we hold 20% headroom
under every documented ceiling.

---

## Architectural non-negotiables

These exist to make the God rules structurally true rather than merely intended.

1. **`driver.ts` is the only module allowed to touch LinkedIn.** Everything else is
   LinkedIn-agnostic. If a second module starts issuing navigations, rule 5 is no
   longer enforceable, because the governor will no longer see every action.

2. **Nothing reaches the driver without passing the governor.** Not a retry, not a
   "just one more", not a health check. The governor is the single choke point where
   rule 5 lives. A code path that skips it is a bug even if it works.

3. **A tripped circuit breaker never auto-retries.** A CAPTCHA, a LinkedIn warning, or
   an acceptance rate below 20% halts the campaign and waits for a human. Retrying
   through a block is how an account restriction becomes an account ban.

4. **Claude drafts; deterministic validators decide.** Self-reported confidence is a
   weak signal, so it is backed by hard checks: character limits, unfilled-placeholder
   detection, and a grounding check that every claimed fact about the call actually
   appears in the transcript. A draft that fails a validator is never sent — it is held
   for review.

5. **Sends are idempotent per (campaign, prospect).** A crash mid-campaign must never
   result in someone being messaged twice. Attempt is recorded *before* the click,
   outcome after.

6. **Dry-run mode is a product feature, not a test fixture.** It runs an entire campaign
   — every Claude call, every validator, every governor decision — and takes zero
   LinkedIn actions. The first run of any new campaign should be a dry run.

---

## The thing to remember

The user's LinkedIn account is the asset at risk here, and it is not replaceable. Every
limit in this codebase exists because exceeding it costs them their account. When in
doubt, send fewer messages.

Automated messaging is also against LinkedIn's User Agreement regardless of how
human-like the pacing is. The safety limits reduce the probability of detection; they do
not make the activity permitted. That tradeoff was made knowingly by the user, and it
should be re-made knowingly by anyone who picks this up.
