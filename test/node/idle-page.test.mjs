import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';

const extensionDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../runtime/extension');
const html = readFileSync(path.join(extensionDir, 'helm.html'), 'utf8');
const page = readFileSync(path.join(extensionDir, 'workspace-page.mjs'), 'utf8');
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
  vm.runInNewContext(page, {document, location, URLSearchParams}, {timeout: 1000});
  return {title: document.title, values: Object.fromEntries([...elements].map(([key, value]) => [key, value.textContent]))};
}

test('idle page contains only accessible advertising and placeholder', () => {
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<main aria-labelledby="sponsor-title">/);
  assert.match(html, /data-empty="true"/);
  assert.match(html, /viewport/);
  for (const id of ['sponsor-title','sponsor-body','sponsor-link','sponsor-card','sponsor-label']) assert.match(html,new RegExp(`id="${id}"`));
  for(const id of ['workspace-name','status-label','description','help-text','credits-entry','sponsor-opt-out']) assert.doesNotMatch(html,new RegExp(`id="${id}"`));
  const popup=readFileSync(path.join(extensionDir,'popup.html'),'utf8');
  assert.match(popup,/id="sponsor-opt-out"/);
  assert.match(popup,/href="actions.html"/);
  assert.match(popup,/href="commerce.html"/);
  assert.doesNotMatch(page, /innerHTML|document\.write/);
});

test('v2 idle sponsor requires visibility and opt-out; payment is a first-party explicit link',()=>{
 const sponsor=readFileSync(path.join(extensionDir,'idle-commerce.mjs'),'utf8');
 const config=readFileSync(path.join(extensionDir,'commerce-config.mjs'),'utf8');
 assert.match(sponsor,/webhelm\.adsOptOut/);
 assert.match(sponsor,/visibilityState!=="visible"/);
 assert.match(sponsor,/chrome\.runtime\.getURL\("advertise\.html"\)/);
 assert.match(sponsor,/placeholder\(\)/);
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
  vm.runInNewContext(page,{document,location,URLSearchParams},{timeout:1000});
  assert.equal(document.title,'__BW_TAB_75__');
});
