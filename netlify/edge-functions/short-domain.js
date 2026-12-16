/**
 * Short-domain router (single-site setup + Cloudflare SaaS custom domains).
 *
 * Traffic:
 *   tunnel.inoculens.com          → app (pass through, never rewritten)
 *   s.inoculens.com/              → 301 to https://tunnel.inoculens.com/
 *   s.inoculens.com/<code>        → rewrite to resolve (click log + app-open handoff or instant 302)
 *   short-link.inoculens.com/...  → same as s.* (second free system host; its
 *                                   own slug namespace, root 301 decided in
 *                                   resolve.js via isSystemShortHost)
 *   <custom-domain>/              → rewrite to resolve (apex target when the
 *                                   paid-and-ready domain configured one,
 *                                   app landing page otherwise)
 *   <custom-domain>/<code>        → rewrite to resolve (same as s.*)
 *
 * Custom domains reach the resolver through Cloudflare SaaS (custom CNAME
 * -> customers.inoculens.com -> Worker tunnel-custom-host, which proxies to
 * https://s.inoculens.com/<code>). Any non-app hostname hitting this site
 * directly is likewise treated as a short-link host below.
 *
 * Slugs repeat across root domains, so the resolver needs the serving host.
 * The SaaS Worker MUST forward the original custom host (X-Forwarded-Host
 * header, else ?h=) when proxying — otherwise proxied custom-domain links
 * arrive as s.inoculens.com and miss their scoped slug.
 *
 * Code and host are passed via X-Tunnel-Code / X-Tunnel-Host request headers
 * (not query params). This prevents the platform from grafting internal query
 * params onto the resolve function's outgoing Location header — which would
 * corrupt redirect targets containing a # fragment.
 *
 * This edge function is the sole "/" handler for short domains.
 */
// Only tunnel. is the app; s. and short-link. are the free system short hosts
// (handled implicitly below, never special-cased here). Every other hostname — including other
// *.inoculens.com names — is a customer short-link host.
const APP_HOSTS = new Set(["tunnel.inoculens.com"]);

