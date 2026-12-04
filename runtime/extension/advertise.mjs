import {api} from "./commerce-config.mjs";
const $=id=>document.getElementById(id);let pending=null;
async function init(){
 const d=await api("slots/available");$("week").replaceChildren(...d.weeks.map(w=>new Option(w,w)));
 $("price").textContent="USD "+(d.price/100).toFixed(2)+" / week"+(d.billingEnabled?" · Sandbox":" · Payments disabled");
 $("pay").disabled=!d.billingEnabled||!d.weeks.length;
}
$("form").onsubmit=async e=>{
 e.preventDefault();$("pay").disabled=true;
 try{
 const payload={week:$("week").value,title:$("title").value,body:$("body").value,destination:$("destination").value};
 const fingerprint=JSON.stringify(payload);if(pending?.fingerprint!==fingerprint)pending={fingerprint,id:crypto.randomUUID()};
 const d=await api("slot/checkout",{...payload,id:pending.id});const u=new URL(d.checkoutUrl);
 if(u.protocol!=="https:"||u.hostname!=="checkout.stripe.com")throw Error("Invalid payment link");
 location.assign(u.href);
 }catch(e){$("status").textContent=e.message;$("pay").disabled=false}
};
init().catch(e=>$("status").textContent=e.message);
