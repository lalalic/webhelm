#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {execFileSync} from 'node:child_process';
import { ensureDaemon, request, SOCKET } from './node-daemon.mjs';
import { PLATFORMS, listPlatforms, platformProfile, allPlatformProfiles, actionProfile, actionPath, resolveAction, validateConfig, queueForAction } from './platforms.mjs';
import { ACTIONS_DIR, ensureActions, syncActions, publishActions } from './actions-repo.mjs';
import { activateRuntime, currentRuntimePath, installLoginGuard, installRuntimeUpdate, migrateLegacyRuntimeCli, stageRuntimeForLoginGuard } from './login-guard.mjs';
import { upgradeRuntime } from './auto-update.mjs';
import { candidate,selection,switchEngine,assertNoSwitch } from './engine-selection.mjs';
import { stageRelease } from './release-integrity.mjs';
import {deviceNode} from './device-node.mjs';
import {healagentCommand} from './action-output.mjs';
import { cliHelp } from './cli-help.mjs';
import {workflowCommand} from './cli-workflow.mjs';
import {readNodeFootprints} from './footprint.mjs';
import { installRegistryPack, rollbackRegistryPack, installAllOfficialActions, defaultRoot } from './registry-packs.mjs';
import { installPublicPack } from './public-packs.mjs';
import {linkOfficialCheckout,unlinkOfficialCheckout} from './official-dev-link.mjs';
import {PROFILE_NAME,PROFILE_DIR,CLI_WORKSPACE,CONFIG_ROOT,LOCAL_ROOT} from './config-paths.mjs';
import {openVault} from './vault/vault-store.mjs';
import {DEFAULT_PROFILE,listProfiles,withSharedMaintenance} from './profile-selection.mjs';
import {setTimeout as sleep} from 'node:timers/promises';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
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

async function runPlatform(args, configOverride) {
  const platform = args[2], action = args[3];
  if (!platform || !action) throw Error('platform run requires PLATFORM ACTION');
  await ensureActions();
  const resolved=resolveAction(platform,action);
  const config = configOverride ?? loadConfig(args);
  if (arg(args,'--mode') !== undefined) throw Error('--mode has been removed; use --session-id for direct execution or omit for a registered Queue');
  const sid = arg(args, '--session-id');
  if (sid) await requireCliSession(sid);
  const auto = has(args, '--auto-session');
  const healagent=healagentCommand(arg(args,'--healagent'));
  const timeoutArg=arg(args,'--timeout-ms');
  const timeout_ms=timeoutArg===undefined?undefined:Number(timeoutArg);
  if(timeout_ms!==undefined&&(!Number.isSafeInteger(timeout_ms)||timeout_ms<1000||timeout_ms>1200000))throw Error('--timeout-ms must be 1000..1200000');
  validateConfig(platform, action, config,resolved.manifest);
  if (sid && auto) throw Error('--session-id and --auto-session are mutually exclusive');
  const registeredQueue=await queueForAction(platform,action);
  if (registeredQueue && !sid && !auto) {
    if(healagent)throw Error('Queued Actions use the configured default HealAgent');
    if(timeout_ms!==undefined)throw Error('--timeout-ms requires a direct Action invocation');
    const receipt=await request({op:'queue-enqueue',platform,queue:registeredQueue,
      config:{...config,idempotency_key:config.idempotency_key||randomUUID(),mergeable:config.mergeable??false}});
    if (!receipt.ok || !receipt.queue_id) throw Error('queue returned an invalid acceptance receipt');
    return {platform,action,session_mode:'durable_queue',self_heal_capable:false,
      result:{ok:true,status:'queued',queue_id:receipt.queue_id,
        group:receipt.group,state:receipt.state,queue:registeredQueue}};
  }
  if (!sid && !auto) throw Error('platform run requires --session-id; use --auto-session only for one-shot actions');
  return request({op:'platform-run', platform, action, config,
    session_id:sid, auto_session:auto, healagent, timeout_ms, url:arg(args, '--url'), workspace:CLI_WORKSPACE});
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
  if(process.env.WEBHELM_HEALAGENT_SESSION_ID===sessionId)return;
  const listed = await request({op:'list'});
  if (!onlyCliWorkspace(listed.sessions).some(item=>item.session_id===sessionId))
    throw Error(`Session ${sessionId} is not owned by the WebHelm CLI workspace`);
}

