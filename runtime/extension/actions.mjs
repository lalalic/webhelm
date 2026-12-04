const $=id=>document.getElementById(id);
let items=[],busy=false;
async function rpc(method,args={}){const r=await chrome.runtime.sendMessage({method,args});if(!r?.ok)throw Error(r?.error?.message||"Local Runtime unavailable");return r.result}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function load(){
 if(busy)return;busy=true;$("reload").disabled=true;$("status").textContent="";
 try{
  const {id}=await rpc("commerce.request",{action:"actions-catalog"});
  let data;
  for(let i=0;i<100;i++){const s=await rpc("commerce.status");if(s.lastResult?.id===id){if(!s.lastResult.ok)throw Error(s.lastResult.error);data=s.lastResult.data;break}await sleep(300)}
  if(!data||!Array.isArray(data.items))throw Error("Local catalog did not respond");
  items=data.items;options("platform",[...new Map(items.map(x=>[x.platform,x.platformName])).entries()].sort((a,b)=>a[1].localeCompare(b[1])),"All platforms");
  options("tag",[...new Set(items.flatMap(x=>x.tags))].sort().map(t=>[t,t]),"All tags");
  render();if(data.errors?.length)$("status").textContent=data.errors.length+" invalid manifest entries were omitted.";
 }catch(e){$("count").textContent="Catalog unavailable";$("status").textContent=e.message}finally{busy=false;$("reload").disabled=false}
}
function options(id,values,label){const select=$(id),prev=select.value;select.replaceChildren(new Option(label,""),...values.map(([key,name])=>new Option(name,key)));if(values.some(([key])=>key===prev))select.value=prev}
function node(tag,text,cls){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e}
function render(){
 const q=$("search").value.trim().toLowerCase(),platform=$("platform").value,tag=$("tag").value,price=$("price").value;
 const matches=items.filter(a=>(!q||[a.title,a.name,a.platform,a.platformName,a.description,...a.tags].join(" ").toLowerCase().includes(q))&&(!platform||a.platform===platform)&&(!tag||a.tags.includes(tag))&&(!price||(price==="free"?a.credits===0:a.credits>0)));
 $("count").textContent=matches.length+" of "+items.length+" installed Actions";
 const results=$("results");results.replaceChildren();
 for(const a of matches){
  const article=node("article"),meta=node("div",undefined,"meta");meta.append(node("span",a.platformName),node("span",a.credits===0?"Free":a.credits+" credits / run","cost"));
  article.append(meta,node("h2",a.title));if(a.description)article.append(node("p",a.description));
  if(a.tags.length){const tags=node("div",undefined,"tags");for(const tag of a.tags)tags.append(node("span",tag));article.append(tags)}
  const command="webhelm platform run "+a.platform+" "+a.name+" --auto-session";
  article.append(node("code",command));const button=node("button","Copy command");button.onclick=async()=>{try{await navigator.clipboard.writeText(command);button.textContent="Copied"}catch(e){$("status").textContent="Clipboard unavailable"}};article.append(button);results.append(article);
 }
 if(!matches.length)results.append(node("p",items.length?"No matching Actions.":"No installed Actions found."));
}
for(const id of ["search","platform","tag","price"])$(id).addEventListener(id==="search"?"input":"change",render);
$("reload").onclick=load;load();
