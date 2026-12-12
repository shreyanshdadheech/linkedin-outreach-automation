# linkedin-outreach-automation

**A macOS desktop app for human-paced LinkedIn outreach, with LLM-drafted messages and hard safety limits. No LinkedIn API required.**

Import the prospects you've actually spoken with (name, LinkedIn URL, call notes). For each one the app opens the profile, works out whether you're already connected, and then either sends a **personalized connection request** or a **follow-up message**, drafted by an LLM and gated by deterministic validators, delivered at human pace under strict daily caps. Built for one job: rekindling real conversations that got cut off, not mass spam.

Electron + TypeScript + React. 586 tests.

## ⚠️ Read this first (honest risk note)

This tool automates LinkedIn through the browser, **not** through LinkedIn's official API. Browser automation of LinkedIn is against LinkedIn's User Agreement (its terms prohibit automated access and scraping), and **any automation can lead to warnings, feature limits, or account restriction or ban.** The human pacing, daily caps, and validators here are designed to reduce that risk and keep behavior realistic, but **they cannot guarantee you will not be flagged or banned.** Use it on your own account, at your own risk, and stay well within conservative limits. This is not legal advice.

## What it does

- **Import prospects** from CSV (name, LinkedIn URL, call transcript or notes).
- **Connection-aware**: visits each profile, detects whether you are already connected, and chooses the right action (connect with note vs message).
- **LLM-drafted, validator-gated**: messages are drafted by an LLM, then passed through deterministic checks before anything is sent.
- **Human pace + hard limits**: randomized delays and strict daily caps, nothing fires automatically without your setup.

## Setup

```bash
npm install
cp .env.example .env     # add your GROQ_API_KEY
npm run typecheck && npm test
npm run dev              # run the app
npm run build            # package the macOS app (see PACKAGING.md)
```

See `OVERVIEW.md` for the full architecture, `SETUP.md` for environment details, and `PACKAGING.md` for building and distribution.

## Why no API

LinkedIn's official API does not expose connection requests or 1:1 messaging for this use case, so tools like this drive the real UI instead. That is also exactly why the risk note above matters: you are acting as yourself in a real session, so pace and volume are everything.

## License

MIT
