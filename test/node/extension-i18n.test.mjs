import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {t,localizePage,localizeError} from '../../runtime/extension/i18n.mjs';

const dir=new URL('../../runtime/extension/',import.meta.url);
const read=file=>readFileSync(new URL(file,dir),'utf8');
const en=JSON.parse(read('_locales/en/messages.json'));
const zh=JSON.parse(read('_locales/zh_CN/messages.json'));
function resolve(catalog,key,values=[]){
  const row=catalog[key];if(!row)return '';
  return row.message.replace(/\$([A-Z0-9_]+)\$/gi,(_,name)=>{
    const index=Number(row.placeholders[name.toLowerCase()].content.slice(1))-1;
    return values[index]??'';
  });
}
test('locale catalogs cover the exact extension UI keys and placeholder shapes',()=>{
  assert.deepEqual(Object.keys(en).sort(),Object.keys(zh).sort());
  assert.equal(JSON.parse(read('manifest.json')).default_locale,'en');
  for(const key of Object.keys(en)){
    assert.ok(en[key].message&&zh[key].message,key);
    assert.deepEqual(en[key].placeholders,zh[key].placeholders,key);
  }
  for(const file of readdirSync(dir).filter(x=>/\.(mjs|html)$/.test(x))){
    const source=read(file);
    for(const match of source.matchAll(/\bt\("([a-z_]+)","((?:[^"\\]|\\.)*)"/g)){
      assert.ok(en[match[1]],file+': '+match[1]);
      const args=Array.from({length:9},(_,i)=>String(i+1));
      const fallback=JSON.parse('"'+match[2]+'"');
      assert.equal(resolve(en,match[1],args),t(match[1],fallback,...args),file+': '+match[1]);
    }
    for(const match of source.matchAll(/data-i18n(?:-[a-z-]+)?="([a-z_]+)"/g))
      assert.ok(en[match[1]],file+': '+match[1]);
  }
});
test('Chinese UI translation, reordered arguments, accessible attributes and diagnostic fallback',()=>{
  const old=globalThis.chrome;
  globalThis.chrome={i18n:{getUILanguage:()=>'zh-CN',getMessage:(key,values)=>resolve(zh,key,values)}};
  try{
    assert.equal(t('platform_count','$1 of $2 platforms',3,5),'共 5 个平台，显示 3 个');
    assert.equal(t('stop_workspace','fallback','WebHelm'),'停止“WebHelm”中的所有会话？其他工作区不受影响。');
    assert.equal(localizeError('WebHelm daemon is not responding'),'WebHelm 后台服务未响应');
    assert.equal(localizeError('Third-party diagnostics'),'Third-party diagnostics');
    const el={dataset:{i18n:'keep_alive'},textContent:'Keep Alive Sites',attrs:{'data-i18n-aria-label':'clear_sessions','aria-label':'Clear sessions'},getAttribute(k){return this.attrs[k]},setAttribute(k,v){this.attrs[k]=v}};
    const doc={documentElement:{lang:'en'},querySelectorAll(s){return ['[data-i18n]','[data-i18n-aria-label]'].includes(s)?[el]:[]}};
    localizePage(doc);
    assert.equal(doc.documentElement.lang,'zh-CN');assert.equal(el.textContent,'保活站点');assert.equal(el.attrs['aria-label'],'清理会话');
  }finally{if(old===undefined)delete globalThis.chrome;else globalThis.chrome=old}
});
