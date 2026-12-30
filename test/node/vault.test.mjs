import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {openVault,fileKeys,vaultPaths,keychainKeys} from '../../runtime/vault/vault-store.mjs';
import {validEntry,entryAllowsPage,entryOrigin} from '../../runtime/vault/vault-entry.mjs';
import {vaultTransportKey,openSealedValue,resetVaultTransport} from '../../runtime/vault/vault-transport.mjs';
import {sealVaultValue} from '../../runtime/extension/vault-seal.mjs';
import {vaultControl} from '../../runtime/vault/vault-control.mjs';

const DUMMY='dummy-test-value-1234';
function tempLayout(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-vault-'));
  const layout={config:path.join(root,'config'),local:path.join(root,'local')};
  fs.mkdirSync(layout.config,{mode:0o700});fs.mkdirSync(layout.local,{mode:0o700});
  return {root,layout,vault:(opts={})=>openVault(layout,{keys:fileKeys(vaultPaths(layout).keyFile),...opts})};
}
const entry=(over={})=>({name:'example-login',sites:['https://example.com'],subdomains:false,kind:'secret',value:DUMMY,...over});

test('Vault entries: list shows names and sites, never values; file and key are private and encrypted',()=>{
  const {root,layout,vault}=tempLayout();
  try{
    assert.deepEqual(vault().list(),[]);
    const saved=vault().save(entry({title:'Test login'}));
    assert.equal(Object.hasOwn(saved,'value'),false);
    const listed=vault().list();
    assert.equal(listed.length,1);
    assert.deepEqual(Object.keys(listed[0]).sort(),['anySite','created_at','kind','name','sites','subdomains','title','updated_at']);
    assert.equal(JSON.stringify(listed).includes(DUMMY),false);
    assert.equal(vault().entry('example-login').value,DUMMY);
    const {dir,file,keyFile}=vaultPaths(layout);
    assert.equal(fs.statSync(dir).mode&0o777,0o700);
    assert.equal(fs.statSync(file).mode&0o777,0o600);
    assert.equal(fs.statSync(keyFile).mode&0o777,0o600);
    assert.equal(fs.readFileSync(file,'utf8').includes(DUMMY),false);
    assert.equal(fs.readFileSync(file,'utf8').includes('example-login'),false,'names are encrypted too');
  }finally{fs.rmSync(root,{recursive:true,force:true})}
});

test('Vault edit keeps the saved value unless a new one is given; delete removes the entry',()=>{
  const {root,vault}=tempLayout();
  try{
    vault().save(entry());
    vault().save({...entry(),value:undefined,sites:['https://login.example.com','https://shop.example.net']});
    assert.equal(vault().entry('example-login').value,DUMMY);
    assert.deepEqual(vault().entry('example-login').sites,['https://login.example.com','https://shop.example.net']);
    vault().save(entry({value:'second-dummy-value'}));
    assert.equal(vault().entry('example-login').value,'second-dummy-value');
    assert.throws(()=>vault().save({...entry({name:'new-one'}),value:undefined}),/value/);
    assert.deepEqual(vault().remove('example-login'),{removed:'example-login'});
    assert.equal(vault().entry('example-login'),null);
    assert.throws(()=>vault().remove('example-login'),/No Vault entry/);
  }finally{fs.rmSync(root,{recursive:true,force:true})}
});

test('Vault refuses a tampered file, a wrong key, an open file mode and a symlink',()=>{
  const {root,layout,vault}=tempLayout();
  try{
    vault().save(entry());
    const {file,keyFile}=vaultPaths(layout);
    const box=JSON.parse(fs.readFileSync(file,'utf8'));
    const flipped={...box,data:Buffer.from(Buffer.from(box.data,'base64').map((b,i)=>i===0?b^1:b)).toString('base64')};
    fs.writeFileSync(file,JSON.stringify(flipped),{mode:0o600});
    assert.throws(()=>vault().list(),/unavailable or damaged/);
    fs.writeFileSync(file,JSON.stringify(box),{mode:0o600});
    assert.equal(vault().list().length,1);
    // Another Vault's key (another id) cannot open this file.
    const key=fs.readFileSync(keyFile,'utf8');
    fs.writeFileSync(keyFile,'0'.repeat(32)+':'+key.split(':')[1]);
    assert.throws(()=>vault().list(),/unavailable or damaged/);
    fs.writeFileSync(keyFile,key);
    fs.chmodSync(file,0o644);
    assert.throws(()=>vault().list(),/unavailable or damaged/);
    fs.chmodSync(file,0o600);
    const moved=file+'.real';fs.renameSync(file,moved);fs.symlinkSync(moved,file);
    assert.throws(()=>vault().list(),/unavailable or damaged/);
  }finally{fs.rmSync(root,{recursive:true,force:true})}
});

test('Vault destroy forgets the key and removes the folder',()=>{
  const {root,layout,vault}=tempLayout();
  try{
    vault().save(entry());
    vault().destroy();
    assert.equal(fs.existsSync(vaultPaths(layout).dir),false);
    assert.equal(fs.existsSync(vaultPaths(layout).keyFile),false);
    assert.deepEqual(vault().list(),[]);
  }finally{fs.rmSync(root,{recursive:true,force:true})}
});

