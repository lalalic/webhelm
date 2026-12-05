import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
const src=p=>fs.readFileSync(fileURLToPath(new URL(p,import.meta.url)),'utf8');
test('Extension refresh stages files and reloads its worker without parking browser Tabs',()=>{
 const helper=src('../../crates/core/src/bin/support/extension_upgrade.rs');
 const selector=src('../../runtime/engine-selection.mjs');
 const core=src('../../crates/core/src/session/extension.rs');
 assert.match(helper,/stageExtension/);
 assert.match(helper,/reload_installed\(\)/);
 assert.match(helper,/verify_reloaded\(expected\)/);
 assert.doesNotMatch(helper,/\bParking\b|extension_parking|Extensions\.loadUnpacked|\.load\(&dir\)|tabs\.update|idleUrl/);
 assert.doesNotMatch(selector,/preflightSilentUpgrade|checkSilentUpgradeTabs/);
 assert.match(core,/chrome\.runtime\.reload\(\)/);
});


test('independent Extension update does not invoke Runtime hot replacement',()=>{
 const selector=src('../../runtime/engine-selection.mjs');
 const start=selector.indexOf('export async function updateExtension(');
 const end=selector.indexOf('export async function switchEngine(',start);
 const body=selector.slice(start,end);
 assert.ok(start>=0&&end>start);
 assert.doesNotMatch(body,/switchEngine\(|upgrade-prepare|upgrade-commit|preflightSilentUpgrade|Parking/);
 assert.match(body,/reloadAndVerify/);
 assert.match(body,/writeExtensionChoice/);
});

test('Extension updates use direct reload without manifest refresh or browser Tab creation',()=>{
 const helper=src('../../runtime/extension-direct-update.mjs');
 assert.match(helper,/chrome\.runtime\.reload\(\)/);
 assert.doesNotMatch(helper,/Extensions\.loadUnpacked|Target\.createTarget|Target\.activateTarget|ServiceWorker\.startWorker/);
});
