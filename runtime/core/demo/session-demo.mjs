import {CLI_WORKSPACE} from '../../config-paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {DemoCapture,requireMediaCommands} from '../../demo-capture.mjs';
import {DemoEngine} from '../../demo-engine.mjs';
import {operationTrackCommand} from './operation-events.mjs';
export function createSessionDemo({sessions,evaluate,connectBrowser,sidFor}) {
function demoTransport(s) {
  return {
    get viewport() { return s.demoViewport || { width: 0, height: 0 }; },
    get snapshotGeneration() { return s.snapshotGeneration || 0; },
    get snapshotTargetId() { return s.snapshotTargetId; },
    get captureDiagnostics() { return { events:s.demoCaptureEventCount||0, lastOwner:s.demoCaptureLastOwner||null }; },
    async evaluate(expression, targetId) { return evaluate(s, expression, targetId || s.targetId); },
    async inspectViewport() {
      const viewport = await evaluate(s, '({width:window.innerWidth,height:window.innerHeight,devicePixelRatio:window.devicePixelRatio})', s.targetId);
      if (!Number.isInteger(viewport?.width) || viewport.width <= 0 ||
          !Number.isInteger(viewport?.height) || viewport.height <= 0) {
        throw Error('Demo viewport is unavailable');
      }
      s.demoViewport = viewport;
      return viewport;
    },
    async startCapture(onFrame) {
      const browser = await connectBrowser();
      const sessionId = sidFor(s, s.targetId);
      await browser.send('Target.activateTarget', { targetId: s.targetId });
      await browser.send('Page.bringToFront', {}, sessionId);
      const disposer = browser.on('Page.screencastFrame', (params, owner) => {
        s.demoCaptureEventCount=(s.demoCaptureEventCount||0)+1;
        s.demoCaptureLastOwner=owner||null;
        if (owner !== sessionId) return;
        onFrame({ data: params.data, width: params.metadata?.deviceWidth, height: params.metadata?.deviceHeight });
        browser.send('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId).catch(() => {});
      });
      s.demoCaptureDisposer = disposer;
      try {
        await browser.send('Page.startScreencast', {
          format: 'jpeg', everyNthFrame: 1, maxWidth: 1280, maxHeight: 720,
        }, sessionId);
        // Request a compositor paint so the live screencast emits its first frame; only screencast events are encoded.
        await browser.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }, sessionId);
      } catch(error) {
        s.demoCaptureDisposer = null;
        disposer();
        throw error;
      }
    },
    async stopCapture() {
      const disposer = s.demoCaptureDisposer;
      s.demoCaptureDisposer = null;
      disposer?.();
      const browser = await connectBrowser();
      await browser.send('Page.stopScreencast', {}, sidFor(s, s.targetId)).catch(() => {});
    },
  };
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

async function demoRequest(req) {
  const s = sessions.get(req.session_id);
  if (!s || s.closing || s.poisoned) throw Error(`unknown session_id: ${req.session_id} (missing or closing)`);
  if (s.workspace !== CLI_WORKSPACE) throw Error('Demo Engine supports WebHelm CLI-owned Sessions only');
  s.inFlight++;
  try {
    return await s.mutex.run(async() => {
      if (s.closing || s.poisoned) throw Error('session closing or expired');
      s.last_used_at = Date.now();
      const demoCommand = String(req.command || '');
      if(demoCommand.startsWith('operation_track_'))return operationTrackCommand(s,demoCommand);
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
        s.demoViewport = await transport.inspectViewport();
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
            layers: req.layers || 'composited',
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
  } finally { s.inFlight--; s.last_used_at = Date.now(); }
}

return {demoRequest};
}
