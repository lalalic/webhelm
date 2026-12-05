// Cold startup helper: reuse the established managed launch/profile logic.
// Invoked under the Rust daemon's exclusive IPC lock. No CDP connection
// is opened here; the Rust Core is the only browser debugger owner.
import {ensureManagedChrome} from './chrome.mjs';
if(process.env.WEBHELM_MANAGED_BOOTSTRAP!=='1')throw Error('Managed Core bootstrap required');
if(process.env.WEBHELM_CDP_URL||process.env.BU_CDP_URL)throw Error('External CDP override forbidden');
const chrome=await ensureManagedChrome();
if(chrome.mode!=='managed'||chrome.reused!==false)throw Error('Expected new managed Chrome');
process.stdout.write(JSON.stringify(chrome)+'\n');
