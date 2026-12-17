# Anibennie TV (improved working copy)

This folder is a safe, reviewable working copy based on `anibeann.zip` plus Phase 0 audit and quick-win hardening.

## What this is
- Cloudflare Pages static site (`index.html`) protected by an advanced-mode worker (`_worker.js`).
- Private/invite-only: Discord login + owner approval + device limit.
- `bun-scan.html` is an admin diagnostic page (out of scope for feature work).

## Run locally (basic)
You need Cloudflare Wrangler for the full worker+assets flow.

1. Install Wrangler (Node 18+): `npm i -g wrangler`
2. Create/set required bindings/secrets (see below).
3. Run: `wrangler pages dev .`

Notes: real Discord OAuth, KV, and interaction verification need real Cloudflare/Discord config. Static-only preview will not exercise auth.

## Deploy (Cloudflare Pages)
- Deploy this folder as a Pages project with advanced mode worker (`_worker.js`).
- Ensure bindings/vars are configured before first use.

## Required environment variables / bindings
- `FAMILY` (KV binding) - users/devices/watch log
- `DISCORD_CLIENT_ID`
- `DISCORD_CLIENT_SECRET`
- `DISCORD_BOT_TOKEN`
- `DISCORD_PUBLIC_KEY`
- `SESSION_SECRET` (long random secret)
- `OWNER_ID` (**required**, numeric Discord user ID) - worker fails closed if missing
- `LOG_CHANNEL_ID` (optional but recommended)

## What changed in this pass
See `AUDIT.md` and `CHANGELOG.md`. Quick wins only; no major rewrite.

## Manual test checklist
- Missing/invalid `OWNER_ID` => setup/fail-closed page.
- Discord login -> pending -> approve/deny flow works.
- `/robots.txt` returns `Disallow: /`.
- HTML responses include security headers and CSP `frame-ancestors 'none'`.
- Home page loads; skip-link appears on keyboard focus; no obvious layout regression.
- Offline: after first load, disable network and reload; offline page appears.

## Rollback
Redeploy previous build. This pass does not migrate stored user data keys.
