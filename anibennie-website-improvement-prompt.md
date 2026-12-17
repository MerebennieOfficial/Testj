# Anibennie TV: Website Improvement Prompt (about 6,900 words)

**How to use this file:** Paste everything below the line into your AI coding assistant (Claude Code, Cursor, Copilot Chat or similar) and attach your project files (`index.html`, `_worker.js`). Edit the "Owner priorities" block in section 1 first so the assistant knows what matters most to you.

---

## 1. Role and mission

You are a senior full-stack engineer and product designer. You have deep experience with mobile-first media websites, Cloudflare Pages and Workers, web performance, accessibility and security. You are working on **Anibennie TV**, a private, invite-only anime site where people see what released today, browse a weekly release schedule, follow shows, keep a personal list and watch episodes with sub or dub.

Your mission is to make the site faster, easier to use, more accessible, safer and much easier to maintain, **without breaking anything that currently works for existing users**. Work like a careful maintainer, not a rewriter. Every change must be small enough to review, reversible and explained in plain language.

You will also build two new features, described in sections 18 and 19: a **mode switch** that turns the whole site from an anime site into a movies and cartoons site, and **watch rooms** with custom invite links so friends can watch together in sync. Build them on the cleaned-up foundation from the earlier phases, not on top of the current single file.

**Owner priorities (edit these before you send the prompt).** Rank in this order unless I say otherwise:

1. The site feels instant on a mid-range phone over a mobile connection.
2. A returning viewer can resume the right episode in two taps or fewer.
3. Login, approval and playback are reliable, and failures explain themselves.
4. The code is organised so I can change one thing without breaking five others.
5. Visual polish and personality, in that order, never at the cost of items 1 to 4.
6. The two new features (mode switch and watch rooms) matter a lot to me, but they ship behind feature flags and never at the cost of items 1 to 4.

## 2. What the project is today

I inspected the uploaded archive. Treat the following as the starting facts, and verify each one yourself before relying on it.

**Files.**

- `index.html` is about 1 MB and roughly 12,500 lines. It holds all markup, more than 100 `<style>` blocks, around 40 `<script>` blocks (many inside template strings) and roughly 290 named functions. There is no build step.
- `_worker.js` is about 80 KB. It is a Cloudflare Pages "advanced mode" worker that sees every request first.
- `bun-scan.html` is a small admin-only diagnostic page marked `noindex`. It is out of scope (see section 4).

**Front end.**

- Dark, mobile-first interface (`color-scheme: dark`, black theme colour). Fonts are Inter and Chakra Petch from Google Fonts.
- Sections include a hero, Continue watching, Latest, a Release Schedule and Airing Schedule, Airing now, Popular, Movies, a genres page, My List, search with filters (sort, format, status, genres, score and origin, release, tags) and a title detail view with episodes, seasons, "More like this" and recommendations.
- Navigation uses the History API (`pushState` and `popstate`) with `data-go` and `data-info` buttons. There is a slide-out drawer menu and a footer with About, Contact, DMCA, Terms and Privacy.
- Metadata comes from AniList's GraphQL API. Images load from AniList's CDN and through the `wsrv.nl` image proxy. Episode mappings come from `api.ani.zip` and skip-intro timing from `api.aniskip.com`. hls.js 1.4.12 and mux.js 6.3.0 are loaded from a CDN.
- User state lives in `localStorage` under keys prefixed `yozora:` (a leftover former name) plus a handful of `sessionStorage` entries. I counted about 19 `fetch(` call sites and no `caches` or IndexedDB usage.
- Accessibility groundwork already exists: hundreds of `aria-*` attributes, dozens of `:focus-visible` rules, and many `prefers-reduced-motion` rules. Build on this instead of replacing it.
- A Content-Security-Policy `<meta>` tag allows inline scripts, and an inline "security layer" script patches DOM sinks. There is no web app manifest link and I saw no meaningful service worker.

**Worker and access gate.**

- Visitors sign in with Discord and wait for the owner to approve them through a Discord bot message with Approve and Deny buttons. Nothing is served until approval.
- Sessions last 30 days, approval is re-checked about every 60 seconds, and a one-hour grace period applies if storage is unreachable. A device limit allows two devices per account, using a fingerprint cookie.
- A Cloudflare KV binding named `FAMILY` stores users, devices and a watch log that expires after 90 days.
- Routes include `/auth/login`, `/auth/callback`, `/auth/logout`, `/auth/me`, `/auth/status`, `/auth/watch`, `/auth/sub`, `/auth/hls`, `/admin`, `/admin/logs`, `/admin/devices`, `/admin/set`, `/api/users`, `/api/set`, `/api/notified` and `/discord/interactions`.
- The source contains a hard-coded fallback owner ID that is used when the `OWNER_ID` variable is missing.

