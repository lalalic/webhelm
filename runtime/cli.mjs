#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ensureDaemon, request, SOCKET } from './core/ipc/client.mjs';
import { PLATFORMS, listPlatforms, platformProfile, actionProfile, actionPath, resolveAction, validateConfig, queueForAction } from './platforms.mjs';
import { ACTIONS_DIR, ensureActions, publishActions } from './actions-repo.mjs';
import { activateRuntime, currentRuntimePath, installLoginGuard, installRuntimeUpdate, migrateLegacyRuntimeCli, stageRuntimeForLoginGuard } from './login-guard.mjs';
import {fetchRelease,githubReleaseIndex} from './release-fetch.mjs';
import { upgradeRuntime,installControlPlane } from './auto-update.mjs';
import { candidate,selection,extensionSelection,switchEngine,assertNoSwitch,installSelected,legacyEntry } from './engine-selection.mjs';
import { stageRelease } from './release-integrity.mjs';
import { cliHelp } from './cli-help.mjs';
import {healagentCommand} from './action-output.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CLI_WORKSPACE = 'WebHelm';
const emit = value => console.log(JSON.stringify(value));
const arg = (items, name) => {
  const i = items.indexOf(name);
  return i === -1 ? undefined : items[i + 1];
};
const has = (items, name) => items.includes(name);

function sessionDestination(args, required=false) {
  const options=args.slice(2);
  if(!options.length&&!required)return {};
  if(options.length!==2||!['--url','--file'].includes(options[0])||!options[1]||options[1].startsWith('--'))
    throw Error('Specify exactly one of --url URL or --file HTML_FILE');
  return options[0]==='--file'?{file:path.resolve(options[1])}:{url:options[1]};
}

function loadConfig(args) {
  const file = arg(args, '--config');
  if (!file) return {};
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw Error('platform config must be a JSON object');
  return cfg;
}

async function runPlatform(args) {
  const platform = args[2], action = args[3];
  if (!platform || !action) throw Error('platform run requires PLATFORM ACTION');
  await ensureActions();
  const resolved=resolveAction(platform,action);
  const config = loadConfig(args);
  if (arg(args,'--mode') !== undefined) throw Error('--mode has been removed; use --session-id for direct execution or omit for a registered Queue');
  if(has(args,'--healagent')&&arg(args,'--healagent')===undefined)throw Error('--healagent requires JSON argv');
  const healagent=healagentCommand(arg(args,'--healagent')??process.env.WEBHELM_HEALAGENT);
  const sid = arg(args, '--session-id');
  if (sid) await requireCliSession(sid);
  const auto = has(args, '--auto-session');
  validateConfig(platform, action, config,resolved.manifest);
  if (sid && auto) throw Error('--session-id and --auto-session are mutually exclusive');
  const registeredQueue=await queueForAction(platform,action);
  if (registeredQueue && !sid && !auto) {
    if(healagent)throw Error("Per-call HealAgent requires --session-id or --auto-session; Queue uses daemon configuration");
    const receipt=await request({op:'queue-enqueue',platform,queue:registeredQueue,
      config:{...config,idempotency_key:config.idempotency_key||randomUUID(),mergeable:config.mergeable??false}});
    if (!receipt.ok || !receipt.queue_id) throw Error('queue returned an invalid acceptance receipt');
    return {platform,action,session_mode:'durable_queue',self_heal_capable:false,
      result:{ok:true,status:'queued',queue_id:receipt.queue_id,
        group:receipt.group,state:receipt.state,queue:registeredQueue}};
  }
  if (!sid && !auto) throw Error('platform run requires --session-id; use --auto-session only for one-shot actions');
  return request({op:'platform-run', platform, action, config,
    session_id:sid, auto_session:auto, ...(healagent?{healagent}:{}), url:arg(args, '--url'), workspace:CLI_WORKSPACE});
}

