// Anibennie gate v3: Discord login + owner approval.
// New people sign in with Discord, then wait. The bot DMs the owner with Approve / Deny
// buttons. Nothing from the site is sent until the owner approves.
// Runs as a Cloudflare Pages "advanced mode" worker, so it sees every request first.

const DISCORD = "https://discord.com/api/v10";
const COOKIE = "ab_session";
const STATE_COOKIE = "ab_state";
const SESSION_DAYS = 30;       // how long a login lasts
const RECHECK_SECONDS = 60;    // approval is re-checked this often (revoking takes effect within about this + KV delay)
const GRACE_SECONDS = 3600;    // if storage is unreachable, recently approved people stay in this long
// Device limit: one Discord account may only be used on this many devices. 1 = strictly one device, 0 = check switched off.
// The owner can clear a person's devices from the /admin page or with the "Reset devices" button in Discord.
const DEVICE_LIMIT = 2;
const FP_COOKIE = "ab_fp";     // the browser's device fingerprint (set by the "checking this device" page)
const DEVICE_TOUCH_SECONDS = 21600; // "last seen" on a device is refreshed at most this often
// Who gets the approval DMs and can approve. OWNER_ID must be set; fail closed if missing/invalid.
const DEFAULT_ADMIN_ID = "";
let ADMIN_ID = "";
const WATCH_DEDUPE_SECONDS = 300;
const NOTIFY_COOLDOWN_SECONDS = 600; // a waiting person can re-sign-in, but the owner is only pinged this often
const WATCH_LOG_TTL_SECONDS = 90 * 86400; // watch-log entries expire after 90 days
const LOG_PAGE_SIZE = 100;
const INTERACTION_MAX_AGE = 300;     // Discord button clicks older than this (seconds) are rejected, so a captured one cannot be replayed
const SUB_MAX_BYTES = 3000000;
const SUB_MAX_HOPS = 3;
const BRAND = 0x5865f2;

const enc = new TextEncoder();
const now = () => Math.floor(Date.now() / 1000);

/* ---------- helpers ---------- */

const b64u = {
  enc: (buf) => {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  dec: (str) => {
    str = str.replace(/-/g, "+").replace(/_/g, "/");
    while (str.length % 4) str += "=";
    return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
  },
};
const hex = (h) => Uint8Array.from(String(h).match(/../g) || [], (b) => parseInt(b, 16));

const hmacKey = (secret) => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

async function sign(payload, secret) {
  const body = b64u.enc(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(body));
  return `${body}.${b64u.enc(sig)}`;
}

async function verify(token, secret) {
  if (!token || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  try {
    if (!(await crypto.subtle.verify("HMAC", await hmacKey(secret), b64u.dec(sig), enc.encode(body)))) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64u.dec(body)));
    return payload && typeof payload.u === "string" && payload.e && payload.e >= now() ? payload : null;
  } catch {
    return null;
  }
}

// A cookie with broken %-encoding used to throw here and crash the whole request (Cloudflare Error 1101).
function getCookie(request, name) {
  for (const part of (request.headers.get("Cookie") || "").split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) {
      try {
        return decodeURIComponent(part.slice(i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function cookie(name, value, { maxAge, path = "/" } = {}) {
  let c = `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; Secure; SameSite=Lax`;
  if (maxAge !== undefined) c += `; Max-Age=${maxAge}`;
  return c;
}
const clearCookie = (name, path = "/") => cookie(name, "", { maxAge: 0, path });

function withCookies(headers, cookies) {
  for (const c of cookies) headers.append("Set-Cookie", c);
  return headers;
}

const SEC_HEADERS = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
  "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
  "X-Frame-Options": "DENY",
};

function json(data, status = 200, cookies = []) {
  return new Response(JSON.stringify(data), {
    status,
    headers: withCookies(new Headers({ ...SEC_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" }), cookies),
  });
}

const redirect = (location, cookies = [], status = 302) =>
  new Response(null, { status, headers: withCookies(new Headers({ ...SEC_HEADERS, Location: location, "Cache-Control": "no-store" }), cookies) });

const plain = (text, status, extra = {}) => new Response(text, { status, headers: { ...SEC_HEADERS, "Cache-Control": "no-store", ...extra } });

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const mdEsc = (s) => String(s).replace(/[\\*_~`|>[\]()]/g, "\\$&");

function defaultAvatar(uid) {
  try {
    return `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(uid) >> 22n) % 6n)}.png`;
  } catch {
    return "https://cdn.discordapp.com/embed/avatars/0.png";
  }
}

function avatarUrl(uid, hash) {
  if (hash && /^[a-zA-Z0-9_]+$/.test(hash)) return `https://cdn.discordapp.com/avatars/${uid}/${hash}.png?size=128`;
  return defaultAvatar(uid);
}

const clip = (v, n) =>
  Array.from(String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim())
    .slice(0, n)
    .join("");

// True when a state-changing request really comes from this site. Never throws: browsers can send
// "Origin: null" on form posts, which used to crash the worker (Cloudflare Error 1101).
function sameOriginRequest(request, url) {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site) return site === "same-origin" || site === "none";
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === url.host;
  } catch {
    return false;
  }
}

// Constant-time string compare (hashes both sides first, so length never leaks).
async function safeEqual(a, b) {
  const [x, y] = await Promise.all([a, b].map(async (v) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(v))))));
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/* ---------- storage (Cloudflare KV, binding name FAMILY) ---------- */

// A short copy of each person rides along as KV metadata, so the people list needs one list call
// instead of one read per person (Cloudflare caps how many calls one request may make).
function slim(rec) {
  const m = { s: rec.s, n: clip(rec.n, 50), a: rec.a || null, un: clip(rec.un || "", 40), t: rec.t, d: rec.d, x: rec.x };
  if (rec.xe) m.xe = clip(rec.xe, 100);
  if (Array.isArray(rec.v) && rec.v.length) m.nv = rec.v.length;
  return m;
}

const getUser = (env, uid) => env.FAMILY.get(`u:${uid}`, "json");
const putUser = (env, uid, rec) => env.FAMILY.put(`u:${uid}`, JSON.stringify(rec), { metadata: slim(rec) });

async function listUsers(env) {
  const out = [];
  const legacy = [];
  let cursor;
  do {
    const page = await env.FAMILY.list({ prefix: "u:", cursor });
    for (const k of page.keys) {
      if (k.metadata && k.metadata.s) out.push({ id: k.name.slice(2), ...k.metadata });
      else legacy.push(k.name); // saved before metadata existed: read once, fixed on its next save
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  for (let i = 0; i < legacy.length; i += 20) {
    const batch = await Promise.all(legacy.slice(i, i + 20).map(async (name) => ({ id: name.slice(2), ...(await env.FAMILY.get(name, "json")) })));
    out.push(...batch);
  }
  return out.filter((u) => u.s && u.id !== ADMIN_ID);
}

// -> { s: "approved" | "pending" | "denied" | "none" | "error" }
async function statusOf(env, session) {
  if (session.u === ADMIN_ID) return { s: "approved" };
  try {
    const rec = await getUser(env, session.u);
    return { s: !rec || rec.s === "out" ? "none" : rec.s, rec };
  } catch {
    return { s: "error" };
  }
}

/* ---------- device binding ----------
   A browser cannot read a real hardware ID, so each device gets a fingerprint instead: a hash of CPU cores,
   GPU, memory, platform and touch/screen traits (computed by DEVICE_SCRIPT). The raw fingerprint is never stored,
   only a keyed hash tied to the Discord account. The first DEVICE_LIMIT devices to sign in are remembered. */

const validFp = (v) => (typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v) ? v : null);

async function deviceHash(env, uid, fp) {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env.SESSION_SECRET), enc.encode(`device:${uid}:${fp}`));
  return b64u.enc(sig).slice(0, 22);
}

// -> "ok" | "blocked". Remembers this device if the account still has a free slot.
async function checkDevice(env, uid, rec, dh, request) {
  const list = Array.isArray(rec.v) ? rec.v : [];
  const hit = list.find((d) => d.h === dh);
  if (hit) {
    if (now() - (hit.l || 0) > DEVICE_TOUCH_SECONDS) {
      hit.l = now();
      rec.v = list;
      try {
        await putUser(env, uid, rec);
      } catch {} // only a "last seen" refresh, never worth blocking someone over
    }
    return "ok";
  }
  if (list.length >= DEVICE_LIMIT) return "blocked";
  list.push({ h: dh, t: now(), l: now(), ua: clip(request.headers.get("User-Agent") || "Unknown device", 90) });
  rec.v = list;
  await putUser(env, uid, rec);
  return "ok";
}

/* ---------- Discord: owner notification + button clicks ---------- */

const stamp = (t) => `<t:${Number(t) || now()}:R>`;
const btn = (style, label, id, emoji) => ({ type: 2, style, label, custom_id: id, ...(emoji ? { emoji: { name: emoji } } : {}) });