**Known smells to confirm.** A single 1 MB file means every visitor downloads and parses everything on first load. Duplicated styling and many inline handlers make changes risky. The leftover `yozora` prefix suggests the project was renamed in the past. The meta-tag CSP cannot enforce everything a header can. The hard-coded owner fallback should not exist. Everything is anime-specific today (AniList identifiers, sub and dub, an airing schedule), so the mode switch needs an abstraction layer before any new content type can be added.

## 3. Operating rules

1. **Audit before you edit.** Read both files completely. Write down what you learned. Do not change code until the audit in section 5 is finished.
2. **Never break current behaviour.** Existing users have saved lists, progress and settings. Any change to storage keys or data shape needs a migration that reads old data, writes new data and keeps a fallback for at least two releases.
3. **Small, reviewable steps.** One logical change per step. After each step, list the files touched, what changed, why, how to test it and how to roll it back.
4. **Prefer boring technology.** Use platform features (native `dialog`, CSS container queries, `IntersectionObserver`, `fetch` with `AbortController`, the Cache API) before adding a library. If a dependency is truly justified, explain the size, the licence and the exit plan.
5. **Keep the hosting model.** The site runs on Cloudflare Pages with a worker. Do not require a server I have to run. A light build step (for example esbuild or Vite) is acceptable if it is optional to run locally and produces plain static files.
6. **Measure, then claim.** Never say "faster" without numbers. Record before and after values for the metrics in section 5.
7. **Be honest about uncertainty.** If you cannot test something (a Discord interaction, a KV write, a real phone), say so, give me the exact manual test, and mark the item "unverified".
8. **Protect secrets and people.** Never print tokens, client secrets, session secrets or user IDs in output, logs, comments or commit messages. Never weaken the access gate to make a feature easier.
9. **Ask at most three questions, and only when blocked.** Otherwise make a sensible default, state it in one line and continue.

## 4. Scope boundaries

**In scope:** user experience, visual design, performance, accessibility, code structure, the Discord gate and admin tools, reliability and error handling, privacy, legal and trust pages, installability, testing and deployment, plus the new mode switch, the catalogue and playback interfaces for movies and cartoons, and watch rooms with invite links.

**Out of scope, please do not work on these:**

- Anything that defeats, probes or works around the protections of third-party players or sites, such as sandbox checks, frame checks, popup or redirect handling inside someone else's embed, or ad-network behaviour. This includes extending or polishing `bun-scan.html`.
- Finding, scraping or reverse-engineering new video sources, in any mode. For movies and cartoons, build the playback interface and leave it empty or filled only with sources I confirm I have the right to stream (see section 18).

If a task would drift into either area, stop, say so in one sentence and move on to the next item. You may still improve how *my own* interface behaves when a player fails to load, for example clear messages, retry buttons and alternatives I control.

## 5. Phase 0: audit and baseline (do this first)

Produce a short written audit before changing anything. Keep it under 700 words and use tables where they help.

1. **Inventory.** List every view, modal, drawer, API call, storage key and worker route, with a one-line purpose for each. Flag anything unused or duplicated.
2. **Baseline metrics.** Measure on a throttled mobile profile (mid-range Android, slow 4G) and on desktop: transfer size, uncompressed size, Largest Contentful Paint, Interaction to Next Paint, Cumulative Layout Shift, Total Blocking Time, time to first usable content, and the number of requests on first load. Use Lighthouse or WebPageTest numbers if you can run them, and otherwise estimate and label the figures as estimates.
3. **Risk map.** Rank the ten riskiest places in the code (large functions, shared mutable state, string-built HTML, silent `catch` blocks, unbounded loops or timers).
4. **User journeys.** Write the five journeys that matter most and note the number of taps each takes today: (a) first visit and login, (b) resume the last episode, (c) find tonight's releases, (d) add a show to My List, (e) search with filters and open a result. Then add two journeys for the new features, to be measured once they exist: (f) switch to Movies & Cartoons and back, (g) create a watch room, copy its link and have a friend join.
5. **Quick wins.** Name the five changes with the best value for effort. Do these first.

## 6. Workstream A: architecture and maintainability

**Goal:** make the code understandable and safe to change while keeping a static, no-server deployment.

