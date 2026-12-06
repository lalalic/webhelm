import assert from "node:assert/strict";
import worker from "./worker.mjs";
import {INDEXNOW_KEY} from "./indexnow-key.mjs";
const domain = "https://webhelm.qili2.com";
const calls = [];
globalThis.fetch = async (input, options) => {
  calls.push([String(input.url ?? input), options?.method ?? input.method]);
  return new Response("upstream");
};
for (const path of ["/actions", "/actions.html", "/pricing/", "/account", "/sponsor", "/idle", "/catalog.js"]) {
  assert.equal((await worker.fetch(new Request(domain + path))).status, 410);
}
assert.equal((await worker.fetch(new Request(domain + "/zh"))).status, 308);
assert.equal(await (await worker.fetch(new Request(domain + `/${INDEXNOW_KEY}.txt`))).text(), INDEXNOW_KEY);
const robots = await (await worker.fetch(new Request(domain + "/robots.txt"))).text();
assert.match(robots, /Sitemap: https:\/\/webhelm.qili2.com\/sitemap.xml/);
for (const token of ["OAI-SearchBot", "ChatGPT-User", "Claude-SearchBot", "Claude-User"]) {
  assert.match(robots, new RegExp(`User-agent: ${token}\\nAllow: /`));
}
assert.doesNotMatch(robots, /User-agent: GPTBot/);
for (const path of ["/", "/zh/", "/self-healing-browser-automation/", "/sitemap.xml", "/llms.txt", "/BingSiteAuth.xml", "/google4cec20da2667b7c8.html", "/docs/images/product-value.svg"]) {
  await worker.fetch(new Request(domain + path));
  assert.equal(calls.at(-1)[0], "https://lalalic.github.io/webhelm/" + path.slice(1));
}
for (const path of ["/api/v1/health", "/api/v1/packs", "/admin/packs", "/privacy", "/terms"]) {
  await worker.fetch(new Request(domain + path));
  assert.equal(calls.at(-1)[0], domain + path);
}
console.log("SEO edge routing checks passed");