function requestMessage(uid, rec, origin) {
  const st = rec.s;
  const handle = rec.un && rec.un !== rec.n ? ` (@${mdEsc(rec.un)})` : "";
  const who = `**${mdEsc(rec.n)}**${handle}`;
  const description = st === "approved" ? `${who} can open Anibennie now.` : st === "denied" ? `${who} is blocked.` : `${who} wants to open Anibennie.`;
  const title = st === "approved" ? "✅ Access approved" : st === "denied" ? "⛔ Access blocked" : "🔔 Access request";
  const profile = { type: 2, style: 5, label: "Profile", url: `https://discord.com/users/${uid}` };
  const row =
    st === "pending"
      ? [btn(3, "Approve", `ap:${uid}`, "✅"), btn(4, "Deny", `dn:${uid}`, "✖️"), profile]
      : st === "approved"
      ? [btn(4, "Revoke access", `dn:${uid}`, "⛔"), ...(DEVICE_LIMIT > 0 ? [btn(2, "Reset devices", `rd:${uid}`, "📱")] : []), profile]
      : [btn(3, "Approve instead", `ap:${uid}`, "✅"), profile];
  if (origin && origin.startsWith("https://")) row.push({ type: 2, style: 5, label: "Manage", url: `${origin}/admin` });
  return {
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title,
        description,
        color: { pending: BRAND, approved: 0x3ba55d, denied: 0xed4245 }[st] || BRAND,
        thumbnail: { url: avatarUrl(uid, rec.a) },
        fields: [
          { name: "Account", value: `<@${uid}>\n\`${uid}\``, inline: true },
          { name: st === "pending" ? "Requested" : "Decided", value: stamp(st === "pending" ? rec.t : rec.d), inline: true },
        ],
        footer: { text: "Anibennie · family access" },
      },
    ],
    components: [{ type: 1, components: row }],
  };
}

let adminDmChannel = null;

async function adminChannel(env, headers) {
  if (env.LOG_CHANNEL_ID) return env.LOG_CHANNEL_ID;
  if (adminDmChannel) return adminDmChannel;
  const dm = await fetch(`${DISCORD}/users/@me/channels`, { method: "POST", headers, body: JSON.stringify({ recipient_id: ADMIN_ID }) });
  if (!dm.ok) return null;
  adminDmChannel = (await dm.json()).id;
  return adminDmChannel;
}