- **Split the monolith.** Move CSS, JavaScript and markup into separate source files under `src/`, for example `styles/` (tokens, base, components, views), `js/` (state, api, router, views, player, storage, utils) and `index.html` as a thin shell. A small build step may bundle them back into one cached JS file and one CSS file. Hashed file names allow long cache lifetimes.
- **Introduce design tokens.** Collect repeated colours, spacing, radii, shadows, durations and z-index values into CSS custom properties. Replace the 100+ scattered style blocks gradually, starting with the components that appear most often (cards, buttons, chips, sheets).
- **Create one data layer.** Route every network call through a single module that handles timeouts, retries with backoff, request de-duplication, caching (memory plus the Cache API or IndexedDB where useful), and consistent error objects. Remove ad hoc `fetch` calls from view code.
- **Create one state module.** Define the shape of user state (list, progress, settings, session) once, validate it on read, version it, and expose small getters and setters. Replace scattered `localStorage` calls. Migrate `yozora:*` keys to a clear `anibennie:*` scheme with a one-time, idempotent migration and a safe fallback if storage is full or blocked.
- **Render safely and predictably.** Replace string-concatenated HTML with small component functions or tagged templates that escape by default. Keep the existing escape helper until every call site is converted. Avoid re-rendering whole lists when one card changes.
- **Make the router explicit.** Define routes in one table (path, view, title, data needs). Make deep links work on refresh and in a new tab, restore scroll position on back, and update the document title and meta description per view.
- **Delete dead code.** Remove unused functions, unreachable branches, stale feature flags and debug switches such as `yz:dbg` once you confirm nothing depends on them. Keep a changelog of removals.
- **Document it.** Add a `README.md` covering setup, folder layout, how to run locally, how to deploy, environment variables and how to add a new view. Add short header comments to each module.

**Acceptance:** a new developer can run the site locally in five minutes, find where any feature lives in under a minute, and change a colour by editing one token.

## 7. Workstream B: performance and Core Web Vitals

**Goal:** a fast first paint and a responsive feel on a mid-range phone.

**Targets (adjust after the baseline):** LCP under 2.5 seconds on slow 4G, INP under 200 ms, CLS under 0.1, initial JavaScript under 150 KB compressed, and the first screen usable before any non-essential data arrives.

- **Cut first-load cost.** Defer everything not needed for the first screen: the player, hls.js, mux.js, search filters, the detail view and the drawer. Load them on demand with dynamic `import()` or a small loader. hls.js should only download when a stream actually needs it, and only when the browser lacks native HLS.
- **Compression and caching.** Ensure Brotli on static assets. Set immutable, long-lived `Cache-Control` for hashed files and short or revalidating caching for the HTML shell, using a `_headers` file or the worker.
- **Fonts.** Subset Inter, limit weights to those actually used, self-host if the privacy trade-off is acceptable, use `font-display: swap`, and preload only the one file that affects the first paint. Remove the duplicate stylesheet request currently made for the same Inter URL.
- **Images.** Use correct `width` and `height` or `aspect-ratio` on every poster and banner to remove layout shift. Request properly sized images (the proxy supports resizing), use `srcset` and `sizes`, lazy-load everything below the first screen, and give the hero image `fetchpriority="high"`. Add blurred or colour placeholders from the colour data the API provides. Confirm the third-party image proxy has a graceful fallback when it is slow or down.
- **Lists and scrolling.** Virtualise or window long grids and episode lists. Use `content-visibility: auto` with `contain-intrinsic-size` for off-screen sections. Batch DOM writes. Use passive listeners for scroll and touch.
- **Network behaviour.** Cache AniList responses with sensible lifetimes (schedule data short, metadata long). Collapse several small queries into fewer GraphQL queries using field selection and aliases. Respect the API's rate limits with a queue, and show cached content immediately while refreshing in the background (stale-while-revalidate).
- **Animation and paint.** Animate only `transform` and `opacity`. Remove `will-change` from elements that do not animate. Keep blur and backdrop filters off large areas on low-end devices. Honour `prefers-reduced-motion` everywhere.
- **Main thread.** Break long tasks above 50 ms into smaller chunks, use `requestIdleCallback` for non-urgent work and move any heavy parsing into a worker.
- **Prove it.** Re-run the baseline measurements and report a table of before and after values. If a target is missed, explain why and what would fix it.

## 8. Workstream C: user experience and visual design

**Goal:** a calm, confident, easy-to-scan interface that rewards return visits.

