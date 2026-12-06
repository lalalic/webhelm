import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {t,localizePage} from '../../runtime/extension/i18n.mjs';

const extensionDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../runtime/extension');
const html = readFileSync(path.join(extensionDir, 'helm.html'), 'utf8');
const page = readFileSync(path.join(extensionDir, 'workspace-page.mjs'), 'utf8').replace(/^import[^\n]+\n/,'');
const ids = ['workspace-name', 'status-label', 'description', 'help-text', 'sponsor-image', 'sponsor-title', 'sponsor-body', 'sponsor-link', 'sponsor-card', 'sponsor-setting', 'sponsor-opt-out'];

function evaluate(query) {
  const elements = new Map(ids.map(id => [id, {textContent: ''}]));
  const document = {
    title: '',
    getElementById(id) {
      assert.ok(elements.has(id), `Unknown element: ${id}`);
      return elements.get(id);
    },
  };
  const location = new URL('chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/helm.html' + query);
  vm.runInNewContext(page, {document, location, URLSearchParams,t,localizePage:()=>{},initializeIdleLocale:()=>Promise.resolve()}, {timeout: 1000});
  return {title: document.title, values: Object.fromEntries([...elements].map(([key, value]) => [key, value.textContent]))};
}

test('idle page contains a single image hyperlink without campaign editing or text card', () => {
 assert.match(html, /<main aria-label="Sponsored placement"[^>]*>/);
 assert.match(html, /<a id="sponsor-link" hidden rel="noreferrer"/);
 assert.match(html, /<img id="sponsor-image"/);
 assert.doesNotMatch(html, /<dialog\b/);
 assert.doesNotMatch(html,/id="reserve-panel"|id="upload-ad"|id="pay"|id="image-file"|id="destination"/);
 assert.doesNotMatch(html,/target="_blank"|id="sponsor-title"|id="sponsor-body"|id="sponsor-opt-out"/);
 const popup=readFileSync(path.join(extensionDir,'popup.html'),'utf8');
 assert.match(popup,/href="actions.html" target="_blank"[^>]*>Advance</);
 assert.doesNotMatch(popup,/sponsor-opt-out|commerce.html|Marketplace/);
 const advance=readFileSync(path.join(extensionDir,'actions.html'),'utf8');
 assert.match(advance,/id="balance"/);assert.match(advance,/id="topup"/);assert.match(advance,/id="usage-tab"/);
 assert.doesNotMatch(advance,/Marketplace|commerce.html/);
 for(const id of ["sponsor-tab","sponsor-panel","reserve-panel","upload-ad","image-file","pay"])assert.match(advance,new RegExp('id="'+id+'"'));
});
test('idle sponsor requires visible idle tab and uses direct same-tab image link',()=>{
 const sponsor=readFileSync(path.join(extensionDir,'idle-commerce.mjs'),'utf8');
 const config=readFileSync(path.join(extensionDir,'commerce-config.mjs'),'utf8');
 assert.doesNotMatch(sponsor,/adsOptOut|advertise.html|tabs.create|window.open/);
 assert.match(sponsor,/visibilityState==="visible"/);
 assert.match(sponsor,/!visible\(\)\|\|link.hidden/);
 assert.match(sponsor,/sponsor\?\.imageUrl/);
 assert.match(sponsor,/link.href=destination/);
 assert.doesNotMatch(sponsor,/showModal|reserve-dialog/);
 assert.doesNotMatch(sponsor,/draft|previewing|checkout|encodeAdUpload|campaignQuote/);
 const editor=readFileSync(path.join(extensionDir,"sponsor.mjs"),"utf8");
 assert.match(editor,/image.src=draft.url/);assert.match(editor,/ads\("checkout",/);assert.doesNotMatch(editor,/ads.displayed|ads.identity|ads\("assign"/);
 assert.match(config,/credentials:"omit"/);
 assert.doesNotMatch(sponsor,/innerHTML|document\.write/);
});
test('idle URL displays workspace and status without a slot or false daemon health', () => {
  const result = evaluate('?workspace=Harness&role=idle');
  assert.equal(result.title, 'WebHelm · Idle');
  assert.equal(result.values['workspace-name'], 'Harness');
  assert.match(result.values['status-label'], /Idle/);
  assert.match(result.values.description, /reused automatically/);
  assert.match(result.values['help-text'], /not daemon connectivity/);
});

test('lease URL preserves the exact existing tab identity title contract', () => {
  const result = evaluate('?workspace=Harness&role=lease&tabId=483');
  assert.equal(result.title, '__WEBHELM_TAB_483__');
  assert.equal(result.values['status-label'], 'Reserved for a task');
});

test('missing or invalid parameters are never shown as idle or daemon ready', () => {
  const wakeup = evaluate('?webhelm_wakeup=1');
  assert.equal(wakeup.title, 'WebHelm');
  assert.equal(wakeup.values['workspace-name'], 'Not assigned');
  assert.equal(wakeup.values['status-label'], '');
  const malformed = evaluate('?workspace=Harness&role=lease&tabId=hi');
  assert.equal(malformed.title, 'WebHelm');
});

test('workspace query is rendered as text, not injected as HTML', () => {
  const attack = '<img src=x onerror=alert(1)>';
  const result = evaluate('?workspace=' + encodeURIComponent(attack) + '&role=idle');
  assert.equal(result.values['workspace-name'], attack);
  assert.match(result.values['status-label'], /Idle/);
  assert.doesNotMatch(page, /innerHTML/);
});

test('legacy workspace.html still preserves existing lease identity',()=>{
  const elements = new Map(ids.map(id=>[id,{textContent:''}]));
  const document = {title:'',getElementById:id=>elements.get(id)};
  const location = new URL('chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/workspace.html?workspace=Harness&role=lease&tabId=75');
  vm.runInNewContext(page,{document,location,URLSearchParams,t,localizePage:()=>{},initializeIdleLocale:()=>Promise.resolve()},{timeout:1000});
  assert.equal(document.title,'__BW_TAB_75__');
});

test('Idle usage displays both ratios, preserves zero and retries unavailable global data',()=>{
 for(const id of ['local-today','local-total','total-calls','total-users'])assert.match(html,new RegExp('id="'+id+'">—'));
 const sponsor=readFileSync(path.join(extensionDir,'idle-commerce.mjs'),'utf8');
 assert.match(sponsor,/idleMessage\("stats.local"\)/);
 assert.match(sponsor,/Number.isSafeInteger\(value\)&&value>=0/);
 assert.match(sponsor,/stats\?60000:15000/);
 assert.doesNotMatch(sponsor,/hidden=!stats|hidden=!visible\(\)/);
 assert.match(sponsor,/stopRefresh\(\);void refreshStats\(\);\s*if\(!visible\(\)\)/);
});
