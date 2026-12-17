# Phase 0 Audit (Anibennie TV)

Date: 2026-03-13 (local). Source inspected: `index.html`, `_worker.js`, `bun-scan.html` from `anibeann.zip`. Measurements below are **estimates from static inspection** (no live Lighthouse run in this environment); each is labeled.

## 1) Inventory (summary)

| Area | What exists | Notes |
|---|---|---|
| Front-end file | `index.html` ~1,071,821 bytes / 12,533 lines | Single-file app: markup + 101 `<style>` blocks + 42 `<script>` blocks + ~293 named functions. No build step. |
| Worker | `_worker.js` ~77,226 bytes / 1,290 lines | Cloudflare Pages advanced-mode worker; sees every request first. |
| Admin diagnostic | `bun-scan.html` 6,112 bytes | `noindex`. Out of scope (third-party embed/popup behavior). Not modified. |
| Main views/sections (ids) | `hero`, `latest`/`latestAll`, `sched`/`yz-schedule-v4`, `sideLists` (Airing now/Popular/Movies), `dPanel` (genre), `mylist-v2`, detail overlay `detailOv`/`yz-detail*`, player `yz-player*`/`watchSlot`, drawer `drawer`, search `yz-search*`, toast `toast` | Many "v2/v3/fix" IDs indicate layered iterations. |
| Navigation | History API (`data-go`, `data-info`), drawer menu, footer links (About/Contact/DMCA/Terms/Privacy) | Client-side routing; deep-link/refresh behavior needs verification. |
| Data sources (network) | AniList GraphQL (`https://graphql.anilist.co`), `api.ani.zip` mappings, `api.aniskip.com` skip times, image proxy `wsrv.nl`, fonts Google Fonts, hls.js/mux.js CDN, Clover watch endpoint (`${CLOVER}/api/watch/...` / `api.aniclover.cc`) | ~19 `fetch(` sites in HTML (static count) + ad hoc calls; no single data layer/cache. |
| Player | hls.js 1.4.12 + mux.js 6.3.0 (CDN), 14 `<iframe>` occurrences, custom player scripts | hls.js/mux.js loaded eagerly (cost on first load). |
| Client storage keys | `yozora:*` (v2/prog3/fol/recent/schf/scn2/scn3/rate/vol/qmax/q4k/auto/upscale/glass/theme/lazy/subtrack/subpos/api/shield-relaxed/pxoff/alidx), `ab:intro`, `ab:kick`, `wl-tip-x`, session `yz:dbg`, `yz:hlsrelay` | "yozora" is legacy brand prefix; migration needed before rename. |
| Worker routes | `/auth/login`, `/auth/callback`, `/auth/logout`, `/auth/me`, `/auth/status`, `/auth/peek`, `/auth/watch`, `/auth/sub`, `/auth/hls`, `/admin`, `/admin/logs`, `/admin/devices`, `/admin/set`, `/api/users`, `/api/set`, `/api/notified`, `/discord/interactions` (+ pages.dev redirect) | Auth/device-limit/watch-log/proxy/admin logic in one file. |
| Worker env/bindings | `ASSETS`, `FAMILY` (KV), `DISCORD_CLIENT_ID/SECRET/BOT_TOKEN/PUBLIC_KEY`, `SESSION_SECRET`, `OWNER_ID`, `LOG_CHANNEL_ID` | `OWNER_ID` had a hard-coded fallback default (security smell). |
| Security (before) | CSP meta (allows `'unsafe-inline'` scripts/styles), inline DOM sanitizer, cookies `HttpOnly; Secure; SameSite=Lax`, HMAC-signed session, Discord signature verification, rate/size caps on some routes | Missing header-delivered CSP/frame-ancestors/referrer-policy/COOP; no SRI; asset responses private/no-cache but missing some headers. |

## 2) Baseline metrics (ESTIMATES, static inspection)

| Metric | Mobile slow-4G (est.) | Desktop (est.) | Evidence |
|---|---:|---:|---|
| HTML transfer (Brotli assumed) | ~180-260 KB | ~180-260 KB | 1,071,821 B uncompressed single HTML; typical Brotli 4-6x. |
| Uncompressed HTML | 1,071,821 B | 1,071,821 B | File size. |
| Initial JS (inline, uncompressed) | ~500-700 KB (est.) | same | 42 script blocks / 293 funcs embedded; no splitting. |
| Initial CSS (inline, uncompressed) | ~200-350 KB (est.) | same | 101 style blocks embedded. |
| Requests on first load (est.) | 12-20+ | 12-20+ | HTML + font CSS/files + hls.js + mux.js + AniList/metadata/images (varies). |
| LCP | ~3.5-6.0 s (est.) | ~1.5-2.5 s | Large HTML parse+inline JS + hero image/font; no measured run. |
| INP | ~200-400 ms risk (est.) | ~100-200 ms | Big main-thread parse/long tasks likely. |
| CLS | 0.05-0.2 risk (est.) | 0.02-0.1 | Images/sections may shift; some width/height handling exists but not audited. |
| TBT | ~600-1500 ms (est.) | ~150-400 ms | Large inline script parse/eval. |
| Time to first usable content | ~3-5 s (est.) | ~1-2 s | Blocked by monolithic document + fonts + data. |

How to measure for real: Chrome DevTools > Lighthouse (Mobile, Slow 4G) / WebPageTest; record LCP/INP/CLS/TBT/transfer/requests.

## 3) Risk map (top 10)