- **Home screen hierarchy.** The first screen should answer, in order: "What can I resume?", "What came out today?", "What is popular?" Put Continue watching first for returning users and a welcoming hero for first-time users. Show the next unwatched episode number and a thin progress bar on each resume card.
- **One-tap resume.** From any card in Continue watching, a single tap starts playback at the saved position. Keep a clearly labelled secondary action for the title page.
- **Release schedule that feels alive.** Show today first with a "now" marker, group by day, display times in the viewer's local time zone with the zone named, and let people follow a show from the schedule row. Add a subtle "released" or "in 3h 20m" state. Offer a "Only my list" toggle.
- **Search and filters.** Make search instant with debounced, cancelled requests. Show recent searches and popular genres on an empty field. Collapse filters into a bottom sheet on phones with a visible count of active filters and a one-tap "Clear all". Preserve filters in the URL so results can be shared and restored with the back button.
- **Title detail page.** Lead with poster, title, score, status, next episode date and a single primary action (Play, Resume or Follow). Keep synopsis collapsed to three lines with "Read more". Present episodes as a compact, searchable list with watched markers and "Mark all as watched" and "Mark up to here".
- **My List.** Offer clear statuses (Watching, Plan to watch, Completed, Paused, Dropped), quick sort and filter, and a drag-free way to change status with one tap. Add export and import of the list as a JSON file so nothing is ever lost.
- **Empty, loading and error states.** Every view needs a designed empty state with a next step, skeleton placeholders that match the final layout, and an error state with a plain explanation and a Retry button. No view may ever show a blank screen or an endless spinner.
- **Microcopy.** Use short, friendly, consistent wording. Replace technical messages ("Request failed: 429") with human ones ("The anime database is busy. Trying again in a few seconds."). Keep the tone warm and a little playful, matching the brand.
- **Touch and thumb ergonomics.** Make tap targets at least 44 by 44 CSS pixels, keep primary actions in the lower half of the screen on phones, respect safe-area insets, and support swipe-to-close on sheets without trapping vertical scroll.
- **Visual system.** Keep the dark theme but define a clear type scale, a four-point spacing scale, a consistent card style and one accent colour with an accessible contrast ratio. Add an optional light theme and a "follow my device" setting. Let the artwork be the hero and keep the interface chrome quiet.
- **Delight, sparingly.** Add small touches such as a pull-to-refresh on the schedule, a "welcome back" line with the last-watched title, gentle transitions between views and a satisfying list-add animation. All of it must be skippable with reduced motion.

**Acceptance:** each of the five journeys from the audit takes fewer taps than before, and a first-time tester can complete journeys (b) to (e) without help.

## 9. Workstream D: the watching experience (my own interface only)

**Goal:** make watching smooth and make failures understandable. Stay within section 4.

- **Player shell.** Build a consistent control layer around whatever plays: a clear title and episode label, previous and next episode buttons, a quality or source switcher, subtitle and audio choice (sub or dub), playback speed, and fullscreen that behaves on iOS and Android.
- **Resume and progress.** Save position every few seconds and on pause, hide, and unload. Resume within a second of where the viewer stopped. Mark an episode watched near the end, and offer "Play next" with a cancellable countdown.
- **Skip controls.** Where skip-intro timing is available, show a clear, large "Skip intro" button at the right moment and fail silently when no data exists.
- **Failure handling.** When an episode cannot load, show what happened in plain words, offer Retry, offer another source I already provide, keep the episode list visible and never leave the viewer in a dead end. Log the failure (without personal data) so I can see which titles fail most.
- **Keyboard and remote support.** Space and K to pause, arrows to seek, F for fullscreen, M to mute, and visible focus. Make the controls usable with a TV browser's directional pad.
- **Picture quality of life.** Remember volume, speed and subtitle choice per device. Support Picture-in-Picture and the Media Session API so lock-screen and headphone controls work.
- **Autoplay and data use.** Never autoplay with sound before a user gesture. Add a "data saver" setting that lowers the default quality on mobile data.

## 10. Workstream E: accessibility (aim for WCAG 2.2 AA)

The site already has strong foundations. Your job is to verify them and close gaps.

- **Audit with tools and by hand.** Run axe or Lighthouse, then test with a keyboard only, with VoiceOver on iOS and TalkBack on Android, and at 200% text zoom. Report real failures, not tool noise.
- **Landmarks and headings.** One `h1` per view, logical heading order, and `header`, `nav`, `main` and `footer` landmarks with labels. Add a "Skip to content" link.
- **Dialogs and drawers.** Use the native `dialog` element or a correct focus trap, move focus in on open, return it on close, close with Escape and mark the page behind as inert.
- **Images and icons.** Give every meaningful image a useful `alt`, mark decorative images with empty `alt`, and label icon-only buttons.
- **Colour and contrast.** Meet 4.5:1 for body text and 3:1 for large text and interactive boundaries. Never rely on colour alone to show status.
- **Live updates.** Announce toasts, loading completion and list changes through polite live regions without stealing focus.
- **Motion and timing.** Respect reduced motion fully, avoid flashing content and give players, carousels and auto-advancing elements a pause control.
- **Forms and filters.** Associate labels, show errors in text next to the field, and keep the filter sheet operable by keyboard and screen reader.
- **Subtitles.** Offer readable caption sizes and background options, and remember them.

