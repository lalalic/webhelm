// Strictly scoped interface for persistent HTTP Idle pages.
// All Chrome management APIs remain inaccessible to ordinary websites.
import {validIdleOrigin} from "./idle-bridge.mjs";
import {api,ads,publicStats} from "./commerce-config.mjs";

export async function authorizeIdleSender(chromeApi,manager,sender) {
  const url = sender?.url || "";
  const parsed = new URL(url);
  if (!validIdleOrigin(manager.persistentIdleOrigin) || parsed.origin !== manager.persistentIdleOrigin || parsed.pathname !== "/helm.html" ||
      parsed.searchParams.get("role") !== "idle" || !parsed.searchParams.get("workspace") ||
      !Number.isInteger(sender.tab?.id)) throw Error("Only a managed HTTP Idle Tab may request data");
  const tab = await chromeApi.tabs.get(sender.tab.id);
  if (tab.url !== url || tab.groupId < 0) throw Error("Idle Tab ownership changed");
  const group = await chromeApi.tabGroups.get(tab.groupId);
  const workspace = parsed.searchParams.get("workspace");
  if (group.title !== workspace || !(await manager.configuredWorkspace(workspace)).entry)
    throw Error("Unknown Workspace Idle Tab");
  return {tab,workspace};
}

export async function remoteIdleResource(request) {
  const {path,body,token} = request.args || {};
  if (typeof path !== "string" || JSON.stringify(request.args).length > 8_000_000)
    throw Error("Invalid Idle resource request");
  // No arbitrary URLs, credentials, or unreviewed daemon operations.
  if (path === "/api/v2/slot" && body === undefined && token === undefined)
    return api("slot");
  if (path === "/api/v3/apps/webhelm/stats" && body === undefined && token === undefined)
    return publicStats();
  if (path === "/api/v3/apps/webhelm/ads/catalog" && body === undefined && token === undefined)
    return ads("catalog");
  if (path === "/api/v3/apps/webhelm/ads/assign" && body &&
      typeof body.installationId === "string" && token === undefined)
    return ads("assign",body);
  if (path === "/api/v3/apps/webhelm/ads/checkout" && body && token === undefined)
    return ads("checkout",body);
  throw Error("Unsupported Idle resource request");
}
