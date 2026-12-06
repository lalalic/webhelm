/**
 * Read-only post-deploy smoke test of the public Cloudflare + GitHub Pages site.
 * Verifies crawlability, not actual indexing, AI citation or crawler IP access.
 */
import assert from "node:assert/strict";

const base = "https://webhelm.qili2.com";
async function get(path) {
  const response = await fetch(base + path, {redirect: "follow"});
  assert.equal(response.status, 200, `${path}: HTTP ${response.status}`);
  return {content: await response.text(), response};
}

const {content: home} = await get("/");
assert.match(home, /Browser Automation for AI Agents/);
assert.match(home, /<link rel="canonical" href="https:\/\/webhelm.qili2.com\/"/);
assert.match(home, /browser-automation\//);
assert.match(home, /self-healing-browser-automation\//);

for (const path of ["/browser-automation/", "/self-healing-browser-automation/"]) {
  const {content} = await get(path);
  assert.match(content, new RegExp(`<link rel="canonical" href="${base + path}"`));
}
const {content: guide} = await get("/browser-automation/");
assert.match(guide, /Questions AI agent developers often ask/);
assert.match(guide, /not.*measured success rate/);

const {content: agentIndex} = await get("/llms.txt");
assert.match(agentIndex, /canonical product description/);
assert.match(agentIndex, /github.com\/lalalic\/webhelm\/blob\/main\/README.md/);

const {content: sitemap} = await get("/sitemap.xml");
const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]);
assert.equal(urls.length, 5);
assert(urls.every(url => url.startsWith(base + "/")));

const {content: robots} = await get("/robots.txt");
for (const bot of ["OAI-SearchBot", "Claude-SearchBot", "ChatGPT-User", "Claude-User"]) {
  assert.match(robots, new RegExp(`User-agent: ${bot}\\nAllow: /`));
}
assert.match(robots, /Sitemap: https:\/\/webhelm.qili2.com\/sitemap.xml/);

await get("/BingSiteAuth.xml");
await get("/google4cec20da2667b7c8.html");
await get("/api/v1/health");
const gone = await fetch(base + "/actions");
assert.equal(gone.status, 410);

console.log("Public AI search audit passed: pages, metadata, bot rules, llms.txt, sitemap, legacy/API routes");