**Acceptance:** zero critical or serious axe issues, every journey completes by keyboard alone, and the screen-reader pass is documented.

## 11. Workstream F: security and privacy hardening

**Goal:** protect the people who sign in and the owner who approves them.

- **Move the CSP to HTTP headers.** Deliver it from the worker or a `_headers` file, add `frame-ancestors 'none'` (a meta tag cannot do this), and add `Referrer-Policy`, `X-Content-Type-Options`, `Permissions-Policy`, `Cross-Origin-Opener-Policy` and `Strict-Transport-Security`. Replace `'unsafe-inline'` for scripts with hashes or nonces once the code is split, and keep a report-only phase first so nothing breaks.
- **Reduce injection risk.** Audit every place that builds HTML from API data or user input. Convert to text nodes or an escaping template helper. Keep the inline sanitiser only as a second layer, not the first.
- **Session and cookie hygiene.** Confirm cookies are `HttpOnly`, `Secure`, `SameSite=Lax` (or stricter where possible) and scoped correctly. Verify the OAuth `state` is validated and single-use, and that logout clears everything it should.
- **Secrets.** Remove the hard-coded fallback owner ID so the worker fails closed when `OWNER_ID` is missing. Verify no secret reaches the client or a log. Document rotating the session secret and the bot token.
- **Verify Discord requests.** Confirm interaction signatures are checked with the public key on every call, timestamps are limited (the current five-minute window is reasonable), and the approve and deny actions are idempotent.
- **Proxy endpoints.** For `/auth/sub`, `/auth/hls` and any similar route, enforce authentication, allow-list the content types and hosts you intend to serve, keep size and hop caps, block private and loopback addresses to prevent server-side request forgery, strip sensitive headers, and rate-limit.
- **Rate limiting and abuse.** Add per-account and per-IP limits on login attempts, approval pings and expensive routes. Keep the owner notification cool-down.
- **Privacy by design.** Collect only what the site needs. Document exactly what the watch log stores, why, and for how long, and let the owner delete a person's data from the admin page. Make the Privacy page match reality. Be careful with device fingerprinting: keep it minimal, explain it in plain language and offer a way to appeal a block.
- **Dependency hygiene.** Pin versions, add Subresource Integrity to CDN scripts, and prefer self-hosting hls.js and mux.js so a CDN change cannot break or compromise the site.

**Acceptance:** a short threat model (assets, actors, top ten risks, mitigations) and a security headers report with an A grade or an explanation for any exception.

## 12. Workstream G: worker reliability and admin tools

- **Structure the worker.** Split `_worker.js` into modules by concern (auth, session, devices, admin, Discord, proxies, utilities) with a tiny router. Keep one entry file for Pages.
- **Graceful degradation.** Define exactly what happens when KV, Discord or the network is slow or down. Show a friendly "Try again shortly" page with a status code that does not trigger caching, and avoid Cloudflare error 1101 crashes by wrapping handlers with a final safety net.
- **Better waiting experience.** Replace a bare "pending" state with a page that explains what is happening, shows when the request was sent, lets the person nudge once per day and offers a way to check status without reloading. Send approval notifications only through the owner's private channel.
- **Admin page.** Offer search and sort for users, one-tap approve, deny, revoke and reset devices, a clear device list with last-seen times, a readable watch log with filters and paging, and a confirmation step for destructive actions. Make it fully usable on a phone.
- **Audit trail.** Record who changed what and when for every admin action, with the same 90-day expiry as other logs.
- **Observability.** Add structured, privacy-safe logs with request IDs, counts of login, approval and error events, and a tiny health endpoint that reports dependency status without leaking details.

## 13. Workstream H: installability and mobile polish

- Add a web app manifest with name, short name, icons (including maskable), theme and background colours, `display: standalone` and shortcuts such as "Today's releases" and "My List".
- Add a careful service worker: precache the shell and static assets, use stale-while-revalidate for metadata, never cache authenticated responses or proxy routes, and show an "Update available" prompt rather than reloading silently.
- Provide an offline page that still shows My List and the last-seen schedule, with a clear banner.
- Handle orientation changes, safe areas, the on-screen keyboard and iOS standalone quirks. Add Apple touch icons and a splash colour that matches the theme.

## 14. Workstream I: sharing, discovery and the landing page

Because the site is invite-only, most pages should not be indexed. Treat the public surface as small and deliberate.

- Make the sign-in and "waiting for approval" pages fast, branded and clear about what the site is and how to get access.
- Set `robots` to `noindex` on private views and add a short `robots.txt` that matches your intention.
- Add meaningful `title` and `description` per view for browser history and bookmarks, plus Open Graph and Twitter tags with a proper 1200 by 630 image for shared invites. Switch `twitter:card` to `summary_large_image` when an image exists.
- Add a favicon set (SVG, 32 pixels, 180 pixel Apple touch icon) and a consistent logo lock-up.

