// Explicit opt-in only; never change engine on a normal CLI request.
import {fileURLToPath} from 'node:url';
import {candidate,selection,extensionSelection,switchEngine,updateExtension,legacyEntry} from '../runtime/engine-selection.mjs';
import {request} from '../runtime/core/ipc/client.mjs';
const args=process.argv.slice(2);
const [op,release,digest,...flags]=args;
if(flags.some(flag=>flag!=='--force')||flags.filter(flag=>flag==='--force').length>1)
 throw Error('Unknown option. Use --force only once, after RELEASE SHA256');
const force=flags.includes('--force');
if(force&&!['node','rust','extension'].includes(op))throw Error('--force requires an upgrade operation');
if(op==='status'){console.log(JSON.stringify({...selection(),extension:extensionSelection()}));}
else if(op==='extension'){
 if(!force&&process.env.WEBHELM_EXTENSION_UPDATE_APPROVED!=='1')throw Error('Explicit Extension update approval required');
 const target=await candidate(release,digest);
 const result=await updateExtension(target,{request,nodeEntry:legacyEntry(),force});
 console.log(JSON.stringify(result));
 if(result.rolled_back)process.exitCode=1;
}
else if(op==='node'||op==='rust'){
 if(!force&&process.env.WEBHELM_ENGINE_SWITCH_APPROVED!=='1')throw Error('Explicit engine switch approval required');
 const next=op==='rust'?await candidate(release,digest):{schema:1,engine:'node'};
 const result=await switchEngine(next,{request,nodeEntry:legacyEntry(),force});
 console.log(JSON.stringify(result));
 if(result.rolled_back)process.exitCode=1;
}else throw Error('Usage: rust-engine.mjs status|node|rust RELEASE SHA256 [--force]|extension RELEASE SHA256 [--force]');
