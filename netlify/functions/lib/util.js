/**
 * Shared helpers for the INOCULENS Tunnel Netlify backend.
 * Storage: Netlify Blobs (store name "tunnel"). No external DB account needed.
 *
 * Key layout:
 *   sessions/<sessionId>            { createdAt }
 *   link/<host>/<code>              { code, original, short, domain, sessionId,
 *                                     deleteToken, label, clickCount, platform, createdAt }
 *   clicks/<host>/<code>/<clickId>  { id, timestamp, ip }
 *   domain/<hostname>               { domain, sessionId, status, paymentStatus,
 *                                     isVerified, verificationToken, sslTarget,
 *                                     dnsVerification:{cnameValid,txtVerified,sslVerified},
 *                                     discount, quote, createdAt }
 *   wallet/meta                     { nextIndex }
 *   rl/<name>/<ip>/<windowMinute>   { count }
 *   feedback/<date>-<ts36>-<rand8>   { id, sessionId, message, contact,
 *                                     createdAt, ip, ua }
 */
import { getStore, connectLambda } from "@netlify/blobs";
import { randomBytes } from "node:crypto";

export function store(event) {
  // Netlify Functions run in Lambda-compatibility mode: the Blobs environment
  // is NOT auto-configured unless we bind the incoming Lambda event first.
  // Without this every backend call fails with MissingBlobsEnvironmentError
  // (the "unexpected error" seen in production). See:
  // https://www.npmjs.com/package/@netlify/blobs (connectLambda).
  if (event) {
    try {
      connectLambda(event);
    } catch (e) {
      console.error("connectLambda failed:", e?.message || e);
    }
  }
  const siteID = process.env.NETLIFY_SITE_ID || process.env.SITE_ID || null;
  const token =
    process.env.NETLIFY_BLOBS_TOKEN || process.env.NETLIFY_TOKEN || process.env.BLOBS_TOKEN || null;
  // Scheduled functions have no HTTP event, so they rely on explicit env.
  // Regular functions prefer the event-bound environment and only fall back
  // to explicit siteID+token when both are configured (e.g. local dev).
  // NOTE on consistency: the siteID+token path talks to the Netlify API
  // origin (strongly consistent). The event-bound path reads from the
  // edge cache (eventually consistent, up to ~60s drift for updates and
  // a few seconds even for new keys in practice). The store is therefore
  // intentionally opened WITHOUT a store-level consistency flag — a global
  // "strong" would throw BlobsConsistencyError on runtimes whose Lambda
  // context carries no uncachedEdgeURL. Instead, reads that must see
  // their own writes use freshGet()/getWithRetry() below (strong-first
  // with graceful fallback + bounded retries).
  if (siteID && token) {
    try {
      return getStore({ name: "tunnel", siteID, token });
    } catch (e) {
      console.error("getStore(siteID+token) failed, falling back:", e?.message || e);
    }
  }
  return getStore("tunnel");
}

// ---------- Read-your-writes helpers (Netlify Blobs eventual consistency) ----------
// Background: Blobs edge reads lag writes (a few seconds in practice, up to
// 60s for updates/deletes). The same browser that just created a session or
// link can therefore re-read stale state ("Unknown or missing session",
// empty history) until the edge catches up. These helpers close that gap
// WITHOUT slowing the happy path:
//  - freshGet: fast eventual read first (edge-cached, same speed as a plain
//    s.get). Only when the key reads MISSING does it try one strong-
//    consistent read (origin, slower but fresh). Found keys cost exactly one
//    fast read — identical latency to before.
//  - getWithRetry: bounded re-reads for keys that were JUST written. First
//    attempt is immediate; later attempts wait briefly. Total worst-case
//    budget is kept under ~1s so genuinely unknown keys still 404 quickly,
//    while the frontend's own retry covers longer lag windows.

export function isStrongConsistencyError(e) {
  if (!e) return false;
  if (e.name === "BlobsConsistencyError") return true;
  return /strong consistency|uncachedEdgeURL/i.test(e.message || "");
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function freshGet(s, key, opts = {}) {
  const v = await s.get(key, opts);
  if (v !== null && v !== undefined) return v;
  // Missing on the fast path — may be edge lag on a just-written key.
  // One strong read (origin) before concluding it is really absent.
  try {
    return await s.get(key, { ...opts, consistency: "strong" });
  } catch (e) {
    if (isStrongConsistencyError(e)) return v;
    throw e;
  }
}

export async function getWithRetry(s, key, opts = {}, { attempts = 3, delayMs = 350 } = {}) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(delayMs);
    try {
      const v = await freshGet(s, key, opts);
      if (v !== null && v !== undefined) return v;
      last = v;
    } catch (e) {
      console.error(`getWithRetry(${key}) attempt ${i + 1}/${attempts} failed:`, e?.message || e);
      if (i === attempts - 1) throw e;
    }
  }
  return last;
}

// Run async work over items with bounded parallelism: sequential await in a
// for-loop pays a full round-trip per item (N x RTT), while unbounded
// Promise.all can burst hundreds of requests at once. Batches of ~12 keep
// list scans (links/domains/clicks) fast without hammering the store.
export async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  const n = Math.max(1, Math.floor(limit) || 1);
  for (let i = 0; i < items.length; i += n) {
    const chunk = items.slice(i, i + n);
    const res = await Promise.all(chunk.map((it, j) => fn(it, i + j)));
    for (let j = 0; j < res.length; j++) out[i + j] = res[j];
  }
  return out;
}

/**
 * List all blob entries under a prefix. The client auto-paginates by
 * default; `paginate: true` yields an AsyncIterator on newer versions.
 * This helper works with either behavior.
 */
export async function listAll(s, prefix) {
  try {
    const res = await s.list({ prefix });
    if (res && Array.isArray(res.blobs)) return res.blobs;
  } catch (e) {
    console.error(`listAll(${prefix}) failed:`, e?.message || e);
    return [];
  }
  // Fallback: manual pagination iterator.
  const all = [];
  try {
    for await (const entry of s.list({ prefix, paginate: true })) {
      if (entry && Array.isArray(entry.blobs)) all.push(...entry.blobs);
    }
  } catch (e) {
    console.error(`listAll(${prefix}) paginated failed:`, e?.message || e);
  }
  return all;
}

// ---------- HTTP ----------

export function json(statusCode, obj) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(obj),
  };
}

export const ok = (obj = {}) => json(200, obj);

/** Error shape the frontend understands: { error: { code, message } }. */
export function fail(statusCode, code, message) {
  return json(statusCode, { error: { code, message } });
}

