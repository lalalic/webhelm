// The source filter and workflow shortcut are independent of category tags.
// Count platforms, not duplicated Action entries or registry offers.
export const SOURCES=["","Official","Local","Public"];
export const matchesSource=(source,selected)=>!selected||source===selected||(selected==="Local"&&source==="Override");
export const WORKFLOWS=["publish","ai-automation","content-creation"];
export function matchesWorkflow(a,workflow){
 if(!workflow)return true;
 if(a.blocked)return false;
 const name=(a.name||"").replaceAll("_","-").toLowerCase();
 const tags=(a.tags||[]).map(t=>t.toLowerCase());
 if(workflow==="publish")return /^(publish|post)$/.test(name);
 if(workflow==="ai-automation")return tags.includes("ai")&&(tags.includes("automation")||/^(new-thread|new-turn|thread-turn|submit-thread|temporary-submit|setup-neo|project-setup|bootstrap-start|mcp-app|understand-image)$/.test(name));
 if(workflow==="content-creation")return tags.includes("creative")||/^(generate|generate-image|generate-video|generate-audio|create-video|create-image|create-model)$/.test(name);
 return false;
}
export const actionTags=a=>[...(a.tags||[]),...(a.platformTags||[])];
const includes=(parts,q)=>!q||parts.join(" ").toLowerCase().includes(q);
export function groupActions(items,packs,{source="",tag="",workflow="",query=""}={}){
 const q=query.trim().toLowerCase(),groups=new Map();
 const group=platform=>{if(!groups.has(platform))groups.set(platform,{actions:[],packs:[]});return groups.get(platform)};
 for(const a of items){
  if(matchesSource(a.source,source)&&matchesWorkflow(a,workflow)&&(!tag||actionTags(a).includes(tag))&&includes([a.title,a.name,a.platform,a.platformName,a.platformDescription,a.description,...actionTags(a)],q))group(a.platform).actions.push(a);
 }
 for(const p of packs){
  if(!matchesSource(p.registry,source))continue;
  for(const platform of p.platforms){
   const m=p.platformCatalog?.[platform],actions=m?.actions||[],tags=[...(p.tags||[]),...(m?.tags||[]),...actions.flatMap(a=>a.tags||[])];
   const candidates=workflow?actions.filter(a=>matchesWorkflow(a,workflow)):actions;
   const match=(!workflow||candidates.length>0)&&(!tag||(workflow?candidates.some(a=>[...(p.tags||[]),...(m?.tags||[]),...(a.tags||[])].includes(tag)):tags.includes(tag)))&&includes([platform,p.title,p.description,m?.title,m?.description,...(workflow?candidates.flatMap(a=>a.tags||[]):tags),...candidates.flatMap(a=>[a.name,a.title,a.description])],q);
   if(match||groups.has(platform))group(platform).packs.push(p);
  }
 }
 return groups;
}
export function workflowPlatformCount(items,packs,workflow,source=""){
 return groupActions(items,packs,{source,workflow}).size;
}
export function categoryTags(items,packs){
 return [...new Set([...items.flatMap(actionTags),...packs.flatMap(p=>[...(p.tags||[]),...Object.values(p.platformCatalog||{}).flatMap(m=>[...(m.tags||[]),...(m.actions||[]).flatMap(a=>a.tags||[])])])])].filter(t=>!["Official","Local","Public","Override","Conflict"].includes(t)).sort((a,b)=>a.localeCompare(b));
}
