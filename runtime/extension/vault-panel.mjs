// Advance → Vault: the user's own list of secrets for this Profile, which
// agents pick by name and title and secure_fill types in. Only trusted clicks here add,
// change or delete an entry; agents can only list names and ask for a fill.
// A value is sealed to the daemon before it leaves this page and is never
// shown again; leaving it empty while editing keeps the saved value.
import {t,localizeError} from "./i18n.mjs";
import {sealVaultValue} from "./vault-seal.mjs";

const trusted=event=>event.isTrusted&&navigator.userActivation.isActive;
export function createVaultPanel(request,status){
 const $=id=>document.getElementById(id);
 let busy=false,data=null,editing=null;
 const node=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e};
 function render(){
  for(const id of ["vault-save","vault-refresh","vault-cancel"])$(id).disabled=busy;
  $("vault-name").readOnly=!!editing;
  $("vault-cancel").hidden=!editing;
  $("vault-save").textContent=editing?t("vault_update","Save changes"):t("vault_add","Add to Vault");
  $("vault-value").placeholder=editing?t("vault_value_keep","Leave empty to keep the saved value"):"";
  $("vault-value").required=!editing;
  $("vault-profile").textContent=data?.profile?t("vault_profile","Profile: $1",data.profile):"";
  const list=$("vault-list");list.replaceChildren();
  $("vault-empty").hidden=!data||data.entries.length>0;
  for(const entry of data?.entries||[]){
   const row=node("div",undefined,"vault-row");row.dataset.vault=entry.name;
   const sites=entry.anySite||!entry.sites?.length?t("vault_any_site","Any HTTPS site"):entry.sites.join(", ")+(entry.subdomains?" "+t("vault_and_subdomains","and subdomains"):"");
   row.append(node("strong",entry.name));
   if(entry.title)row.append(node("span",entry.title,"vault-note"));
   row.append(node("span",sites,"vault-site"),node("span",entry.kind==="text"?t("vault_kind_text","Text"):t("vault_kind_secret","Secret"),"vault-kind"));
   const edit=node("button",t("vault_edit","Edit"));edit.type="button";edit.disabled=busy;edit.dataset.action="edit";
   edit.onclick=event=>{if(trusted(event))startEdit(entry)};
   const remove=node("button",t("vault_delete","Delete"));remove.type="button";remove.disabled=busy;remove.dataset.action="delete";
   remove.onclick=event=>{
    if(!trusted(event))return;
    if(confirm(t("vault_delete_confirm","Delete \"$1\" from this Profile's Vault? Agents will no longer be able to fill it.",entry.name)))void run("vault-delete",{name:entry.name});
   };
   row.append(edit,remove);list.append(row);
  }
 }
 function clearForm(){
  editing=null;
  for(const id of ["vault-name","vault-title","vault-sites","vault-value"])$(id).value="";
  $("vault-subdomains").checked=false;$("vault-kind").value="secret";
 }
 function startEdit(entry){
  editing=entry.name;
  $("vault-name").value=entry.name;$("vault-sites").value=(entry.sites||[]).join("\n");$("vault-title").value=entry.title||"";
  $("vault-subdomains").checked=entry.subdomains;$("vault-kind").value=entry.kind;$("vault-value").value="";
  render();$("vault-value").focus();
 }
 // One operation at a time, in order: a save never gives way to a refresh.
 let tail=Promise.resolve();
 function run(action,vault){
  tail=tail.then(()=>runNow(action,vault));
  return tail;
 }
 async function runNow(action,vault){
  busy=true;render();$("vault-status").textContent=t("loading","Loading…");
  try{
   data=await request(action,vault);
   if(action!=="vault-list")clearForm();
   $("vault-status").textContent=action==="vault-save"?t("vault_saved","Saved. Agents can now pick and fill \"$1\".",data.saved):"";
  }catch(error){$("vault-status").textContent=localizeError(error.message)}
  finally{busy=false;render()}
 }
 async function save(){
  const name=$("vault-name").value.trim(),value=$("vault-value").value,title=$("vault-title").value.trim();
  const sites=$("vault-sites").value.split(/[\s,]+/).map(v=>v.trim()).filter(Boolean);
  const vault={name,sites,subdomains:$("vault-subdomains").checked,kind:$("vault-kind").value,...(title?{title}:{})};
  // Clear the typed value at once; only its sealed form goes on.
  $("vault-value").value="";
  try{
   if(value)vault.sealed=await sealVaultValue((await status()).vaultKey,name,value);
  }catch(error){$("vault-status").textContent=localizeError(error.message);return}
  await run("vault-save",vault);
 }
 $("vault-refresh").onclick=()=>run("vault-list");
 $("vault-cancel").onclick=event=>{if(trusted(event)){clearForm();render()}};
 $("vault-form").onsubmit=event=>{
  event.preventDefault();
  if(trusted(event))void save();
 };
 return {refresh:()=>run("vault-list")};
}
