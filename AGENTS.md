# AGENTS.md

Guidance for AI coding agents (and people) working on Ghost Tab. For what the extension does, see [README.md](README.md). If you are an AI agent *browsing* in a ghost tab rather than changing this code, read [docs/llms.txt](docs/llms.txt) instead.

## What this is

A Chrome extension (Manifest V3, plain JavaScript, no build step, no dependencies) that lets AI agents use the user's signed-in browser safely: ghost tabs leave no history, follow rules Chrome enforces, keep a tamper-evident receipt, and flag prompt injection and extensions hijacking an agent.

## Layout

| File | Role |
|---|---|
| `manifest.json` | Permissions. `management` is optional and requested only from the receipts page. |
| `background.js` | Service worker (ES module): sessions and agents, network rules (declarativeNetRequest session rules scoped by `tabIds`), history erasure, tab lineage and handoffs, the hash-chained receipt log, message handling, extension risk and lockdown. |
| `policies.js` | Presets, trace filters, read-only POST allowlist, risky button words, injection patterns, agent sites. |
| `guard.js` | Content script in ghost tabs and on agent sites (isolated world): logs and blocks clicks and form submissions, injection tripwire, relays `watch.js` reports. |
| `watch.js` | Runs in the page's own world: attributes page-world extension messages and scripted clicks to an extension via the call stack. |
| `popup.*`, `receipt.*`, `ui.css` | The popup and the receipts page. |
| `docs/` | GitHub Pages site: landing page, privacy policy, `llms.txt`, demo GIF. Not shipped in the package. |
| `tests/` | End-to-end tests that drive a real Chrome. |
| `build.py` | Builds `dist/ghost-tab-<version>.zip` for the Chrome Web Store. |

## Run the tests

Both suites start a visible Chrome with a throwaway profile, load the extension unpacked, and drive it over the DevTools protocol. They need Node 18+ and Chrome; set `CHROME=/path/to/chrome` if it isn't found. They use the network (example.com, postman-echo.com, Wikipedia, YouTube).

```sh
node tests/core.test.mjs     # no traces, rules, guard, receipts (28+ checks)
node tests/agents.test.mjs   # agents, handoffs, scripted clicks, sender checks, hash chain, hijack detection, lockdown, delete
```

Each prints `PASS`/`FAIL` lines and exits non-zero on failure. Screenshots go to `tests/out/` (ignored by git). Run both after any change; most bugs here only show up in a real browser.

## Rules to keep

- **Trust only what the browser can verify.** Decide who sent a message by `sender.id`/`sender.url`, never by what a page or message claims. Control messages come only from Ghost Tab's own pages; content scripts may only send `guard-hello`, `guard-event` and `ext-activity`.
- **Never record typed text or message contents.** Field name, kind and character count only; extension IDs and kinds of action only.
- **No network requests of its own, no remote code, no analytics.** The privacy policy (`docs/privacy.html`) promises this; update it if behaviour changes.
- **Every receipt write goes through `appendEvent()`** inside `serial()`, so the hash chain stays valid.
- **Per-tab events go through `onTab()`**: Chrome reports some events twice or out of order.
- **Injected UI lives in a closed shadow root** so pages can't hide or fake it.
- The store summary (`manifest.json` description) must stay at 132 characters or fewer; `build.py` checks.
- Commits use the GitHub no-reply address; never put personal emails or local paths in the repo.