// The agent CLI is not a Workspace provisioning interface. Other workspaces
// belong to application code using the explicit daemon IPC API.
function rejectWorkspaceOverride(args) {
  if (has(args, '--workspace') || args.some(a=>a.startsWith('--workspace=')))
    throw Error('CLI is restricted to the WebHelm workspace; applications must provision custom workspaces through the daemon API');
}
function onlyCliWorkspace(sessions) {
  return (sessions || []).filter(item=>item.workspace === CLI_WORKSPACE);
}
async function requireCliSession(sessionId) {
  if (!sessionId) throw Error('session id is required');
  if(process.env.WEBHELM_HEALAGENT_SESSION_ID===sessionId&&process.env.WEBHELM_HEALAGENT_TOKEN)return;
  const listed = await request({op:'list'});
  if (!onlyCliWorkspace(listed.sessions).some(item=>item.session_id===sessionId))
    throw Error(`Session ${sessionId} is not owned by the WebHelm CLI workspace`);
}

async function main(args = process.argv.slice(2)) {
  const [group, command] = args;
  if (!group || ['--help', '-h', 'help'].includes(group) || has(args, '--help') || has(args, '-h') ||
      ((group === 'session' || group === 'platform' || group === 'pack' || group === 'design' || group === 'demo' || group === 'chatgpt' || group === 'engine') && (!command || command === 'help'))) {
    const topics = group === 'help'
      ? args.slice(1).filter(item => !['--help', '-h'].includes(item))
      : ['--help', '-h'].includes(group) ? [] : args.filter(item => !['--help', '-h', 'help'].includes(item));
    if (group === 'help' && !topics.length && (has(args, '--help') || has(args, '-h'))) topics.push('help');
    if(topics[0]==='platform'&&topics[1]==='run'&&topics.length===4){
      if(!listPlatforms().includes(topics[2]))return console.log(cliHelp(topics)+'\n\nAction contract unavailable: platform is not installed.');
      const contract=actionProfile(topics[2],topics[3]);
      return console.log(cliHelp(topics)+'\n\nAction contract (JSON):\n'+JSON.stringify(contract,null,2));
    }
    return console.log(cliHelp(topics));
  }
  rejectWorkspaceOverride(args);
  const borrowed=process.env.WEBHELM_HEALAGENT_SESSION_ID;
  if(borrowed&&!(group==='session'&&['exec','snapshot','tools'].includes(command)&&args[2]===borrowed))
    throw Error('HealAgent may only operate its borrowed Session; caller owns cleanup');
  if (group === '--version' || group === '-V') return console.log(JSON.parse(fs.readFileSync(path.join(ROOT,'..','package.json'),'utf8')).version);
  if(group==='engine'){
    if(command==='status'&&args.length===2)return emit({...selection(),extension:extensionSelection()});
    if(command==='stage'&&args.length===4){
      const choice=await candidate(args[2],args[3]);
      return emit(await stageRelease(choice.release,choice.sha256,path.join(os.homedir(),'.local/share/webhelm/rust-releases')));
    }
    if(command==='install'&&args.length===5&&args[4]==='--confirm'){
      await ensureActions();
      const choice=await candidate(args[2],args[3]);
      const result=await installSelected(choice,request);
      return emit({...result,...installControlPlane(choice)});
    }
    if(command==='switch'){
      const engine=args[2];
      const flags=args.slice(engine==='rust'?5:3);
      const force=flags.includes('--force');
      if(!['node','rust'].includes(engine)||flags.length<1||flags.length>2||
       flags.some(f=>!['--confirm','--force'].includes(f))||new Set(flags).size!==flags.length||
       (!force&&!flags.includes('--confirm')))
        throw Error('engine switch node --confirm [--force] | engine switch rust RELEASE SHA256 --confirm [--force]');
      const next=engine==='rust'?await candidate(args[3],args[4]):{schema:1,engine:'node'};
      const result=await switchEngine(next,{request,nodeEntry:legacyEntry(),force});
      emit(result.changed&&next.engine==='rust'?{...result,...installControlPlane(next)}:result);
      if(result.rolled_back)process.exitCode=1;
      return;
    }
    throw Error('engine status | stage RELEASE SHA256 | switch node --confirm [--force] | switch rust RELEASE SHA256 --confirm [--force]');
  }
  if(group==='stats'){
    if(args.length!==2||!['status','enable','disable'].includes(command))throw Error('stats status | enable | disable');
    return emit(await request(command==='status'?{op:'stats-status'}:{op:'stats-settings',enabled:command==='enable'}));
  }
  if(group==='credits'){
    if(command==='status'||command==='history')return emit(await request({op:'credits-status'}));
    if(command==='topup')return emit(await request({op:'credits-topup',cents:Number(args[2])}));
    if(command==='refresh')return emit(await request({op:'credits-refresh'}));
    if(command==='import')return emit(await request({op:'credits-import',receipt:JSON.parse(fs.readFileSync(args[2],'utf8'))}));
    throw Error('credits status | topup CENTS | refresh | import RECEIPT.json');
  }
  if (group === 'pack') {
    if(has(args,'--all')){
      if(command!=='install'||args.length!==3||args[2]!=='--all')
        throw Error('--all is supported only by webhelm pack install --all');
      return emit(await request({op:'management-cli',command:'install-all'}));
    }
    const slug=args[2],version=args[3];
    if(!slug||!version)throw Error('pack install/rollback requires SLUG VERSION');
    if(['install-public','rollback','install'].includes(command))return emit(await request({op:'management-cli',command,slug,version}));
    throw Error('unsupported pack command');
  }
  if (group === 'setup') {
    assertNoSwitch();
    const repo=await ensureActions();
    if(selection().engine!=='rust'){
      let incumbent;try{incumbent=await request({op:'ping'},false)}catch{}
      if(incumbent?.ok)throw Error('Existing Node Runtime requires explicit engine switch with archived rollback release');
      const index=fs.existsSync(path.join(ROOT,'release-index.json'))?JSON.parse(fs.readFileSync(path.join(ROOT,'release-index.json'),'utf8')):await githubReleaseIndex();
      const staged=await fetchRelease(index,index.version);
      await installSelected(await candidate(staged.path,staged.sha256),request);
    }
    const chrome=await ensureDaemon();
    const control=installControlPlane(selection());
    return emit({status:'ready',...repo,engine:'rust',daemon_pid:chrome.pid,managed_chrome:chrome.managed_chrome,...control});
  }
  if (group === 'upgrade') {
    if(args.some(value=>value!=='upgrade'&&value!=='--force'))
      throw Error('upgrade supports only --force');
    return emit(await upgradeRuntime({force:has(args,'--force')}));
  }
  if (group === 'ensure') {
    const daemon=await ensureDaemon();
    try {
      const result=await request({op:'guard-check'},false);
      return emit({...result,implementation:daemon.implementation||'node',daemon_pid:daemon.pid});
    }
    catch(error) {
      // An older, still-busy daemon can hold the same socket during a
      // rolling source upgrade. Preserve its Sessions; never hot-swap it.
      if (!String(error.message).includes('unknown op: guard-check')) throw error;
      const legacy=await request({op:'ping'});
      if (legacy.session_count>0)
        return emit({ok:true,deferred_upgrade:true,reason:'legacy_daemon_has_active_sessions',
          session_count:legacy.session_count,daemon_version:legacy.version||'unknown',
          chrome_health:'not_verified'});
      throw Error('Legacy WebHelm daemon lacks health guard; drain and migrate it before activating the new source Runtime');
    }
  }
  if (group === 'status') {
    const daemon = await ensureDaemon();
    const link=currentRuntimePath();
    let installed_version=null;
    try{installed_version=JSON.parse(fs.readFileSync(path.join(link,'package.json'),'utf8')).version;}catch{}
    const auto_update_installed=fs.existsSync(path.join(os.homedir(),'Library/LaunchAgents/com.lalalic.webhelm.runtime-update.plist'));
    return emit({version:daemon.version, implementation:daemon.implementation||'node', release_root:daemon.release_root||null, supervisor_pid:daemon.supervisor_pid||null, installed_version, auto_update_installed,
      source_mode:process.env.WEBHELM_SOURCE_MODE==='1',platform_dir:PLATFORMS, root:ROOT,
      cli:fileURLToPath(import.meta.url),
      admin_helper:process.env.WEBHELM_ADMIN_HELPER || (fs.existsSync(path.join(os.homedir(),'.agents/skills/webhelm/scripts/admin.mjs')) ? path.join(os.homedir(),'.agents/skills/webhelm/scripts/admin.mjs') : path.join(ROOT,'admin.mjs')),
      managed_chrome:daemon.managed_chrome, chrome_guard:daemon.chrome_guard,
      daemon:{running:true, pid:daemon.pid, session_count:daemon.session_count, queue_paused:daemon.queue_paused, socket:SOCKET}});
  }
  if (group === 'restart-state') return emit(await request({op:'restart-state'}));
  if (group === 'capacity') {
    rejectWorkspaceOverride(args);
    const payload={op:'capacity',workspace:CLI_WORKSPACE};
    // Never run a second in-process browser controller as a fallback: it may
    // reload an older daemon's Extension while its Sessions are still active.
    return emit(await request(payload));
  }
  if (group === 'design') {
    if (command === 'status') return emit(await request({op:'design-status'}));
    if (command === 'start') {
      const destination=sessionDestination(args,true);
      return emit(await request({op:destination.file?'design-start-local-file':'design-start',...destination}));
    }
    if (command === 'attach') {
      await requireCliSession(args[2]);
      return emit(await request({op:'design-attach',session_id:args[2]}));
    }
    if (command === 'stop') {
      await requireCliSession(args[2]);
      return emit(await request({op:'design-stop',session_id:args[2]}));
    }
    throw Error('unknown design command: '+String(command||''));
  }
  if (group === 'chatgpt' && command === 'identify') {
    const id=args[2];
    if(args.length!==3||!/^[A-Za-z0-9_-]{16,128}$/.test(id||''))
      throw Error('usage: webhelm chatgpt identify MARKER (unique 16–128 characters)');
    await ensureActions();
    actionPath('chatgpt','identify');
    const response=await request({op:'platform-run',platform:'chatgpt',action:'identify',
      config:{id},auto_session:true,url:'https://chatgpt.com/',workspace:CLI_WORKSPACE});
    const result=response.result;
    if(!result?.ok)throw Error(result?.error||'ChatGPT identification failed');
    if(result.cleanup?.release_error)throw Error('ChatGPT identity session release failed');
    emit(result.value);
    if(result.value?.status!=='identified')process.exitCode=1;
    return;
  }
  if (group === 'session') {
    if (command === 'start') {
      const destination=sessionDestination(args);
      return emit(await request({op:destination.file?'start-local-file':'start',workspace:CLI_WORKSPACE,...destination}));
    }
    if (command === 'list') {
      const result=await request({op:'list'});
      const sessions=onlyCliWorkspace(result.sessions);
      return emit({session_count:sessions.length,sessions});
    }
    if (command === 'ask-user') {
      if (![5,7].includes(args.length) || args[3]!=='--message' ||
          (args.length===7 && args[5]!=='--resume-command'))
        throw Error('usage: webhelm session ask-user ID --message TEXT [--resume-command JSON_ARGV]');
      await requireCliSession(args[2]);
      const resume_command=args.length===7?JSON.parse(args[6]):null;
      return emit(await request({op:'ask-user',session_id:args[2],message:args[4],resume_command}));
    }
    if (command === 'resume-user') {
      if (args.length!==5 || args[3]!=='--request-id')
        throw Error('usage: webhelm session resume-user ID --request-id REQUEST_ID');
      await requireCliSession(args[2]);
      return emit(await request({op:'resume-user',session_id:args[2],request_id:args[4]}));
    }
    if (command === 'heartbeat') {
      await requireCliSession(args[2]);
      return emit(await request({op:'heartbeat',session_id:args[2]}));
    }
    if (command === 'stop') {
      if (has(args,'--all')) return emit(await request({op:'stop-workspace',workspace:CLI_WORKSPACE}));
      await requireCliSession(args[2]);
      return emit(await request({op:'stop',session_id:args[2]}));
    }
    if (command === 'snapshot') {
      const sessionId=args[2];
      if(!sessionId||sessionId.startsWith('--')||args.length!==3)
        throw Error('usage: webhelm session snapshot SESSION_ID');
      await requireCliSession(sessionId);
      const result=await request({op:'exec',session_id:sessionId,code:'await helpers.snapshot()'});
      if(!result.ok)throw Error(result.error||'Session snapshot failed');
      if(typeof result.value!=='string')throw Error('Session snapshot unavailable');
      return emit({session_id:sessionId,target_id:result.target_id,snapshot:result.value});
    }
    if (command === 'tools') {
      const sessionId=args[2];
      if(!sessionId||sessionId.startsWith('--')||args.length!==3&&
        !(args.length===5&&args[3]==='--discovery-ms'))
        throw Error('usage: webhelm session tools SESSION_ID [--discovery-ms MS]');
      const discovery_ms=args.length===5&&/^\d+$/.test(args[4])?Number(args[4]):args.length===3?500:NaN;
      if(!Number.isInteger(discovery_ms)||discovery_ms<0||discovery_ms>5000)
        throw Error('--discovery-ms must be an integer from 0 to 5000');
      await requireCliSession(sessionId);
      const result=await request({op:'exec',session_id:sessionId,
        code:'await helpers.webmcp.tools('+JSON.stringify({discovery_ms})+')'});
      if(!result.ok)throw Error(result.error||'WebMCP discovery failed');
      if(!Array.isArray(result.value))throw Error('WebMCP discovery unavailable in this Session');
      return emit({session_id:sessionId,target_id:result.target_id,tools:result.value});
    }
    if (command === 'exec') {
      await requireCliSession(args[2]);
      const file = arg(args, '--code-file');
      const code = file ? fs.readFileSync(file, 'utf8') : fs.readFileSync(0, 'utf8');
      const result = await request({op:'exec', session_id:args[2], code});
      emit(result);
      if (!result.ok) process.exitCode = 1;
      return;
    }
  }
  if (group === 'demo') {
    const sessionId = command;
    const demoCommand = args[2];
    const valueOptions={step:['--title'],spotlight:['--ref','--label','--text'],annotate:['--ref','--label','--text'],
      caption:['--text'],say:['--text'],cursor:['--ref','--label'],highlight:['--ref','--label'],wait:['--ms'],
      clear:[],pause:[],resume:[],status:[],start_recording:['--output-dir','--fps'],
      stop_recording:['--output-dir','--markcut']};
    const allowed=valueOptions[demoCommand];
    if(!allowed)throw Error(`unknown Demo command: ${String(demoCommand||'')}`);
    const booleanOptions=demoCommand==='stop_recording'?['--render','--no-render','--no-voice']:[];
    for(let index=3;index<args.length;index++){
      const option=args[index];
      if(allowed.includes(option)){
        const value=args[++index];
        if(!value||value.startsWith('--'))throw Error(`${option} requires a value`);
      }else if(!booleanOptions.includes(option))throw Error(`unsupported ${demoCommand} option: ${option}`);
    }
    if(has(args,'--render')&&has(args,'--no-render'))throw Error('Choose --render or --no-render, not both');
    await requireCliSession(sessionId);
    const option = name => arg(args, name);
    return emit(await request({
      op:'demo', session_id:sessionId, command:demoCommand,
      arguments:{
        title:option('--title'), text:option('--text'), ref:option('--ref'),
        label:option('--label'), ms:option('--ms') === undefined ? undefined : Number(option('--ms')),
      },
      output_dir:option('--output-dir'), markcut:option('--markcut'),
      render:has(args,'--render') || !has(args,'--no-render'), voice:!has(args,'--no-voice'),
      fps:option('--fps') === undefined ? undefined : Number(option('--fps')),
    }));
  }
  if (group === 'platform') {
    rejectWorkspaceOverride(args);
    if (command === 'sync') return emit(await request({op:'management-cli',command:'sync'}));
    if (command === 'publish') return emit(await publishActions(arg(args, '--message')));
    await ensureActions();
    if (command === 'list') return emit(listPlatforms());
    if (command === 'profile') return emit(platformProfile(args[2],args[3]));
    if (command === 'source') return console.log(fs.readFileSync(actionPath(args[2],args[3]), 'utf8'));
    if (command === 'run') {
      const result = await runPlatform(args);
      // Preserve the legacy caller contract even when a rolling-upgrade daemon
      // still emits only `result.value`. Do not alter already logged stdout.
      if(result?.result?.ok===true && result.result.value!==undefined && !String(result.result.stdout||'').trim())
        result.result.stdout=JSON.stringify(result.result.value);
      emit(result);
      if (result?.result?.ok === false) process.exitCode = 1;
      return;
    }
  }
  throw Error(`unknown command: ${args.join(' ')}`);
}

main().catch(error => { console.error(JSON.stringify({error:error.message})); process.exitCode=1; });