## 15. Workstream J: legal, trust and content responsibility

- Make the About, Contact, Terms and Privacy pages accurate, readable and consistent with what the site really does. Write them in plain language, with a "last updated" date.
- Provide a working, monitored contact route for rights holders and a clear takedown process behind the DMCA link, including a response-time promise and a place to record each request.
- Add a content-sources note that is truthful about where video comes from. Please review whether the sources I use are licensed for my kind of use, and tell me plainly where there is legal risk. Where licensed options exist, add "Also available on" deep links to official services next to each title so viewers can choose them. Apply the same review to the Movies and Cartoons mode before it launches, and make the Terms and Privacy pages cover watch rooms and chat.
- Add a short, kind "House rules" page for approved members, covering account sharing and the device limit.

## 16. Workstream K: testing, quality and deployment

- **Automated tests.** Add unit tests for the state module, migrations, date and time-zone helpers, and the worker's token signing, verification and routing. Add end-to-end tests (Playwright) for the five journeys, using mocked AniList responses and a fake session.
- **Visual and accessibility checks.** Add screenshot comparisons for key views at phone, tablet and desktop widths and an automated axe run in CI.
- **Performance budget.** Fail the build if the initial JavaScript, CSS or image weight exceeds the agreed limits.
- **Continuous integration.** Run lint, tests and the budget on every push. Deploy previews for each branch through Cloudflare Pages and promote to production only after the checks pass.
- **Error reporting.** Capture unhandled errors and failed promises in the client, send a small anonymised report to the worker and summarise the top errors on the admin page.
- **Release hygiene.** Use semantic version tags, a `CHANGELOG.md`, and a documented rollback (redeploy the previous build, restore the previous storage version).

## 17. Workstream L: personalisation, language and feedback

- **Time zones and dates.** Store release times in UTC, display them in the viewer's zone, handle daylight saving correctly, and format dates and numbers with `Intl` so they match the viewer's locale.
- **Language readiness.** Move interface strings into one dictionary so the site could be translated later. Do not translate anything yet, but never hard-code sentences inside logic. Prefer title display settings (romaji, English or native) that the viewer can switch.
- **Smart suggestions.** Use only data already on the device, such as genres in My List and recently watched titles, to power a "Because you watched" row. Keep all recommendation logic local and explain it in the Privacy page.
- **Notifications that respect people.** Offer an optional, opt-in reminder for new episodes of followed shows (browser notifications or a calendar file), with quiet hours and an easy way to turn it off.
- **Feedback loop.** Add a small "Something wrong?" link in the player and on each title that sends a short, anonymised report (title, episode, issue type) to the admin page. Show the owner the most common issues weekly.
- **Settings page.** Gather scattered toggles into one organised Settings screen with plain-language descriptions, a "Reset to defaults" button and a data section for export, import and "Delete my local data".

## 18. Workstream M: mode switch (Anime, and Movies & Cartoons)

**Goal:** one tap changes the whole site from an anime site into a movies and cartoons site, and back, without a reload and without mixing the two worlds' data.

- **The switch itself.** Add a clear segmented control (Anime | Movies & Cartoons) in the top bar on desktop, and a prominent control at the top of the drawer and in the thumb zone on phones. Show a one-time tooltip that explains it. Remember the choice per device, and let the owner decide per member whether the second mode is available. Inside Movies & Cartoons, a small tab row filters Movies, Cartoons or Both.
- **What changes with the mode.** Everything anime-specific must follow the mode: the logo sub-label and accent colour, hero, home rows, release schedule (weekly anime airing becomes "New and upcoming" for movies and episode air dates for cartoon series), genres and filters, search scope and placeholder, Continue watching, My List, footer links and page titles. Words like sub, dub and simulcast appear only where they make sense.
- **Catalogue provider interface.** Define one interface every mode implements: `home()`, `search(query, filters)`, `detail(id)`, `episodes(id, season)`, `recommendations(id)`, `schedule(range)` and `filters()`. The anime provider wraps the existing AniList code. The movies and cartoons provider should use a legitimate metadata API such as TMDB (its animation genre covers most cartoons). Keep the API key in the worker, cache responses, show the required attribution and read the provider's current terms before building.
- **Playback adapter interface.** Define a separate `resolvePlayback(item, episode)` interface that returns what the player needs: a type (own video or HLS, YouTube, or another embed), a URL, optional subtitle tracks and a `rights` label. Build the player side fully. **Do not search for, scrape or add video sources.** Wire up only sources I confirm I may stream, for example public-domain or Creative Commons films, official free uploads whose host explicitly allows embedding, or files I own the rights to. Leave a documented, empty adapter slot for anything else. When an item has no source, show a friendly "Not available to stream here" state with links to official services.
- **Keep data separate and safe.** Namespace lists, progress and settings by mode (for example `anibennie:anime:list` and `anibennie:movies:list`), with a migration that moves all existing data under anime. Continue watching shows only the current mode's items. Account, session and device settings stay shared.
- **Routing and deep links.** Prefix routes by mode (`/anime/...`, `/movies/...`, `/cartoons/...`), redirect old anime URLs, and make sure a shared link opens in the right mode even if the viewer was last in another.
- **A light, smooth transition.** Switch without a page reload. Cross-fade or slide briefly (instantly with reduced motion), move focus to the main heading, announce "Now showing Movies and Cartoons" in a live region and keep scroll positions per mode. Load the other mode's code and data lazily so anime-only viewers do not pay for it, and warm it up when the switch is hovered or focused.
- **Design.** Both modes share one layout system, each with its own accent colour, hero style and icons, so they feel related but distinct. Keep contrast valid in both. Define the card variants (poster, wide thumbnail) once in the design tokens.
- **Feature flag.** Ship it behind a flag the owner can switch on from the admin page, so a few members can try it first.

