import fs from 'node:fs';
import path from 'node:path';
import {LOCAL_ROOT} from './config-paths.mjs';
import {listProfiles} from './profile-selection.mjs';

// Local-only record, intentionally readable by the same user's neo-node.
// All timestamps are milliseconds since epoch. An old daemon cannot claim
// current presence merely because its last footprint file survived a reboot.
export const FOOTPRINT_NAME='footprint.json';
export const FRESH_MS=45_000;
const lastWrites=new Map();

export function normalizeFootprint(value, observedAt=Date.now()) {
  if(!value || value.schema!==1 ||
     typeof value.window_focused!=='boolean' ||
     typeof value.active_chatgpt!=='boolean' ||
     typeof value.design_supported!=='boolean')
    throw Error('Invalid WebHelm activity footprint');
  const stamp = v=>Number.isSafeInteger(v)&&v>0&&v<=observedAt?v:null;
  return {
    schema:1,observed_at:observedAt,window_focused:value.window_focused,
    active_chatgpt:value.active_chatgpt,
    last_activity_at:stamp(value.last_activity_at),
    last_chatgpt_at:stamp(value.last_chatgpt_at),
    design_supported:value.design_supported,
  };
}

export function writeFootprint(value,root=LOCAL_ROOT,at=Date.now()) {
  const payload=normalizeFootprint(value,at);
  // Regular refreshes are at most once per 30 seconds. Focus/eligibility
  // transitions commit immediately to prevent stale node selection.
  const status=JSON.stringify([payload.window_focused,payload.active_chatgpt,payload.design_supported]);
  const previous=lastWrites.get(root);
  if(previous && status===previous.status && at-previous.at<30000 &&
     !(previous.lastActivityAt===null && payload.last_activity_at!==null))return payload;
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  const file=path.join(root,FOOTPRINT_NAME),temp=file+'.tmp-'+process.pid;
  try {
    fs.writeFileSync(temp,JSON.stringify(payload)+'\n',{mode:0o600,flag:'w'});
    fs.chmodSync(temp,0o600);
    fs.renameSync(temp,file);
  }finally{fs.rmSync(temp,{force:true});}
  lastWrites.set(root,{status,at,lastActivityAt:payload.last_activity_at});
  return payload;
}

export function readFootprint(root=LOCAL_ROOT,at=Date.now()) {
  const file=path.join(root,FOOTPRINT_NAME);
  try{
    if(!fs.lstatSync(file).isFile())throw Error('Invalid footprint file');
    if(fs.statSync(file).size>4096)throw Error('Footprint file is too large');
    const record=JSON.parse(fs.readFileSync(file,'utf8'));
    if(!Number.isSafeInteger(record?.observed_at) || record.observed_at>at ||
       record.observed_at<=0)throw Error('Invalid footprint timestamp');
    const value=normalizeFootprint(record,record.observed_at);
    return {...value,stale:at-value.observed_at>FRESH_MS};
  }catch(error){
    if(error.code==='ENOENT')return {schema:1,stale:true,observed_at:null};
    return {schema:1,stale:true,observed_at:null,error:'invalid_footprint'};
  }
}

// Read every locally configured Profile without starting a daemon or opening
// Chrome. A node can have more than one independent browser and activity stream.
export function readNodeFootprints(profiles=listProfiles(),at=Date.now()) {
  return {
    schema:2,
    profiles:profiles.map(item=>({
      profile:item.name,
      daemon_running:item.daemon_lock_live===true,
      ...readFootprint(item.local,at),
    })),
  };
}