// ---------- Validation ----------
// Sessions are exactly 10 alphanumerics without "1" and without specials.
// Admin keys are exactly 10 chars, always contain "1",
// specials "@#$" allowed (never valid as session, so auto-routes to admin).
export const SESSION_RE = /^[A-Za-z023456789]{10}$/;
export const ADMIN_RE = /^[A-Za-z0-9\-_!@#$]{10}$/;
export const CODE_RE = /^[A-Za-z0-9_-]{1,60}$/;
export const MAX_SLUG_LEN = 60;
export const MAX_ORIGINAL_URL_LEN = 2048;
export const HOST_RE = /^(?=.{1,253}$)(?!-)[A-Za-z0-9-]{1,63}(?<!-)(\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*\.[A-Za-z]{2,}$/;

export function validSessionId(v) {
  return typeof v === "string" && SESSION_RE.test(v) && !v.includes("1");
}

export function validAdminKey(v) {
  return typeof v === "string" && ADMIN_RE.test(v) && v.includes("1");
}

export function validSlug(v) {
  return typeof v === "string" && CODE_RE.test(v);
}

export function cleanDomain(raw) {
  if (typeof raw !== "string") return null;
  const d = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  if (!HOST_RE.test(d)) return null;
  return d;
}

export function validHttpUrl(v) {
  try {
    if (typeof v !== "string") return false;
    const t = v.trim();
    if (!t || t.length > MAX_ORIGINAL_URL_LEN) return false;
    // Reject whitespace/control chars and obvious HTML/JS injection carriers.
    // new URL() already rejects most, but explicit keeps errors clear and
    // blocks encoded bypass attempts before parsing.
    if (/[\x00-\x1F\x7F<>\"\\^`{|}]/.test(t) || /\s/.test(t)) return false;
    const u = new URL(t);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    // Block userinfo (https://user:pass@host) — classic phishing carrier.
    if (u.username || u.password) return false;
    if (!u.hostname || u.hostname.length > 253) return false;
    return true;
  } catch {
    return false;
  }
}

// ---------- IDs / tokens ----------

const CODE_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const TOKEN_ALPHABET = CODE_ALPHABET + "-_";

function randFrom(alphabet, n) {
  // Rejection sampling: avoids modulo bias from `byte % len`.
  const len = alphabet.length;
  const max = 256 - (256 % len);
  let out = "";
  while (out.length < n) {
    const buf = randomBytes(n * 2);
    for (let i = 0; i < buf.length && out.length < n; i++) {
      if (buf[i] < max) out += alphabet[buf[i] % len];
    }
  }
  return out;
}

export const newCode = (n = 8) => randFrom(CODE_ALPHABET, n);
export const newToken = (n = 24) => randFrom(TOKEN_ALPHABET, n);
export const newClickId = () => `${Date.now().toString(36)}-${randFrom(CODE_ALPHABET, 8)}`;

// ---------- Platform deep links (app-opening targets) ----------
// detectPlatform() mirrors the frontend badge. buildAppTargets() goes further:
// for a supported social URL it returns everything the resolver's
// frictionless interstitial needs to break out of in-app browsers:
//   - https:         original URL (universal link + install-missing fallback)
//   - iosScheme:     custom-scheme URL for iOS (instagram://, vnd.youtube:// …)
//   - androidIntent:  intent:// URL with package + browser fallback for Android
// Desktop + crawlers keep a direct 302; mobile gets the interstitial which
// auto-fires these targets and falls back to https when no app is installed.

const PLATFORM_PATTERNS = [
  ["youtube", /^(https?:\/\/)?(www\.|m\.)?(youtube\.com|youtu\.?be)\//i],
  ["instagram", /^(https?:\/\/)?(www\.|m\.)?instagram\.com\//i],
  ["facebook", /^(https?:\/\/)?(www\.|m\.|web\.)?(facebook\.com|fb\.?com)\//i],
  ["twitter", /^(https?:\/\/)?(www\.|mobile\.)?(twitter\.com|x\.com)\//i],
  ["tiktok", /^(https?:\/\/)?((www|m|vm|vt)\.)?tiktok\.com\//i],
  ["linkedin", /^(https?:\/\/)?(www\.)?linkedin\.com\//i],
];

const PLATFORM_META = {
  youtube: { appName: "YouTube", androidPackage: "com.google.android.youtube" },
  instagram: { appName: "Instagram", androidPackage: "com.instagram.android" },
  facebook: { appName: "Facebook", androidPackage: "com.facebook.katana" },
  twitter: { appName: "X", androidPackage: "com.twitter.android" },
  tiktok: { appName: "TikTok", androidPackage: "com.zhiliaoapp.musically" },
  linkedin: { appName: "LinkedIn", androidPackage: "com.linkedin.android" },
};

export function detectPlatform(url) {
  for (const [key, re] of PLATFORM_PATTERNS) {
    if (re.test(String(url))) return key;
  }
  return null;
}

function parseHttpUrl(v) {
  try {
    const t = String(v || "").trim();
    if (!t || t.length > MAX_ORIGINAL_URL_LEN) return null;
    const u = new URL(t);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password || !u.hostname) return null;
    return u;
  } catch {
    return null;
  }
}

function toIntentUrl(httpsUrl, androidPackage, intentHost) {
  if (!/^[A-Za-z0-9_.]+$/.test(String(androidPackage || ""))) return null;
  const u = parseHttpUrl(httpsUrl);
  if (!u) return null;
  const host = String(intentHost || u.hostname).toLowerCase();
  if (!HOST_RE.test(host)) return null;
  // Intent host part carries path+query only (no fragment); the full https
  // URL (fragment included) travels as the browser fallback extra.
  const path = `${u.pathname}${u.search}` || "/";
  return (
    `intent://${host}${path}` +
    `#Intent;package=${androidPackage};scheme=https;` +
    `S.browser_fallback_url=${encodeURIComponent(httpsUrl)};end`
  );
}

function schemeSwap(httpsUrl, scheme) {
  const u = parseHttpUrl(httpsUrl);
  if (!u) return null;
  return `${scheme}://${u.hostname}${u.pathname}${u.search}${u.hash}`;
}

function youtubeVideoId(u) {
  try {
    const host = u.hostname.toLowerCase().replace(/^(www\.|m\.)/, "");
    if (host === "youtu.be") {
      const id = u.pathname.split("/").filter(Boolean)[0] || "";
      return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
    }
    if (host === "youtube.com") {
      const v = u.searchParams.get("v");
      if (v && /^[A-Za-z0-9_-]{6,20}$/.test(v)) return v;
      const m = u.pathname.match(/^\/(shorts|live|embed|v)\/([A-Za-z0-9_-]{6,20})/);
      if (m) return m[2];
    }
  } catch { /* fall through */ }
  return null;
}

export function buildAppTargets(originalUrl) {
  const platform = detectPlatform(originalUrl);
  if (!platform || !PLATFORM_META[platform]) return null;
  const u = parseHttpUrl(originalUrl);
  if (!u) return null;
  // Canonical https: upgrade http -> https so intents/schemes are consistent.
  u.protocol = "https:";
  const https = u.toString();
  const { appName, androidPackage } = PLATFORM_META[platform];
  const bareHost = u.hostname.toLowerCase().replace(/^(www\.|m\.|mobile\.|web\.)/, "");

  let iosScheme = null;
  let intentHost = u.hostname.toLowerCase();
  if (platform === "youtube") {
    const vid = youtubeVideoId(u);
    if (vid) {
      // Keep timestamp/playlist context where present (t, list, index).
      const keep = new URLSearchParams();
      keep.set("v", vid);
      for (const k of ["t", "start", "list", "index"]) {
        const val = u.searchParams.get(k);
        if (val) keep.set(k, val);
      }
      iosScheme = `vnd.youtube://watch?${keep.toString()}`;
      const intentPath = `/watch?${keep.toString()}`;
      const androidIntent = `intent://www.youtube.com${intentPath}` +
        `#Intent;package=${androidPackage};scheme=https;` +
        `S.browser_fallback_url=${encodeURIComponent(https)};end`;
      return { platform, appName, https, iosScheme, androidIntent };
    }
    iosScheme = schemeSwap(https, "youtube");
  } else if (platform === "instagram") {
    iosScheme = schemeSwap(https, "instagram");
  } else if (platform === "facebook") {
    iosScheme = schemeSwap(https, "fb");
    intentHost = bareHost === "fb.com" ? "www.facebook.com" : intentHost;
  } else if (platform === "twitter") {
    iosScheme = schemeSwap(https, "twitter");
  } else if (platform === "tiktok") {
    iosScheme = schemeSwap(https, "tiktok");
  } else if (platform === "linkedin") {
    iosScheme = schemeSwap(https, "linkedin");
  }
  if (!iosScheme) return null;
  const androidIntent = toIntentUrl(https, androidPackage, intentHost);
  if (!androidIntent) return null;
  return { platform, appName, https, iosScheme, androidIntent };
}

// ---------- Redirect policy: who gets the app-open interstitial? ----------
// - Crawlers/preview bots (incl. curl-like tools) get a direct 302 so link
//   previews unfurl against the real destination, not our interstitial.
// - Desktops get a direct 302 (OS already routes installed apps; the page
//   would be pure friction).
// - Mobile — or an unknown UA with no desktop token (e.g. a proxy that
//   stripped it) — gets the frictionless interstitial: it auto-fires the
//   native target and falls back to https when no app is installed.

const BOT_UA_RE =
  /facebookexternalhit|facebot|twitterbot|linkedinbot|slackbot|telegrambot|discordbot|whatsapp|googlebot|bingbot|duckduckbot|baiduspider|yandexbot|embedly|quora|pinterestbot|bytespider|applebot|crawler|spider|preview|curl|wget|python-requests|python-urllib|go-http-client|postman|insomnia|httpie/i;

const MOBILE_UA_RE = /android|iphone|ipad|ipod|mobile|phone|musical_ly|tiktok|instagram|fbav|fbios|fb_iab|fban/i;

const DESKTOP_UA_RE = /windows nt|macintosh|cros x11|x11|linux x86_64/i;

export function isBotUA(ua) {
  return BOT_UA_RE.test(String(ua || ""));
}

export function isMobileUA(ua) {
  return MOBILE_UA_RE.test(String(ua || ""));
}

export function isDesktopUA(ua) {
  const s = String(ua || "");
  // Android UAs contain "Linux" — mobile wins over desktop.
  if (MOBILE_UA_RE.test(s)) return false;
  return DESKTOP_UA_RE.test(s);
}

export function shouldServeInterstitial(ua, targets) {
  if (!targets || !targets.https || !targets.iosScheme || !targets.androidIntent) return false;
  const s = String(ua || "");
  if (isBotUA(s)) return false;
  if (isMobileUA(s)) return true;
  // Unknown UA (empty / stripped by a proxy): favor app-open over desktop
  // speed — the interstitial still falls back to the browser automatically.
  if (!isDesktopUA(s)) return true;
  return false;
}

// ---------- Client IP (visitor attribution for click analytics) ----------
// Trust order (evidence-based):
// 1. x-nf-client-connection-ip — the ONLY header Netlify commits to
//    maintaining (staff-confirmed). Stamped by Netlify's edge.
// 2. cf-connecting-ip — set authoritatively by Cloudflare on SaaS traffic
//    (our tunnel-custom-host Worker forwards it verbatim; direct hits only
//    carry it if the client forged it, which pollutes just the forger's
//    own rows/buckets).
// Dropped (all previously trusted here): client-ip (removed by Netlify in
// 2022; since observed carrying 127.0.0.1 / CGNAT garbage) and x-bb-ip
// (internal implementation detail slated for removal per Netlify staff).
// X-Forwarded-For fallback takes the FIRST public entry, never the last:
// the last hop is our own infrastructure (proxies append downstream),
// while the first entry is the original client as seen at ingress.

export function isIpLiteral(v) {
  const s = String(v || "").trim();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) return true;
  if (s.includes(":")) return true;
  return false;
}

function isNonRoutableIp(v) {
  const s = String(v || "").trim().toLowerCase();
  if (s === "unknown" || s === "") return true;
  if (s === "127.0.0.1" || s === "::1") return true;
  if (s.startsWith("127.") || s === "0.0.0.0" || s === "::") return true;
  if (/^10\./.test(s) || /^192\.168\./.test(s) || /^169\.254\./.test(s)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(s)) return true;
  if (s.startsWith("fe80:") || s.startsWith("fc00:") || s.startsWith("fd")) {
    if (s.includes(":")) return true;
  }
  return false;
}

function firstPublicIp(v) {
  const parts = String(v || "").split(",").map((x) => x.trim()).filter(Boolean);
  for (const p of parts) {
    if (!isIpLiteral(p) || isNonRoutableIp(p)) continue;
    return p;
  }
  return "";
}

export function trustedRawIp(event) {
  const h = event.headers || {};
  const lowered = {};
  for (const [k, v] of Object.entries(h)) lowered[String(k).toLowerCase()] = v;
  const pick = (v) => String(v || "").split(",")[0].trim();
  const nf = pick(lowered["x-nf-client-connection-ip"]);
  if (nf && isIpLiteral(nf) && !isNonRoutableIp(nf)) return nf;
  const cf = pick(lowered["cf-connecting-ip"]);
  if (cf && isIpLiteral(cf) && !isNonRoutableIp(cf)) return cf;
  return firstPublicIp(lowered["x-forwarded-for"]) || "unknown";
}

// Click attribution with path-aware source selection (resolve.js only).
// Why not trustedRawIp: on the edge-rewritten resolve path the Netlify
// headers demonstrably carry edge-egress IPs (Frankfurt EC2 recorded for
// real ISP/VPN visitors, 2026-09), so they are excluded here entirely.
//   - Custom host (always SaaS-proxied): cf-connecting-ip, set by
//     Cloudflare itself (client forgeries are overwritten before our
//     Worker) and forwarded verbatim by tunnel-custom-host.
//   - System host (direct): x-tunnel-client-ip, stamped at edge ingress
//     from context.ip with overwrite semantics (client forgeries replaced).
//   - Last resort: first public X-Forwarded-For entry.
// Every source is validated as a routable IP literal; anything else falls
// through to "unknown" rather than recording infrastructure addresses.
export function clickClientIp(event, servingHost) {
  const h = event.headers || {};
  const lowered = {};
  for (const [k, v] of Object.entries(h)) lowered[String(k).toLowerCase()] = v;
  const pick = (v) => String(v || "").split(",")[0].trim();
  const validOrEmpty = (v) => (v && isIpLiteral(v) && !isNonRoutableIp(v) ? v : "");
  const isCustom = !!cleanDomain(servingHost) && !isSystemShortHost(cleanDomain(servingHost));
  // Custom hosts are always SaaS-proxied. Proven in production (2026-09):
  // CF-Connecting-IP does NOT arrive (stripped or rewritten to egress in
  // transit) while the edge stamp IS Cloudflare egress here — so neither may
  // win; both would record infrastructure as the visitor. Order:
  // X-Tunnel-Forwarded (custom name set by our Worker, untouched in transit)
  // → first-public XFF → CF-Connecting-IP (kept as fallback: harmless when
  // absent, catches the world where it arrives genuine) → honest "unknown".
  if (isCustom) {
    return (
      validOrEmpty(pick(lowered["x-tunnel-forwarded"])) ||
      firstPublicIp(lowered["x-forwarded-for"]) ||
      validOrEmpty(pick(lowered["cf-connecting-ip"])) ||
      "unknown"
    );
  }
  return (
    validOrEmpty(pick(lowered["x-tunnel-client-ip"])) ||
    validOrEmpty(pick(lowered["cf-connecting-ip"])) ||
    firstPublicIp(lowered["x-forwarded-for"]) ||
    "unknown"
  );
}

function expandIPv6Groups(ip) {
  const noSuffix = String(ip || "").trim().toLowerCase().split("/")[0];
  if (!noSuffix.includes(":")) return null;
  const halves = noSuffix.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const valid = (g) => /^[0-9a-f]{0,4}$/.test(g);
  if (!head.every(valid) || !tail.every(valid)) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 0) return null;
  const full = [...head, ...Array(missing).fill("0"), ...tail];
  if (full.length !== 8) return null;
  return full.map((g) => {
    const n = g.replace(/^0+(?=[0-9a-f])/, "");
    return n === "" ? "0" : n;
  });
}

export function clientIp(event) {
  return truncateIp(trustedRawIp(event));
}

// Truncation shared by clientIp (rate limits, admin) and click logging:
// IPv4 → /24, IPv6 → /64. Privacy-preserving default; full addresses are
// stored only in the dedicated click fullIp field (see resolve.js).
export function truncateIp(raw) {
  const r = String(raw ?? "");
  if (r.includes(":") && r.includes(".")) return r; // unexpected mix, keep
  if (r.includes(":")) {
    // IPv6 → /64, expanded first so compressed spellings share one bucket.
    const groups = expandIPv6Groups(r);
    if (!groups) return "v6invalid";
    return groups.slice(0, 4).join(":") + "::/64";
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(r)) {
    // IPv4 → zero last octet
    return r.split(".").slice(0, 3).join(".") + ".0";
  }
  return r;
}

// ---------- Simple rate limiting (per IP, per minute window) ----------

export async function checkRate(s, name, ip, limit) {
  const win = Math.floor(Date.now() / 60000);
  const key = `rl/${name}/${ip}/${win}`;
  const cur = (await s.get(key, { type: "json" })) || { count: 0 };
  cur.count += 1;
  // Bookkeeping write is fire-and-forget: the verdict above never waits for
  // it. Worst case under concurrency is slight undercounting (fail-open),
  // which is the safe direction for rate limiting and doesn't move the
  // brute-force math on any gated secret.
  s.setJSON(key, cur).catch((e) => console.error(`checkRate(${name}) save failed:`, e?.message || e));
  return cur.count <= limit;
}

// ---------- DNS verification via DNS-over-HTTPS (no Cloudflare key needed) ----------

async function doh(name, type) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(
      `https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${type}`,
      { signal: ctrl.signal }
    );
    if (!res.ok) throw new Error(`DoH lookup failed (${res.status})`);
    const data = await res.json();
    return (data.Answer || []).map((a) => String(a.data));
  } finally {
    clearTimeout(t);
  }
}

// Same as doh(), but distinguishes transport failure ({ ok:false }) from a
// definitive empty answer ({ ok:true, answers:[] }). Lets per-field checks
// fail OPEN on hiccups (keep the stored badge) while still failing CLOSED
// on definitive negatives.
async function dohResult(name, type) {
  try {
    return { ok: true, answers: await doh(name, type) };
  } catch {
    return { ok: false, answers: [] };
  }
}

// Cloudflare edge CIDRs (published, used only as a last-resort alias proof).
// Exact /24+/64 overlap fails across anycast POPs (prod target IPs differ by
// region from the flattened domain IPs), so when pool matching misses we
// accept domain IPs inside Cloudflare ranges — combined with the separately
// required TXT ownership + SaaS hostname activation, this cannot hijack (an
// attacker can't pass another domain's TXT). Fetched live with an embedded
// fallback snapshot; cached per warm instance.
const CF_V4_FALLBACK = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
  "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
  "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
];
const CF_V6_FALLBACK = [
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32",
  "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];
let cfRangesCache = { at: 0, v4: [], v6: [] };
function ipv4ToInt(ip) {
  const m = String(ip || "").trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const o = m.slice(1, 5).map(Number);
  if (o.some((n) => !(n >= 0 && n <= 255))) return null;
  return ((o[0] * 256 + o[1]) * 256 + o[2]) * 256 + o[3];
}
function v4InCidr(ip, cidr) {
  try {
    const [base, bits] = String(cidr).split("/");
    const b = ipv4ToInt(base);
    const i = ipv4ToInt(ip);
    const n = Number(bits);
    if (b === null || i === null || !(n >= 0 && n <= 32)) return false;
    if (n === 0) return true;
    const mask = n === 32 ? 0xffffffff : (0xffffffff << (32 - n)) >>> 0;
    return ((b & mask) >>> 0) === ((i & mask) >>> 0);
  } catch { return false; }
}
function ipv6Groups(ip) {
  const g = expandIPv6Groups(ip);
  if (!g) return null;
  try {
    return g.map((part) => parseInt(part, 16));
  } catch { return null; }
}
function v6InCidr(ip, cidr) {
  // No BigInt: compare full 16-bit groups, then the partial-group mask.
  try {
    const parts = String(cidr).split("/");
    const n = Number(parts[1]);
    if (!(n >= 0 && n <= 128)) return false;
    const b = ipv6Groups(parts[0]);
    const a = ipv6Groups(ip);
    if (!b || !a) return false;
    if (b.some((x) => !Number.isInteger(x)) || a.some((x) => !Number.isInteger(x))) return false;
    const full = Math.floor(n / 16);
    const rem = n % 16;
    for (let i = 0; i < full; i++) {
      if (b[i] !== a[i]) return false;
    }
    if (rem > 0) {
      const mask = (0xffff << (16 - rem)) & 0xffff;
      if ((b[full] & mask) !== (a[full] & mask)) return false;
    }
    return true;
  } catch { return false; }
}
async function cfEdgeRanges() {
  const now = Date.now();
  if (cfRangesCache.at && now - cfRangesCache.at < 3600000 && cfRangesCache.v4.length) {
    return cfRangesCache;
  }
  const fetchList = async (url) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 3500);
    try {
      const r = await fetch(url, { signal: ctrl.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return String(await r.text()).split(/\s+/).map((s) => s.trim()).filter((s) => s.includes("/"));
    } finally {
      clearTimeout(t);
    }
  };
  try {
    const [v4, v6] = await Promise.all([
      fetchList("https://www.cloudflare.com/ips-v4").catch(() => []),
      fetchList("https://www.cloudflare.com/ips-v6").catch(() => []),
    ]);
    const out = {
      at: now,
      v4: v4.length ? v4 : CF_V4_FALLBACK,
      v6: v6.length ? v6 : CF_V6_FALLBACK,
    };
    cfRangesCache = out;
    return out;
  } catch {
    return { at: now, v4: CF_V4_FALLBACK, v6: CF_V6_FALLBACK };
  }
}

export function routingTarget() {
  // SaaS CNAME target customers must point at (proxied, Cloudflare for SaaS).
  // INOCULENS account (inoculens.com): customers.inoculens.com -> proxy-fallback
  // -> Worker tunnel-custom-host -> Netlify resolver. Override per deploy.
  return (process.env.ROUTING_TARGET || "customers.inoculens.com").toLowerCase();
}

export function systemShortHost() {
  // Primary (default) system short-link host (DNS-only to Netlify, direct,
  // no SaaS). Fallback for mints that name no domain.
  return (process.env.SITE_URL || "s.inoculens.com").toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
}

// Every free system short-link host, primary first. Each is its own slug
// namespace (link/<host>/<code>), so s.inoculens.com/promo and
// short-link.inoculens.com/promo coexist for different users, first come
// first served per host. All are DNS-only to Netlify (direct, no SaaS),
// reserved from custom-domain claims, and never gated on payment.
// Override the extra hosts with SYSTEM_SHORT_HOSTS_EXTRA (comma-separated;
// set it to "-" to run with the primary host only).
export function systemShortHosts() {
  const norm = (v) => String(v || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const raw = process.env.SYSTEM_SHORT_HOSTS_EXTRA;
  const extra = raw == null || raw === "" ? ["short-link.inoculens.com"] : raw === "-" ? [] : raw.split(",");
  const out = [systemShortHost()];
  for (const h of extra) {
    const n = norm(h);
    if (n && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(n) && !out.includes(n)) out.push(n);
  }
  return out;
}

export function isSystemShortHost(host) {
  const h = String(host || "").trim().toLowerCase();
  return !!h && systemShortHosts().includes(h);
}

// Uniform fallback pairing: fallback(X) serves short links from the canonical
// www.X (normal SaaS CNAME flow) while X itself 301-redirects to www.X via the
// redirect edge — for ANY entered X (apex, www, or deeper). Proven live: the
// edge maps any Host -> www.Host, path-preserving, over IPv4 and IPv6, so the
// pairing never touches names outside what the user entered (no zone-apex
// hijacking). The entered host is always the display label + identity anchor;
// the canonical only ever appears inside the routing DNS instructions.
export const APEX_REDIRECT_IPV4 = "65.21.184.101";
export const APEX_REDIRECT_IPV6 = "2a01:4f9:c012:a304::1";

export function apexRedirectTargets() {
  return { ipv4: APEX_REDIRECT_IPV4, ipv6: APEX_REDIRECT_IPV6 };
}

// Canonical for a fallback redirect host (X -> www.X), whatever X looks like —
// including hosts that already start with www. (www.apex.com -> www.www.apex.com).
// Length-guarded: over-long inputs yield null instead of an invalid hostname.
export function fallbackCanonicalFor(host) {
  const d = cleanDomain(host);
  if (!d || d.length + 4 > 253) return null;
  return `www.${d}`;
}

// Derive the www canonical for an apex (example.com -> www.example.com).
// Blind prefixer (returns null only for empty/www. inputs) — legacy pairing
// path only; new code uses fallbackCanonicalFor above.
export function wwwForApex(apex) {
  const d = cleanDomain(apex);
  if (!d || d.startsWith("www.")) return null;
  return `www.${d}`;
}

// Inverse of the uniform pairing: strip one www. level to recover the redirect
// host (www.example.com -> example.com, www.www.apex.com -> www.apex.com).
// Legacy name kept to avoid churning every call site.
export function apexForWww(wwwDomain) {
  const d = cleanDomain(wwwDomain);
  if (!d || !d.startsWith("www.")) return null;
  const apex = d.slice(4);
  return apex && apex.includes(".") ? apex : null;
}

// ---------- Display label (golden rule) ----------
// What the owner typed in the first "Connect Custom Domain" field is the ONLY
// name ever shown for a setup — inside the app AND on public pages such as the
// branded 404. It is stored write-once as doc.displayName. Legacy fallback docs
// without it show their redirect host (apexSource), else the doc host.
// Shared by api.js (effectiveDisplayLabel) and resolve.js (404 display).
export function domainDisplayLabel(d) {
  if (!d) return "";
  const storedApex = (typeof d.apexSource === "string" && d.apexSource) ? d.apexSource : null;
  const pairedApex = storedApex || (d.isApexFlow === true ? apexForWww(d.domain) : null);
  return String(
    ((typeof d.displayName === "string" && d.displayName) ? d.displayName : null) ||
    ((d.isApexFlow === true && pairedApex) ? pairedApex : null) ||
    d.domain || ""
  ).toLowerCase();
}

// Every host a setup owns rows on: its own host, its redirect host, and every
// host it was moved away from (stone history). Same rule as api.js
// stoneHostsForDoc — keep the two in sync.
export function domainStoneHosts(doc) {
  const set = new Set();
  const add = (v) => {
    const x = String(v || "").toLowerCase();
    if (x) set.add(x);
  };
  if (!doc) return set;
  add(doc.domain);
  add(doc.apexSource);
  add(doc.movedFrom);
  add(doc.movedFromChain);
  try {
    if (Array.isArray(doc.movedFromHistory)) {
      for (const h of doc.movedFromHistory) add(h);
    }
  } catch { /* ignore */ }
  return set;
}

// Advisory DNS read (never writes): does the fallback redirect host's A/AAAA
// point at the redirect edge? Fail-open: lookup errors yield null (unknown).
// Callers decide gating (first-time Continue + claim transfer require it).
export async function verifyApexRedirect(apex) {
  const d = cleanDomain(apex);
  if (!d) return { aValid: false, aaaaValid: false, aFound: [], aaaaFound: [] };
  // Independent lookups run together: halves worst-case latency (two
  // sequential 5s-timeout DoH calls became the slowest part of verification).
  const [aFound, aaaaFound] = await Promise.all([
    doh(d, "A").catch(() => null),
    doh(d, "AAAA").catch(() => null),
  ]);
  const aList = Array.isArray(aFound) ? aFound.map(String) : [];
  const aaaaList = Array.isArray(aaaaFound) ? aaaaFound.map((v) => String(v).toLowerCase().replace(/\.$/, "")) : [];
  return {
    aValid: aList.includes(APEX_REDIRECT_IPV4),
    aaaaValid: aaaaList.includes(APEX_REDIRECT_IPV6.toLowerCase()),
    aFound: aList,
    aaaaFound: aaaaList,
    expectedA: APEX_REDIRECT_IPV4,
    expectedAaaa: APEX_REDIRECT_IPV6,
  };
}

export async function isApexDomain(domain) {
  const d = cleanDomain(domain);
  if (!d) return false;
  try {
    const { default: psl } = await import("psl");
    const parsed = psl.parse(d);
    if (parsed && !parsed.error) {
      // A bare public suffix (co.uk, com, …) parses cleanly with NO domain —
      // it is never a registrable apex. Previously this fell through to the
      // label heuristic (≤2 labels → true) and paired public suffixes.
      if (!parsed.domain) return false;
      return !parsed.subdomain;
    }
  } catch { /* fall through to label heuristic */ }
  return d.split(".").length <= 2;
}

// True when the host IS a public suffix (co.uk, com, …) — not registrable,
// so it can never be a customer domain. psl-unavailable fails closed here
// (unknown suffix ⇒ not provably public), unlike the apex heuristic.
export async function isPublicSuffix(host) {
  const d = cleanDomain(host);
  if (!d) return false;
  try {
    const { default: psl } = await import("psl");
    const parsed = psl.parse(d);
    if (parsed && !parsed.error) return !parsed.domain;
  } catch { /* unknown on lookup failure */ }
  return false;
}

// Registrable root (eTLD+1) for any host: go.example.co.uk -> example.co.uk.
// Null when unknown — callers show no zone context instead of a bogus root
// (the old last-two-labels slice mis-derived multi-label suffix zones).
export async function registrableRoot(host) {
  const d = cleanDomain(host);
  if (!d) return null;
  try {
    const { default: psl } = await import("psl");
    const parsed = psl.parse(d);
    if (parsed && !parsed.error && parsed.domain) return parsed.domain;
  } catch { /* null below */ }
  return null;
}

export function dcvDelegationSuffix() {
  // DCV Delegation suffix for the INOCULENS Cloudflare account.
  // Zone inoculens.com UUID (via GET /zones/:id/dcv_delegation/uuid).
  // Full target per domain: <domain>.<uuid>.dcv.cloudflare.com
  // Only needed for TXT/delegated validation; HTTP validation (default) needs no extra record.
  return process.env.DCV_DELEGATION_UUID || "adad0549ffb44d06";
}

export function dcvDelegationTargetFor(domain) {
  const d = cleanDomain(domain);
  if (!d) return null;
  return `${d}.${dcvDelegationSuffix()}.dcv.cloudflare.com`;
}

export function sslDelegationTarget() {
  // If set, _acme-challenge.<domain> must CNAME here for SSL to verify.
  // If unset and AUTO_SSL != "0", Cloudflare SaaS HTTP validation is used:
  // routing validity implies SSL will auto-provision (no extra record).
  return process.env.SSL_DELEGATION_TARGET || null;
}

// ---------- Cloudflare for SaaS (Custom Hostnames) ----------
// Backend needs CLOUDFLARE_API_TOKEN (SaaS Edit + Zone Read) + CLOUDFLARE_ZONE_ID.
// Used to create/delete custom hostnames on activation and to report real
// certificate/hostname status instead of inferring SSL from DNS alone.

export function cfConfig() {
  const token = process.env.CLOUDFLARE_API_TOKEN || null;
  const zoneId = process.env.CLOUDFLARE_ZONE_ID || "f5257b10f944cb85e5418ab82f4be6ef";
  return token ? { token, zoneId } : null;
}

async function cfFetch(path, { method = "GET", body } = {}) {
  const cfg = cfConfig();
  if (!cfg) {
    const e = new Error("Cloudflare not configured (missing CLOUDFLARE_API_TOKEN).");
    e.statusCode = 412;
    e.code = "failed-precondition";
    throw e;
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  let res;
  try {
    res = await fetch(`https://api.cloudflare.com/client/v4/zones/${cfg.zoneId}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "Content-Type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(t);
  }
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok || !data?.success) {
    const msg = data?.errors?.map((x) => x.message).join("; ") || `Cloudflare API ${res.status}`;
    const e = new Error(msg);
    e.statusCode = 502;
    e.code = "unavailable";
    throw e;
  }
  return data.result;
}

export async function cfGetCustomHostname(domain) {
  const d = cleanDomain(domain);
  if (!d) return null;
  try {
    const list = await cfFetch(`/custom_hostnames?hostname.exact=${encodeURIComponent(d)}&per_page=5`);
    const arr = Array.isArray(list) ? list : list?.result || [];
    return arr[0] || null;
  } catch (e) {
    console.error(`cfGetCustomHostname(${d}) failed:`, e?.message || e);
    return null;
  }
}

export async function cfEnsureCustomHostname(domain, sslMethod = "http") {
  const d = cleanDomain(domain);
  if (!d) throw Object.assign(new Error("Invalid domain name."), { statusCode: 400, code: "invalid-argument" });
  const want = sslMethod === "txt" ? "txt" : "http";
  const existing = await cfGetCustomHostname(d);
  if (existing) {
    // One-way upgrade only: http -> txt for true apex-A setups (CNAME illegal
    // at zone apex, e.g. delegated s.ghiveci.com in ClouDNS). Never downgrade
    // txt -> http: an active txt hostname serves, and flipping it back would
    // return it to moved/530. Which setups need txt is decided by SaaS state
    // (see cfNeedsTxt/cfEnsureSaaS), never by DNS shape alone — a Cloudflare
    // flattened/proxied CNAME classifies as alias on the wire but validates
    // fine over http and must not gain an extra TXT step.
    const cur = String(existing.ssl?.method || "http").toLowerCase();
    if (want === "txt" && cur !== "txt") {
      try {
        const patched = await cfFetch(`/custom_hostnames/${existing.id}`, {
          method: "PATCH",
          body: { ssl: { method: "txt", type: "dv", bundle_method: "ubiquitous", wildcard: false, settings: { min_tls_version: "1.2" } } },
        });
        return patched || existing;
      } catch (e) {
        console.error(`cfEnsureCustomHostname(${d}) patch to txt failed:`, e?.message || e);
        return existing;
      }
    }
    return existing;
  }
  // HTTP validation: no extra customer record beyond the CNAME to ROUTING_TARGET.
  // TXT validation: only for true apex-A (see cfEnsureSaaS); its
  // _cf-custom-hostname TXT coexists with ALIAS. Certificates auto-issue once
  // ownership proves; downtime is a few minutes max.
  return cfFetch(`/custom_hostnames`, {
    method: "POST",
    body: {
      hostname: d,
      ssl: { method: want, type: "dv", bundle_method: "ubiquitous", wildcard: false, settings: { min_tls_version: "1.2" } },
    },
  });
}

// True when SaaS explicitly reports the CNAME problem (apex-A without
// Enterprise Apex Proxying): status moved, or verification errors naming
// CNAME. Pending without errors is indeterminate (fresh http still
// evaluating) — never a migrate signal on its own.
export function cfNeedsTxt(cf) {
  if (!cf) return false;
  try {
    if (String(cf.status || "").toLowerCase() === "moved") return true;
    const errs = Array.isArray(cf.verification_errors) ? cf.verification_errors.join(" ") : "";
    return /CNAME/i.test(errs);
  } catch { return false; }
}

// True when the hostname's zone runs on Cloudflare nameservers (SaaS
// auto-validates ownership there — no _cf-custom-hostname TXT needed even
// for apex-flattened records). Null on lookup failure (unknown, fail-closed
// toward the TXT path so a hiccup never strands a domain as unservable).
export async function cfHostedOnCloudflare(domain) {
  const d = cleanDomain(domain);
  if (!d) return null;
  const r = await dohResult(d, "NS");
  if (!r.ok) return null;
  if (!r.answers.length) return null;
  return r.answers.some((v) => String(v || "").toLowerCase().includes("cloudflare"));
}

// DoH check that a TXT name carries an expected value (quote-tolerant).
// Returns { found, unknown }: transport failure is unknown (fail-open),
export async function checkTxtValue(name, value) {
  const want = String(value || "");
  if (!want) return { found: false, unknown: false };
  try {
    const r = await dohResult(name, "TXT");
    if (!r.ok) return { found: false, unknown: true };
    return { found: r.answers.some((v) => String(v || "").replace(/"/g, "").trim() === want), unknown: false };
  } catch {
    return { found: false, unknown: true };
  }
}

// Single persist point for SaaS state on domain docs (replaces scattered
// inline blocks that previously forgot fields on some paths). Fail-open:
// a null lookup never wipes stored state. Ownership clears when the live
// object carries none (http method), so a healed hostname drops its card.
export function syncCfDoc(doc, cf) {
  if (!doc || !cf) return;
  try {
    doc.cfHostnameId = cf.id || doc.cfHostnameId || null;
    doc.cfHostnameStatus = cf.status || null;
    doc.cfSslStatus = (cf.ssl && cf.ssl.status) || null;
    doc.cfSslMethod = (cf.ssl && cf.ssl.method) || doc.cfSslMethod || null;
    const ov = cf.ownership_verification || null;
    if (ov && ov.name && ov.value) {
      doc.cfOwnershipVerification = { name: String(ov.name), value: String(ov.value) };
    } else {
      delete doc.cfOwnershipVerification;
    }
  } catch { /* display-only */ }
}

// Single SaaS policy for every caller: http first (create or as-is), txt only
// for non-Cloudflare zones whose routing is alias AND SaaS reports the CNAME
// problem (delegated-apex ALIAS with no Enterprise Apex Proxying).
// Cloudflare-hosted zones always stay http: SaaS auto-validates ownership
// and DCV there, so txt would only manufacture _acme-challenge homework —
// including apex-flattened CNAMEs, which present as alias on the wire but
// need nothing extra. A stuck txt on a Cloudflare zone is downgraded back.
export async function cfEnsureSaaS(domain, routingMethod = null) {
  const d = cleanDomain(domain);
  if (!d) throw Object.assign(new Error("Invalid domain name."), { statusCode: 400, code: "invalid-argument" });
  let cf = await cfGetCustomHostname(d);
  if (!cf) {
    cf = await cfEnsureCustomHostname(d, "http");
  }
  if (!cf) return null;
  // Cloudflare-hosted zones (detected via NS) need one extra read only when
  // the method is txt or an alias routing hits the CNAME signal; plain http
  // hosts cost nothing extra here.
  const alias = (routingMethod || null) === "alias";
  const cur = String((cf && cf.ssl && cf.ssl.method) || "http").toLowerCase();
  let hosted = null;
  if (cur === "txt" || (alias && cfNeedsTxt(cf))) {
    try { hosted = await cfHostedOnCloudflare(d); } catch { hosted = null; }
  }
  if (hosted === true && cur === "txt") {
    // SaaS auto-validates Cloudflare zones on http (ownership + DCV), so a
    // txt method there is pure _acme-challenge homework — e.g. a flattened
    // apex CNAME flipped by an earlier build. Downgrade; http is accepted as
    // final for CF-hosted zones even if the CNAME signal persists.
    try {
      const back = await cfFetch(`/custom_hostnames/${cf.id}`, {
        method: "PATCH",
        body: { ssl: { method: "http", type: "dv", bundle_method: "ubiquitous", wildcard: false, settings: { min_tls_version: "1.2" } } },
      });
      cf = back || cf;
    } catch (e) {
      console.error(`cfEnsureSaaS(${d}) revert to http failed:`, e?.message || e);
    }
    return cf;
  }
  if (alias && cfNeedsTxt(cf) && hosted !== true) {
    cf = await cfEnsureCustomHostname(d, "txt");
  }
  return cf;
}

export async function cfDeleteCustomHostname(domain) {
  const d = cleanDomain(domain);
  if (!d) return false;
  const existing = await cfGetCustomHostname(d).catch(() => null);
  if (!existing?.id) return false;
  try {
    await cfFetch(`/custom_hostnames/${existing.id}`, { method: "DELETE" });
    return true;
  } catch (e) {
    console.error(`cfDeleteCustomHostname(${d}) failed:`, e?.message || e);
    return false;
  }
}

export async function verifyDns(domain, token, only = null) {
  // Per-field mode: each Verify button checks ONLY its own record.
  //   only === "cname" → routing (CNAME/ALIAS/ANAME/flattened) + routable.
  //   only === "txt"   → ownership TXT only.
  //   otherwise        → full check (payment gating, claim transfers).
  // Skipped sections keep their defaults (false/null); callers must persist
  // and return ONLY the requested field, never the skipped defaults.
  const wantRouting = only !== "txt";
  const wantTxt = only !== "cname";
  const target = routingTarget().toLowerCase().replace(/\.$/, "");
  // Only the live SaaS target is accepted.
  // Routing is valid via ANY of: standard CNAME, ALIAS, ANAME, or flattened
  // CNAME — all point the hostname at the SaaS target. ALIAS/ANAME/flattened
  // never appear as a wire type (authoritative servers synthesize A/AAAA),
  // so they are proven by edge-pool overlap with the live target (exact IP
  // OR same-/24 for v4, same-/64 for v6 — see below).
  // `checks.cname` stays the routing-valid flag for backward compat; the
  // specific mechanism travels in `checks.routingMethod` + `checks.alias`.
  const acceptedTargets = new Set([target]);
  const checks = { cname: false, txt: false, ssl: false, routable: null, cfHostnameStatus: null, cfSslStatus: null, routingMethod: null, alias: false, routingUnknown: false, txtUnknown: false };

  // Authoritative CNAME check via the Cloudflare API when the hostname has
  // a record there (grey or proxied): public DoH HIDES the CNAME of proxied
  // (orange) records (returns edge A/AAAA instead), so DoH alone fails
  // exactly the correctly-configured proxied domains. The API record content
  // is authoritative in both states. Names without a record there are never
  // found and fall through to DoH below.
  let apiCheckedCname = false;
  let apiFoundCname = false;
  if (wantRouting && cfConfig()) {
    try {
      const list = await cfFetch(`/dns_records?name.exact=${encodeURIComponent(cleanDomain(domain))}&per_page=10`);
      const arr = Array.isArray(list) ? list : list?.result || [];
      const cnameRec = arr.find((r) => String(r.type || "").toUpperCase() === "CNAME");
      if (cnameRec) {
        apiCheckedCname = true;
        apiFoundCname = true;
        const apiOk = acceptedTargets.has(String(cnameRec.content || "").toLowerCase().replace(/\.$/, ""));
        checks.cname = apiOk;
        if (apiOk) checks.routingMethod = "cname";
      } else if (arr.length) {
        // A/AAAA directly on the name inside our own zone (not the documented
        // CNAME setup). Do NOT finalize false here: an ALIAS-style setup still
        // proves via address equality below. Mark checked so the visible-CNAME
        // DoH lookup is skipped, but the alias fallback still runs.
        apiCheckedCname = true;
        checks.cname = false;
      }
    } catch (e) {
      console.error(`verifyDns(${domain}) API check failed, falling back to DoH:`, e?.message || e);
    }
  }

  let cnameDohOk = false;
  if (wantRouting && !apiCheckedCname) {
    const r = await dohResult(domain, "CNAME");
    cnameDohOk = r.ok;
    if (r.ok) {
      const cnameOk = r.answers.some((v) => acceptedTargets.has(v.toLowerCase().replace(/\.$/, "")));
      checks.cname = cnameOk;
      if (cnameOk) checks.routingMethod = "cname";
    } else {
      checks.cname = false;
    }
  }

  // ALIAS / ANAME / flattened-CNAME path (apex AND subdomains): these record
  // types resolve server-side and present as plain A/AAAA on the wire, so a
  // visible-CNAME lookup can never see them. If no CNAME matched above, accept
  // when the hostname resolves to the same live edge addresses as the SaaS
  // target. Queries run together; target + domain are read at the same moment
  // so edge rotation cannot false-negative across sequential lookups.
  // Cloudflare anycast note: an ALIAS/ANAME/flattened record pointing at the
  // SaaS target flattens to a *nearby* edge IP (e.g. 188.114.96.3 vs live
  // 188.114.96.0, or 2a06:98c1:3120::3 vs ::), not necessarily the exact IP
  // returned for the target right now — and cross-region POPs may share
  // neither exact IP nor /24 (observed: prod Verify red while same-POP DoH
  // shares /24). Accept exact overlap OR same-/24 (IPv4) OR same-/64 (IPv6)
  // OR all-domain-IPs-inside-Cloudflare-edge-CIDRs (last resort; anycast
  // region-proof). TXT ownership is still required separately, so pointing
  // at the shared edge alone never proves ownership.
  let aliasAllOk = false;
  if (wantRouting && !checks.cname) {
    const [rA, rAaaa, rTA, rTAaaa] = await Promise.all([
      dohResult(domain, "A"),
      dohResult(domain, "AAAA"),
      dohResult(target, "A"),
      dohResult(target, "AAAA"),
    ]);
    aliasAllOk = rA.ok && rAaaa.ok && rTA.ok && rTAaaa.ok;
    const normV4 = (v) => String(v || "").trim();
    const normV6 = (v) => String(v || "").trim().toLowerCase().replace(/\.$/, "");
    const v4Prefix24 = (ip) => {
      const m = String(ip || "").trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
      if (!m) return null;
      const oct = m.slice(1, 5).map(Number);
      if (oct.some((n) => !(n >= 0 && n <= 255))) return null;
      return `${oct[0]}.${oct[1]}.${oct[2]}`;
    };
    const v6Prefix64 = (ip) => {
      const g = expandIPv6Groups(ip);
      if (!g) return null;
      return g.slice(0, 4).join(":");
    };
    const targetV4 = new Set(rTA.answers.map(normV4).filter(Boolean));
    const targetV6 = new Set(rTAaaa.answers.map(normV6).filter(Boolean));
    const domV4 = rA.answers.map(normV4);
    const domV6 = rAaaa.answers.map(normV6);
    const v4Hit = targetV4.size > 0 && domV4.some((ip) => targetV4.has(ip));
    const v6Hit = targetV6.size > 0 && domV6.some((ip) => targetV6.has(ip));
    // Same-edge-pool fallback for flattened records (see note above).
    const targetV4Net = new Set([...targetV4].map(v4Prefix24).filter(Boolean));
    const targetV6Net = new Set([...targetV6].map(v6Prefix64).filter(Boolean));
    const v4NetHit = targetV4Net.size > 0 && domV4.some((ip) => targetV4Net.has(v4Prefix24(ip)));
    const v6NetHit = targetV6Net.size > 0 && domV6.some((ip) => {
      const p = v6Prefix64(ip);
      return p && targetV6Net.has(p);
    });
    let cfEdgeHit = false;
    if (!v4Hit && !v6Hit && !v4NetHit && !v6NetHit) {
      // Last resort: every domain address inside Cloudflare edge CIDRs while
      // the live target also sits on Cloudflare edge. Region-proof (any POP),
      // still gated by separate TXT ownership + SaaS hostname activation.
      try {
        const ranges = await cfEdgeRanges();
        const domV4Clean = domV4.filter((ip) => ipv4ToInt(ip) !== null);
        const domV6Clean = domV6.filter((ip) => ipv6Groups(ip) !== null);
        const domV4Cf = domV4Clean.length > 0 && domV4Clean.every((ip) => ranges.v4.some((c) => v4InCidr(ip, c)));
        const domV6Cf = domV6Clean.length > 0 && domV6Clean.every((ip) => ranges.v6.some((c) => v6InCidr(ip, c)));
        const tgtV4Cf = [...targetV4].some((ip) => ranges.v4.some((c) => v4InCidr(ip, c)));
        const tgtV6Cf = [...targetV6].some((ip) => ranges.v6.some((c) => v6InCidr(ip, c)));
        cfEdgeHit = (domV4Cf && tgtV4Cf) || (domV6Cf && tgtV6Cf);
        if (cfEdgeHit) {
          try { console.error(`verifyDns(${domain}) alias pass via CF edge CIDR`); } catch { /* log-only */ }
        }
      } catch { /* fail-open to miss log below */ }
    }
    if (v4Hit || v6Hit || v4NetHit || v6NetHit || cfEdgeHit) {
      checks.cname = true;
      checks.alias = true;
      checks.routingMethod = "alias";
    } else {
      // Debug aid for prod false negatives (no tokens logged): shows whether
      // the miss was exact-only or pool-wide (e.g. cross-region anycast).
      try {
        console.error(
          `verifyDns(${domain}) alias miss: domV4=[${domV4.join(",")}] tgtV4=[${[...targetV4].join(",")}] ` +
          `domV4Net=[${domV4.map(v4Prefix24).join(",")}] tgtV4Net=[${[...targetV4Net].join(",")}] ` +
          `domV6Net=[${domV6.map(v6Prefix64).join(",")}] tgtV6Net=[${[...targetV6Net].join(",")}]`
        );
      } catch { /* log-only */ }
    }
  }

  // Unknown (vs negative): a routing "false" only counts when at least one
  // lookup actually answered — an authoritative API CNAME, a completed CNAME
  // query, or a complete alias set. All-transport-failure ⇒ unknown, and
  // per-field callers keep the stored badge instead of flipping it.
  if (wantRouting && !checks.cname) {
    checks.routingUnknown = !(apiFoundCname || cnameDohOk || aliasAllOk);
  }

  if (wantTxt) {
    const r = await dohResult(`verification.${domain}`, "TXT");
    if (r.ok) {
      checks.txt = r.answers.some((v) => v.replace(/"/g, "").trim() === token);
    } else {
      checks.txt = false;
      checks.txtUnknown = true;
    }
  }

  // Routability: does the name resolve to a usable edge address? Ownership
  // checks can pass while the domain is still unservable (wrong target, or
  // a same-zone grey CNAME bottoming out at the originless fallback 100::).
  // Fail-open by design: lookup errors yield null (unknown, never blocks);
  // only a definitive empty/discard answer yields false.
  // Routing-scoped: skipped in TXT-only mode (caller keeps stored value).
  if (wantRouting) {
    try {
      const [a, aaaa] = await Promise.all([
        doh(domain, "A").catch(() => null),
        doh(domain, "AAAA").catch(() => null),
      ]);
      if (a === null && aaaa === null) {
        checks.routable = null;
      } else {
        const v4 = Array.isArray(a) ? a.map(String) : [];
        const v6 = Array.isArray(aaaa) ? aaaa.map(String) : [];
        const usableV6 = v6.filter((ip) => {
          const n = ip.toLowerCase().replace(/\.$/, "");
          return n !== "100::" && n !== "::" && n !== "::1";
        });
        checks.routable = v4.length > 0 || usableV6.length > 0;
      }
    } catch {
      checks.routable = null;
    }
  }

  // SaaS certificate/hostname status when Cloudflare is configured — the
  // same lookup for every custom domain (HTTP validation needs no extra
  // customer record beyond the CNAME). Skipped in per-field mode: cert state
  // is display-only and must never overwrite stored values with a default.
  if (wantRouting && wantTxt) {
    if (cfConfig()) {
      const cf = await cfGetCustomHostname(domain);
      if (cf) {
        checks.cfHostnameStatus = cf.status || null;
        checks.cfSslStatus = cf.ssl?.status || null;
        // HTTP validation provisions automatically once CNAME is correct.
        checks.ssl = cf.ssl?.status === "active";
      } else {
        // No custom hostname yet: SSL cannot be active. It will be created
        // automatically after payment (see api.js ensureSaaSHostname).
        checks.ssl = false;
      }
      // Explicit delegation (TXT/delegated method) still honored if configured.
      const delegation = sslDelegationTarget();
      if (delegation && !checks.ssl) {
        try {
          const cname = await doh(`_acme-challenge.${domain}`, "CNAME");
          const want = delegation.toLowerCase().replace(/\.$/, "");
          if (cname.some((v) => v.toLowerCase().replace(/\.$/, "") === want)) checks.ssl = true;
        } catch { /* keep API result */ }
      }
      return checks;
    }

    // No Cloudflare token (local dev): TLS follows routing when AUTO_SSL is on.
    const delegation = sslDelegationTarget();
    if (delegation) {
      try {
        const cname = await doh(`_acme-challenge.${domain}`, "CNAME");
        const want = delegation.toLowerCase().replace(/\.$/, "");
        checks.ssl = cname.some((v) => v.toLowerCase().replace(/\.$/, "") === want);
      } catch {
        checks.ssl = false;
      }
    } else if (process.env.AUTO_SSL !== "0") {
      checks.ssl = checks.cname;
    }
  }

  return checks;
}

// ---------- Bitcoin pricing (live only, never hardcoded fallback) ----------
// Tries free providers in order. Any success = live price. All fail = throw
// 503 and UI asks user to refresh/retry. BTC_USD_FALLBACK is intentionally
// ignored (a stale $65k default can misprice by thousands).

async function fetchWithTimeout(url, ms, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

export async function btcUsdPrice() {
  const errors = [];
  // 1. CoinGecko (no key)
  try {
    const res = await fetchWithTimeout(
      "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd",
      2500
    );
    if (!res.ok) throw new Error(`CoinGecko ${res.status}`);
    const data = await res.json();
    const price = Number(data?.bitcoin?.usd);
    if (Number.isFinite(price) && price > 0) return price;
    throw new Error("bad price");
  } catch (e) {
    errors.push(`coingecko:${e?.message || e}`);
  }
  // 2. Coinbase spot (no key)
  try {
    const res = await fetchWithTimeout("https://api.coinbase.com/v2/prices/BTC-USD/spot", 2500);
    if (!res.ok) throw new Error(`Coinbase ${res.status}`);
    const data = await res.json();
    const price = Number(data?.data?.amount);
    if (Number.isFinite(price) && price > 0) return price;
    throw new Error("bad price");
  } catch (e) {
    errors.push(`coinbase:${e?.message || e}`);
  }
  // 3. Bitstamp ticker (no key)
  try {
    const res = await fetchWithTimeout("https://www.bitstamp.net/api/v2/ticker/btcusd/", 2500);
    if (!res.ok) throw new Error(`Bitstamp ${res.status}`);
    const data = await res.json();
    const price = Number(data?.last);
    if (Number.isFinite(price) && price > 0) return price;
    throw new Error("bad price");
  } catch (e) {
    errors.push(`bitstamp:${e?.message || e}`);
  }
  console.error(`btcUsdPrice all providers failed: ${errors.join(" | ")}`);
  throw new Error("Bitcoin price unavailable, refresh and try again later.");
}

export function quoteFor(discountPct, price) {
  const rawUsd = Number(process.env.DOMAIN_PRICE_USD || 10);
  const usd = Number.isFinite(rawUsd) && rawUsd > 0 ? rawUsd : 10;
  const pct = Math.min(Math.max(Number(discountPct) || 0, 0), 100);
  const due = usd * (1 - pct / 100);
  const amount = (due / price).toFixed(8);
  const rawTtl = Number(process.env.QUOTE_TTL_DAYS || 7);
  const ttlDays = Number.isFinite(rawTtl) && rawTtl >= 1 && rawTtl <= 30 ? rawTtl : 7;
  const now = Date.now();
  return {
    amount,
    originalAmount: pct > 0 ? (usd / price).toFixed(8) : undefined,
    discountPercent: pct > 0 ? pct : undefined,
    expiresAt: new Date(now + ttlDays * 86400000).toISOString(),
    createdAt: new Date(now).toISOString(),
  };
}

// ---------- Money math (shared, exact — never float) ----------
// BTC amounts are decimal strings with up to 8 places. Converting through
// Number()*1e8 can be off by a sat (e.g. 0.00000001 -> 0). String-split is
// exact. Single implementation used by the watcher and checkPaymentNow so
// the two paths can never disagree on what "paid in full" means.

export function satsFromBtc(btcAmount) {
  const parts = String(btcAmount).split(".");
  const whole = parts[0] || "0";
  const frac = (parts[1] || "").padEnd(8, "0").slice(0, 8);
  const w = whole === "" || whole === "-" ? "0" : whole;
  const f = frac === "" ? "0" : frac;
  if (!/^\d+$/.test(w) || !/^\d+$/.test(f)) throw new Error("Invalid BTC amount.");
  return BigInt(w) * 100000000n + BigInt(f);
}

export const satsToBtc = (sats) => (Number(sats) / 1e8).toFixed(8);

// Genuine renewal quote? Mirrors the hourly watcher: unconsumed, issued after
// the last payment. Quotes without an issuance timestamp count as
// outstanding (fail-open: never stall a renewal on a missing field).
export function isRenewalQuote(quote, lastPaymentAtMs) {
  if (!quote?.address || !quote?.amount || quote?.paidAt) return false;
  const lastPaid = Number.isFinite(Number(lastPaymentAtMs)) ? Number(lastPaymentAtMs) : 0;
  const quoteAt = quote.createdAt ? new Date(quote.createdAt).getTime() : Infinity;
  if (quote.createdAt && !Number.isFinite(quoteAt)) return false;
  return quoteAt > lastPaid;
}

// ---------- URL safety (Safe Browsing proactive at mint) ----------
// Cache: safety/<sha256(host+path)> -> { safe, reason, at }. TTL 24h default.
// Fail-open with log when key missing/timeout (don't break youtubers), but
// flagged-unsafe always blocks mint.

export function safetyCacheKey(url) {
  try {
    const u = new URL(String(url));
    const norm = `${u.hostname.toLowerCase()}${u.pathname}${u.search}`.slice(0, 500);
    // Node crypto dynamic to keep edge bundlers happy; fallback to raw.
    return `safety/${encodeURIComponent(norm).slice(0, 120)}`;
  } catch {
    return null;
  }
}

export async function originalHash(url) {
  try {
    const { createHash } = await import("node:crypto");
    return createHash("sha256").update(String(url).trim()).digest("hex");
  } catch {
    return null;
  }
}

export function canonicalOriginalForms(url) {
  try {
    const u = new URL(String(url).trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return [];
    u.hostname = u.hostname.toLowerCase();
    u.hash = "";
    if ((u.protocol === "https:" && u.port === "443") || (u.protocol === "http:" && u.port === "80")) u.port = "";
    if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "");
    const full = u.toString();
    const bare = u.origin + (u.pathname === "/" ? "" : u.pathname);
    return [...new Set([full, bare])];
  } catch {
    return [];
  }
}

export async function isBlockedOriginal(s, url) {
  try {
    const forms = canonicalOriginalForms(url);
    const candidates = forms.length ? forms : [String(url).trim()];
    const { createHash } = await import("node:crypto");
    for (const f of candidates) {
      const h = createHash("sha256").update(f).digest("hex");
      const doc = await s.get(`blocked/${h}`, { type: "json" });
      if (doc) return true;
    }
    // Legacy exact entry (pre-canonical): check trimmed form once.
    const h = await originalHash(url);
    if (h) {
      const doc = await s.get(`blocked/${h}`, { type: "json" });
      if (doc) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function checkUrlSafety(s, url) {
  // Local blocklist first (fail-closed, no external call).
  try {
    if (await isBlockedOriginal(s, url)) return { safe: false, reason: "BLOCKLISTED" };
  } catch { /* fall through to live check */ }
  const key = process.env.SAFE_BROWSING_API_KEY || null;
  if (!key) return { safe: true, degraded: true, reason: "no-key" };
  const cacheKey = safetyCacheKey(url);
  const ttlH = Number(process.env.SAFETY_CACHE_TTL_HOURS || 24);
  const ttlMs = (Number.isFinite(ttlH) && ttlH > 0 ? ttlH : 24) * 3600000;
  if (cacheKey) {
    try {
      const cached = await s.get(cacheKey, { type: "json" });
      if (cached && cached.at && Date.now() - new Date(cached.at).getTime() < ttlMs) {
        return cached;
      }
    } catch { /* miss -> live check */ }
  }
  const verdict = await liveSafetyCheck(String(url), key).catch((e) => ({
    safe: true,
    degraded: true,
    reason: `check-failed:${e?.message || e}`,
  }));
  if (cacheKey) {
    try {
      await s.setJSON(cacheKey, { ...verdict, at: new Date().toISOString() });
    } catch (e) {
      console.error("safety cache save failed:", e?.message || e);
    }
  }
  if (verdict.degraded) console.warn(`safety degraded for ${url}: ${verdict.reason}`);
  return verdict;
}

async function liveSafetyCheck(url, apiKey) {
  const body = {
    client: { clientId: "inoculens-tunnel", clientVersion: "1.0" },
    threatInfo: {
      threatTypes: ["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE", "POTENTIALLY_HARMFUL_APPLICATION"],
      platformTypes: ["ANY_PLATFORM"],
      threatEntryTypes: ["URL"],
      threatEntries: [{ url }],
    },
  };
  const res = await fetchWithTimeout(
    `https://safebrowsing.googleapis.com/v4/threatMatches:find?key=${encodeURIComponent(apiKey)}`,
    Number(process.env.SAFETY_TIMEOUT_MS || 1200),
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
  );
  if (!res.ok) throw new Error(`safebrowsing ${res.status}`);
  const data = await res.json();
  const matches = Array.isArray(data?.matches) ? data.matches : [];
  if (matches.length) {
    return { safe: false, reason: String(matches[0]?.threatType || "UNSAFE") };
  }
  return { safe: true, reason: "clean" };
}

// ---------- Ledger helpers (forever, sharded counts, throttled logging) ----------

// Exact counters without read-modify-write races: each click writes one tiny
// shard doc (pure write, never lost under concurrency). Totals are derived by
// KEY COUNTING (no body fetches): minute shards +1, adj shards -1.
// Rolled-up day totals (`counts/<h>/<c>/<day>` {count}) are written by the
// stats rollup and read back as graph history.
export function minuteShardKey(host, code, delta = 1) {
  const now = new Date();
  const day = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-${String(now.getUTCDate()).padStart(2, "0")}`;
  const min = `${String(now.getUTCHours()).padStart(2, "0")}${String(now.getUTCMinutes()).padStart(2, "0")}`;
  const r = Math.random().toString(36).slice(2, 10);
  const h = cleanDomain(host) || "unknown";
  return delta < 0
    ? `counts/${h}/${code}/${day}/${min}-adj-${r}`
    : `counts/${h}/${code}/${day}/${min}-${r}`;
}

export async function writeCountShard(s, host, code, delta = 1) {
  try {
    await s.setJSON(minuteShardKey(host, code, delta), { count: delta < 0 ? -1 : 1, at: new Date().toISOString() });
  } catch (e) {
    console.error(`writeCountShard failed:`, e?.message || e);
  }
}

// Sum from listed keys only (no body reads). Returns { delta, byDay }.
export function sumShardsFromKeys(countKeys) {
  let delta = 0;
  const byDay = new Map();
  for (const b of countKeys) {
    const key = String(b.key || b || "");
    const parts = key.split("/");
    // Minute shards: counts/<h>/<c>/<day>/<leaf> (4 segments after counts).
    // Rolled-up day totals: counts/<h>/<c>/<day> (3) — excluded here.
    if (parts.length !== 5) continue;
    const day = parts[3];
    const leaf = parts[4] || "";
    const d = leaf.includes("-adj-") ? -1 : 1;
    delta += d;
    byDay.set(day, (byDay.get(day) || 0) + d);
  }
  return { delta, byDay };
}

// Per-IP-per-link-per-minute logging bucket (redirect never blocked).
// Returns true if detail doc should be stored. Same IP looping 50k/min gets
// counted but not 50k docs. Distinct IPs each get full budget.
// IPv6 is bucketed by /64 prefix (rotation within a /64 shares budget),
// IPv4 by full address. Dorm NAT shares fairly via the higher /64 budget.
export function throttleBucketForIp(rawIp) {
  const raw = String(rawIp || "unknown").trim();
  if (raw.includes(":")) {
    // IPv6 bucketed by expanded /64 so compressed spellings share one budget.
    const groups = expandIPv6Groups(raw);
    if (!groups) return "v6:v6invalid";
    return `v6:${groups.slice(0, 4).join(":")}`;
  }
  return `v4:${raw.toLowerCase()}`;
}

export async function shouldStoreClickDetail(s, host, code, rawIp) {
  const bucket = throttleBucketForIp(rawIp);
  const isV6 = bucket.startsWith("v6:");
  const def = isV6 ? 300 : 30;
  const envKey = isV6 ? "RESOLVE_LOG_PER_NET64_MIN" : "RESOLVE_LOG_PER_IP_MIN";
  const limit = Number(process.env[envKey] || def);
  const lim = Number.isFinite(limit) && limit > 0 ? Math.min(limit, isV6 ? 2000 : 200) : def;
  try {
    const { createHash } = await import("node:crypto");
    const ipHash = createHash("sha256").update(bucket).digest("hex").slice(0, 16);
    const win = Math.floor(Date.now() / 60000);
    const key = `rl-resolve/${cleanDomain(host) || "unknown"}/${code}/${ipHash}/${win}`;
    const cur = (await s.get(key, { type: "json" })) || { count: 0 };
    cur.count = (Number(cur.count) || 0) + 1;
    await s.setJSON(key, cur);
    return cur.count <= lim;
  } catch {
    return true;
  }
}

// ---------- Turnstile (Cloudflare, risk-based on mint only — never redirect) ----------
// Lenient: only fast loops / near-quota sessions are asked, once in a while.
// Missing TURNSTILE_SECRET = never require (degraded, logged).

export function turnstileSiteKey() {
  return process.env.TURNSTILE_SITEKEY || null;
}

export async function verifyTurnstileToken(token, ip) {
  const secret = process.env.TURNSTILE_SECRET || null;
  if (!secret) return { ok: false, reason: "no-secret" };
  if (!token || typeof token !== "string") return { ok: false, reason: "missing" };
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2500);
    let res;
    try {
      res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ secret, response: token, remoteip: String(ip || "") }).toString(),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(t);
    }
    if (!res.ok) return { ok: false, reason: `verify-${res.status}` };
    const data = await res.json().catch(() => null);
    return data && data.success ? { ok: true } : { ok: false, reason: "rejected" };
  } catch (e) {
    return { ok: false, reason: `error:${e?.message || e}` };
  }
}

// Returns true when this mint-family request should present a widget.
// Reads current-minute counters WITHOUT incrementing (checkRate increments).
export async function turnstileRequired(s, kind, ip, sessionId = null) {
  try {
    if (!process.env.TURNSTILE_SECRET) return false;
    const win = Math.floor(Date.now() / 60000);
    const getCount = async (key) => {
      try {
        const cur = await s.get(key, { type: "json" });
        return Number(cur?.count) || 0;
      } catch { return 0; }
    };
    if (kind === "shorten") {
      const c = await getCount(`rl/shorten/${ip}/${win}`);
      if (c >= 6) return true;
      if (sessionId) {
        const meta = await s.get(`sessions/${sessionId}/meta`, { type: "json" }).catch(() => null);
        const n = Number(meta?.linkCount) || 0;
        const quota = Number(process.env.LINK_QUOTA_SYSTEM || 500);
        const q = Number.isFinite(quota) && quota > 0 ? quota : 500;
        if (n >= q * 0.8) return true;
      }
      return false;
    }
    if (kind === "domain") {
      const c = await getCount(`rl/domain-add/${ip}/${win}`);
      return c >= 3;
    }
    if (kind === "claim") {
      const c = await getCount(`rl/claim/${ip}/${win}`);
      return c >= 2;
    }
    if (kind === "feedback") {
      const c = await getCount(`rl/feedback-ip/${ip}/${win}`);
      return c >= 3;
    }
  } catch { /* fail open */ }
  return false;
}

export async function bumpKindCounter(s, kind, ip) {
  try {
    const win = Math.floor(Date.now() / 60000);
    const key = `rl/${kind}/${ip}/${win}`;
    const cur = (await s.get(key, { type: "json" })) || { count: 0 };
    cur.count = (Number(cur.count) || 0) + 1;
    await s.setJSON(key, cur);
  } catch { /* ignore */ }
}

// Per-session link quota (system + custom combined).
export async function sessionLinkCount(s, sid) {
  try {
    const meta = await s.get(`sessions/${sid}/meta`, { type: "json" });
    if (meta && Number.isFinite(Number(meta.linkCount))) return Number(meta.linkCount);
  } catch { /* fall through to scan */ }
  return null;
}

export async function bumpSessionLinkCount(s, sid, delta) {
  try {
    const meta = (await s.get(`sessions/${sid}/meta`, { type: "json" })) || { linkCount: 0 };
    meta.linkCount = Math.max(0, (Number(meta.linkCount) || 0) + delta);
    await s.setJSON(`sessions/${sid}/meta`, meta);
  } catch (e) {
    console.error("bumpSessionLinkCount failed:", e?.message || e);
  }
}

// ---------- Coverage (subscription) model ----------
// A custom domain stays usable while "covered". Coverage comes from:
//  - a confirmed $10 payment  -> paidAt + 1 year (renewals stack on top),
//  - a redeemed 100% promo    -> until the code's expiry (lifetime if none),
//  - a redeemed partial promo -> paying the remainder grants paidAt + 1yr,
//    capped by the code's expiry while the code is still valid.
// coverageExpiresAt=null + coverageLifetime=true  = indefinite coverage.
// Anything else without a future coverageExpiresAt = no coverage (pending).
export const COVERAGE_YEAR_MS = 365 * 86400000;

export function coverageValid(doc) {
  if (!doc) return false;
  if (doc.coverageLifetime === true) return true;
  const t = doc.coverageExpiresAt ? new Date(doc.coverageExpiresAt).getTime() : NaN;
  return Number.isFinite(t) && t > Date.now();
}

// ---------- Settled payment addresses (never re-trigger) ----------
// One payment buys one coverage period: once an address's funds trigger an
// activation, that address is ignored by every future balance check (chain
// balances only grow — nothing sweeps funds away — so without this list an
// old funded address would re-activate every lapsed renewal for free).
// Scope is activation checks ONLY (late payments, top-ups, admin views and
// the remove-discount funds guard all keep reading every address).
// The list is append-only and deliberately uncapped: dropping an old entry
// would re-arm its (still funded) address, so growth (~1-2 short strings
// per paid year) is accepted over correctness.
export function ignoredAddresses(doc) {
  const s = new Set(Array.isArray(doc && doc.ignoredAddresses) ? doc.ignoredAddresses : []);
  // Self-healing for pre-list domains, no migration needed: the last
  // recorded trigger and any consumed current quote are always settled.
  if (doc && typeof doc.paidAddress === "string" && doc.paidAddress) s.add(doc.paidAddress);
  if (doc && doc.quote && doc.quote.paidAt && doc.quote.address) s.add(doc.quote.address);
  return s;
}

// Record freshly settled addresses on the doc. Returns true when the doc
// changed (caller persists it with its own save).
export function markIgnored(doc, ...addrs) {
  const s = ignoredAddresses(doc);
  const before = s.size;
  for (const a of addrs) {
    if (typeof a === "string" && a) s.add(a);
  }
  if (s.size !== before) {
    doc.ignoredAddresses = [...s];
    return true;
  }
  return false;
}

// ---------- Scoped link keys ----------
// Slugs are unique PER root domain, not globally: s.inoculens.com/slug1 and
// custom.com/slug1 coexist. Storage keys (and click-log prefixes) therefore
// always pair the normalized host with the code.
export function linkKey(host, code) {
  return `link/${cleanDomain(host) || "unknown"}/${code}`;
}

export function clicksPrefix(host, code) {
  return `clicks/${cleanDomain(host) || "unknown"}/${code}/`;
}

// ---------- Wallet adapter ----------
// Real payment addresses need an HD wallet XPUB plus derivation libraries
// (see package.json: bitcoinjs-lib, bip32, @noble/secp256k1 via ecc-noble.js)
// and env BTC_XPUB=xpub…  (first receiving chain, index per quote).
// Without it, generatePaymentAddress fails with a clear "not configured"
// error instead of inventing an address. MANUAL_BTC_ADDRESS exists only
// for local testing (single reused address — NEVER production).

// Mainnet extended-public-key versions by wallet export format. Electrum
// shows segwit wallets as zpub (BIP84) — same keys as xpub, different prefix.
const XPUB_VERSIONS = { xpub: 0x0488b21e, ypub: 0x049d7cb2, zpub: 0x04b24746 };

function nodeFromExtendedKey(factory, networks, keyString) {
  const s = String(keyString || "").trim();
  try {
    return { node: factory.fromBase58(s), format: "xpub" };
  } catch (e) {
    if (!/version/i.test(e?.message || "")) throw e;
  }
  for (const [name, version] of Object.entries(XPUB_VERSIONS)) {
    if (name === "xpub") continue;
    try {
      const node = factory.fromBase58(s, {
        ...networks.bitcoin,
        bip32: { public: version, private: 0x00000000 },
      });
      return { node, format: name };
    } catch { /* try next version */ }
  }
  throw new Error("unrecognized extended public key version (want xpub/ypub/zpub)");
}

async function loadBtcLibs() {
  // Dynamic so the rest of the backend keeps working even if the wallet
  // deps are missing from a deploy. Staged errors: callers must distinguish
  // "libraries didn't load" (redeploy/dependency problem) from "key bad".
  try {
    const { payments, networks } = await import("bitcoinjs-lib");
    const { BIP32Factory } = await import("bip32");
    // Pure-JS ECC (./ecc-noble.js, @noble/secp256k1): intentionally NOT
    // tiny-secp256k1 — that package loads secp256k1.wasm via
    // `new URL(wasm, import.meta.url)`, which breaks under function bundlers
    // ("Invalid URL" in production). The noble adapter passes bip32's own
    // testEcc vectors and derives byte-identical addresses.
    const { ecc } = await import("./ecc-noble.js");
    if (!ecc || typeof ecc.isPoint !== "function") {
      throw new Error("ECC backend loaded without point functions");
    }
    return { payments, networks, BIP32Factory, ecc };
  } catch (e) {
    const err = new Error(`bitcoin libraries failed to load (${e?.message || e})`);
    err.statusCode = 412;
    err.code = "failed-precondition";
    throw err;
  }
}

export async function deriveAddress(index) {
  if (process.env.BTC_XPUB) {
    let libs;
    try {
      libs = await loadBtcLibs();
    } catch (e) {
      console.error("btc lib load failed:", e?.message || e);
      const err = new Error(
        `Bitcoin libraries unavailable on this deployment (${e?.message || e}). Redeploy so npm dependencies install.`
      );
      err.statusCode = 412;
      err.code = "failed-precondition";
      throw err;
    }
    try {
      const { node } = nodeFromExtendedKey(libs.BIP32Factory(libs.ecc), libs.networks, process.env.BTC_XPUB);
      const child = node.derive(0).derive(index);
      const { address } = libs.payments.p2wpkh({ pubkey: child.publicKey });
      if (address) return address;
      throw new Error("could not encode address");
    } catch (e) {
      console.error("xpub derivation failed:", e?.message || e);
      const err = new Error(`Configured BTC_XPUB is invalid (${e?.message || e}). Fix the env value.`);
      err.statusCode = 412;
      err.code = "failed-precondition";
      throw err;
    }
  }
  // MANUAL_BTC_ADDRESS is local-testing only (single reused address).
  // Refuse it on prod hosts to prevent accidental reuse draining privacy.
  if (process.env.MANUAL_BTC_ADDRESS) {
    const prodHosts = new Set(["s.inoculens.com", "tunnel.inoculens.com"]);
    if (prodHosts.has(systemShortHost())) {
      const err = new Error("MANUAL_BTC_ADDRESS is testing-only and refused in production. Set BTC_XPUB.");
      err.statusCode = 412;
      err.code = "failed-precondition";
      throw err;
    }
    return process.env.MANUAL_BTC_ADDRESS;
  }
  const err = new Error(
    "Bitcoin payments are not configured on this deployment (no BTC_XPUB). Contact support."
  );
  err.statusCode = 412;
  err.code = "failed-precondition";
  throw err;
}

export async function nextWalletIndex(s) {
  const meta = (await s.get("wallet/meta", { type: "json" })) || { nextIndex: 0 };
  const idx = Number(meta.nextIndex) || 0;
  await s.setJSON("wallet/meta", { nextIndex: idx + 1 });
  return idx;
}