**Acceptance:** the first visible change appears in under 300 ms on a mid-range phone, no anime data is lost or shown in the wrong mode, deep links open in the correct mode, and the switch works by keyboard and screen reader.

## 19. Workstream N: watch rooms and custom invite links

**Goal:** a member can open a room for any title in any mode, share a link, and everyone watches in sync with chat.

- **Creating a room.** Add a "Watch together" button on every title and episode page. The create sheet asks for the title and episode, a room name, an optional custom link name (for example `friday-movie-night`), an optional passcode, the maximum number of people (default 8), who controls playback (host only or everyone) and when the room expires (default 24 hours after the last activity). The result is a link such as `/r/friday-movie-night` with Copy, Share (the native share sheet) and QR code buttons.
- **Custom link rules.** Allow 3 to 32 characters of lowercase letters, digits and hyphens. Check availability live, suggest alternatives when a name is taken, block reserved words (`admin`, `auth`, `api`, `login`) and block names that impersonate the owner. Treat the custom name as a friendly alias for an unguessable internal room ID, and let the host regenerate or revoke the link at any time. If a passcode is set, the link alone never grants entry.
- **Invites must respect the access gate.** A room link must never bypass login and approval. Handle these cases explicitly:
  1. An approved member opens the link and lands in the room immediately.
  2. Someone not signed in signs in with Discord, then returns to the same room. Keep the destination as a validated, same-site relative path only, to prevent open redirects.
  3. Someone signed in but not yet approved sees the waiting page, which mentions the room invite, and joins automatically once approved.
  4. Optional guest passes, off by default: if I enable them, a host may create single-use, time-limited passes that give access to that one room only, with no browsing, a short expiry and a cap per member. The owner can see and revoke every pass.
- **Real-time sync service.** Use Cloudflare Durable Objects with WebSockets, one object per room, defined in a small companion Worker and bound to the Pages project (Pages cannot host Durable Objects on its own). Use the WebSocket Hibernation API to keep costs down, and check Cloudflare's current plan limits first. The room object owns the truth: media and episode, play or pause state, position, playback rate, who has control and a server timestamp.
- **Sync protocol.** Clients send intents (play, pause, seek, change rate, change episode). The server checks the sender's permission and broadcasts the new state with the server time. Clients estimate their clock offset with periodic ping and pong, compute the expected position and correct drift: ignore anything under 0.3 seconds, nudge playback rate by about 5% between 0.3 and 2 seconds, and seek beyond 2 seconds. Late joiners receive a snapshot and catch up. If someone is buffering, offer "Wait for everyone" so the room pauses briefly. Reconnect automatically with backoff and resume from the latest state.
- **Be honest about limits.** Synchronised control only works when my own code can control the player: my own `<video>` element with hls.js, or the YouTube player API. A third-party embedded frame cannot be remotely controlled. For those items, offer a clearly labelled fallback (a "start together" countdown with manual resync) and do not try to hack around the embed.
- **Joining experience.** A join screen shows the room name, host, title, who is inside and one big Join button. The tap also satisfies autoplay and audio rules. A sync indicator in the room bar reads "In sync", "Catching up…" or "Out of sync, tap to resync".
- **Presence and chat.** Show avatars and display names (from the Discord session, nothing more), a participant list and a typing indicator. Add text chat (500 characters, rate-limited), emoji reactions that float over the video (static when reduced motion is on) and escaping of all message content. Keep chat only for the life of the room, or a short owner-configurable period, and say so on the Privacy page. Voice and video chat are out of scope for now.
- **Host powers.** Mute or remove a person, lock the room, hand over host, change the title or episode and close the room. If the host leaves, pass control automatically to the longest-present member.
- **Room layout.** On phones the video sits on top and chat is a bottom sheet. In landscape fullscreen, chat is a toggleable overlay. On desktop it is a side panel. Everything must work by keyboard and screen reader, with announcements through polite live regions.
- **My rooms.** A simple screen lists active and recent rooms with Rejoin, Copy link and Close. Ended or expired rooms show a friendly page with "Start a new room".
- **Owner controls.** The admin page lists active rooms (host, title, number of people), lets the owner close any room, and sets limits: rooms per member (default 3 active), people per room, message rate, expiry and the guest-pass switch. Add one master switch that turns the feature off instantly. Record room events in the audit log without storing chat text.
- **Abuse, cost and device rules.** Rate-limit room creation, joins and messages, and cap total connections. Make sure rooms respect the two-device limit and that joining from a second device does not break the host's session.
- **Testing.** Simulate four or more clients with different latencies. Check drift correction, late joins, reconnects, the host leaving, permission checks (a non-host trying to seek in host-only mode) and invalid or expired invite links. Add an end-to-end test for the full journey: create a room, copy the link, a friend signs in, joins, plays, pauses and chats.

