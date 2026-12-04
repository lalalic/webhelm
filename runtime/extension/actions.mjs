const $=id=>document.getElementById(id);
let items=[],selectedTag="",busy=false;
const expanded=new Set();
async function rpc(method,args={}){const r=await chrome.runtime.sendMessage({method,args});if(!r?.ok)throw Error(r?.error?.message||"Local Runtime unavailable");return r.result}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function load(){
 if(busy)return;busy=true;$("reload").disabled=true;$("status").textContent="";
 try{
  const {id}=await rpc("commerce.request",{action:"actions-catalog"});
  let data;
  for(let i=0;i<100;i++){const s=await rpc("commerce.status");if(s.lastResult?.id===id){if(!s.lastResult.ok)throw Error(s.lastResult.error);data=s.lastResult.data;break}await sleep(300)}
  if(!data||!Array.isArray(data.items))throw Error("Local catalog did not respond");
  items=data.items;const tags=[...new Set(items.flatMap(x=>x.tags))].sort((a,b)=>a.localeCompare(b));
  if(selectedTag&&!tags.includes(selectedTag))selectedTag="";
  renderTabs(tags);render();
  if(data.errors?.length)$("status").textContent=data.errors.length+" invalid manifest entries were omitted.";
 }catch(e){$("count").textContent="Marketplace unavailable";$("status").textContent=e.message}finally{busy=false;$("reload").disabled=false}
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
 const q=$("search").value.trim().toLowerCase();
 const matches=items.filter(a=>(!q||[a.title,a.name,a.platform,a.platformName,a.description,...a.tags].join(" ").toLowerCase().includes(q))&&(!selectedTag||a.tags.includes(selectedTag)));
 const groups=new Map();for(const a of matches){if(!groups.has(a.platform))groups.set(a.platform,[]);groups.get(a.platform).push(a)}
 const total=new Set(items.map(a=>a.platform)).size;
 $("count").textContent=groups.size+" of "+total+" platforms";
 const results=$("results");results.replaceChildren();
 for(const [platform,actions] of [...groups.entries()].sort((a,b)=>a[1][0].platformName.localeCompare(b[1][0].platformName))){
  const article=node("article",undefined,"platform-card");article.dataset.platform=platform;
  const head=node("div",undefined,"platform-head"),mark=node("div",actions[0].platformName.slice(0,2).toUpperCase(),"platform-mark");mark.setAttribute("aria-hidden","true");
  const heading=node("div",undefined,"platform-heading");heading.append(node("h2",actions[0].platformName),node("p",actions.length+" "+(actions.length===1?"action":"actions")));
  head.append(mark,heading);article.append(head);
  const tags=[...new Set(actions.flatMap(a=>a.tags))].sort();if(tags.length){const row=node("div",undefined,"card-tags");for(const tag of tags)row.append(node("span",tag));article.append(row)}
  const details=node("details");details.open=expanded.has(platform);details.ontoggle=()=>{if(details.open)expanded.add(platform);else expanded.delete(platform)};
  details.append(node("summary","View actions"));
  const list=node("div",undefined,"action-list");
  for(const a of actions){
   const row=node("div",undefined,"action-row"),line=node("div",undefined,"action-line");line.append(node("strong",a.title),node("span",a.credits===0?"Free":a.credits+" credits","cost"));row.append(line);
   if(a.description)row.append(node("p",a.description));
   const command="webhelm platform run "+a.platform+" "+a.name+" --auto-session";
   const button=node("button","Copy command");button.onclick=async()=>{try{await navigator.clipboard.writeText(command);button.textContent="Copied"}catch{$("status").textContent="Clipboard unavailable"}};button.title=command;
   row.append(button);list.append(row);
  }
  details.append(list);article.append(details);results.append(article);
 }
 if(!groups.size)results.append(node("p",items.length?"No matching platforms.":"No installed platforms found.","empty"));
}
$("search").addEventListener("input",render);$("reload").onclick=load;load();
