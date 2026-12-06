import {localizePage,t} from './i18n.mjs';
localizePage();
document.title=t('welcome_title','Welcome to WebHelm');
document.getElementById('start-browsing').addEventListener('click',async()=>{
 try{
  const tab=await chrome.tabs.getCurrent();
  if(tab?.id!==undefined)await chrome.tabs.update(tab.id,{url:'chrome://newtab/'});
 }catch(error){console.warn('WebHelm could not open a new tab',error)}
});
