import {api} from "./commerce-config.mjs";
const $=id=>document.getElementById(id);
let busy=false, billingEnabled=false;
const status=s=>$("status").textContent=s;
async function rpc(method,args={}){
 const r=await chrome.runtime.sendMessage({method,args});if(!r?.ok)throw Error(r?.error?.message||"Local Runtime unavailable");return r.result;
}
async function request(action,cents){
 const {id}=await rpc("commerce.request",{action,cents});
 for(let n=0;n<100;n++){
  const s=await rpc("commerce.status");
  if(s.lastResult?.id===id){if(!s.lastResult.ok)throw Error(s.lastResult.error);return s.lastResult.data}
  await new Promise(r=>setTimeout(r,300));
 }
 throw Error("Local request not confirmed. Check balance before retrying.");
}
function render(data){
 $("balance").textContent=String(data.balance);
 const history=$("history");history.replaceChildren();
 for(const row of data.history.slice(0,30)){
  const p=document.createElement("p");
  p.textContent=row.platform+"/"+row.action+" · "+(row.state==="completed"?row.credits:0)+" credits · "+row.state;
  history.append(p);
 }
 if(!data.history.length)history.textContent="No local usage yet.";
}
function syncButtons(){
 $("refresh").disabled=busy;
 $("claim").disabled=busy;
 for(const b of $("topups").querySelectorAll("button"))b.disabled=busy||!billingEnabled;
}
async function work(fn){
 if(busy)return;
 busy=true;syncButtons();status("Working…");
 try{await fn()}catch(e){status(e.message)}finally{busy=false;syncButtons()}
}
$("refresh").onclick=()=>work(async()=>{render(await request("credits-status"));status("Local balance refreshed.")});
$("claim").onclick=()=>work(async()=>{render(await request("credits-refresh"));status("Payment receipts checked.")});
for(const b of $("topups").querySelectorAll("button"))b.onclick=()=>work(async()=>{const d=await request("credits-topup",Number(b.dataset.cents));if(!d.checkoutUrl.startsWith("https://checkout.stripe.com/"))throw Error("Invalid checkout URL");await chrome.tabs.create({url:d.checkoutUrl});status("Return here and check payment receipts after checkout.")});
work(async()=>{
 render(await request("credits-status"));
 try{const h=await api("health");billingEnabled=h.billingEnabled;$("billing-state").textContent=billingEnabled?"Sandbox topups available":"Topups not enabled";}
 catch{$("billing-state").textContent="Payment service offline. Local actions remain available."}
 status("");
});
