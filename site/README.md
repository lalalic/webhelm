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

## AI search readiness

- The HTML pages and the Sitemap are the primary discovery surfaces. The optional `/llms.txt` is generated from README and links to relevant pages; it **does not** guarantee or improve search ranking by itself.
- `site/edge/worker.mjs` explicitly allows the documented search and user-fetch crawlers `OAI-SearchBot`, `ChatGPT-User`, `Claude-SearchBot` and `Claude-User` for public content while still disallowing `/api/` and `/admin/`. Cloudflare's separately managed `robots.txt` rules block multiple training crawlers (including `GPTBot` and `ClaudeBot`). Do not disable those restrictions merely to enable search.
- `Google-Extended` is currently blocked by Cloudflare's managed rules. Google Search's generative features use the Google Search controls; `Google-Extended` is a separate control for other product uses. Do not infer that Google Search generative AI is blocked from this token alone.
- Search Console and Bing Webmaster Tools have verified the site. The Google Search Performance report is newly created and did not contain query-level baseline data as of December 6, 2026. Bing's AI Performance report was accessible but had no citation metrics yet. Do not claim zero citations from a report that is still processing.
- Google's documentation says `llms.txt` is not used by Google Search, including its generative AI features. Prioritize original content, structured HTML, real evidence, and third-party references over special metadata.
- Reference documentation: [Google AI optimization](https://developers.google.com/search/docs/fundamentals/ai-optimization-guide), [Google AI controls](https://developers.google.com/search/docs/fundamentals/gen-ai-controls), [OpenAI crawlers](https://developers.openai.com/api/docs/bots), [Anthropic crawlers](https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler), [Bing AI Performance](https://www.bing.com/webmasters/help/ai-performance-9f8e7d6c).

- Google Search Console AI control confirmed December 6, 2026: current Search generative AI setting is **Include**, inherited from the parent qili2.com. Do not modify the parent property when tuning WebHelm.
