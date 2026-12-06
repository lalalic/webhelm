/** Notify participating search engines after Pages deployment. */
import {INDEXNOW_KEY} from "./edge/indexnow-key.mjs";
const host = "webhelm.qili2.com";
const origin = `https://${host}`;
const response = await fetch(`${origin}/sitemap.xml`);
if (!response.ok) throw new Error(`Sitemap unavailable: ${response.status}`);
const xml = await response.text();
const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]);
if (!urls.length || urls.some(value => new URL(value).host !== host))
  throw new Error("Sitemap must contain only the target host");
const keyLocation = `${origin}/${INDEXNOW_KEY}.txt`;
const challenge = await fetch(keyLocation);
if (!challenge.ok || (await challenge.text()).trim() !== INDEXNOW_KEY)
  throw new Error("IndexNow key file is not live");
const ping = await fetch("https://api.indexnow.org/indexnow", {
  method: "POST",
  headers: {"Content-Type": "application/json; charset=utf-8"},
  body: JSON.stringify({host, key: INDEXNOW_KEY, keyLocation, urlList: urls}),
});
if (![200, 202].includes(ping.status))
  throw new Error(`IndexNow submission rejected: ${ping.status} ${(await ping.text()).slice(0, 200)}`);
console.log(`IndexNow accepted submission of ${urls.length} URLs: HTTP ${ping.status}`);
