# Website publishing

The canonical product copy is the repository root `README.md` and `README.zh-CN.md`.
The GitHub Pages workflow builds them into static pages, with additional independently useful SEO guides in `site/*.md`. Do not duplicate the product's core positioning in manually maintained HTML.

- Canonical public site: `https://webhelm.qili2.com/`.
- Build origin: `https://lalalic.github.io/webhelm/` (Google/Bing canonical is the public site).
- `site/build.py` creates static HTML, sitemap and source-controlled assets in `_site/`.
- `site/edge/worker.mjs` is the Cloudflare route worker for the public host. Only website pages and assets are proxied to GitHub Pages; existing Cloudflare API endpoints and historic legal routes are passed through. Legacy marketplace UI paths return HTTP 410.
- The Edge Worker route is deployed separately with `wrangler deploy --config site/edge/wrangler.jsonc`. Test with `node site/edge/test.mjs` before changes. Do not bind GitHub Pages' CNAME to this existing Worker domain.
- After the GitHub Pages deploy, `site/submit-indexnow.mjs` notifies the IndexNow network about the URLs in the published sitemap. The public key file is served by the Edge Worker, not stored as a secret. HTTP 200 or 202 confirms receipt, **not indexing**.
- Google Search Console and Bing Webmaster Tools are separate ownership-verified properties; IndexNow is not a substitute for Search Console analytics.
- Do not remove or reroute Cloudflare API and privacy endpoints without checking active consumers.
