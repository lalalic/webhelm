const $=id=>document.getElementById(id);
let items=[],packs=[],selectedTag="",busy=false;
const expanded=new Set();
async function rpc(method,args={}){const r=await chrome.runtime.sendMessage({method,args});if(!r?.ok)throw Error(r?.error?.message||"Local Runtime unavailable");return r.result}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function request(action,args={}){
 const {id}=await rpc("commerce.request",{action,...args});
 for(let i=0;i<360;i++){const s=await rpc("commerce.status");if(s.lastResult?.id===id){if(!s.lastResult.ok)throw Error(s.lastResult.error);return s.lastResult.data}await sleep(300)}
 throw Error("Request still unconfirmed. Refresh to inspect before retrying.");
}
async function refresh(){
 const data=await request("actions-catalog");
 if(!Array.isArray(data?.items))throw Error("Local catalog did not respond");
 items=data.items;packs=Array.isArray(data.packs)?data.packs:[];
 const sources=["Official","Public","Local","Override"];
 const tags=[...sources,...[...new Set([...items.flatMap(x=>x.tags),...packs.flatMap(x=>x.tags),...items.filter(x=>x.blocked).map(x=>x.source)])].filter(t=>!sources.includes(t)).sort((a,b)=>a.localeCompare(b))];
 if(selectedTag&&!tags.includes(selectedTag))selectedTag="";
 renderTabs(tags);
 const messages=[...(data.errors||[]).map(e=>[e.platform,e.action,e.error].filter(Boolean).join(" · ")),...(data.registryErrors||[]).map(e=>"Registry: "+[e.pack,e.error].filter(Boolean).join(" · "))];
 $("status").textContent=messages.join("\n");
}
async function work(fn){
 if(busy)return;busy=true;$("reload").disabled=true;render();
 try{await fn()}catch(e){$("status").textContent=e.message}finally{busy=false;$("reload").disabled=false;render()}
}
function node(tag,text,cls){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e}
function renderTabs(tags){
 const nav=$("tags");nav.replaceChildren();
 for(const tag of ["",...tags]){
  const button=node("button",tag||"All");button.type="button";button.dataset.tag=tag;
  button.setAttribute("aria-pressed",String(tag===selectedTag));
  button.onclick=()=>{selectedTag=tag;for(const b of nav.querySelectorAll("button"))b.setAttribute("aria-pressed",String(b.dataset.tag===tag));render()};nav.append(button);
 }
}
function render(){
 const q=$("search").value.trim().toLowerCase(),groups=new Map(),all=new Set([...items.map(a=>a.platform),...packs.flatMap(p=>p.platforms)]);
 const group=platform=>{if(!groups.has(platform))groups.set(platform,{actions:[],packs:[]});return groups.get(platform)};
 for(const a of items){
  if((!q||[a.title,a.name,a.platform,a.platformName,a.description,...a.tags].join(" ").toLowerCase().includes(q))&&(!selectedTag||(a.tags.includes(selectedTag)||a.source===selectedTag)))group(a.platform).actions.push(a);
 }
 for(const p of packs)for(const platform of p.platforms){
  const match=(!q||[platform,p.title,p.description,...p.tags].join(" ").toLowerCase().includes(q))&&(!selectedTag||(p.tags.includes(selectedTag)||p.registry===selectedTag));
  if(match||groups.has(platform)&&!["Official","Public","Local","Override","Conflict"].includes(selectedTag))group(platform).packs.push(p);
 }
 $("count").textContent=groups.size+" of "+all.size+" platforms";
 const results=$("results");results.replaceChildren();
 const title=([platform,g])=>g.actions[0]?.platformName||items.find(a=>a.platform===platform)?.platformName||(g.packs[0]?.platforms.length===1?g.packs[0].title:platform)||platform;
 for(const [platform,g] of [...groups.entries()].sort((a,b)=>title(a).localeCompare(title(b)))){
  const {actions,packs:offers}=g,article=node("article",undefined,"platform-card");article.dataset.platform=platform;
  const name=title([platform,g]),head=node("div",undefined,"platform-head"),mark=node("div",name.slice(0,2).toUpperCase(),"platform-mark");mark.setAttribute("aria-hidden","true");
  const heading=node("div",undefined,"platform-heading");heading.append(node("h2",name),node("p",actions.length?actions.length+" "+(actions.length===1?"action":"actions"):"Available to install"));
  head.append(mark,heading);article.append(head);
  const tags=[...new Set([...actions.flatMap(a=>a.tags),...offers.flatMap(p=>p.tags)])].sort();
  if(tags.length){const row=node("div",undefined,"card-tags");for(const tag of tags)row.append(node("span",tag));article.append(row)}
  if(actions.some(a=>a.source==="Local"||a.source==="Override"))article.append(node("p","Local customization","platform-note"));
  for(const p of offers){
   const row=node("div",undefined,"pack-row"),label=node("span",p.registry+" · "+p.title+" · "+(p.registry==="Official"?(p.installedVersion||p.version).slice(0,8):"v"+(p.installedVersion||p.version)));
   row.append(label);
   const button=node("button",p.update?"Update":p.installedVersion?"Installed":"Install");
   button.dataset.pack=p.slug;button.dataset.registry=p.registry;button.disabled=busy||!!p.installedVersion&&!p.update;
   button.onclick=()=>{if(p.registry==="Public"&&!confirm("Install third-party npm code "+p.slug+"? Actions run with local Runtime permissions. Only install packages you trust."))return;return work(async()=>{$("status").textContent="Verifying and downloading "+p.slug+"…";await request("pack-install",{slug:p.slug,version:p.version,registry:p.registry});await refresh()})};
   row.append(button);article.append(row);
  }
  if(actions.length){
   const details=node("details");details.open=expanded.has(platform);details.ontoggle=()=>{if(details.open)expanded.add(platform);else expanded.delete(platform)};
   details.append(node("summary","View actions"));
   const list=node("div",undefined,"action-list");
   for(const a of actions){
    const row=node("div",undefined,"action-row"),line=node("div",undefined,"action-line");line.append(node("strong",a.title),node("span",a.blocked?"Blocked":a.credits===0?"Free":a.credits+" credits","cost"));row.append(line,node("p",a.source||"Local","source"));
    if(a.description)row.append(node("p",a.description));
    if(a.blocked){list.append(row);continue}
    const command="webhelm platform run "+a.platform+" "+a.name+" --auto-session";
    const button=node("button","Copy command");button.onclick=async()=>{try{await navigator.clipboard.writeText(command);button.textContent="Copied"}catch{$("status").textContent="Clipboard unavailable"}};button.title=command;row.append(button);list.append(row);
   }
   details.append(list);article.append(details);
  }
  results.append(article);
 }
 if(!groups.size)results.append(node("p",all.size?"No matching platforms.":"No platforms found.","empty"));
}
$("search").addEventListener("input",render);$("reload").onclick=()=>work(refresh);work(refresh);
