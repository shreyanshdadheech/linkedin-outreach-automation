# Packaging & Distribution — LinkedIn Outreach (macOS)

Ships as a **universal macOS `.dmg`** (Apple Silicon + Intel). Updates are **manual**: build a new
`.dmg`, send it, the recipient drags it into Applications over the old one. Their data survives every
update — the app pins its identity (`app.setName('linkedin-outreach')`), so its data always lives in
`~/Library/Application Support/linkedin-outreach` regardless of version.

---

## 0. What every user (you AND your colleague) needs on their Mac

The app is self-contained except for two things it can't bundle:

1. **Claude Code CLI, installed and logged in.** Drafting shells out to the `claude` command using
   whoever is logged in on that machine — your login does NOT travel inside the app. Your colleague
   must install Claude Code and run `claude` once to log in, or drafting fails. (The app searches the
   usual install locations and also asks the login shell where `claude` is, so most setups are found.)
2. **Their own LinkedIn login**, done inside the app, same as you.

---

## 1. Build the app to send  ← the free path (no Apple account, $0)

```sh
npm run pack:free
```

This produces **`release/LinkedIn-Outreach-<version>.dmg`**. It ad-hoc signs the app (a free, local
signature that just lets it launch on Apple Silicon) and wraps it in a drag-to-Applications `.dmg`.

If a copy of the app is running from `release/mac-universal`, build elsewhere so the open app isn't
deleted mid-session, then move the DMG into `release/`:

```sh
OUT=release/next npm run pack:free
```

**Send that `.dmg` to your colleague. They:**
1. Open the `.dmg`, drag **LinkedIn Outreach** into **Applications**.
2. Run this once in Terminal (clears the "downloaded from the internet" flag — macOS blocks unsigned
   apps until you do):
   ```sh
   xattr -cr "/Applications/LinkedIn Outreach.app"
   ```
3. Open it from Applications. Done — it opens normally from then on.

> Why the Terminal step: without a paid Apple Developer account the app isn't "notarized", so macOS
> quarantines it on download. `xattr -cr` removes that quarantine. It's a one-time step per install
> (and after each update). This is the standard free way to share a Mac app internally.

---

## 2. Shipping an update (the manual flow)

1. Make the code change.
2. **Bump the version** in `package.json` (e.g. `0.1.0` → `0.1.1`) — keep it going up.
3. `npm run pack:free`
4. Send the new `release/LinkedIn-Outreach-<new-version>.dmg`.
5. Recipient: open it, drag into Applications, click **Replace**, then run the same
   `xattr -cr "/Applications/LinkedIn Outreach.app"` once, and open it. Their campaigns, LinkedIn
   session, and settings are all still there.

**The whole loop: edit → bump version → `npm run pack:free` → send the `.dmg`.**

---

## 3. Optional upgrade: paid signing (removes the Terminal step)

If you ever get the **paid** Apple Developer Program ($99/yr), you can make the app open with a plain
double-click (no `xattr` step) and, if you want, add silent auto-update. One-time setup:

1. Create a **"Developer ID Application"** certificate (Xcode → Settings → Accounts → Manage
   Certificates → + → Developer ID Application; or via developer.apple.com + a Keychain Access CSR)
   and confirm: `security find-identity -v -p codesigning | grep "Developer ID Application"`.
2. Create an **app-specific password** at appleid.apple.com, and note your **Team ID**
   (developer.apple.com/account → Membership).
3. Build the signed + notarized DMG:
   ```sh
   export APPLE_ID="you@genetrix.tech"
   export APPLE_APP_SPECIFIC_PASSWORD="xxxx-xxxx-xxxx-xxxx"
   export APPLE_TEAM_ID="AB12CD34EF"
   npm run pack:mac
   ```
   Output: `release/LinkedIn Outreach-<version>-universal.dmg`, which opens with no warnings.

Ask me when you're ready and I'll also wire up true auto-update (GitHub Releases + electron-updater)
so you stop re-sending files.

---

## Reference

- `scripts/pack-free.sh` — the free build (ad-hoc sign + dmg). `npm run pack:free`.
- `electron-builder.yml` — packaging config. `appId: tech.genetrix.linkedin-outreach` — **never
  change it**; macOS keys the app and its data on it.
- `build/icon.icns`, `build/entitlements.mac.*.plist` — icon and (paid-signing) entitlements.
- `pack:mac` — the paid signed+notarized build (needs the cert + env vars above).
