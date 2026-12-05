// Explicit opt-in only; never change engine on a normal CLI request.
import {fileURLToPath} from 'node:url';
import {candidate,selection,switchEngine} from '../runtime/engine-selection.mjs';
import {request} from '../runtime/core/ipc/client.mjs';
const [op,release,digest]=process.argv.slice(2);
if(op==='status'){console.log(JSON.stringify(selection()));}
else if(op==='node'||op==='rust'){
 if(process.env.WEBHELM_ENGINE_SWITCH_APPROVED!=='1')throw Error('Explicit engine switch approval required');
 const next=op==='rust'?await candidate(release,digest):{schema:1,engine:'node'};
 const result=await switchEngine(next,{request,nodeEntry:fileURLToPath(new URL('../runtime/node-daemon.mjs',import.meta.url))});
 console.log(JSON.stringify(result));
 if(result.rolled_back)process.exitCode=1;
}else throw Error('Usage: rust-engine.mjs status|node|rust RELEASE SHA256');