test('Vault entry rules: HTTPS or loopback sites, valid names and kinds',()=>{
  assert.equal(entryOrigin('https://example.com/login?x=1'),'https://example.com');
  assert.equal(entryOrigin('http://localhost:3000/'),'http://localhost:3000');
  for(const bad of ['http://example.com','ftp://example.com','https://u:p@example.com','not a url'])
    assert.throws(()=>entryOrigin(bad),/Vault site/);
  assert.throws(()=>validEntry(entry({name:'Bad Name'})),/name/);
  assert.throws(()=>validEntry(entry({kind:'card'})),/kind/);
  assert.throws(()=>validEntry(entry({value:''})),/value/);
  assert.throws(()=>validEntry(entry({sites:['https://10.0.0.1'],subdomains:true})),/domain names/);
  assert.deepEqual(validEntry(entry({sites:['https://example.com/path','https://example.com/']})).sites,['https://example.com']);
  assert.deepEqual(validEntry({name:'old',site:'https://example.com',kind:'secret',value:'x'}).sites,['https://example.com'],'3.0.47 entries with one site still read');
  assert.throws(()=>validEntry(entry({sites:Array.from({length:21},(_,i)=>'https://s'+i+'.example.com')})),/at most 20/);
  const any=validEntry(entry({sites:[]}));
  assert.equal(any.anySite,true,'no sites means any HTTPS site');
  assert.deepEqual(any.sites,[]);
  assert.equal(validEntry(entry({title:'Work email'})).title,'Work email');
});

test('Vault entry fills only on its own site',()=>{
  const own={sites:['https://example.com','https://shop.example.net'],subdomains:false};
  assert.equal(entryAllowsPage(own,'https://shop.example.net/checkout'),true,'any listed site');
  assert.equal(entryAllowsPage({site:'https://example.com'},'https://example.com/'),true,'a 3.0.47 entry');
  const any={sites:[],anySite:true};
  assert.equal(entryAllowsPage(any,'https://anything.test/'),true);
  assert.equal(entryAllowsPage(any,'http://anything.test/'),false,'any site still needs HTTPS');
  assert.equal(entryAllowsPage(any,'http://localhost:3000/'),true);
  assert.equal(entryAllowsPage(own,'https://example.com/login?next=1'),true);
  assert.equal(entryAllowsPage(own,'https://login.example.com/'),false);
  assert.equal(entryAllowsPage(own,'https://example.com.evil.test/'),false);
  assert.equal(entryAllowsPage(own,'http://example.com/'),false);
  assert.equal(entryAllowsPage(own,'https://example.com:8443/'),false);
  const sub={...own,subdomains:true};
  assert.equal(entryAllowsPage(sub,'https://login.example.com/'),true);
  assert.equal(entryAllowsPage(sub,'https://evilexample.com/'),false);
  assert.equal(entryAllowsPage(sub,'http://login.example.com/'),false);
});

test('a value sealed by the Advance page opens only in this daemon, for that entry name',async()=>{
  const key=vaultTransportKey();
  const sealed=await sealVaultValue(key,'example-login',DUMMY);
  assert.equal(JSON.stringify(sealed).includes(DUMMY),false);
  assert.equal(openSealedValue(sealed,'example-login'),DUMMY);
  assert.throws(()=>openSealedValue(sealed,'other-entry'),/could not be read/);
  resetVaultTransport();
  assert.throws(()=>openSealedValue(sealed,'example-login'),/could not be read/,'a restarted daemon cannot open an old seal');
});

test('Advance save, list and delete reach the Vault; a new entry needs a value',async()=>{
  const {root,layout,vault}=tempLayout();
  const open=()=>vault();
  try{
    const sealed=await sealVaultValue(vaultTransportKey(),'example-login',DUMMY);
    const {sealed:_,...plain}={...entry(),sealed};delete plain.value;
    assert.throws(()=>vaultControl({action:'vault-save',vault:plain},{layout,profile:'default',open}),/Enter a value/);
    const saved=vaultControl({action:'vault-save',vault:{...plain,sealed}},{layout,profile:'default',open});
    assert.equal(saved.saved,'example-login');
    assert.equal(JSON.stringify(saved).includes(DUMMY),false);
    assert.equal(open().entry('example-login').value,DUMMY);
    assert.equal(vaultControl({action:'vault-list'},{layout,profile:'default',open}).entries.length,1);
    assert.deepEqual(vaultControl({action:'vault-delete',vault:{name:'example-login'}},{layout,profile:'default',open}).entries,[]);
    assert.throws(()=>vaultControl({action:'vault-export'},{layout,profile:'default',open}),/Unknown Vault action/);
  }finally{fs.rmSync(root,{recursive:true,force:true})}
});

// Writes one throwaway item to the login Keychain under a test service and
// removes it. Opt in with WEBHELM_TEST_KEYCHAIN=1 on macOS.
test('macOS Keychain key store round trip',{skip:process.platform!=='darwin'||process.env.WEBHELM_TEST_KEYCHAIN!=='1'},()=>{
  assert.match(process.env.WEBHELM_VAULT_KEYCHAIN_SERVICE||'',/Test/,'use a test Keychain service');
  const id='0123456789abcdef0123456789abcdef',key=Buffer.alloc(32,7);
  try{
    keychainKeys.write(id,key);
    assert.deepEqual(keychainKeys.read(id),key);
    const ps=spawnSync('ps',['-ax','-o','command'],{encoding:'utf8'}).stdout;
    assert.equal(ps.includes(key.toString('hex')),false);
  }finally{keychainKeys.remove(id)}
  assert.equal(keychainKeys.read(id),null);
});