async function dmFailed(step, res) {
  let code = "";
  try {
    const j = await res.json();
    if (j && j.code) code = ` (code ${j.code})`;
  } catch {}
  const why = `${step}: Discord answered ${res.status}${code}`;
  console.log("Owner DM failed -", why);
  return { ok: false, why };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const retryable = (status) => status === 429 || status >= 500;

// -> { ok: true } or { ok: false, why }. 'why' is saved on the request so the bot can show it.
// A one-off Discord hiccup (rate limit, 5xx, network) is retried here instead of silently losing the ping.
async function notifyOwner(env, uid, rec, origin) {
  const headers = { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" };
  const payload = JSON.stringify(requestMessage(uid, rec, origin));
  let last = { ok: false, why: "unknown error" };
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(attempt === 1 ? 700 : 1500);
    try {
      if (!adminDmChannel) {
        const dm = await fetch(`${DISCORD}/users/@me/channels`, { method: "POST", headers, body: JSON.stringify({ recipient_id: ADMIN_ID }) });
        if (!dm.ok) {
          last = await dmFailed("opening the DM", dm);
          if (retryable(dm.status)) continue;
          return last;
        }
        adminDmChannel = (await dm.json()).id;
      }
      const msg = await fetch(`${DISCORD}/channels/${adminDmChannel}/messages`, { method: "POST", headers, body: payload });
      if (msg.ok) return { ok: true };
      if (msg.status === 404) adminDmChannel = null; // remembered channel is gone: open a fresh one on the next try
      last = await dmFailed("sending the DM", msg);
      if (!retryable(msg.status) && msg.status !== 404) return last;
    } catch (err) {
      console.log("Owner DM failed - network error", String(err));
      last = { ok: false, why: "network error" };
    }
  }
  return last;
}

function watchEmbed(entry) {
  const who = entry.un && entry.un !== entry.n ? `${entry.n} (@${entry.un})` : entry.n;
  return {
    author: { name: who.slice(0, 256), icon_url: avatarUrl(entry.u, entry.a) },
    title: entry.ti.slice(0, 256),
    ...(entry.aid ? { url: `https://anilist.co/anime/${entry.aid}` } : {}),
    color: BRAND,
    fields: [
      { name: "Episode", value: `**${mdEsc(entry.ep)}**`, inline: true },
      { name: "Audio", value: entry.l === "dub" ? "DUB" : "SUB", inline: true },
      { name: "Viewer", value: `<@${entry.u}>`, inline: true },
    ],
    timestamp: new Date(entry.t).toISOString(),
    footer: { text: `Watch log · Discord ID ${entry.u}` },
  };
}

async function postWatchLog(env, entry) {
  try {
    const headers = { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" };
    const channel = await adminChannel(env, headers);
    if (!channel) return;
    const body = JSON.stringify({ allowed_mentions: { parse: [] }, embeds: [watchEmbed(entry)] });
    const send = () => fetch(`${DISCORD}/channels/${channel}/messages`, { method: "POST", headers, body });
    let res = await send();
    if (res.status === 429) {
      const j = await res.json().catch(() => null);
      await sleep(Math.min(((j && j.retry_after) || 1) * 1000, 3000));
      res = await send();
    }
    if (res.status === 404 || res.status === 403) adminDmChannel = null;
  } catch {
    adminDmChannel = null;
  }
}

async function importPublicKey(raw) {
  try {
    return await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
  } catch {
    return await crypto.subtle.importKey("raw", raw, { name: "NODE-ED25519", namedCurve: "NODE-ED25519" }, false, ["verify"]);
  }
}

async function verifyDiscord(request, env, body) {
  const sig = request.headers.get("X-Signature-Ed25519");
  const ts = request.headers.get("X-Signature-Timestamp");
  if (!sig || !ts) return false;
  try {
    const key = await importPublicKey(hex(env.DISCORD_PUBLIC_KEY.trim()));
    return await crypto.subtle.verify(key.algorithm.name, key, hex(sig), enc.encode(ts + body));
  } catch {
    return false;
  }
}

const ephemeral = (content) => json({ type: 4, data: { content, flags: 64 } });

async function handleInteraction(request, env) {
  const body = await request.text();
  if (!(await verifyDiscord(request, env, body))) return new Response("invalid request signature", { status: 401 });

  // Signed requests carry a timestamp. A stale one is a replay, not a real click.
  const ts = Number(request.headers.get("X-Signature-Timestamp"));
  if (!Number.isFinite(ts) || Math.abs(now() - ts) > INTERACTION_MAX_AGE) return new Response("stale request", { status: 401 });

  let i;
  try {
    i = JSON.parse(body);
  } catch {
    return new Response("bad request", { status: 400 });
  }
  if (i.type === 1) return json({ type: 1 }); // Discord's PING when you save the endpoint URL

  if (i.type === 3) {
    const clicker = (i.user || (i.member && i.member.user) || {}).id;
    if (clicker !== ADMIN_ID) return ephemeral("Only the owner can do that.");

    const [act, uid] = String((i.data && i.data.custom_id) || "").split(":");
    if (!/^\d+$/.test(uid || "") || (act !== "ap" && act !== "dn" && act !== "rd")) return ephemeral("Unknown action.");

    try {
      if (act === "rd") {
        const target = await getUser(env, uid);
        if (!target) return ephemeral("Couldn't find that account.");
        target.v = [];
        await putUser(env, uid, target);
        return ephemeral(`Devices reset for ${mdEsc(target.n)}. They can sign in on a new device now.`);
      }
      const rec = (await getUser(env, uid)) || { n: "Unknown user", a: null, t: now() };
      rec.s = act === "ap" ? "approved" : "denied";
      rec.d = now();
      await putUser(env, uid, rec);
      const origin = new URL(request.url).origin;
      return json({ type: 7, data: requestMessage(uid, rec, origin) }); // edits the message in place
    } catch (err) {
      console.log("Button click failed -", String(err));
      return ephemeral("Couldn't save that. Press the button again in a moment.");
    }
  }
  return new Response("unsupported", { status: 400 });
}
/* ---------- pages ---------- */

const PAGE_CSS = `
:root{--bg:#08080c;--card:#111116;--line:#24242d;--text:#f4f4f7;--mut:#9b9ba8;--dim:#70707d;--blurple:#5865f2;--blurple2:#4752c4;--ok:#3ba55d;--no:#ed4245;--warn:#f0b232;color-scheme:dark}
*{box-sizing:border-box;margin:0;-webkit-tap-highlight-color:transparent}
html,body{min-height:100%}
body{background:radial-gradient(120% 60% at 50% -12%,rgba(88,101,242,.24),transparent 62%),var(--bg);color:var(--text);font-family:Inter,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased;display:grid;place-items:center;min-height:100vh;min-height:100dvh;padding:24px calc(20px + env(safe-area-inset-right,0px)) calc(24px + env(safe-area-inset-bottom,0px)) calc(20px + env(safe-area-inset-left,0px))}
body.page-top{place-items:start center;padding-top:calc(26px + env(safe-area-inset-top,0px))}
main{width:min(400px,100%)}
main.wide{width:min(620px,100%)}
.logo{font-weight:800;font-size:1.5rem;letter-spacing:-.04em;display:flex;align-items:baseline}
.logo em{font-style:normal;color:#8c8c99;font-size:.68rem;font-weight:700;margin-left:6px;letter-spacing:.04em}
.card{margin-top:22px;padding:26px 22px 22px;border:1px solid var(--line);border-radius:22px;background:linear-gradient(180deg,rgba(255,255,255,.04),rgba(255,255,255,.015));box-shadow:0 24px 70px -34px #000}
.card.flush{padding:4px 18px}
h1{font-size:1.55rem;font-weight:800;letter-spacing:-.025em;line-height:1.2;margin:16px 0 8px}
p{color:var(--mut);font-size:.95rem;line-height:1.55}
p b{color:var(--text)}
small{display:block;margin-top:18px;color:var(--dim);font-size:.8rem;line-height:1.5}
.pill{display:inline-flex;align-items:center;gap:7px;padding:5px 11px;border-radius:999px;font-size:.72rem;font-weight:700;letter-spacing:.02em;background:rgba(88,101,242,.16);color:#aeb5ff}
.pill.warn{background:rgba(240,178,50,.14);color:#f6c85a}
.pill.ok{background:rgba(59,165,93,.16);color:#6fd391}
.pill.no{background:rgba(237,66,69,.15);color:#ff8587}
.dot{width:8px;height:8px;border-radius:50%;background:currentColor;animation:p 1.4s ease-in-out infinite}
@keyframes p{50%{opacity:.25}}
.btn{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;margin-top:20px;padding:14px 16px;border-radius:12px;background:var(--blurple);color:#fff;font:inherit;font-weight:700;font-size:1rem;text-decoration:none;border:0;cursor:pointer;transition:background .15s,transform .15s}
.btn:active{background:var(--blurple2);transform:scale(.985)}
@media(hover:hover){.btn:hover{background:var(--blurple2)}}
.btn:focus-visible,.sm:focus-visible,.chip:focus-visible,#q:focus-visible{outline:2px solid #fff;outline-offset:3px}
.btn svg{width:22px;height:22px;fill:currentColor}
.ghost{background:transparent;border:1px solid var(--line);color:var(--text);margin-top:10px}
.ghost:active,.ghost:hover{background:#17171e}
.steps{list-style:none;padding:0;margin:24px 0 0;display:grid;gap:15px;counter-reset:s}
.steps li{display:grid;grid-template-columns:28px 1fr;gap:12px;align-items:start;counter-increment:s}
.steps li::before{content:counter(s);display:grid;place-items:center;width:28px;height:28px;border-radius:50%;background:#18181f;border:1px solid var(--line);font-size:.75rem;font-weight:700;color:#cfcfd9}
.steps b{display:block;font-size:.9rem;font-weight:700}
.steps span{display:block;margin-top:2px;color:var(--mut);font-size:.8rem;line-height:1.45}
.who{display:flex;align-items:center;gap:13px;margin-top:22px;padding:13px 14px;border:1px solid var(--line);border-radius:14px;background:rgba(255,255,255,.02)}
.who .grow b{font-size:.98rem}
.av{width:48px;height:48px;border-radius:50%;object-fit:cover;background:#1a1a22;flex:none;box-shadow:0 0 0 2px var(--card),0 0 0 4px var(--blurple)}
.av.s{width:36px;height:36px;box-shadow:none}
.clock{margin-left:auto;font-size:.82rem;font-weight:600;color:var(--mut);font-variant-numeric:tabular-nums}
.grow{flex:1;min-width:0}
.grow b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.grow span{display:block;margin-top:2px;font-size:.78rem;color:var(--mut);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.top h1{margin:26px 0 0}
.top nav{display:flex;gap:8px;margin-top:22px}
.top nav a{padding:7px 12px;border-radius:999px;border:1px solid var(--line);color:var(--mut);font-size:.8rem;font-weight:600;text-decoration:none}
.top nav a:hover,.top nav a:active{color:var(--text);background:#17171e}
.tools{display:grid;gap:10px;margin-top:18px}
#q{width:100%;padding:11px 14px;border-radius:12px;border:1px solid var(--line);background:#0e0e13;color:var(--text);font:inherit;font-size:.9rem}
#q::placeholder{color:var(--dim)}
.chips{display:flex;gap:8px;overflow-x:auto;scrollbar-width:none}
.chips::-webkit-scrollbar{display:none}
.chip{flex:none;padding:7px 13px;border-radius:999px;border:1px solid var(--line);background:transparent;color:var(--mut);font:inherit;font-size:.8rem;font-weight:600;cursor:pointer}
.chip[aria-pressed=true]{background:var(--blurple);border-color:var(--blurple);color:#fff}
.chip i{font-style:normal;opacity:.7;margin-left:4px}
.row{display:flex;align-items:center;gap:12px;padding:13px 0;border-bottom:1px solid #1b1b22;flex-wrap:wrap}
.row:last-child{border-bottom:0}
.row[hidden]{display:none}
.st{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:6px;background:var(--dim);vertical-align:1px}
.st.warn{background:var(--warn)}.st.ok{background:var(--ok)}.st.no{background:var(--no)}
.acts{display:flex;gap:6px;margin-left:auto}
.acts form{display:flex}
.sm{padding:8px 13px;border-radius:9px;border:1px solid var(--line);background:#14141a;color:var(--text);font:inherit;font-size:.8rem;font-weight:700;cursor:pointer}
.sm.ok{background:#1f6f3a;border-color:#1f6f3a}
.sm.no{background:#7a1f24;border-color:#7a1f24}
.log{align-items:flex-start;flex-wrap:nowrap}
.log .av{margin-top:2px}
.log .grow b{white-space:normal;overflow-wrap:anywhere}
.log .grow span{white-space:normal;overflow-wrap:anywhere}
.log .grow a{color:inherit;text-decoration:none}
.log .ep{color:#d6d6df;font-size:.82rem}
.when{flex:none;max-width:42%;text-align:right;font-size:.72rem;color:var(--mut);line-height:1.4}
.empty{padding:26px 0;text-align:center}
.more{margin:4px 0 18px}
.art-card{position:relative;overflow:hidden;padding-top:6px}
.art-card::before{content:"";position:absolute;left:50%;top:-40px;width:420px;height:300px;transform:translateX(-50%);background:radial-gradient(closest-side,rgba(88,101,242,.34),rgba(88,101,242,.12) 58%,transparent);pointer-events:none}
.art-card>*{position:relative;z-index:1}
.art-card>.art{z-index:0;display:block;margin:0 auto -22px;width:200px;height:200px;pointer-events:none}
.art img{display:block;width:100%;height:100%;image-rendering:pixelated;-webkit-mask-image:linear-gradient(#000 56%,transparent 97%);mask-image:linear-gradient(#000 56%,transparent 97%);filter:drop-shadow(0 0 12px rgba(88,101,242,.42))}
.hd{text-align:center}
.hd h1{margin-top:28px}
.hd p b{letter-spacing:.02em}
@media(min-width:460px){.art-card>.art{width:300px;height:300px;margin-bottom:-34px}}
@media(prefers-reduced-motion:reduce){.dot{animation:none}.btn{transition:none}}
`;

const DISCORD_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"/></svg>`;

// Every page we serve carries its own strict Content-Security-Policy. Inline scripts only run with this response's nonce.
function page(title, inner, { wide = false, script = "", status = 200, cookies = [] } = {}) {
  const nonce = b64u.enc(crypto.getRandomValues(new Uint8Array(16)));
  const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src https://cdn.discordapp.com data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><meta name="theme-color" content="#08080c"><title>${esc(title)}</title><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700;800&display=swap"><style>${PAGE_CSS}</style></head><body${wide ? ' class="page-top"' : ""}><main${wide ? ' class="wide"' : ""}><div class="logo">ANIBENNIE<em>TV</em></div>${inner}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`;
  return new Response(body, {
    status,
    headers: withCookies(
      new Headers({
        ...SEC_HEADERS,
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "same-origin",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": csp,
      }),
      cookies
    ),
  });
}

// Signing out changes the person's saved state, so it is a POST (a plain link on another site could trigger a GET).
const logoutForm = (label, cls = "ghost") => `<form method="post" action="/auth/logout"><button class="btn ${cls}" type="submit">${esc(label)}</button></form>`;

const loginPage = (cookies = []) =>
  page(
    "Sign in – Anibennie",
    `<div class="card art-card"><div class="art"><img width="100" height="100" alt="" decoding="async" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGQAAABkCAMAAABHPGVmAAADAFBMVEX36eHw4Nv039r43tr23tz23tr23tfv3tvf4+Th4ube4uXe4uPd4uXf4uDf4ePd4eTd4eLf4d/b4uPd4OPf397b3+H53Nn03Nn318r1zcX4x5Hzva7j1svhw7juvbbOvbzzurDsurTBuLe5ub24u764ub64ub24ubq4uL23ubzrsJ7xqnH1oV3BtLPLpZnvm1vQmYnXkGXPeD62ury2uLyxub2pqKmVlZaXk5OUhYKTcm1hf41YbXCaY15yZGZNaXpRZG9Jan5JantGan9GanxIZnihWkinTBSKXF94S0VdUlZgSU5eSVJeSU5eSU1dSU9eR0xOWF5KSlNKR1RIR1dIR1VIR1RLQUhGT1lFREpGQ01EQ01EQ0tEQ0hFQkxGQE1GQklFP0FBTFVBRE9CREdDQ01DQ0tBQ01DQ0VDQ0NBQ0RCQktBQEpBQUNAP0RAPkhAPkY/PkZAPkRAPUc/PUhBPUM7SlM5RUk7REw7REY5REY6REU2REk8QUQ9P0Y4QkY9Pkg+PUc9PUE2PkIzPT8yPT8yPD4xPTwxPEAxPD4uPUJgLS1OKzZMKzVHMDNGJyZZIyBJJSZIJCRGJiZGGR1BOUBBLTFCKChCJiY9Ggw9FgM+FgBAEw8/FQA5OTs1NDgwOz0yMDMvLzAnLzAwLi4uLjAuLi4uLiwsLi4xLC0tLS0rLC0tJycyHx45Fwg6FwEyGA4xEgchMDgkLjAiLjAjLTEjLS8iLS8eKCocJigaKDEeJyYeJSgbJSchIiQaJCYcHR4SHB4RGx0PHB8QGx8QGx0QGxwZGBkQGhwPGRwWEhMeCwkTCgcUBQUOHB8NGx4MGh0KGBsJGBsJFxoHGB8IFxoGGBoIFxgIFhkHFRgHExYFExYEEhUIERMGERUGERMGERIEERQKDg8GDxMJCw4ICgkEDQ4ECwwECgsKCQkICAgHCAgGCAgFCAUDCAgLBwYIBwYHBwkHBwcHBwUGBwgFBwUMBQcKBgcMBgMJBgYLBAYIBggGBggGBgUEBgYAAAChUfW4AAABAHRSTlP///////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////8AU/cHJQAAFAJJREFUeNq12GtQWlmeAHDbV95q4gsx3vYJRgVBfCsokijGTic40ZiIRtrgI2r0gqayVRMb6W/jg6ARbByxcBI6QUEzX3vXdatmllrRmtna3Zqt2pr94KZrG1uNXBRRQ3r/l0e07fS0prP/D3DvBc6P//mfc88Br++PEGyOK3j3vz9SeB1eYHM+q6txxu266tr/D4TNvlNbVyOsaeA7o4Zf+8GRi/W1txv4jfXChhoXIhTW8j8wcr9aWNPY0NCgHxXU1DlDODAirBd+SKS+fkZQrx9TDdTWCatdwa+rHZjW1384pN4wLZgZGxPVZZ56G+m1Qn7d2OjMh0LqDWNgDMSfPr1nnDpzJiCuVjig+vLDIA8Mo6Oq6ZDTZwICAvaQ06dPnzxT1yIYm575AMgDg2ps7FjAiVM/juMBwbcE04dRfga5pRobzctgBJ55BxJKjg+iqMamf/tLkQeGsbyMvLyMd2YSHHqBHKsaM/xCpH5mOg8Icuipd2XCiD+VQCarVDO/DJlRAZGRHryv4Cch3JmEppNICeTssZ8dY38TqTbk5cXnMdLT8UyOHz8ezyCR4hnpH+PHofHHT54MvpCQwMhWGX4JUu/srPSg48dPhcZfuMDSLGFzOh6vjUUix0MiF0jpwXHpWWSVoeX9kQf1TiPkVDw5WLN0V6NrM2JzWmk5725Nfr66PC6URErPiiNnZxuEvwBpwYuelxF3s2l5SttUeFc6bsbmpOX5vDv5+Tzp02UzKeFCVhY528B/b4TdaHAO3/y7TRNa83gTrzy/fMI4pxvnAXG3nPcEwyykC+SsLED474vcr3GWJD+/Of8brVmdDwGIY3a8HD9sam6exSzmLDL5FyH1DYBkbE9Ci0tPzLN4y/k1auPs+F1efnm+ztg2i2EOLAsyGZ0R1rwfUoAjGZNvzPn5UHOtbpLHK8y/ozY65qG/mu7cNLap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"></div><div class="hd"><h1>Welcome back</h1><p>Only authorized people who have been granted permission by the Great O Merebennie can access this <b>GOATED</b> platform.</p></div><a class="btn" href="/auth/login">${DISCORD_ICON}Continue with Discord</a><ol class="steps"><li><div><b>Sign in</b><span>Only your Discord name, @handle and avatar are read.</span></div></li><li><div><b>Owner approves</b><span>Once you're signed in, please wait until the owner decides whether you can access the page.</span></div></li><li><div><b>You're in</b><span>This page opens the site by itself once you're approved.</span></div></li></ol><small>There's no password to share. Access belongs to your Discord account.</small></div>`,
    { cookies }
  );

// Polls gently: every 3s for the first 2 minutes, then slower (each poll is a storage read), and only while the tab is visible.
const POLL_SCRIPT = `(function(){var t0=Date.now(),el=document.getElementById('el'),busy=false;
function fmt(s){return Math.floor(s/60)+':'+('0'+(s%60)).slice(-2)}
setInterval(function(){if(el)el.textContent=fmt(Math.floor((Date.now()-t0)/1000))},1000);
function check(){if(busy)return;busy=true;fetch('/auth/status',{cache:'no-store',credentials:'same-origin'}).then(function(r){return r.json().catch(function(){return null})}).then(function(d){busy=false;if(!d)return;if(d.s==='approved')location.replace('/');else if(d.s==='denied'||d.s==='none')location.reload()}).catch(function(){busy=false})}
function loop(){var a=Date.now()-t0;setTimeout(function(){if(!document.hidden)check();loop()},a<120000?3000:a<600000?10000:30000)}
loop();document.addEventListener('visibilitychange',function(){if(!document.hidden)check()});
var b=document.getElementById('chk');if(b)b.addEventListener('click',check)})();`;

const pendingPage = (session) =>
  page(
    "Waiting for approval – Anibennie",
    `<div class="card"><span class="pill warn"><i class="dot" aria-hidden="true"></i>Waiting for approval</span><h1>Hang tight</h1><p>Your request is with the owner. This page opens the site by itself the moment you're approved, so you can leave it open.</p><div class="who"><img class="av" src="${esc(avatarUrl(session.u, session.a))}" alt="" width="48" height="48"><div class="grow"><b>${esc(session.n)}</b><span>@${esc(session.un || session.n)}</span></div><time class="clock" id="el" aria-label="Time waiting">0:00</time></div><button class="btn" id="chk" type="button">Check now</button>${logoutForm("Use a different Discord account")}</div>`,
    { script: POLL_SCRIPT }
  );

// Runs in the browser: hashes a few stable hardware traits and stores the result in a cookie, then reloads.
// Things that change too easily (browser version, language, zoom, timezone, monitor) are left out on purpose.
const DEVICE_SCRIPT = `(function(){var m=document.getElementById('dm');
function fail(t){if(m)m.textContent=t}
function gpu(){try{var c=document.createElement('canvas'),g=c.getContext('webgl')||c.getContext('experimental-webgl');if(!g)return'';var e=g.getExtension('WEBGL_debug_renderer_info');return e?g.getParameter(e.UNMASKED_VENDOR_WEBGL)+'|'+g.getParameter(e.UNMASKED_RENDERER_WEBGL):String(g.getParameter(g.RENDERER))}catch(x){return''}}
var n=navigator,s=screen,t=n.maxTouchPoints||0;
var raw=[(n.userAgentData&&n.userAgentData.platform)||n.platform||'',n.hardwareConcurrency||0,n.deviceMemory||0,t,t?Math.min(s.width,s.height):0,gpu()].join('~');
if(!(window.crypto&&crypto.subtle))return fail('This browser cannot verify devices. Try a current version of Chrome, Safari or Firefox.');
crypto.subtle.digest('SHA-256',new TextEncoder().encode('ab-device:'+raw)).then(function(buf){
var b='',a=new Uint8Array(buf);for(var i=0;i<a.length;i++)b+=String.fromCharCode(a[i]);
var v=btoa(b).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
document.cookie='${FP_COOKIE}='+v+'; Path=/; Max-Age=31536000; Secure; SameSite=Lax';
if(document.cookie.indexOf('${FP_COOKIE}=')<0)return fail('Please allow cookies for this site, then reload.');
location.replace(location.pathname+location.search)
}).catch(function(){fail('Could not check this device. Please reload.')})})();`;

const devicePage = () =>
  page(
    "Checking your device – Anibennie",
    `<div class="card"><span class="pill"><i class="dot" aria-hidden="true"></i>One moment</span><h1>Checking this device</h1><p id="dm">Linking your account to this device. This only takes a second.</p><noscript><p>This step needs JavaScript turned on.</p></noscript></div>`,
    { script: DEVICE_SCRIPT }
  );

const deviceBlockedPage = (session) =>
  page(
    "Device limit – Anibennie",
    `<div class="card"><span class="pill no">Device limit</span><h1>Account linked to other devices</h1><p><b>${esc(session.n)}</b> can only be used on ${DEVICE_LIMIT === 1 ? "one device" : `${DEVICE_LIMIT} devices`}, and ${DEVICE_LIMIT === 1 ? "it is" : "they are"} already taken. Message the owner to reset your devices, then reload this page.</p>${logoutForm("Use a different Discord account")}</div>`,
    { status: 403 }
  );

const deniedPage = (name) =>
  page(
    "No access – Anibennie",
    `<div class="card"><span class="pill no">Not approved</span><h1>Access not granted</h1><p>${name ? `<b>${esc(name)}</b>'s` : "This account's"} request wasn't approved. If you think that's a mistake, message the owner.</p>${logoutForm("Use a different Discord account")}</div>`,
    { status: 403 }
  );

const errorPage = (msg, status = 502) =>
  page("Couldn't sign in – Anibennie", `<div class="card"><span class="pill no">Error</span><h1>Something went wrong</h1><p>${esc(msg)}</p><a class="btn" href="/auth/login">Try again</a></div>`, { status });

const setupPage = (missing) =>
  page("Setup needed – Anibennie", `<div class="card"><span class="pill warn">Setup</span><h1>Setup isn't finished</h1><p>Missing settings: <b>${esc(missing.join(", "))}</b>. After adding them in Cloudflare, upload the site once more so they take effect.</p></div>`, { status: 500 });

const WHEN_SCRIPT = `document.querySelectorAll('time[data-t]').forEach(function(t){var d=new Date(+t.dataset.t);if(!isNaN(d))t.textContent=d.toLocaleString([],{dateStyle:'medium',timeStyle:'short'})});`;

// Search box + status chips for the people list.
const ADMIN_SCRIPT = `(function(){var rows=[].slice.call(document.querySelectorAll('.row[data-s]')),q=document.getElementById('q'),chips=[].slice.call(document.querySelectorAll('[data-f]')),f='all';
function apply(){var s=(q&&q.value||'').toLowerCase().trim();rows.forEach(function(r){r.hidden=!((f==='all'||r.dataset.s===f)&&(!s||r.dataset.n.indexOf(s)>-1))})}
chips.forEach(function(c){c.addEventListener('click',function(){f=c.dataset.f;chips.forEach(function(x){x.setAttribute('aria-pressed',x===c?'true':'false')});apply()})});
if(q)q.addEventListener('input',apply)})();`;

function adminPage(users) {
  const order = { pending: 0, approved: 1, denied: 2, out: 3 };
  users.sort((a, b) => (order[a.s] ?? 4) - (order[b.s] ?? 4) || String(a.n).localeCompare(String(b.n)));
  const label = { pending: "Waiting", approved: "Approved", denied: "Blocked", out: "Signed out" };
  const tone = { pending: "warn", approved: "ok", denied: "no", out: "" };
  const group = (s) => (s === "pending" || s === "approved" ? s : s === "denied" ? "other" : "out"); // "other" = Blocked chip, so signed-out records are no longer counted as blocked
  const count = (g) => users.filter((u) => group(u.s) === g).length;
  const form = (uid, s, text, cls) => `<form method="post" action="/admin/set"><input type="hidden" name="uid" value="${esc(uid)}"><input type="hidden" name="s" value="${s}"><button class="sm ${cls}" type="submit">${text}</button></form>`;
  const actions = (u) =>
    u.s === "pending"
      ? form(u.id, "approved", "Approve", "ok") + form(u.id, "denied", "Deny", "no")
      : u.s === "approved"
      ? form(u.id, "denied", "Revoke", "no")
      : u.s === "out"
      ? form(u.id, "denied", "Block", "no")
      : form(u.id, "approved", "Approve", "ok");
  const devForm = (uid) => `<form method="post" action="/admin/devices"><input type="hidden" name="uid" value="${esc(uid)}"><button class="sm" type="submit">Reset devices</button></form>`;
  const devCount = (u) => (DEVICE_LIMIT > 0 ? Number(u.nv ?? (Array.isArray(u.v) ? u.v.length : 0)) || 0 : 0);
  const rows = users.length
    ? users
        .map((u) => {
          const search = `${u.n} ${u.un || ""} ${u.id}`.toLowerCase();
          const sub = [`<i class="st ${tone[u.s] || ""}"></i>${esc(label[u.s] || u.s)}`, u.un ? `@${esc(u.un)}` : "", u.s === "pending" && u.t ? `<time data-t="${esc(Number(u.t) * 1000)}"></time>` : "", devCount(u) ? `${devCount(u)}/${DEVICE_LIMIT} device${devCount(u) === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
          return `<div class="row" data-s="${group(u.s)}" data-n="${esc(search)}"><img class="av s" src="${esc(avatarUrl(u.id, u.a))}" alt="" width="36" height="36"><div class="grow"><b>${esc(u.n)}</b><span>${sub}</span></div><div class="acts">${devCount(u) ? devForm(u.id) : ""}${actions(u)}</div></div>`;
        })
        .join("")
    : `<p class="empty">Nobody has asked for access yet.</p>`;
  const chip = (f, text, n, on) => `<button class="chip" type="button" data-f="${f}" aria-pressed="${on}">${text}<i>${n}</i></button>`;
  const tools = users.length
    ? `<div class="tools"><input id="q" type="search" placeholder="Search name, @handle or ID" autocomplete="off" aria-label="Search people"><div class="chips">${chip("all", "All", users.length, "true")}${chip("pending", "Waiting", count("pending"), "false")}${chip("approved", "Approved", count("approved"), "false")}${chip("other", "Blocked", count("other"), "false")}</div></div>`
    : "";
  return page("People – Anibennie", `<div class="top"><h1>People</h1><nav><a href="/admin/logs">Watch log</a><a href="/">Back to site</a></nav></div>${tools}<div class="card flush" style="margin-top:16px">${rows}</div>`, { wide: true, script: ADMIN_SCRIPT + WHEN_SCRIPT });
}

function logsPage(entries, nextCursor) {
  const rows = entries.length
    ? entries
        .map((e) => {
          const who = e.un && e.un !== e.n ? `${esc(e.n)} (@${esc(e.un)})` : esc(e.n);
          const iso = new Date(e.t).toISOString();
          const title = e.aid && /^\d{1,10}$/.test(String(e.aid)) ? `<a href="https://anilist.co/anime/${esc(e.aid)}" target="_blank" rel="noopener noreferrer">${esc(e.ti)}</a>` : esc(e.ti);
          return `<div class="row log"><img class="av s" src="${esc(avatarUrl(e.u, e.a))}" alt="" width="36" height="36"><div class="grow"><b>${title}</b><span class="ep">Episode ${esc(e.ep)} · ${esc(String(e.l).toUpperCase())}</span><span>${who} · ${esc(e.u)}</span></div><time class="when" datetime="${iso}" data-t="${esc(e.t)}">${iso.slice(0, 16).replace("T", " ")} UTC</time></div>`;
        })
        .join("")
    : `<p class="empty">Nothing has been watched yet.</p>`;
  const more = nextCursor ? `<a class="btn ghost more" href="/admin/logs?cursor=${encodeURIComponent(nextCursor)}">Older</a>` : "";
  return page("Watch log – Anibennie", `<div class="top"><h1>Watch log</h1><nav><a href="/admin">People</a><a href="/">Back to site</a></nav></div><div class="card flush" style="margin-top:16px">${rows}</div>${more}`, { wide: true, script: WHEN_SCRIPT });
}

/* ---------- auth routes ---------- */

function handleLogin(request, env) {
  const url = new URL(request.url);
  const state = b64u.enc(crypto.getRandomValues(new Uint8Array(24)));
  const params = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID,
    redirect_uri: `${url.origin}/auth/callback`,
    response_type: "code",
    scope: "identify",
    prompt: "consent", // always show Discord's authorize screen, so someone on a shared device can stop or switch accounts instead of being signed in silently
    state,
  });
  return redirect(`https://discord.com/oauth2/authorize?${params}`, [cookie(STATE_COOKIE, state, { maxAge: 600, path: "/auth" })]);
}

// The access token is only needed for the one profile read; hand it back to Discord right after.
async function revokeToken(env, token) {
  try {
    await fetch(`${DISCORD}/oauth2/token/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID, client_secret: env.DISCORD_CLIENT_SECRET, token, token_type_hint: "access_token" }),
    });
  } catch {}
}

async function handleCallback(request, env, ctx) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const expected = getCookie(request, STATE_COOKIE);
  const clearState = clearCookie(STATE_COOKIE, "/auth");

  if (url.searchParams.get("error")) return redirect("/", [clearState]); // pressed "Cancel" on Discord
  if (!code || !state || !expected || !(await safeEqual(state, expected))) {
    return errorPage("The sign-in link expired or was opened in a different browser. Please start again.");
  }

  let user;
  let accessToken = "";
  try {
    const tokenRes = await fetch(`${DISCORD}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID,
        client_secret: env.DISCORD_CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
        redirect_uri: `${url.origin}/auth/callback`,
      }),
    });
    if (!tokenRes.ok) return errorPage("Discord didn't accept the sign-in. Please try again.");
    accessToken = String((await tokenRes.json()).access_token || "");
    const userRes = await fetch(`${DISCORD}/users/@me`, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!userRes.ok) return errorPage("Couldn't read your Discord profile. Please try again.");
    user = await userRes.json();
  } catch {
    return errorPage("Couldn't reach Discord. Please try again in a moment.");
  } finally {
    if (accessToken && ctx && ctx.waitUntil) ctx.waitUntil(revokeToken(env, accessToken));
  }
  if (!user || !/^\d{5,25}$/.test(String(user.id || ""))) return errorPage("Discord sent back an unexpected profile. Please try again.");

  const name = clip(user.global_name || user.username, 64) || "Unknown";
  const handle = clip(user.username || "", 40);
  let status;
  try {
    if (user.id === ADMIN_ID) {
      status = "approved";
    } else {
      let rec = await getUser(env, user.id);
      if (!rec) rec = { s: "pending", n: name, a: user.avatar || null, t: now() };
      else {
        rec.n = name;
        rec.a = user.avatar || null;
        if (rec.s === "out") {
          rec.s = "approved"; // older records marked "out" were approved people who signed out
        }
      }
      rec.un = handle;
      if (rec.s === "pending") {
        // Ping the owner for a new request, but not again within a cooldown (stops DM spam from repeated sign-ins).
        const fresh = !rec.t || now() - rec.t > NOTIFY_COOLDOWN_SECONDS || rec.x === 0;
        if (fresh) {
          rec.t = now();
          const sent = await notifyOwner(env, user.id, rec, url.origin);
          rec.x = sent.ok ? 1 : 0; // x = 0 lets the bot's watcher resend it if the DM failed
          if (sent.ok) delete rec.xe;
          else rec.xe = sent.why;
        }
      }
      await putUser(env, user.id, rec);
      status = rec.s;
    }
  } catch {
    return errorPage("Couldn't save your request. Please try again in a moment.");
  }

  const t = now();
  const session = await sign({ u: user.id, n: name, un: handle, a: user.avatar || null, e: t + SESSION_DAYS * 86400, c: status === "approved" ? t : 0 }, env.SESSION_SECRET);
  return redirect("/", [clearState, cookie(COOKIE, session, { maxAge: SESSION_DAYS * 86400 })]);
}

// POST only changes anything. A GET from another site just bounces home, so a stray link cannot sign a family member out.
async function handleLogout(request, env) {
  const url = new URL(request.url);
  if (!sameOriginRequest(request, url)) return redirect("/");
  const wantsJson = (request.headers.get("Accept") || "").includes("application/json");
  // Signing out frees this device's slot, so the account can be used on another device right after (the owner no longer has to reset devices).
  // Best effort only: a storage hiccup must never stop someone from signing out.
  try {
    const session = await verify(getCookie(request, COOKIE), env.SESSION_SECRET);
    const fp = DEVICE_LIMIT > 0 && session && session.u !== ADMIN_ID ? validFp(getCookie(request, FP_COOKIE)) : null;
    if (fp) {
      const dh = await deviceHash(env, session.u, fp);
      const rec = await getUser(env, session.u);
      if (rec && Array.isArray(rec.v) && rec.v.some((d) => d.h === dh)) {
        rec.v = rec.v.filter((d) => d.h !== dh);
        await putUser(env, session.u, rec);
      }
    }
  } catch {}
  return wantsJson ? json({ ok: true }, 200, [clearCookie(COOKIE)]) : redirect("/", [clearCookie(COOKIE)], 303);
}

function profileOf(session) {
  return {
    id: session.u,
    name: session.n,
    username: session.un || session.n,
    avatar: avatarUrl(session.u, session.a),
    fallback: defaultAvatar(session.u),
    admin: session.u === ADMIN_ID,
  };
}

async function handleWatch(request, env, ctx, session) {
  const url = new URL(request.url);
  if (!sameOriginRequest(request, url)) return json({ error: "forbidden" }, 403);

  let body;
  try {
    const raw = await request.text();
    if (raw.length > 2000) return json({ error: "too large" }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ error: "bad request" }, 400);
  }

  const title = clip(body && body.title, 100);
  const ep = clip(body && body.ep, 12);
  const aid = /^\d{1,10}$/.test(String((body && body.aid) || "")) ? String(body.aid) : "";
  const lang = body && body.lang === "dub" ? "dub" : "sub";
  if (!title || !ep) return json({ error: "bad request" }, 400);

  try {
    const dedupeKey = `wd:${session.u}:${aid || title.slice(0, 40)}:${ep}`;
    if (await env.FAMILY.get(dedupeKey)) return json({ ok: true, dup: true });
    await env.FAMILY.put(dedupeKey, "1", { expirationTtl: WATCH_DEDUPE_SECONDS });

    const t = Date.now();
    const entry = { u: session.u, n: clip(session.n, 64), un: clip(session.un || "", 40), a: session.a || null, ti: title, ep, aid, l: lang, t };
    while (enc.encode(JSON.stringify(entry)).length > 900 && entry.ti.length > 8) entry.ti = entry.ti.slice(0, -8);

    const rand = b64u.enc(crypto.getRandomValues(new Uint8Array(6)));
    const key = `w:${String(9999999999999 - t).padStart(13, "0")}:${rand}`;
    await env.FAMILY.put(key, JSON.stringify(entry), { metadata: entry, expirationTtl: WATCH_LOG_TTL_SECONDS });
    const delivery = postWatchLog(env, entry);
    if (ctx && ctx.waitUntil) ctx.waitUntil(delivery);
    return json({ ok: true });
  } catch {
    return json({ error: "storage error" }, 500);
  }
}

/* ---------- owner admin page ---------- */

async function handleAdmin(request, env, session) {
  const url = new URL(request.url);
  if (session.u !== ADMIN_ID) return new Response("Not found", { status: 404 });

  if (url.pathname === "/admin/logs" && request.method === "GET") {
    try {
      const list = await env.FAMILY.list({ prefix: "w:", limit: LOG_PAGE_SIZE, cursor: url.searchParams.get("cursor") || undefined });
      const entries = list.keys.map((k) => k.metadata).filter((m) => m && m.u && m.ti);
      return logsPage(entries, list.list_complete ? "" : list.cursor);
    } catch {
      return errorPage("Couldn't load the watch log. Please try again.");
    }
  }

  if (url.pathname === "/admin" && request.method === "GET") {
    try {
      return adminPage(await listUsers(env));
    } catch {
      return errorPage("Couldn't load the list. Please try again.");
    }
  }

  if (url.pathname === "/admin/devices" && request.method === "POST") {
    if (!sameOriginRequest(request, url)) return new Response("Forbidden", { status: 403 });
    try {
      const uid = String((await request.formData()).get("uid") || "");
      if (!/^\d+$/.test(uid)) return new Response("Bad request", { status: 400 });
      const rec = await getUser(env, uid);
      if (!rec) return new Response("Not found", { status: 404 });
      rec.v = [];
      await putUser(env, uid, rec);
      return redirect("/admin", [], 303);
    } catch (err) {
      return errorPage(`Couldn't save that: ${String((err && err.message) || err).slice(0, 200)}`, 500);
    }
  }

  if (url.pathname === "/admin/set" && request.method === "POST") {
    if (!sameOriginRequest(request, url)) return new Response("Forbidden", { status: 403 });
    try {
      const form = await request.formData();
      const uid = String(form.get("uid") || "");
      const s = String(form.get("s") || "");
      if (!/^\d+$/.test(uid) || (s !== "approved" && s !== "denied")) return new Response("Bad request", { status: 400 });
      const rec = await getUser(env, uid);
      if (!rec) return new Response("Not found", { status: 404 });
      rec.s = s;
      rec.d = now();
      await putUser(env, uid, rec);
      return redirect("/admin", [], 303);
    } catch (err) {
      // Owner-only page, so show the real reason instead of a bare Cloudflare error.
      return errorPage(`Couldn't save that: ${String((err && err.message) || err).slice(0, 200)}`, 500);
    }
  }
  return new Response("Not found", { status: 404 });
}

/* ---------- bot API (lets the Python bot manage the list) ----------
   No separate secret to set up: the bot proves it is the bot by sending a hash derived from the
   Discord bot token, which already lives on both sides. The token itself is never sent. */

async function botProof(token) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`anibennie-gate:${token}`)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function handleApi(request, env) {
  const token = String(env.DISCORD_BOT_TOKEN || "").trim();
  if (!token) return json({ error: "disabled" }, 404);
  const auth = (request.headers.get("Authorization") || "").trim();
  if (!(await safeEqual(auth, `Bearer ${await botProof(token)}`))) return json({ error: "unauthorized" }, 401);
  const url = new URL(request.url);

  try {
    if (url.pathname === "/api/users" && request.method === "GET") {
      return json({ users: await listUsers(env) });
    }

    if (url.pathname === "/api/notified" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const uid = String(body.uid || "");
      if (!/^\d+$/.test(uid)) return json({ error: "bad request" }, 400);
      const rec = await getUser(env, uid);
      if (!rec) return json({ error: "not found" }, 404);
      rec.x = 1;
      delete rec.xe;
      await putUser(env, uid, rec);
      return json({ ok: true });
    }

    if (url.pathname === "/api/set" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const uid = String(body.uid || "");
      const s = String(body.s || "");
      if (!/^\d+$/.test(uid) || (s !== "approved" && s !== "denied")) return json({ error: "bad request" }, 400);
      const rec = (await getUser(env, uid)) || { n: clip(body.n || "Unknown user", 80), a: null, t: now(), x: 1 };
      rec.s = s;
      rec.d = now();
      await putUser(env, uid, rec);
      return json({ ok: true, user: { id: uid, ...rec } });
    }
  } catch {
    return json({ error: "storage error" }, 500);
  }
  return json({ error: "not found" }, 404);
}

