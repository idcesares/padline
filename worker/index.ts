import { CLOSE } from "../shared/limits";
import { isValidSlug } from "../shared/slug";
import { authorizeAdmin } from "./access";
import { handleAdmin, handleReport } from "./moderation";
import type { Env } from "./pad-room";

export { PadRoom } from "./pad-room";

const CANONICAL_HOST = "padline.page";
const ALIAS_HOSTS = new Set(["www.padline.page", "padline.dcesares.dev"]);

/** True for SPA page paths that never map to a static file or Vite dev module. */
const isPageRoute = (pathname: string): boolean =>
  pathname === "/" ||
  (!pathname.includes(".") &&
    !pathname.startsWith("/@") &&
    !pathname.startsWith("/src/") &&
    !pathname.startsWith("/node_modules/"));

const CRAWLER_RE =
  /facebookexternalhit|twitterbot|slackbot|discordbot|linkedinbot|whatsapp|telegrambot|googlebot|bingbot|gptbot|oai-searchbot|chatgpt-user|claudebot|anthropic-ai|perplexitybot|google-extended|applebot|duckduckbot|meta-externalagent|bluesky|mastodon/i;

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Link previews for a pad address. Never reads the pad (ADR-0001). */
function previewResponse(slug: string, origin: string): Response {
  const title = escapeHtml(`/${slug} · Padline`);
  const description = "A shared pad. Open the link to read and edit together.";
  const pageUrl = `${origin}/${slug}`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
<meta name="description" content="${description}">
<meta name="robots" content="noindex, nofollow">
<link rel="canonical" href="${pageUrl}">
<meta property="og:site_name" content="Padline">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:type" content="website">
<meta property="og:url" content="${pageUrl}">
<meta property="og:image" content="${origin}/og.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${description}">
<meta name="twitter:image" content="${origin}/og.png">
</head>
<body><p>${title}</p></body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html;charset=utf-8",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}

/** Static HTML summary for crawlers requesting /about so its canonical and copy are indexable without JS. */
function aboutCrawlerResponse(origin: string): Response {
  const title = "About · Padline";
  const description =
    "Padline is an open-source, public, no-account, real-time collaborative notepad. Learn how it works, its limits, and its moderation model.";
  const pageUrl = `${origin}/about`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
<meta name="description" content="${description}">
<link rel="canonical" href="${pageUrl}">
<meta property="og:site_name" content="Padline">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:type" content="website">
<meta property="og:url" content="${pageUrl}">
<meta property="og:image" content="${origin}/og.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${description}">
<meta name="twitter:image" content="${origin}/og.png">
</head>
<body>
<main>
<h1>About Padline</h1>
<p>Padline is a plain, public, no-account, real-time notepad on the web. Open any URL address, start typing, and everyone on that address sees the same text live.</p>
<p>Pads are public by design: anyone who knows an address can read and edit it, and the operator can see every pad. Use Padline for notes you are happy to share, not for secrets.</p>
<p>Each pad holds up to 1 MB of text, supports Markdown highlighting and live preview, caches locally in IndexedDB for offline resilience, and can be downloaded as Markdown (.md) or plain text (.txt).</p>
<p>A pad that breaks the content policy can be reported at <a href="${origin}/report">/report</a>. Reports store no pad content and no IP address. Source code is MIT-licensed on <a href="https://github.com/idcesares/padline">GitHub</a>.</p>
</main>
</body>
</html>`;
  return new Response(html, {
    headers: { "content-type": "text/html;charset=utf-8" },
  });
}

function csp(hostname: string): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    // Fonts are bundled from @fontsource-variable (src/main.ts); no third party.
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data: blob:",
    // Explicit wss entry: not every browser maps same-origin ws under 'self'.
    `connect-src 'self' wss://${hostname}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    // form-action does not fall back to default-src. Padline has no <form>
    // that posts anywhere: everything goes over fetch and WebSocket.
    "form-action 'none'",
  ].join("; ");
}

// One year, no `preload`: preloading is effectively irreversible. Safe for
// includeSubDomains because every padline.page host is an HTTPS custom domain.
export const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
} as const;

/**
 * Ephemeral per-IP rate limit on everything that reaches a room. The IP is
 * never logged or persisted (ADR-0003). /api/report remains WAF-only (ADR-0002).
 */
async function roomRateLimited(request: Request, env: Env): Promise<Response | null> {
  const ip = request.headers.get("cf-connecting-ip");
  if (!ip || !env.ROOM_CONNECT_LIMIT) return null;
  const { success } = await env.ROOM_CONNECT_LIMIT.limit({ key: ip });
  if (success) return null;
  return new Response("Too many requests", {
    status: 429,
    headers: {
      "content-type": "text/plain;charset=utf-8",
      "retry-after": "60",
      "cache-control": "no-store",
    },
  });
}

