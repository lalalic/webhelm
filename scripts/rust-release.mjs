import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {sealRelease,verifyRelease,stageRelease} from '../runtime/release-integrity.mjs';
export {sealRelease,verifyRelease,stageRelease};
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const [cmd,source,expected,store]=process.argv.slice(2);
 if(!source)throw Error('Usage: rust-release.mjs seal|verify|stage BUNDLE [MANIFEST_SHA256] [STORE]');
 let result;
 if(cmd==='seal')result=await sealRelease(source);
 else if(cmd==='verify')result=await verifyRelease(source,expected);
 else if(cmd==='stage')result=await stageRelease(source,expected,store||path.join(os.homedir(),'.local/share/webhelm/rust-releases'));
 else throw Error('Unknown release command');
 console.log(JSON.stringify(result));
}
