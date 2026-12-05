// Windows user-private storage and process inspection. Never execute code
// built from a supplied path. PowerShell receives paths through the environment.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
export function powershell(script,vars={}){
 const exe=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 const env={...process.env,...vars};
 // pwsh and Windows PowerShell have different module roots.
 for(const key of Object.keys(env))if(key.toLowerCase()==='psmodulepath')delete env[key];
 return execFileSync(exe,['-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;"+script],
  {env,windowsHide:true,encoding:'utf8',timeout:20000,maxBuffer:2_000_000}).trim();
}
const aclCheck=`
 $p=$env:WH_PRIVATE_PATH;
 $item=Get-Item -LiteralPath $p -Force;
 if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'Reparse path forbidden'};
 $acl=if($item.PSIsContainer){[IO.Directory]::GetAccessControl($p)}else{[IO.File]::GetAccessControl($p)};
 $user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;
 $allowed=@($user,'S-1-5-18','S-1-5-32-544');
 $owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value;
 if($allowed -notcontains $owner){throw 'Private path owner mismatch'};
 $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]);
 $current=$false;
 foreach($rule in $rules){
   if($rule.AccessControlType -eq 'Allow'){
    if($allowed -notcontains $rule.IdentityReference.Value){throw 'Private path grants access to another account'};
    if($rule.IdentityReference.Value -eq $user){$current=$true}
   }
 }
 if(!$current){throw 'Private path lacks current user access'};
`;
export function verifyPrivateWindowsPath(file,directory){
 const s=fs.lstatSync(file);
 if(directory?!s.isDirectory():!s.isFile())throw Error('Invalid private path: '+file);
 powershell(aclCheck,{WH_PRIVATE_PATH:file});
}
export function ensurePrivateWindowsDir(dir){
 fs.mkdirSync(path.dirname(dir),{recursive:true});
 let created=false;
 try{fs.mkdirSync(dir);created=true;}catch(e){if(e.code!=='EEXIST')throw e;}
 if(created){
  powershell(`
   $p=$env:WH_PRIVATE_PATH;
   $item=Get-Item -LiteralPath $p -Force;
   if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'Reparse path forbidden'};
   $id=[Security.Principal.WindowsIdentity]::GetCurrent().User;
   $acl=New-Object Security.AccessControl.DirectorySecurity;
   $acl.SetOwner($id);$acl.SetAccessRuleProtection($true,$false);
   foreach($sid in @($id.Value,'S-1-5-18','S-1-5-32-544')){
    $identity=[Security.Principal.SecurityIdentifier]::new($sid);
    $rule=[Security.AccessControl.FileSystemAccessRule]::new($identity,
      [Security.AccessControl.FileSystemRights]::FullControl,
      ([Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit),
      [Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow);
    $acl.AddAccessRule($rule);
   }
   [IO.Directory]::SetAccessControl($p,$acl);
   `,{WH_PRIVATE_PATH:dir});
 }
 verifyPrivateWindowsPath(dir,true);
}
export function windowsChromeCommand(pid,port){
 if(!Number.isSafeInteger(pid)||pid<=1||!Number.isInteger(port)||port<1||port>65535)throw Error('Invalid Chrome identity');
 return powershell(`
 $p=Get-CimInstance Win32_Process -Filter ('ProcessId='+$env:WH_PID);
 if(!$p -or $p.Name -ne 'chrome.exe' -or !$p.CommandLine){throw 'Chrome identity missing'};
 $listeners=@(Get-NetTCPConnection -LocalPort ([int]$env:WH_PORT) -State Listen);
 if($listeners.Count -ne 1 -or $listeners[0].OwningProcess -ne [int]$env:WH_PID -or $listeners[0].LocalAddress -ne '127.0.0.1'){throw 'Chrome listener owner mismatch'};
 $p.CommandLine
 `,{WH_PID:String(pid),WH_PORT:String(port)});
}
