import {INDEXNOW_KEY} from "./indexnow-key.mjs";
const ORIGIN = "https://lalalic.github.io/webhelm/";
const PAGES = new Set(["/", "/zh/", "/browser-automation/", "/self-healing-browser-automation/", "/pricing/", "/webhelm-privacy/",
  "/sitemap.xml", "/llms.txt", "/style.css", "/webhelm.png", "/BingSiteAuth.xml", "/google4cec20da2667b7c8.html"]);
const RETIRED = new Set(["/actions", "/sponsor", "/account", "/idle",
  "/catalog.js", "/account.js", "/idle.js"]);
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\.html$/, "").replace(/\/$/, "") || "/";
    if (RETIRED.has(path)) return new Response("This legacy marketplace page has been retired.", {
      status: 410, headers: {"content-type": "text/plain; charset=utf-8", "X-Robots-Tag": "noindex"}
    });
    if (["GET", "HEAD"].includes(request.method)) {
      if (path === "/docs" || path === "/download") return Response.redirect("https://github.com/lalalic/webhelm#readme", 302);
      if (url.pathname === `/${INDEXNOW_KEY}.txt`) {
        return new Response(request.method === "HEAD" ? null : INDEXNOW_KEY, {
          headers: {"content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400"}
        });
      }
      if (url.pathname === "/robots.txt") {
        return new Response(
          ["User-agent: OAI-SearchBot", "Allow: /", "Disallow: /api/", "Disallow: /admin/", "",
           "User-agent: ChatGPT-User", "Allow: /", "Disallow: /api/", "Disallow: /admin/", "",
           "User-agent: Claude-SearchBot", "Allow: /", "Disallow: /api/", "Disallow: /admin/", "",
           "User-agent: Claude-User", "Allow: /", "Disallow: /api/", "Disallow: /admin/", "",
           "User-agent: *", "Allow: /", "Disallow: /api/", "Disallow: /admin/",
           "Sitemap: https://webhelm.qili2.com/sitemap.xml", ""].join("\n"),
          {headers: {"content-type": "text/plain; charset=utf-8"}});
      }
      const candidate = url.pathname.endsWith("/") ? url.pathname : url.pathname + "/";
      if (PAGES.has(candidate) && !PAGES.has(url.pathname)) return Response.redirect(new URL(candidate + url.search, url), 308);
      if (PAGES.has(url.pathname) || /^\/docs\/images\/[a-z0-9.-]+\.svg$/i.test(url.pathname)) {
        const upstream = new URL(url.pathname.slice(1), ORIGIN);
        const response = await fetch(upstream, {method: request.method, redirect: "follow"});
        return response;
      }
    }
    // Existing Cloudflare Custom Domain remains the origin for API and other routes.
    return fetch(request);
  }
};