/* ---------- subtitle relay ---------- */
// The player asks for a subtitle file here when the host that serves it sends no CORS headers (so the browser cannot read it directly).
// Only signed-in, approved people reach this (it sits after that check in the main handler). It is built so it cannot be used as a
// general proxy: public hosts only, every redirect hop is re-checked, size is capped while streaming, and the body must look like a subtitle file.

const PRIVATE_HOST = /(^|\.)(localhost|local|internal|lan|corp|intranet|home\.arpa)$/;

function subTarget(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const h = u.hostname.toLowerCase();
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  if (u.port && !["80", "443", "8080", "8443"].includes(u.port)) return null;
  if (!h.includes(".") || /^[\d.]+$/.test(h) || h.startsWith("[") || PRIVATE_HOST.test(h)) return null;
  return u;
}

async function readCapped(res, max) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      try {
        await reader.cancel();
      } catch {}
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  return new TextDecoder().decode(all);
}

const SUBTITLE_LOOKS = /WEBVTT|\[Script Info\]|\[V4\+? Styles\]|-->|^Dialogue:/im;

async function handleSub(request) {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site && site !== "same-origin") return plain("Not allowed", 403);
  let target = subTarget(new URL(request.url).searchParams.get("u") || "");
  if (!target) return plain("Not allowed", 400);

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    let r = null;
    for (let hop = 0; hop <= SUB_MAX_HOPS; hop++) {
      r = await fetch(target.href, { signal: ctl.signal, redirect: "manual", headers: { "User-Agent": "Mozilla/5.0", Accept: "text/vtt,text/plain,*/*" } });
      const loc = r.status >= 300 && r.status < 400 ? r.headers.get("Location") : null;
      if (!loc) break;
      let next = null;
      try {
        next = subTarget(new URL(loc, target).href);
      } catch {}
      if (!next) return plain("Not allowed", 400);
      target = next;
      r = null;
    }
    if (!r) return plain("Too many redirects", 502);
    if (!r.ok) return plain("Subtitle host answered " + r.status, 502);
    if ((Number(r.headers.get("Content-Length")) || 0) > SUB_MAX_BYTES) return plain("Too large", 413);
    const text = await readCapped(r, SUB_MAX_BYTES);
    if (text === null) return plain("Too large", 413);
    if (!SUBTITLE_LOOKS.test(text.slice(0, 50000))) return plain("Not a subtitle file", 415);
    return plain(text, 200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "private, max-age=3600" });
  } catch {
    return plain("Could not reach the subtitle host", 502);
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- bun scan ----------
   A one-off diagnostic for /bun-scan.html: fetches pages and scripts from ani.pm (and nothing else) so the scan page can search them for the sandbox
   check and the ad code. Admin only, same-origin only, https://ani.pm only (every redirect hop is checked), text only, size capped. */
const PEEK_MAX_BYTES = 3000000;
const PEEK_TYPE = /html|javascript|ecmascript|json|css|text\/plain|xml/i;
function peekTarget(raw, base) {
  let u;
  try {
    u = new URL(raw, base);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.hostname !== "ani.pm" || u.port || u.username || u.password) return null;
  return u;
}
async function handlePeek(request, session) {
  if (session.u !== ADMIN_ID) return plain("Not found", 404);
  const site = request.headers.get("Sec-Fetch-Site");
  if (site && site !== "same-origin") return plain("Not allowed", 403);
  const here = new URL(request.url);
  let target = peekTarget(here.searchParams.get("u") || "");
  if (!target) return plain("Only https://ani.pm addresses are allowed", 400);

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    let r = null;
    for (let hop = 0; hop <= 3; hop++) {
      r = await fetch(target.href, {
        signal: ctl.signal,
        redirect: "manual",
        headers: {
          "User-Agent": request.headers.get("User-Agent") || "Mozilla/5.0",
          Accept: "text/html,application/javascript,*/*;q=0.8",
          Referer: here.origin + "/",
        },
      });
      const loc = r.status >= 300 && r.status < 400 ? r.headers.get("Location") : null;
      if (!loc) break;
      const next = peekTarget(loc, target);
      if (!next) return json({ status: r.status, url: target.href, type: "", text: "", note: "redirected away from ani.pm: " + loc });
      target = next;
      r = null;
    }
    if (!r) return plain("Too many redirects", 502);
    const type = r.headers.get("Content-Type") || "";
    const disp = r.headers.get("Content-Disposition") || "";
    if (!PEEK_TYPE.test(type)) return json({ status: r.status, url: target.href, type, disp, text: "", note: "not a text file" });
    if ((Number(r.headers.get("Content-Length")) || 0) > PEEK_MAX_BYTES) return json({ status: r.status, url: target.href, type, disp, text: "", note: "too large" });
    const text = await readCapped(r, PEEK_MAX_BYTES);
    if (text === null) return json({ status: r.status, url: target.href, type, disp, text: "", note: "too large" });
    return json({ status: r.status, url: target.href, type, disp, text });
  } catch {
    return plain("Could not reach ani.pm", 502);
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- HLS relay ----------
   Some stream hosts send no CORS headers or refuse requests that carry this site's Referer, so hls.js cannot read them straight from the browser.
   /auth/hls?u=<url> fetches the playlist or segment on the server instead. Playlists are rewritten so every variant, segment, key and init
   file they mention comes back through this same route. Only approved, signed-in people reach it (it sits behind the session check) and only from
   this site's own pages. The page uses it as a fallback, after the direct request failed. */
const HLS_MAX_PLAYLIST = 2000000;
const HLS_PLAYLIST_TYPE = /mpegurl|m3u/i;
const hlsUrl = (abs) => "/auth/hls?u=" + encodeURIComponent(abs);

function rewritePlaylist(text, base) {
  const toProxy = (ref) => {
    try {
      const abs = new URL(ref, base);
      return /^https?:$/.test(abs.protocol) ? hlsUrl(abs.href) : ref;
    } catch {
      return ref;
    }
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith("#")) return line.replace(/URI="([^"]*)"/g, (m, u) => (u && !u.startsWith("data:") ? `URI="${toProxy(u)}"` : m));
      return toProxy(t);
    })
    .join("\n");
}

