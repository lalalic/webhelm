import fs from 'node:fs';
import path from 'node:path';
import {DemoCapture,requireMediaCommands} from '../demo-capture.mjs';
import {DemoEngine} from '../demo-engine.mjs';

export function createDemoService({core,serialSession}){
const sessions=new Map();
function demoTransport(s){
 let polling=false,timer,pending=Promise.resolve(),seq=0,error=null;
 const call=(op,args={})=>core(op,{session_id:s.session_id,...args});
 const transport={
  get viewport(){return s.info.viewport;},
  get snapshotGeneration(){return s.info.snapshot_generation;},
  get snapshotTargetId(){return s.info.target_id;},
  get captureDiagnostics(){return {events:seq,error:error?.message||null};},
  get captureError(){return error;},
  evaluate:(expression,target_id)=>call('demo-evaluate',{expression,target_id}),
  async startCapture(onFrame){
   error=null;seq=0;
   await call('demo-capture-start',{target_id:s.targetId});
   polling=true;
   const target_id=s.targetId;
   function poll(){
    if(!polling)return;
    pending=call('demo-capture-frame',{target_id}).then(frame=>{
     if(polling&&frame&&frame.seq>seq){seq=frame.seq;onFrame(frame);}
    }).catch(e=>{error=e;polling=false;}).finally(()=>{
     if(polling){timer=setTimeout(poll,50);timer.unref?.();}
    });
   }
   poll();
  },
  async stopCapture(){
   polling=false;clearTimeout(timer);await pending;
   await call('demo-capture-stop');
   if(error)throw error;
  }
 };
 return transport;
}
function activeDemoEngine(s) {
  const engine = s.demoEngine;
  if (!engine) throw Error('Demo Engine is not initialized for this Session');
  return engine;
}

function integerOption(value, name, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw Error(`${name} requires an integer ${minimum}..${maximum}`);
  }
  return value;
}

function requiredPathOption(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw Error(`${name} requires a nonempty path`);
  return path.resolve(value);
}

async function demoRequest(req){
 const id=req.session_id;
 if(typeof id!=='string'||!id)throw Error('Demo requires an active Session');
 return serialSession(id,async()=>{
  const info=await core('demo-info',{session_id:id});
  if(!Number.isInteger(info.viewport?.width)||info.viewport.width<=0||
     !Number.isInteger(info.viewport?.height)||info.viewport.height<=0)throw Error('Demo viewport unavailable');
  let s=sessions.get(id);
  if(!s){s={session_id:id,info,targetId:info.target_id};sessions.set(id,s);}
  s.info=info;s.targetId=info.target_id;
      const demoCommand = String(req.command || '');
      if (String(req.command || '') === 'start_recording') {
        requiredPathOption(req.output_dir, 'start_recording output_dir');
        integerOption(req.fps === undefined ? 15 : req.fps, 'fps', 1, 30);
        await requireMediaCommands();
      }
      if (demoCommand === 'start_recording') {
        const outputDir = requiredPathOption(req.output_dir, 'start_recording output_dir');
        let outputStats=null;
        try { outputStats=fs.lstatSync(outputDir); }
        catch(error) { if(error.code!=='ENOENT')throw error; }
        if (outputStats?.isSymbolicLink()) throw Error('Capture output directory must not be a symbolic link');
        if (!outputStats) fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
        else if (!outputStats.isDirectory()) throw Error(`Capture output path is not a directory: ${outputDir}`);
        else if (fs.readdirSync(outputDir).length) throw Error(`Capture output already exists: ${outputDir}`);
        fs.chmodSync(outputDir, 0o700);
      }
      if (demoCommand === 'stop_recording') {
        const outputDir = requiredPathOption(req.output_dir, 'stop_recording output_dir');
        if (outputDir !== s.demoOutputDir) throw Error('stop_recording output_dir must match start_recording output_dir');
        if (!s.demoCapture) throw Error('Demo capture unavailable; recording cannot honestly produce video');
        requiredPathOption(req.markcut, 'markcut');
      }
      if (!s.demoEngine) {
        const transport = demoTransport(s);
        s.demoEngine = new DemoEngine(s, transport);
      }
      const engine = activeDemoEngine(s);
      if (engine.state?.recording && s.targetId !== engine.targetId) {
        throw Error('Demo recording owns the tab active at start; stop it before switching tabs');
      }
      engine.targetId = s.targetId;
      const previousEngine = activeDemoEngine(s);
      const result = req.command === 'start_recording' ? null : await previousEngine.execute(demoCommand, req.arguments || {});
      if (req.command === 'start_recording') {
        const outputDir = requiredPathOption(req.output_dir, 'start_recording output_dir');
        const capture = new DemoCapture(engine.transport, outputDir, integerOption(req.fps === undefined ? 15 : req.fps, 'fps', 1, 30));
        try {
          await capture.start();
          const started = await engine.execute(demoCommand, req.arguments || {});
          s.demoCapture = capture;
          s.demoOutputDir = outputDir;
          started.capture_started = true;
          return started;
        } catch(error) {
          previousEngine.dispose();
          await capture.dispose().catch(() => {});
          throw error;
        }
      }
      if (req.command === 'stop_recording') {
        const outputDir = requiredPathOption(req.output_dir, 'stop_recording output_dir');
        const capture = s.demoCapture;
        try {
          const exported = await capture.stop({
            destination: outputDir,
            timeline: result,
            markcut: req.markcut,
            render: req.render === true,
            voice: req.voice !== false,
            fps: integerOption(req.fps === undefined ? 15 : req.fps, 'fps', 1, 30),
            markcut: requiredPathOption(req.markcut, 'markcut'),
          });
          result.video_recorded = true;
          result.export = exported;
        } finally {
          await capture.dispose();
          s.demoCapture = null;
          s.demoOutputDir = null;
        }
      }
      return result;
 });
}
async function dispose(id){
 return serialSession(id,async()=>{
  const s=sessions.get(id);if(!s)return {ok:true};
  await s.demoCapture?.dispose();
  s.demoEngine?.dispose();
  sessions.delete(id);
  return {ok:true};
 });
}
async function close(){for(const id of [...sessions.keys()])await dispose(id);}
return {demoRequest,dispose,close};
}
