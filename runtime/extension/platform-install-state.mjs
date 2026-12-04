// Resolve availability from the full catalog, not the currently filtered
// card. Local coverage is not a downloaded-pack installation and is never
// removable through the marketplace. Only compare canonical action names;
// a local override need not be identical to the official implementation.
export function platformInstallState(pack,platform,items){
 const downloaded=pack.registry==="Official"&&Array.isArray(pack.enabledPlatforms)
   ?pack.enabledPlatforms.includes(platform):!!pack.installedVersion;
 if(downloaded)return "downloaded";
 if(pack.registry!=="Official")return "available";
 const local=new Set(items.filter(a=>a.platform===platform&&!a.blocked&&["Local","Override"].includes(a.source)).map(a=>a.name));
 if(!local.size)return "available";
 const actions=pack.platformCatalog?.[platform]?.actions;
 if(!Array.isArray(actions)||!actions.length)return "local-unknown";
 return actions.every(a=>local.has(a.name))?"local":"partial";
}

// Bundled, site-specific favicons. Never derive an image URL from a
// third-party catalog or make an external logo request on page load.
export const PLATFORM_LOGOS=Object.freeze([
 "capcut","chatgpt","chrome-web-store","claude","cloudflare","deepseek",
 "hyper3d","iyf","microsoft-teams","rs-boost","spotify","tiktok",
 "wechat-channels","x","xhs","youtube","z",
]);
export function platformLogo(platform){
 return PLATFORM_LOGOS.includes(platform)?`icons/platform-logos/${platform}.png`:null;
}