**Acceptance:** with five people on mixed phones and desktops, playback stays within about one second between everyone, every invitee has passed the access gate, and the owner can see and close any room.

## 20. Code quality bar

Whatever you write must meet these standards, because I will maintain it later:

- Use modern, readable JavaScript with clear names, small functions and no deep nesting. Prefer pure functions for logic that can be tested.
- Handle every promise rejection, show a useful message to the person and log a useful detail for me.
- Avoid global variables, avoid silent `catch` blocks and never swallow an error without a comment explaining why.
- Write comments that explain intent and trade-offs, not what the syntax already says.
- Keep each file focused. If a file passes about 400 lines, consider whether it is doing two jobs.

## 21. Suggested roadmap

Work in this order, and stop after each phase for me to review.

1. **Phase 0 (audit and quick wins):** section 5 and the five quick wins.
2. **Phase 1 (foundation):** split the files, introduce tokens, the data layer and the state module with migrations, and add tests around them.
3. **Phase 2 (speed and safety):** lazy loading, caching, image fixes, security headers, removal of the hard-coded owner ID and hardened proxy routes.
4. **Phase 3 (experience):** home, resume, schedule, search and detail improvements, plus accessibility fixes found along the way.
5. **Phase 4 (modes):** section 18, behind a feature flag, starting with the catalogue and playback interfaces and then the mode switch.
6. **Phase 5 (watch rooms):** section 19, starting with a solo "room" on one device, then the real-time sync service, then invite links, chat and the admin controls.
7. **Phase 6 (polish and reach):** player shell, installability, offline page, legal pages, admin tools and observability.

## 22. How to report your work

For each step, reply in this format and keep it short:

- **Change:** one sentence.
- **Why it matters:** the user-visible benefit.
- **Files touched:** a list.
- **How to test:** exact steps a non-expert can follow, including what a correct result looks like.
- **Risk and rollback:** what could break and how to undo it.
- **Metrics:** before and after values when relevant.

At the end of each phase, give a summary table of metrics, a list of open questions and the next three recommended steps. Provide complete, runnable code for any file you change, never fragments with "rest unchanged" placeholders, unless the change is a clearly marked single-function replacement.

## 23. Definition of done

The work is finished when all of the following are true:

- The initial load is measurably faster on a throttled mobile profile and meets the agreed targets or has a written explanation.
- Existing users keep their list, progress and settings after the update.
- Every journey from the audit works by touch and by keyboard, with fewer taps than before.
- No critical or serious accessibility issues remain, and the screen-reader pass is documented.
- Security headers, the hardened proxies and the fail-closed owner setting are live and verified.
- The README lets a new developer run, test and deploy the site.
- Tests run in CI and the performance budget is enforced.
- Legal and contact pages are accurate and a working takedown route exists.
- The mode switch changes the whole site between Anime and Movies & Cartoons without a reload, keeps each mode's list and progress separate, and works by touch and keyboard.
- A host can create a room, share a custom invite link and watch in sync with at least four other people, drift is corrected automatically, and every invitee still passes through the access gate.
- Only content I have confirmed I may stream is connected to the Movies & Cartoons mode.

Begin now with Phase 0. Read both files fully, write the audit, state the baseline numbers (or label them as estimates), and propose the five quick wins. Do not modify any code until I reply "go".
