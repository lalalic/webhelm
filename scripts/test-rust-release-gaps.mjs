// Real browser/media acceptance, isolated root, no external payment or sends.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const [binary,node=process.execPath]=process.argv.slice(2);
assert.ok(binary);
const scratch=await fs.mkdtemp('/tmp/wh-rust-gaps-');
const runtime=path.join(scratch,'runtime');
process.env.WEBHELM_RUNTIME_DIR=runtime;
process.env.WEBHELM_RUST_ONLY='1';
process.env.WEBHELM_STATS_DISABLED='1';
const {request}=await import('../runtime/core/ipc/client.mjs');
const call=(op,args={})=>request({op,...args},false);
const chrome=process.env.WEBHELM_TEST_CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const daemon=spawn(binary,['--isolated','--runtime-dir',runtime,'--repo-root',root,'--node',node,'--chrome',chrome],{stdio:['ignore','inherit','inherit']});
const done=once(daemon,'exit');
let pass=false;
try{
 for(let i=0;i<150;i++){try{if((await call('ping')).ok)break;}catch{}if(daemon.exitCode!==null)throw Error('Daemon exited');await sleep(150);}
 assert.equal((await call('ping')).implementation,'rust-development');
 assert.equal((await call('stats-status')).enabled,false);
 assert.equal((await call('stats-settings',{enabled:false})).adsEnabled,false);
 assert.equal((await call('credits-status')).balance,0);
 await assert.rejects(call('credits-import',{receipt:{}}));
 await assert.rejects(call('credits-topup',{cents:0}));
 const html='<title>Demo gap fixture</title><button id="button" onclick="this.innerText=\'Clicked\'">Open preferences</button>';
 const a=await call('start',{url:'data:text/html,'+encodeURIComponent(html)});
 const b=await call('start',{url:'data:text/html,<title>Other session</title>'});
 const sid=a.session_id;
 await assert.rejects(call('management-cli',{command:'install-all'}),/Finish active Sessions|Runtime busy/);
 const demo=(command,args={},options={})=>call('demo',{session_id:sid,command,arguments:args,...options});
 const output_dir=path.join(scratch,'recording');
 assert.equal((await demo('status')).recording,false);
 const snap=await call('exec',{session_id:sid,code:'await wait_for_load();\nawait snapshot()'});
 const ref=snap.value.match(/\[ref=([^\]]+)\]/)[1];
 const started=await demo('start_recording',{}, {output_dir,fps:10});
 assert.equal(started.capture_started,true);
 await demo('step',{title:'Open preferences'});
 await demo('spotlight',{ref});
 await demo('caption',{text:'Preferences'});
 await call('exec',{session_id:sid,code:"await click('#button')"});
 assert.equal((await call('exec',{session_id:b.session_id,code:'await wait_for_load();\nawait title()'})).value,'Other session');
 const blocked=await call('exec',{session_id:sid,code:"await new_tab('about:blank')"}).catch(error=>({error:error.message}));
 assert.match(blocked.error||'',/Stop demo recording/);
 await demo('wait',{ms:1200});
 const stopped=await demo('stop_recording',{}, {output_dir,markcut:process.env.WEBHELM_DEMO_MARKCUT||'/opt/homebrew/bin/markcut',render:false,voice:false,fps:10});
 assert.equal(stopped.video_recorded,true);
 assert.equal(stopped.export.verified,true);
 const probe=JSON.parse((await promisify(execFile)('ffprobe',['-v','error','-show_format','-show_streams','-of','json',path.join(output_dir,'capture.mp4')])).stdout);
 assert.ok(Number(probe.format.duration)>0.2);
 assert.equal(probe.streams[0].codec_type,'video');
 // The public endpoint never exposes raw demo callbacks.
 await assert.rejects(call('demo-evaluate',{session_id:b.session_id,expression:'document.title'}),/unknown|not migrated/i);
 // Releasing a recording Session must dispose its capture and FFmpeg.
 const aborted=path.join(scratch,'aborted');
 await demo('start_recording',{}, {output_dir:aborted,fps:10});
 const r=await call('stop',{session_id:sid});assert.equal(r.returned_to_idle,true);
 assert.equal((await call('stop',{session_id:b.session_id})).returned_to_idle,true);
 assert.equal((await call('list')).session_count,0);
 assert.deepEqual(await fs.readdir(aborted),[]);
 console.log('RUST_DEMO_AND_MANAGEMENT_PASS',JSON.stringify({duration:probe.format.duration,verified:stopped.export.verified,media:path.join(output_dir,'capture.mp4'),stats_and_invalid_commerce:true,recording_release:true}));
 pass=true;
}finally{
 if(daemon.exitCode===null&&daemon.signalCode===null)daemon.kill('SIGTERM');
 const [code]=await done;assert.equal(code,0);
 if(!pass)console.error('Fixture evidence',scratch);
}