| Rank | Risk | Why |
|---:|---|---|
| 1 | Monolithic `index.html` (1 MB, 293 funcs) | Any edit can regress unrelated UI; hard to test/review. |
| 2 | Duplicated/overlapping UI versions ("v2/v3/fix" blocks) | Dead/conflicting CSS/JS increases regressions and size. |
| 3 | Ad hoc global mutable state + scattered storage | Progress/list corruption risk; migration bugs. |
| 4 | Inline handlers / string-built HTML in places | XSS/injection surface (partly mitigated by in-page sanitizer). |
| 5 | Silent/blank error states possible in data/player flows | User sees dead end; hard to diagnose. |
| 6 | Eager third-party scripts (hls.js/mux.js) | Main-thread/network cost even when not watching. |
| 7 | CSP meta only + `'unsafe-inline'` | Weaker than header CSP; no frame-ancestors. |
| 8 | Hard-coded owner fallback (`DEFAULT_ADMIN_ID`) | Unsafe default; should fail closed (fixed in this pass). |
| 9 | Proxy endpoints (`/auth/sub`, `/auth/hls`) | SSRF/abuse risk if allowlist/caps drift (needs careful review). |
| 10 | No automated tests / no CI / no perf budget | Regressions ship silently. |

## 4) User journeys (baseline tap counts, ESTIMATES)

| Journey | Est. taps today | Friction |
|---|---:|---|
| (a) First visit & login | 3-5 (open -> Sign in -> Discord authorize -> wait/approved) | Waiting state clarity depends; cold load heavy. |
| (b) Resume last episode | 2-3 (open/home -> Continue watching card -> play) | Acceptable if resume card is prominent; cold load hurts. |
| (c) Find tonight's releases | 2-4 (open -> schedule/scroll -> title) | Schedule exists but dense; timezone clarity to verify. |
| (d) Add show to My List | 3-4 (open title -> add/follow -> confirm) | Needs one-tap feedback. |
| (e) Search with filters and open result | 4-7 | Filters/sheets heavy on mobile. |
| (f) Switch Anime <-> Movies & Cartoons | N/A (not built) | Requires new mode abstraction + feature flag. |
| (g) Create watch room, copy link, friend joins | N/A (not built) | Requires Durable Object service + access-gated invites. |

## 5) Quick wins (best value/effort)

1. **Remove duplicate Inter font stylesheet request** (safe, small). *Done.*
2. **Deliver security/robots headers from worker + `_headers`** (CSP frame-ancestors, Referrer-Policy, nosniff, COOP/Permissions-Policy, noindex) and keep meta CSP aligned. *Done.*
3. **Fail closed when `OWNER_ID` missing** (remove hard-coded fallback). *Done.*
4. **Add manifest + icon + robots.txt + offline page + conservative SW** (installability/offline shell, no auth/proxy caching). *Done (conservative).*
5. **Add skip link + main landmark + small a11y/UX guardrails**. *Done (minimal, non-breaking).* 

## What was changed in this pass (safe quick wins)

- Working copy created: `anibeann-improved/`.
- `index.html`: removed duplicate Inter stylesheet (kept preload + noscript fallback); fixed `lang="en"`; normalized title; added description/robots/referrer/theme-color/manifest/apple-touch-icon metadata; added skip-to-content link and `main` landmark; added conservative SW registration.
- `_worker.js`: removed hard-coded owner fallback and now fails closed when `OWNER_ID` is missing/invalid; added/strengthened security headers (HSTS, nosniff, Referrer-Policy, COOP, X-Frame-Options, Permissions-Policy); serves `/robots.txt`; adds header CSP with `frame-ancestors 'none'` for HTML responses; marks responses `noindex,nofollow,noarchive`.
- Added `_headers`, `robots.txt`, `manifest.webmanifest`, `sw.js`, `offline.html`, `icon.svg`, `README.md`, `CHANGELOG.md`, `AUDIT.md`.
- `bun-scan.html` left unchanged (out of scope).

## Not done / next (needs review or real environment)

- Real Lighthouse/WebPageTest baseline (this pass uses static estimates only).
- Full monolith split/build pipeline, token consolidation, unified data/state layer, router table, and migration of `yozora:*` -> `anibennie:*` (Phase 1) - high regression risk without tests.
- Lazy-load hls.js/mux.js/player code on demand, image sizing/lazy-loading audit, AniList query/caching layer (Phase 2/3).
- Full WCAG 2.2 AA audit with axe + keyboard + VoiceOver/TalkBack (Phase 3/10).
- Proxy SSRF allowlist hardening and nonce/hash CSP migration after script extraction (Phase 2/F).
- Movies & Cartoons mode (Phase 4): needs TMDB key/terms review and **only licensed/confirmed sources**; no unlicensed sources wired.
- Watch rooms (Phase 5): needs a Cloudflare Durable Object worker/binding (Pages cannot host DOs directly), WebSocket hibernation plan check, and real multi-client testing.
- Automated tests/CI/perf budget (Phase 6).

## Manual verification checklist

1. Deploy to a Cloudflare Pages preview with required env vars including numeric `OWNER_ID`.
2. Confirm missing `OWNER_ID` shows setup/fail-closed page (not silent fallback).
3. Sign in with Discord, confirm pending/approved flow unchanged.
4. Load home on mobile; confirm no layout break from skip link/main wrapper.
5. Check response headers include CSP `frame-ancestors 'none'`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`.
6. Confirm `/robots.txt` returns `Disallow: /` and HTML has `X-Robots-Tag: noindex,nofollow,noarchive`.
7. Confirm offline page appears when network is disabled after first load (only shell/offline cached).
