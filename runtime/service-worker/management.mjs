// Policy-only management. All browser ownership remains in Rust.
import {readSettings,writeSettings,writeHealagent,setupView} from '../webhelm-settings.mjs';
import {syncActions} from '../actions-repo.mjs';
import {createOfficialActionsUpdater} from '../official-auto-update.mjs';
import {installationStats,startStatsReporting} from '../installation-stats.mjs';
import {listActionCatalog,localPlatformCatalog,removeLocalPlatform} from '../platforms.mjs';
import {listRegistryCatalog,installMarketplacePack,installOfficialPlatform,removeRegistryPack,installedRegistryCatalog,installRegistryPack,rollbackRegistryPack,installAllOfficialActions} from '../registry-packs.mjs';
import {listPublicCatalog,installPublicPack,removePublicPack,installedPublicCatalog} from '../public-packs.mjs';

export function createManagement({wallet,registry,core,managed,settingsRoot}){
 let adViewAck=[];
 const stats=installationStats();
 const reporter=managed?startStatsReporting(()=>stats):null;
 const idle=()=>!registry.activeCount()&&!registry.list().items.length;
 const updater=createOfficialActionsUpdater({canActivate:idle,endActivation:()=>registry.refresh()});
 async function mutate(args){
  if(!idle())throw Error('Finish queued work before changing Actions');
  let result;
  switch(args.command){
   case 'install-all':result=await installAllOfficialActions();break;
   case 'install':result=await installRegistryPack(args.slug,args.version);break;
   case 'rollback':result=await rollbackRegistryPack(args.slug,args.version);break;
   case 'install-public':result=await installPublicPack(args.slug,args.version);break;
   case 'sync':result=await syncActions();break;
   default:throw Error('Unsupported management command');
  }
  await registry.refresh();return result;
 }
 async function catalog(){
  const local=listActionCatalog(),packs=localPlatformCatalog(),registryErrors=[];
  const results=await Promise.allSettled([listRegistryCatalog(),listPublicCatalog()]);
  for(const [index,result] of results.entries()){
   const registry=index===0?'Official':'Public';
   if(result.status==='fulfilled'){
    packs.push(...result.value.packs.map(p=>({...p,registry})));
    registryErrors.push(...result.value.errors.map(e=>({...e,error:registry+': '+e.error})));
   }else registryErrors.push({error:registry+': '+result.reason.message});
  }
  for(const [registry,installed] of [['Official',installedRegistryCatalog()],['Public',installedPublicCatalog()]]){
   for(const pack of installed)if(!packs.some(p=>p.registry===registry&&p.slug===pack.slug))packs.push({...pack,registry});
  }
  return {...local,packs,registryErrors};
 }
 async function packMutation(action,p){
  // The Rust exclusive gate must already be held. Check the policy
  // registry again immediately before a disk mutation.
  if(registry.activeCount()||registry.list().items.length)throw Error('Finish queued work before changing Actions');
  let result;
  if(action==='pack-install'){
   if(p.registry==='Public')result=await installPublicPack(p.slug,p.version,{platform:p.platform});
   else if(p.registry==='Official')result=p.platform?await installOfficialPlatform(p.slug,p.version,p.platform):await installMarketplacePack(p.slug,p.version);
   else throw Error('Unknown registry');
  }else{
   if(p.registry==='Official')result=removeRegistryPack(p.slug,{platform:p.platform});
   else if(p.registry==='Public')result=removePublicPack(p.slug,{platform:p.platform});
   else if(p.registry==='Local'&&p.slug===p.platform)result=removeLocalPlatform(p.platform);
   else throw Error('Unknown registry');
  }
  await registry.refresh();
  return result;
 }
 async function settings(enabled,adsOnly=false){
  if(typeof enabled!=='boolean')throw Error('Expected boolean statistics setting');
  if(!adsOnly)stats.setEnabled(enabled);
  const result=stats.setAdsEnabled(enabled);
  if(!enabled){
   adViewAck=[];
   if(managed)await core('ads-collect',{installationId:null,ack:[],localUsage:stats.localUsage()}).catch(()=>{});
  }
  if(enabled)void reporter?.kick();
  return result;
 }
 async function handle(op,args){
  switch(op){
   case 'management-cli':return mutate(args);
   case 'official-tick':return managed?updater.tick():{status:'skipped'};
   case 'stats-status':return stats.status();
   case 'stats-settings':return settings(args.enabled);
   case 'credits-topup':return wallet.topup(args.cents);
   case 'credits-refresh':return wallet.refresh();
   case 'credits-import':return wallet.importReceipt(args.receipt);
   case 'management-control':{
    let data;
    switch(args.action){
     case 'setup-status':data=setupView(readSettings(settingsRoot));break;
     case 'setup-improve-enable':case 'setup-improve-disable':data=setupView(writeSettings(settingsRoot,args.action==='setup-improve-enable'));break;
     case 'setup-healagent':data=setupView(writeHealagent(settingsRoot,args.healagent));break;
     case 'actions-catalog':data=await catalog();break;
     case 'pack-install':case 'pack-remove':data=await packMutation(args.action,args);break;
     case 'stats-status':data=stats.status();break;
     case 'stats-enable':case 'stats-disable':data=stats.setEnabled(args.action==='stats-enable');if(data.enabled)void reporter?.kick();if(managed)await core('ads-collect',{installationId:stats.adIdentity(),ack:adViewAck,localUsage:stats.localUsage()}).catch(()=>{});break;
     case 'stats-ads-enable':case 'stats-ads-disable':data=await settings(args.action==='stats-ads-enable',true);break;
     case 'credits-status':data=wallet.status();break;
     case 'credits-topup':data=await wallet.topup(args.cents);break;
     case 'credits-refresh':data=await wallet.refresh();break;
     default:throw Error('Unknown management control action');
    }
    return {ok:true,data};
   }
   case 'stats-tick':{
    if(!managed)return {status:'skipped'};
    const views=await core('ads-collect',{installationId:stats.adIdentity(),ack:adViewAck,localUsage:stats.localUsage()}).catch(()=>[]);
    adViewAck=stats.recordAdViews(Array.isArray(views)?views:[]);
    return {status:"collected"};
   }
   default:throw Error('Unknown management operation');
  }
 }
 return {handle,record:(resolved,platform)=>stats.record(resolved,platform),close:async()=>{await reporter?.stop();stats.close()}};
}
