# Starting fresh from this repo

Read this first after cloning onto a new Mac or opening the repo from a different Claude Code
account. It lists everything that is deliberately **not** in git and how to get each piece back.
Then read `OVERVIEW.md`, which explains the tool itself.

Last checked: 2026-10-14, app version 0.20.0.

## 1. Get it running

The app is built and run on macOS. It was last built with Node v24.15.0 and npm 11.12.1.

```bash
git clone https://github.com/shreyanshdadheech/linkedin-outreach-automation.git
cd linkedin-outreach
npm ci                              # installs node_modules from package-lock.json
npm run dev                         # runs the app in development
npm run typecheck && npm test       # the gate every change must pass
npm run pack:free                   # builds release/LinkedIn-Outreach-<version>.dmg
```

To install a built DMG, drag the app to Applications, then run this once:

```bash
xattr -cr "/Applications/LinkedIn Outreach.app"
```

Drafting needs a command-line AI that is already logged in on the Mac. Install Claude Code and run
`claude` once to sign in, or install Codex and run `codex login`. You pick which one in the app's
Setup tab. The app runs every draft with none of your plugins or skills, so nothing else is needed
for drafting.

## 2. What is not in git, and how to get it back

| Left out | What it is | How to get it back |
|---|---|---|
| `node_modules/` | Installed packages | `npm ci` |
| `out/` | The compiled app | `npm run build`, or `npm run dev` |
| `release/` | DMG installers. Each is over GitHub's 100 MB file limit | `npm run pack:free` |
| `*.tsbuildinfo` | Typecheck cache | `npm run typecheck` |
| `graphify-out/` | Code map that Claude Code uses to navigate | See section 3 |
| `.claude/settings.local.json` | Which Claude Code plugins are switched on for this project | See section 3 |
| `.env` | Held one variable, `GROQ_API_KEY`, from an early version | Not needed. No current code reads it. Never commit a `.env` |
| `.agents/` | Higgsfield agent skills, unrelated to the app | Only if you want them: `npx skills add higgsfield-ai/skills`. The list is in `skills-lock.json` |
| `.DS_Store` | Finder metadata | Nothing to do |

## 3. Claude Code setup

**Plugins.** This project used three, switched on for this project only:

```bash
claude plugin marketplace add DietrichGebert/ponytail
claude plugin marketplace add anthropics/claude-plugins-official   # skip if already listed
claude plugin install ponytail@ponytail --scope local
claude plugin install superpowers@claude-plugins-official --scope local
claude plugin install frontend-design@claude-plugins-official --scope local
```

**Graphify** builds the code map. It needs no API key.

```bash
uv tool install graphifyy                # puts `graphify` in ~/.local/bin
graphify update . --no-cluster
graphify cluster-only . --no-label
```

The tracked `.claude/settings.json` runs Graphify from `/Users/you/.local/bin/graphify`.
On a Mac with a different username, change that path in both hooks to what `which graphify` prints.
If you skip Graphify entirely, remove those two hooks, or every search and file read will report a
hook error.

**Per-project plugin policy, optional.** On the original Mac, plugins are off globally, and a
SessionStart hook prompts Claude to pick plugins for each new project. A copy of the hook is in
`setup/claude/plugin-policy.py`. To use it, copy it to `~/.claude/hooks/plugin-policy.py` and add
this to `~/.claude/settings.json` under `"hooks"`:

```json
"SessionStart": [{ "hooks": [{ "type": "command",
  "command": "/usr/bin/python3 \"$HOME/.claude/hooks/plugin-policy.py\" 2>/dev/null || true",
  "timeout": 10, "statusMessage": "Checking project plugins" }] }]
```

**Notes Claude kept outside the repo.** These lived in Claude Code's per-machine memory, so they are
copied here:
- This code lives in the private repo `shreyanshdadheech/linkedin-outreach-automation`. Nothing pushes
  automatically, so commit and push after shipping each version.
- The Claude account `team@genetrix.tech` is shared with colleagues, and their own logins are
  connected to it. Anything connected to that account can be used by everyone who signs into it.

## 4. Your data and logins

None of this is in git, and none of it ever should be.

- **Campaigns, prospects and logs** are in `~/Library/Application Support/linkedin-outreach/data/`,
  mainly `store.json`. To move to a new Mac, copy that `data` folder across before the first launch.
- **The LinkedIn login** is stored in `secrets.bin` in the same folder. It is encrypted with the
  original Mac's keychain and cannot be read on another Mac. Sign in to LinkedIn again from the
  app's Setup tab.
- **The drafting CLI login** belongs to Claude Code or Codex. Sign in to it again, as in section 1.
- **The Trellus connection code** is stored encrypted in `secrets.bin` too, so it cannot move either.
  Create a new one in Trellus (Share → LinkedIn tool) and paste it in Setup → Inbox and Trellus. The
  inbox, do-not-contact list and tool memory are in `store.json` and do move with the `data` folder.
- An older folder, `~/Library/Application Support/linkedin-automation`, dates from July, before the
  app's current name. The current app does not read it.