export default async (request, context) => {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  const host = url.hostname.toLowerCase();
  // Authoritative visitor IP, stamped at edge ingress via the documented
  // context.ip (headers are unreliable here by Netlify's own account, so we
  // don't read them — we write). Overwrite (never preserve): a client-sent
  // forgery must not survive. Runs before every return below, including app
  // passthrough, so the stamp is present on all downstream paths.
  // NOTE: on SaaS-proxied traffic the edge peer is Cloudflare egress, so the
  // resolver prefers the Worker-forwarded CF-Connecting-IP for custom hosts
  // and uses this stamp for direct (system-host) traffic — see clickClientIp.
  try {
    const edgeIp = context && typeof context.ip === "string" ? context.ip.trim() : "";
    if (edgeIp) request.headers.set("x-tunnel-client-ip", edgeIp);
  } catch {
    // Local dev / runtimes without context.ip: downstream falls back.
  }
  // App host serves the site normally.
  if (APP_HOSTS.has(host)) return;
  // SaaS infrastructure hosts should never serve short links directly.
  if (host === "customers.inoculens.com" || host === "proxy-fallback.inoculens.com") {
    return Response.redirect("https://tunnel.inoculens.com/", 302);
  }

  // Identity for the resolver travels via headers, not query (see header).
  // Code comes from the path (authoritative for short links). Host prefers a
  // validated SaaS-forwarded host (?h= / X-Forwarded-Host from the Worker —
  // custom-domain traffic arrives here as s.inoculens.com), else arrival.
  // Strict checks keep header values byte-safe (headers.set throws on CRLF).
  // Forged-host guard (mirrors resolve.js): a forwarded host differing from
  // arrival is only honored with x-tunnel-proxy-sig: TUNNEL_PROXY_SECRET.
  // Unset/unreadable secret = legacy behavior (fail-open).
  const fwdH = url.searchParams.get("h")
    || request.headers.get("x-forwarded-host")
    || request.headers.get("x-original-host")
    || "";
  const fwdHost = fwdH.split(",")[0].trim().toLowerCase();
  const proxySecret = (() => {
    try {
      if (typeof Netlify !== "undefined" && Netlify.env && typeof Netlify.env.get === "function") {
        const v = Netlify.env.get("TUNNEL_PROXY_SECRET");
        if (v) return v;
      }
    } catch { /* fall through */ }
    try {
      const v = globalThis?.process?.env?.TUNNEL_PROXY_SECRET;
      if (v) return v;
    } catch { /* fall through */ }
    return null;
  })();
  const proxySigOkEdge = (() => {
    if (!proxySecret) return true;
    try {
      const sig = request.headers.get("x-tunnel-proxy-sig") || "";
      if (!sig || sig.length !== proxySecret.length) return false;
      let diff = 0;
      for (let i = 0; i < proxySecret.length; i++) diff |= proxySecret.charCodeAt(i) ^ sig.charCodeAt(i);
      return diff === 0;
    } catch { return true; }
  })();
  const fwdValid = /^[a-z0-9.-]+\.[a-z]{2,}$/.test(fwdHost) && fwdHost.length <= 253;
  const effHost = (fwdValid && (fwdHost === host || proxySigOkEdge))
    ? fwdHost
    : host;

  // Root path: paid-and-ready custom domains may point it at a configured
  // destination (resolve.js decides from the domain doc); the resolver needs
  // the serving host, so it travels the same header road as short codes.
  if (url.pathname === "/" || url.pathname === "/index.html") {
    request.headers.set("x-tunnel-root", "1");
    request.headers.set("x-tunnel-host", effHost);
    return context.rewrite("/.netlify/functions/resolve");
  }

  const first = url.pathname.split("/").filter(Boolean)[0] || "";

  // Static assets, app pages, and real files are never short codes.
  // A dotted first segment passes through ONLY when it is a real file at the
  // site root, or a dot-prefixed system path (/.well-known, /.netlify). Any
  // other dotted path (e.g. /foo.pdf) can never be a short code, so it takes
  // the query rewrite below and lands on the branded 404, which shows the
  // domain exactly as its owner typed it (see resolve.js). Serving the static
  // 404 in place instead would display the browser's host — i.e. the www
  // canonical of a fallback pair.
  // KEEP IN SYNC: add any new root-level file whose name contains a dot.
  const ROOT_FILES = [
    "404.html", "about.html", "index.html", "pricing.html", "report.html", "terms.html",
    "sitemap.xml", "robots.txt", "970d849437874e50b415bd509c68ec33.txt",
    "favicon.ico", "apple-touch-icon.png", "apple-touch-icon-precomposed.png",
  ];
  if (
    !first ||
    first.startsWith(".") ||
    first === "assets" ||
    first === "visuals" ||
    ["about", "pricing", "terms"].includes(first) ||
    ROOT_FILES.includes(first)
  ) {
    return;
  }

  // Header path only for byte-safe ASCII slugs (all real slugs match). Anything
  // else can never equal a stored code, so it takes the fallback query rewrite
  // and lands on the branded 404 (whose destination never carries grafts).
  if (/^[A-Za-z0-9_-]{1,60}$/.test(first)) {
    request.headers.set("x-tunnel-code", first);
    request.headers.set("x-tunnel-host", effHost);
    return context.rewrite("/.netlify/functions/resolve");
  }
  // Visitor query params (?utm_source etc.) are intentionally not forwarded:
  // the resolve function never used them, and the redirect lands on
  // link.original exactly as stored.
  return context.rewrite(
    `/.netlify/functions/resolve?c=${encodeURIComponent(first)}&h=${encodeURIComponent(effHost)}`
  );
};

export const config = { path: "/*" };