async function handleHls(request) {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site && site !== "same-origin") return plain("Not allowed", 403);
  let target = subTarget(new URL(request.url).searchParams.get("u") || "");
  if (!target) return plain("Not allowed", 400);

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 25000);
  try {
    // A host that refuses one Referer often accepts another, so try its own address, then the aniclover site, then none.
    const referers = [target.origin + "/", "https://aniclover.cc/", null];
    let r = null;
    for (let ri = 0; ri < referers.length; ri++) {
      for (let hop = 0; hop <= SUB_MAX_HOPS; hop++) {
        const h = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36", Accept: "*/*" };
        const ref = referers[ri];
        if (ref) { h.Referer = ref; h.Origin = ref.replace(/\/$/, ""); }
        const range = request.headers.get("Range");
        if (range) h.Range = range;
        r = await fetch(target.href, { signal: ctl.signal, redirect: "manual", headers: h });
        const loc = r.status >= 300 && r.status < 400 ? r.headers.get("Location") : null;
        if (!loc) break;
        let next = null;
        try { next = subTarget(new URL(loc, target).href); } catch {}
        if (!next) return plain("Not allowed", 400);
        target = next;
        r = null;
      }
      if (!r) return plain("Too many redirects", 502);
      if (r.status !== 403 && r.status !== 401) break;   // refused: try the next Referer
    }
    if (!r.ok && r.status !== 206) return plain("Stream host answered " + r.status, 502);

    const ct = r.headers.get("Content-Type") || "";
    const len = Number(r.headers.get("Content-Length")) || 0;
    const looksPlaylist = HLS_PLAYLIST_TYPE.test(ct) || /\.m3u8?$/i.test(target.pathname);
    const unsure = !looksPlaylist && (!ct || /octet-stream|text\//i.test(ct)) && len <= HLS_MAX_PLAYLIST;

    if (looksPlaylist || unsure) {
      const buf = new Uint8Array(await r.arrayBuffer());
      const head = new TextDecoder().decode(buf.slice(0, 16));
      if (looksPlaylist || head.includes("#EXTM3U")) {
        if (buf.length > HLS_MAX_PLAYLIST) return plain("Playlist too large", 413);
        const out = rewritePlaylist(new TextDecoder().decode(buf), target.href);
        return plain(out, 200, { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "private, no-store" });
      }
      return new Response(buf, { status: r.status, headers: { ...SEC_HEADERS, "Content-Type": ct || "application/octet-stream", "Cache-Control": "private, max-age=3600" } });
    }

    // A segment, key or other binary: stream it straight through.
    const headers = new Headers({ ...SEC_HEADERS, "Content-Type": ct || "application/octet-stream", "Cache-Control": "private, max-age=3600", "Accept-Ranges": "bytes" });
    for (const k of ["Content-Length", "Content-Range"]) { const v = r.headers.get(k); if (v) headers.set(k, v); }
    return new Response(r.body, { status: r.status, headers });
  } catch {
    return plain("Could not reach the stream host", 502);
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- main ---------- */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const owner = env.OWNER_ID && /^\d+$/.test(String(env.OWNER_ID).trim()) ? String(env.OWNER_ID).trim() : "";
    ADMIN_ID = owner;
    if (!ADMIN_ID) return setupPage(["OWNER_ID (required, numeric Discord user ID)"]);

    // Cloudflare gives every upload a random link (abc123.anibennie.pages.dev).
    // Discord only knows the main one, so bounce random links to the main site.
    if (url.hostname.endsWith(".anibennie.pages.dev") && request.method === "GET" && !url.pathname.startsWith("/api/")) {
      return Response.redirect("https://anibennie.pages.dev" + url.pathname + url.search, 302);
    }

    const needed = ["DISCORD_CLIENT_ID", "DISCORD_CLIENT_SECRET", "DISCORD_BOT_TOKEN", "DISCORD_PUBLIC_KEY", "SESSION_SECRET", "FAMILY"];
    const missing = needed.filter((k) => !env[k]);
    if (missing.length) return setupPage(missing);

    const path = url.pathname;
    try {
      // Embedded public files so the project can ship as just index.html + _worker.js + bun-scan.html.
      const EMBEDDED = {
        "/robots.txt": { body: "User-agent: *\nDisallow: /\n", type: "text/plain; charset=utf-8", cache: "public, max-age=3600" },
        "/manifest.webmanifest": { body: "{\n  \"name\": \"Anibennie TV\",\n  \"short_name\": \"Anibennie\",\n  \"description\": \"Private invite-only anime site for approved members.\",\n  \"start_url\": \"/\",\n  \"scope\": \"/\",\n  \"display\": \"standalone\",\n  \"background_color\": \"#000000\",\n  \"theme_color\": \"#000000\",\n  \"icons\": [\n    {\n      \"src\": \"/icon.svg\",\n      \"sizes\": \"any\",\n      \"type\": \"image/svg+xml\",\n      \"purpose\": \"any maskable\"\n    }\n  ]\n}\n", type: "application/manifest+json; charset=utf-8", cache: "public, max-age=3600" },
        "/sw.js": { body: "const CACHE = 'anibennie-shell-v1';\nconst PRECACHE = ['/offline.html', '/manifest.webmanifest', '/icon.svg'];\n\nself.addEventListener('install', (event) => {\n  event.waitUntil((async () => {\n    const cache = await caches.open(CACHE);\n    await cache.addAll(PRECACHE);\n    self.skipWaiting();\n  })());\n});\n\nself.addEventListener('activate', (event) => {\n  event.waitUntil((async () => {\n    const keys = await caches.keys();\n    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));\n    self.clients.claim();\n  })());\n});\n\nself.addEventListener('fetch', (event) => {\n  const req = event.request;\n  if (req.method !== 'GET') return;\n  const url = new URL(req.url);\n  if (url.origin !== self.location.origin) return;\n  // Never cache/intercept authenticated, admin, API, auth, Discord, or proxy routes.\n  if (url.pathname.startsWith('/auth/') || url.pathname.startsWith('/admin') || url.pathname.startsWith('/api/') || url.pathname.startsWith('/discord/')) return;\n\n  if (req.mode === 'navigate') {\n    event.respondWith((async () => {\n      try {\n        return await fetch(req);\n      } catch (_) {\n        const cache = await caches.open(CACHE);\n        return (await cache.match('/offline.html')) || Response.error();\n      }\n    })());\n    return;\n  }\n\n  // Only serve precached static shell assets from cache.\n  event.respondWith((async () => {\n    const cache = await caches.open(CACHE);\n    const cached = await cache.match(req, { ignoreSearch: true });\n    if (cached) return cached;\n    return fetch(req);\n  })());\n});\n", type: "application/javascript; charset=utf-8", cache: "no-cache" },
        "/offline.html": { body: "<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n  <meta name=\"robots\" content=\"noindex,nofollow,noarchive\">\n  <title>Anibennie - Offline</title>\n  <style>\n    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0b10;color:#f5f5f7;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:24px}\n    .card{max-width:560px;width:100%;background:#16161d;border:1px solid #2a2a35;border-radius:16px;padding:24px}\n    h1{margin:0 0 8px;font-size:28px} p{margin:0 0 12px;color:#c9c9d2}\n    .muted{font-size:14px;color:#9a9aa6}\n    button{margin-top:8px;background:#fff;color:#000;border:0;border-radius:10px;padding:10px 14px;font:600 14px system-ui;cursor:pointer}\n  </style>\n</head>\n<body>\n  <main class=\"card\">\n    <p class=\"muted\">Anibennie TV</p>\n    <h1>You're offline</h1>\n    <p>Check your connection and try again. For privacy, signed-in pages are not cached for offline use.</p>\n    <p class=\"muted\">When you're back online, reload to continue where you left off.</p>\n    <button type=\"button\" onclick=\"location.reload()\">Try again</button>\n  </main>\n</body>\n</html>\n", type: "text/html; charset=utf-8", cache: "public, max-age=300" },
        "/icon.svg": { body: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 512 512\" role=\"img\" aria-label=\"Anibennie TV\">\n  <defs>\n    <linearGradient id=\"g\" x1=\"0\" x2=\"1\" y1=\"0\" y2=\"1\">\n      <stop offset=\"0%\" stop-color=\"#2a2a38\"/>\n      <stop offset=\"100%\" stop-color=\"#111118\"/>\n    </linearGradient>\n  </defs>\n  <rect width=\"512\" height=\"512\" rx=\"112\" fill=\"url(#g)\"/>\n  <path d=\"M150 352l52-192h44l26 96 26-96h44l52 192h-46l-28-112-30 112h-36l-30-112-28 112z\" fill=\"#f5f5f7\"/>\n  <rect x=\"150\" y=\"372\" width=\"212\" height=\"18\" rx=\"9\" fill=\"#7dd3fc\"/>\n</svg>\n", type: "image/svg+xml; charset=utf-8", cache: "public, max-age=86400" },
      };
      if (EMBEDDED[path] && (request.method === "GET" || request.method === "HEAD")) {
        const f = EMBEDDED[path];
        const headers = { ...SEC_HEADERS, "Content-Type": f.type, "Cache-Control": f.cache, "X-Robots-Tag": "noindex, nofollow, noarchive" };
        if (f.type.includes("text/html")) headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
        if (request.method === "HEAD") return new Response(null, { status: 200, headers });
        return new Response(f.body, { status: 200, headers });
      }
      if (path === "/discord/interactions" && request.method === "POST") return await handleInteraction(request, env);
      if (path.startsWith("/api/")) return await handleApi(request, env);
      if (path === "/auth/login") return handleLogin(request, env);
      if (path === "/auth/callback") return await handleCallback(request, env, ctx);
      if (path === "/auth/logout") return await handleLogout(request, env);

      const session = await verify(getCookie(request, COOKIE), env.SESSION_SECRET);
      const wantsPage = request.method === "GET" && (request.headers.get("Accept") || "").includes("text/html");

      if (path === "/auth/status") {
        if (!session) return json({ s: "none" }, 401);
        return json({ s: (await statusOf(env, session)).s });
      }

      if (!session) {
        return wantsPage || path.startsWith("/admin") ? loginPage() : plain("Sign in required", 401);
      }

      if (path === "/admin" || path.startsWith("/admin/")) return await handleAdmin(request, env, session);

      // Everything else: only approved people.
      let refreshed = null;
      // Device binding: the session remembers which device it was checked on (dv). A copied session cookie
      // or a second device never matches, so it falls through to the full check below.
      const devOn = DEVICE_LIMIT > 0 && session.u !== ADMIN_ID;
      const fp = devOn ? validFp(getCookie(request, FP_COOKIE)) : null;
      const dh = fp ? await deviceHash(env, session.u, fp) : null;
      const fresh = session.c && now() - session.c < RECHECK_SECONDS;
      if (!(fresh && (!devOn || (dh && session.dv === dh)))) {
        const { s, rec } = await statusOf(env, session);
        if (s === "approved") {
          if (devOn) {
            if (!dh) return wantsPage ? devicePage() : plain("Device check needed", 403);
            if ((await checkDevice(env, session.u, rec, dh, request)) === "blocked") {
              return wantsPage ? deviceBlockedPage(session) : plain("This account is linked to other devices", 403);
            }
          }
          refreshed = cookie(COOKIE, await sign({ ...session, c: now(), ...(dh ? { dv: dh } : {}) }, env.SESSION_SECRET), { maxAge: Math.max(session.e - now(), 60) });
        } else if (s === "pending") {
          return wantsPage ? pendingPage(session) : plain("Waiting for approval", 403);
        } else if (s === "denied") {
          return wantsPage ? deniedPage(session.n) : plain("Access not granted", 403);
        } else if (s === "none") {
          return wantsPage ? loginPage([clearCookie(COOKIE)]) : plain("Sign in required", 401, { "Set-Cookie": clearCookie(COOKIE) });
        } else if (!(session.c && now() - session.c < GRACE_SECONDS)) {
          // storage unreachable and this person hasn't been verified recently
          return wantsPage ? errorPage("Couldn't verify your access right now. Please try again in a moment.", 503) : plain("Try again", 503);
        }
      }
      const withRefresh = (res) => {
        if (refreshed) res.headers.append("Set-Cookie", refreshed);
        return res;
      };

      if (path === "/auth/me" && request.method === "GET") {
        const me = profileOf(session);
        if (me.admin) {
          try {
            me.pending = (await listUsers(env)).filter((u) => u.s === "pending").length;
          } catch {}
        }
        return withRefresh(json(me));
      }
      if (path === "/auth/watch" && request.method === "POST") return withRefresh(await handleWatch(request, env, ctx, session));
      if (path === "/auth/sub" && request.method === "GET") return withRefresh(await handleSub(request));
      if (path === "/auth/hls" && request.method === "GET") return withRefresh(await handleHls(request));
      if (path === "/auth/peek" && request.method === "GET") return withRefresh(await handlePeek(request, session));

      const assetRes = await env.ASSETS.fetch(request);
      const out = new Response(assetRes.body, assetRes);
      const ct = (out.headers.get("Content-Type") || "").toLowerCase();
      const isHtml = ct.includes("text/html") || path === "/" || path.endsWith(".html");
      out.headers.set("Cache-Control", "private, no-cache"); // revalidate every visit, never cached by shared caches
      out.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
      for (const [k, v] of Object.entries(SEC_HEADERS)) out.headers.set(k, v);
      if (isHtml) {
        // Header CSP complements the meta CSP and can enforce frame-ancestors.
        out.headers.set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline' https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.4.12/hls.min.js https://cdn.jsdelivr.net/npm/hls.js@1.4.12/dist/hls.min.js https://cdnjs.cloudflare.com/ajax/libs/mux.js/6.3.0/mux.min.js; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; img-src https: http: data: blob:; media-src https: http: data: blob:; connect-src https: http: data: blob:; frame-src https: http:; worker-src blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      }
      return withRefresh(out);
    } catch (err) {
      // Anything unexpected becomes a readable page instead of Cloudflare's bare Error 1101.
      console.log("Unhandled error -", String((err && err.stack) || err));
      const wantsPage = request.method === "GET" && (request.headers.get("Accept") || "").includes("text/html");
      return wantsPage ? errorPage("Something unexpected happened. Please try again in a moment.", 500) : plain("Server error", 500);
    }
  },
};
