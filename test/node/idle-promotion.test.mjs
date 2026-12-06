import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../../',import.meta.url));
const read=name=>fs.readFileSync(root+name,'utf8');
test('localized Idle banners use the published slogan, matching assets, and accessible descriptions',()=>{
 for(const [lang,readme,asset] of [['en','README.md','ad-placeholder.svg'],['zh_CN','README.zh-CN.md','ad-placeholder-zh.svg']]){
  const messages=JSON.parse(read('runtime/extension/_locales/'+lang+'/messages.json'));
  const banner=read('runtime/extension/'+asset);
  const slogan=read(readme).match(/^\*\*(.+)\*\*$/m)[1];
  assert.equal(messages.placeholder_asset.message,asset);
  assert.ok(messages.promote_alt.message.includes(slogan));
  assert.ok(banner.includes('<title id="title">'+slogan+'</title>'));
  assert.match(banner,/aria-labelledby="title desc"/);
  assert.match(banner,/viewBox="0 0 840 340"/);
  assert.doesNotMatch(banner,/Mission-first agents work/);
 }
});
