import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {deviceNode,releaseNode} from '../../runtime/device-node.mjs';

test('device Node resolves by working capabilities, not version metadata',t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'wh-device-node-'));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const node=deviceNode({home});
 assert.ok(path.isAbsolute(node));
 execFileSync(node,['-e','new (require("node:sqlite").DatabaseSync)(":memory:").close()'],{stdio:'ignore'});
 const release=path.join(home,'release');
 fs.mkdirSync(release);
 fs.writeFileSync(path.join(release,'bundle-manifest.json'),JSON.stringify({node_mode:'device',node:'device'}));
 assert.equal(releaseNode(release,{home}),node);
 assert.equal(fs.existsSync(path.join(release,'bin/node')),false);
});
