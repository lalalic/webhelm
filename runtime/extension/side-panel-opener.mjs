// chrome.sidePanel.open must run inside the click's user gesture, so the
// window id is read before the click.
export function bindSidePanelOpener(element,{after}={}){
 if(!element)return;
 if(!globalThis.chrome?.sidePanel?.open){element.hidden=true;return}
 let windowId=null;
 chrome.windows.getCurrent().then(w=>{windowId=w.id}).catch(()=>{});
 element.addEventListener("click",event=>{
  event.preventDefault();
  if(!event.isTrusted||windowId===null)return;
  chrome.sidePanel.open({windowId}).then(()=>after?.()).catch(()=>{});
 });
}