function withSecurityHeaders(response: Response, hostname: string): Response {
  const res = new Response(response.body, response);
  res.headers.set("x-content-type-options", SECURITY_HEADERS["x-content-type-options"]);
  res.headers.set("referrer-policy", SECURITY_HEADERS["referrer-policy"]);
  // CSP and HSTS are production-only: Vite dev injects inline scripts, and a
  // year of forced HTTPS must never pin against localhost.
  const isDev = hostname === "localhost" || hostname === "127.0.0.1";
  if (!isDev) {
    res.headers.set("content-security-policy", csp(hostname));
    res.headers.set("strict-transport-security", SECURITY_HEADERS["strict-transport-security"]);
  }
  return res;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // www and the alternate domain redirect so pad links resolve to one origin.
    if (ALIAS_HOSTS.has(url.hostname)) {
      url.hostname = CANONICAL_HOST;
      return Response.redirect(url.toString(), 301);
    }

    // Room route: pre-validate slugs and public HTTP ops here so invalid
    // addresses, reserved slugs and unknown ops never instantiate a Durable
    // Object (ADR-0002, ADR-0003).
    if (url.pathname.startsWith("/parties/")) {
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length !== 3 || parts[0] !== "parties" || parts[1] !== "pad-room") {
        return withSecurityHeaders(
          Response.json({ error: "not-found" }, { status: 404 }),
          url.hostname,
        );
      }
      let slug: string;
      try {
        slug = decodeURIComponent(parts[2]);
      } catch {
        slug = "";
      }
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        if (!isValidSlug(slug)) {
          const { 0: client, 1: server } = new WebSocketPair();
          server.accept();
          server.close(CLOSE.invalidSlug, "invalid-slug");
          return new Response(null, { status: 101, webSocket: client });
        }
        const limited = await roomRateLimited(request, env);
        if (limited) return withSecurityHeaders(limited, url.hostname);
        return env.PadRoom.getByName(slug).fetch(request);
      }
      if (request.method !== "GET" || url.searchParams.get("op") !== "status") {
        return withSecurityHeaders(
          Response.json({ error: "unknown-op" }, { status: 404 }),
          url.hostname,
        );
      }
      if (!isValidSlug(slug)) {
        return withSecurityHeaders(Response.json({ removed: null }), url.hostname);
      }
      const limited = await roomRateLimited(request, env);
      if (limited) return withSecurityHeaders(limited, url.hostname);
      return withSecurityHeaders(await env.PadRoom.getByName(slug).fetch(request), url.hostname);
    }

    // Dormant while run_worker_first excludes /assets/* (ADR-0004): the asset
    // router answers those. Written to stay correct if that is ever dropped,
    // and to never answer a missing chunk with the HTML shell.
    if (url.pathname.startsWith("/assets/")) {
      const asset = await env.ASSETS.fetch(request);
      if (asset.status === 404) {
        return withSecurityHeaders(
          new Response("Not found", {
            status: 404,
            headers: {
              "content-type": "text/plain;charset=utf-8",
              "cache-control": "no-store",
            },
          }),
          url.hostname,
        );
      }
      return withSecurityHeaders(asset, url.hostname);
    }

    if (url.pathname === "/api/health") {
      return withSecurityHeaders(Response.json({ ok: true }), url.hostname);
    }
    if (url.pathname === "/api/report") {
      return withSecurityHeaders(await handleReport(request, env), url.hostname);
    }
    if (url.pathname.startsWith("/api/admin/")) {
      return withSecurityHeaders(await handleAdmin(request, env), url.hostname);
    }
    if (url.pathname.startsWith("/api/")) {
      return withSecurityHeaders(
        Response.json({ error: "not-found" }, { status: 404 }),
        url.hostname,
      );
    }

    // The admin shell is the same static page as everything else, but only
    // someone Access has let in gets it. The data behind it checks again.
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      const auth = await authorizeAdmin(request, env);
      if (!auth.ok) {
        return withSecurityHeaders(
          new Response(auth.status === 401 ? "Unauthorized" : "Forbidden", {
            status: auth.status,
            headers: { "content-type": "text/plain;charset=utf-8", "cache-control": "no-store" },
          }),
          url.hostname,
        );
      }
    }

    const isCrawler = CRAWLER_RE.test(request.headers.get("user-agent") ?? "");
    if (isCrawler && (url.pathname === "/about" || url.pathname === "/about/")) {
      return withSecurityHeaders(aboutCrawlerResponse(url.origin), url.hostname);
    }
    const slug = url.pathname.slice(1);
    if (isCrawler && isValidSlug(slug)) {
      return withSecurityHeaders(previewResponse(slug, url.origin), url.hostname);
    }

    // Serve static files and Vite dev modules (/@vite/*, /src/*, /node_modules/*)
    // from ASSETS; SPA page routes go straight to /index.html without a wasted
    // 404 lookup against ASSETS (ADR-0004).
    if (!isPageRoute(url.pathname)) {
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) return withSecurityHeaders(asset, url.hostname);
    }
    const shell = await env.ASSETS.fetch(new URL("/index.html", url.origin));
    return withSecurityHeaders(shell, url.hostname);
  },
} satisfies ExportedHandler<Env>;
