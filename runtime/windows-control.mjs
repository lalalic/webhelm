// Native Windows launcher and per-user health task. No administrator or
// machine-wide PATH changes; never overwrite an unmanaged launcher/task.
import fs from 'node:fs';
import path from 'node:path';
import {powershell,ensurePrivateWindowsDir} from './windows-security.mjs';

export function installWindowsControl({home,cliPath,nodePath,apply=true}){
 const cfg=path.join(home,'.config/webhelm');
 ensurePrivateWindowsDir(cfg);
 const receipt=path.join(cfg,'device-node.json');
 const temp=receipt+'.'+process.pid+'.tmp';
 fs.writeFileSync(temp,JSON.stringify({schema:1,node:nodePath})+'\n',{flag:'wx'});
 try{fs.renameSync(temp,receipt);}finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
 const bin=path.join(home,'.local/bin');
 fs.mkdirSync(bin,{recursive:true});
 const launcher=path.join(bin,'webhelm.cmd');
 const marker='rem WebHelm managed launcher';
 if(fs.existsSync(launcher)&&!fs.readFileSync(launcher,'utf8').includes(marker))throw Error('Refusing to replace unmanaged Windows CLI');
 if(/["\r\n]/.test(cliPath)||/["\r\n]/.test(nodePath))throw Error('Invalid Windows launcher path');
 const literal=p=>p.replaceAll('%','%%');
 const body='@echo off\r\n'+marker+'\r\nsetlocal DisableDelayedExpansion\r\nset "WEBHELM_DEVICE_NODE='+literal(nodePath)+'"\r\n"'+literal(cliPath)+'" %*\r\nexit /b %ERRORLEVEL%\r\n';
 const staging=launcher+'.'+process.pid+'.tmp';
 fs.writeFileSync(staging,body,{flag:'wx'});
 try{fs.renameSync(staging,launcher);}finally{if(fs.existsSync(staging))fs.unlinkSync(staging);}
 const label='WebHelm-Health-'+powershell('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value');
 const login_guard={status:'staged',label};
 if(apply){
  try{
   powershell(`
   $name=$env:WH_TASK;
   $marker='WebHelm managed per-user health task';
   $existing=Get-ScheduledTask -TaskName $name -TaskPath '\\' -ErrorAction SilentlyContinue;
   if($existing -and $existing.Description -ne $marker){throw 'Unmanaged task exists'};
   $user=[Security.Principal.WindowsIdentity]::GetCurrent().Name;
   $action=New-ScheduledTaskAction -Execute $env:WH_CLI -Argument 'ensure';
   $logon=New-ScheduledTaskTrigger -AtLogOn -User $user;
   $periodic=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 365);
   $principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited;
   $settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 3) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries;
   Register-ScheduledTask -TaskName $name -TaskPath '\\' -Description $marker -Action $action -Trigger @($logon,$periodic) -Principal $principal -Settings $settings -Force | Out-Null;
   $registered=Get-ScheduledTask -TaskName $name -TaskPath '\\' -ErrorAction Stop;
   if($registered.Description -ne $marker -or $registered.Actions[0].Execute -ne $env:WH_CLI){throw 'Task readback mismatch'};
   `,{WH_TASK:label,WH_CLI:cliPath});
   login_guard.status='active';
  }catch(e){login_guard.status='staged_not_loaded';login_guard.reason=e.message;}
 }
 return {global_cli:{status:'installed',path:launcher,target:cliPath},login_guard,
   auto_update:{status:'deferred',reason:'Windows cross-version rollback is not yet verified'}};
}
