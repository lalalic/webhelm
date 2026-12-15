import {t,localizeError} from './i18n.mjs';
export function createProfileEditor(request){
 const $=id=>document.getElementById(id);
 let busy=false,data=null;
 function render(){
  $('profile-create-button').disabled=busy||!data;
  $('profiles-refresh').disabled=busy;
  const list=$('profiles-list');list.replaceChildren();
  for(const profile of data?.profiles||[]){
   const current=profile.name===data.current;
   const row=document.createElement('div');row.className='profile-row'+(current?' current':'');
   row.dataset.profile=profile.name;
   if(current)row.setAttribute('aria-current','true');
   const name=document.createElement('strong');name.textContent=profile.name;row.append(name);
   if(current){const badge=document.createElement('span');badge.className='profile-current';badge.textContent=t('current_profile','Current');row.append(badge)}
   if(profile.default){const label=document.createElement('span');label.textContent=t('default_profile','Default');row.append(label)}
   else{
    const rename=document.createElement('button');rename.type='button';rename.textContent=t('rename_profile','Rename');rename.disabled=busy;
    rename.onclick=event=>{
     if(!event.isTrusted||!navigator.userActivation.isActive)return;
     const value=prompt(t('rename_profile_prompt','Rename Profile "$1". Chrome will restart; login data is preserved.',profile.name),profile.name);
     if(value===null||value.trim()===profile.name)return;
     void run('profiles-rename',profile.name,value.trim());
    };
    row.append(rename);
    const remove=document.createElement('button');remove.type='button';remove.textContent=t('delete_profile','Delete Profile');remove.disabled=busy;
    remove.onclick=event=>{
     if(!event.isTrusted||!navigator.userActivation.isActive)return;
     if(confirm(t('delete_profile_confirm','Permanently delete Profile "$1"? Chrome will close and its tabs, logins and local settings will be removed.',profile.name)))void run('profiles-delete',profile.name);
    };
    row.append(remove);
   }
   list.append(row);
  }
 }
 async function run(action='profiles-list',name,newName){
  if(busy)return;
  busy=true;render();$('profiles-status').textContent=t('loading','Loading…');
  try{
   data=await request(action,name,newName);
   if(action==='profiles-create')$('profile-name').value='';
   $('profiles-status').textContent='';
  }catch(error){$('profiles-status').textContent=localizeError(error.message);try{data=await request('profiles-list')}catch{}}
  finally{busy=false;render()}
 }
 $('profiles-refresh').onclick=()=>run();
 $('profile-create').onsubmit=event=>{
  event.preventDefault();
  if(event.isTrusted&&navigator.userActivation.isActive)void run('profiles-create',$('profile-name').value.trim());
 };
 return {refresh:()=>run()};
}
