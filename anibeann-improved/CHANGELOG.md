# Changelog

## 2026-03-13 - Phase 0 audit + safe quick wins
- Added `AUDIT.md` with inventory, estimated baseline, risk map, journeys, and quick wins.
- Removed duplicate Inter font stylesheet request in `index.html` (kept preload + noscript fallback).
- Added basic metadata/accessibility improvements: `lang="en"`, description/robots/referrer, manifest link, skip link, main landmark.
- Added conservative PWA/offline shell files: `manifest.webmanifest`, `sw.js`, `offline.html`, `icon.svg`, `robots.txt`, `_headers`.
- Hardened worker: fail closed when `OWNER_ID` is missing/invalid (removed hard-coded fallback), strengthened security headers, added `robots.txt` handling, added header CSP with `frame-ancestors 'none'` for HTML.
- No storage-key migration in this pass (existing `yozora:*` data untouched).

## Not included
- No full monolith split/build system.
- No mode switch / Movies & Cartoons data source wiring.
- No watch rooms / Durable Object.
- No automated tests/CI yet.