async function main(args = process.argv.slice(2)) {
  const [group, command] = args;
  const borrowed=process.env.WEBHELM_HEALAGENT_SESSION_ID;
  if(borrowed&&(group!=='session'||!['exec','snapshot','tools'].includes(command)||args[2]!==borrowed))throw Error('HealAgent may only exec, snapshot or discover tools on the borrowed Session');
  if (!group || ['--help', '-h', 'help'].includes(group) || has(args, '--help') || has(args, '-h') ||
      ((group === 'profile' || group === 'session' || group === 'platform' || group === 'pack' || group === 'design' || group === 'demo' || group === 'chatgpt' || group === 'engine' || group === 'workflow') && (!command || command === 'help'))) {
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
  if(group==='footprint' && args.length===1)return emit(readNodeFootprints());
  rejectWorkspaceOverride(args);
  if (group === '--version' || group === '-V') return console.log(JSON.parse(fs.readFileSync(path.join(ROOT,'..','package.json'),'utf8')).version);
  if(group==='profile'){
    if(command==='list'&&args.length===2)return emit({default:DEFAULT_PROFILE,selected:PROFILE_NAME,profiles:listProfiles()});
    if(command==='status'&&args.length===2){
      let live;try{live=await request({op:'ping'},false)}catch{}
      return emit({profile:PROFILE_NAME,profile_dir:PROFILE_DIR,running:!!live?.ok,...(live?.ok?{version:live.version,daemon_pid:live.pid,managed_chrome:live.managed_chrome}: {})});
    }
    if(command==='start'&&args.length===2){
      await ensureActions();await ensureDaemon();const health=await request({op:'guard-check'},false);
      const p=await request({op:'ping'},false);
      return emit({profile:PROFILE_NAME,status:'ready',managed_chrome:p.managed_chrome,daemon_pid:p.pid,chrome_guard:health.chrome_guard});
    }
    if(command==='stop'&&args.length===2&&PROFILE_NAME!==DEFAULT_PROFILE){
      let live;try{live=await request({op:'ping'},false)}catch{}
      if(!live?.ok){if(listProfiles().find(p=>p.name===PROFILE_NAME)?.daemon_lock_live)throw Error('Profile daemon ownership is unresolved');return emit({profile:PROFILE_NAME,status:'not_running'});}
      const stopped=await request({op:'profile-stop'},false);
      if(!stopped.stopping)throw Error(stopped.reason||'Profile stop deferred');
      for(let i=0;i<120;i++){
        if(!listProfiles().find(p=>p.name===PROFILE_NAME)?.daemon_lock_live)return emit({profile:PROFILE_NAME,status:'stopped',chrome_preserved:true});
        await sleep(100);
      }
      throw Error('Profile Runtime shutdown unconfirmed; inspect profile status');
    }
    throw Error('Profile management is available in Extension Advance → Profiles; CLI: profile list | start NAME | status NAME | stop NAME (named only)');
  }
  if(PROFILE_NAME!==DEFAULT_PROFILE&&['setup','upgrade','engine','pack'].includes(group))
    throw Error('Shared setup, Runtime upgrades and Action Pack maintenance must use the default Profile');
  if(group==='engine'){
    if(command==='status'&&args.length===2)return emit(selection());
    if(command==='stage'&&args.length===4){
      const choice=await candidate(args[2],args[3]);
      return emit(await stageRelease(choice.release,choice.sha256,path.join(os.homedir(),'.local/share/webhelm/rust-releases')));
    }
    if(command==='switch'){
      const engine=args[2];
      if(!['node','rust'].includes(engine)||args.at(-1)!=='--confirm'||args.length!==(engine==='rust'?6:4))
        throw Error('engine switch node --confirm | engine switch rust RELEASE SHA256 --confirm');
      const next=engine==='rust'?await candidate(args[3],args[4]):{schema:1,engine:'node'};
      const nodeRoot=stageRuntimeForLoginGuard().path;
      const result=await withSharedMaintenance(()=>switchEngine(next,{request,nodeEntry:path.join(nodeRoot,'runtime/node-daemon.mjs')}));
      if(result.changed&&next.engine==='node'){
        const device=deviceNode(),cliPath=path.join(currentRuntimePath(),'bin/webhelm.mjs');
        result.login_guard=installLoginGuard({cliPath,nodePath:device});
        result.auto_update=installRuntimeUpdate({cliPath,nodePath:device});
      }
      emit(result);
      if(result.rolled_back)process.exitCode=1;
      return;
    }
    throw Error('engine status | stage RELEASE SHA256 | switch node --confirm | switch rust RELEASE SHA256 --confirm');
  }
  if(group==='stats'){
    if(args.length!==2||command!=='status')throw Error('stats status');
    return emit(await request({op:'stats-status'}));
  }
  if(group==='credits'){
    if(command==='status'||command==='history')return emit(await request({op:'credits-status'}));
    if(command==='topup')return emit(await request({op:'credits-topup',cents:Number(args[2])}));
    if(command==='refresh')return emit(await request({op:'credits-refresh'}));
    if(command==='import')return emit(await request({op:'credits-import',receipt:JSON.parse(fs.readFileSync(args[2],'utf8'))}));
    throw Error('credits status | topup CENTS | refresh | import RECEIPT.json');
  }
  if (group === 'pack') {
    if(command==='link'&&args.length===3)return emit(await withSharedMaintenance(()=>linkOfficialCheckout(defaultRoot(),args[2])));
    if(command==='unlink'&&args.length===2)return emit(await withSharedMaintenance(()=>unlinkOfficialCheckout(defaultRoot())));
    if(has(args,'--all')){
      if(command!=='install'||args.length!==3||args[2]!=='--all')
        throw Error('--all is supported only by webhelm pack install --all');
      return emit(await withSharedMaintenance(()=>installAllOfficialActions()));
    }
    const slug=args[2],version=args[3];
    if(!slug||!version)throw Error('pack install/rollback requires SLUG VERSION');
    if(command==='install-public')return emit(await withSharedMaintenance(()=>installPublicPack(slug,version)));
    if(command==='rollback')return emit(await withSharedMaintenance(()=>rollbackRegistryPack(slug,version)));
    if(command==='install')return emit(await withSharedMaintenance(()=>installRegistryPack(slug,version)));
    throw Error('unsupported pack command');
  }
  if (group === 'setup') {
    assertNoSwitch();
    if(selection().engine!=='node')throw Error('Rust is selected; use an explicit verified engine switch first');
    const device=deviceNode();
    const repo=await ensureActions();
    const sourceMode=process.env.WEBHELM_SOURCE_MODE==='1';
    const cliPath=sourceMode
      ? fileURLToPath(new URL('../bin/webhelm.mjs',import.meta.url))
      : path.join(currentRuntimePath(),'bin/webhelm.mjs');
    if(!sourceMode){
      const candidate=stageRuntimeForLoginGuard().path;
      let running;
      try{running=await request({op:'ping'},false);}catch{}
      if(fs.existsSync(cliPath)&&fs.realpathSync(cliPath)!==fs.realpathSync(path.join(candidate,'bin/webhelm.mjs')))
        throw Error('An installed Runtime already exists; use the gated upgrade operation');
      if(running&&(!fs.existsSync(cliPath)||running.version!==JSON.parse(fs.readFileSync(path.join(candidate,'package.json'),'utf8')).version))
        throw Error('Existing daemon must be upgraded through the gated upgrade operation');
      activateRuntime(candidate);
    }
    if(sourceMode){await ensureDaemon();await request({op:'guard-check'},false);}
    else execFileSync(device,[cliPath,'ensure'],{encoding:'utf8',timeout:90000,stdio:['ignore','pipe','pipe']});
    const chrome=sourceMode?await ensureDaemon():JSON.parse(execFileSync(device,[cliPath,'status'],{encoding:'utf8',timeout:90000,stdio:['ignore','pipe','pipe']}));
    const global_cli=sourceMode?{status:'source_checkout'}:migrateLegacyRuntimeCli();
    const login_guard=installLoginGuard({cliPath,nodePath:device,sourceMode});
    const auto_update=installRuntimeUpdate({cliPath,nodePath:device,sourceMode});
    return emit({status:'ready',...repo,engine:chrome.implementation==='rust-production'?'rust':'node',daemon_pid:chrome.pid??chrome.daemon?.pid,managed_chrome:chrome.managed_chrome,global_cli,login_guard,auto_update});
  }
  if (group === 'upgrade') {
    const options=args.slice(1),force=has(options,'--force');
    const remaining=options.filter(x=>x!=='--force');
    if(remaining.length===0)return emit(await withSharedMaintenance(()=>upgradeRuntime({force})));
    if(remaining.length===2&&remaining[0]==='--from'){
      const source=path.resolve(remaining[1]);
      const pkg=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8'));
      if(pkg.webhelmEngine!=='node'||!fs.existsSync(path.join(source,'runtime/node-daemon.mjs')))throw Error('Expected a reviewed Node.js Runtime checkout');
      return emit(await withSharedMaintenance(()=>upgradeRuntime({force,source,latest:async()=>pkg.version,localCandidate:true})));
    }
    throw Error('upgrade [--force] [--from NODE_CHECKOUT]');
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
    return emit({profile:PROFILE_NAME,version:daemon.version, implementation:daemon.implementation||'node', release_root:daemon.release_root||null, supervisor_pid:daemon.supervisor_pid||null, installed_version, auto_update_installed,
      source_mode:process.env.WEBHELM_SOURCE_MODE==='1',platform_dir:PLATFORMS, root:ROOT,
      cli:fileURLToPath(import.meta.url),
      admin_helper:process.env.WEBHELM_ADMIN_HELPER || (fs.existsSync(path.join(os.homedir(),'.agents/skills/webhelm/scripts/admin.mjs')) ? path.join(os.homedir(),'.agents/skills/webhelm/scripts/admin.mjs') : path.join(ROOT,'admin.mjs')),
      managed_chrome:daemon.managed_chrome, chrome_guard:daemon.chrome_guard,
      daemon:{running:true, pid:daemon.pid, session_count:daemon.session_count, queue_paused:daemon.queue_paused, socket:SOCKET}});
  }
  if(group==='extension'&&command==='upgrade'&&args.length===2)return emit(await request({op:'extension-upgrade'}));
  if(group==='restart-state')return emit(await request({op:'restart-state'}));
  if (group === 'capacity') {
    rejectWorkspaceOverride(args);
    const payload={op:'capacity',workspace:CLI_WORKSPACE};
    // Never run a second in-process browser controller as a fallback: it may
    // reload an older daemon's Extension while its Sessions are still active.
    return emit(await request(payload));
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
      const result=await request({op:destination.file?'start-local-file':'start',workspace:CLI_WORKSPACE,...destination});
      return emit(PROFILE_NAME===DEFAULT_PROFILE?result:{...result,profile:PROFILE_NAME});
    }
    if (command === 'list') {
      const result=await request({op:'list'});
      const sessions=onlyCliWorkspace(result.sessions);
      return emit({session_count:sessions.length,sessions,...(PROFILE_NAME===DEFAULT_PROFILE?{}:{profile:PROFILE_NAME})});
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
  if (group === 'demo' && command === 'user_tab') {
    // Browser-native extension control; never AppleScript, CDP tab stealing,
    // lease mutation or reusing a background Session tab as a user tab.
    const action=args[2];
    const usage='Usage: webhelm demo user_tab status | verify|select|prepare --url HTTPS_URL | release --tab-id INT';
    if (!['status','verify','select','prepare','release'].includes(action)) throw Error(usage);
    const url=arg(args,'--url');
    const rawId=arg(args,'--tab-id');
    const tabId=/^[1-9][0-9]{0,15}$/.test(rawId||'')?Number(rawId):null;
    const allowed=action==='status'?args.length===3:
      action==='release'?args.length===5&&args[3]==='--tab-id'&&Number.isSafeInteger(tabId):
      args.length===5&&args[3]==='--url'&&Boolean(url)&&!url.startsWith('--');
    if (!allowed) throw Error(usage);
    return emit(await request({op:'demo-user-tab',action,url,tabId}));
  }
  if (group === 'demo') {
    const sessionId = command;
    const demoCommand = args[2];
    const optionLayerInvalid = argv => {
      const index = argv.indexOf('--layers');
      return index !== -1 && !['composited', 'separate'].includes(argv[index + 1]);
    };
    const valueOptions={step:['--title'],spotlight:['--ref','--label','--text'],annotate:['--ref','--label','--text'],
      caption:['--text'],say:['--text'],cursor:['--ref','--label'],highlight:['--ref','--label'],wait:['--ms'],
      clear:[],pause:[],resume:[],status:[],operation_track_start:[],operation_track_status:[],operation_track_stop:[],start_recording:['--output-dir','--fps'],
      stop_recording:['--output-dir','--markcut','--layers']};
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
    if (optionLayerInvalid(args)) throw Error('--layers must be composited or separate');
    await requireCliSession(sessionId);
    const option = name => arg(args, name);
    return emit(await request({
      op:'demo', session_id:sessionId, command:demoCommand,
      arguments:{
        title:option('--title'), text:option('--text'), ref:option('--ref'),
        label:option('--label'), ms:option('--ms') === undefined ? undefined : Number(option('--ms')),
      },
      output_dir:option('--output-dir'), markcut:option('--markcut'),
      render:has(args,'--render') || !has(args,'--no-render'), voice:!has(args,'--no-voice'), layers:option('--layers')||'composited',
      fps:option('--fps') === undefined ? undefined : Number(option('--fps')),
    }));
  }
  if(group==='vault'){
    // Read-only: entry names, sites and kinds. Values never leave the Runtime,
    // and only the user changes the Vault, in Extension Advance → Vault.
    if(command==='list'&&args.length===2)return emit({profile:PROFILE_NAME,entries:openVault({config:CONFIG_ROOT,local:LOCAL_ROOT}).list()});
    throw Error('Only you add, change or delete Vault entries, in Extension Advance → Vault. Agents can run: webhelm vault list');
  }
  if (group === 'workflow') return emit(await workflowCommand(args,{runPlatform}));
  if (group === 'platform') {
    rejectWorkspaceOverride(args);
    if (command === 'sync') return emit(await withSharedMaintenance(()=>syncActions()));
    if (command === 'publish') return emit(await withSharedMaintenance(()=>publishActions(arg(args, '--message'))));
    await ensureActions();
    if (command === 'list') return emit(listPlatforms());
    if (command === 'profile') {
      if(args[2]==='--all'){
        if(args.length!==3)throw Error('Usage: webhelm platform profile --all');
        return emit(allPlatformProfiles());
      }
      return emit(platformProfile(args[2],args[3]));
    }
    if (command === 'source') {
      const resolved=resolveAction(args[2],args[3]);
      if(resolved.bundle)return emit({compiled:true,...actionProfile(args[2],args[3])});
      return console.log(fs.readFileSync(resolved.file,'utf8'));
    }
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
