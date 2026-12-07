import assert from 'node:assert/strict';
import {stageExtension,EXTENSION_ID} from '../../runtime/extension-manager.mjs';

export async function runLocaleScenario({attach, cdp, evaluate, first, locale, request, waitFor}) {
    const zh=locale==='zh-CN';
    const nav=await request({op:'exec',session_id:first.session_id,code:"await goto_url('data:text/html,%3Ctitle%3ELocale%20test%3C%2Ftitle%3E')"});
    assert.equal(nav.ok,true);
    const target=await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/popup.html`});
    const sid=await attach(target.targetId);
    await waitFor(()=>evaluate(sid,`document.querySelector('.workspace-title button svg')!==null && !document.querySelector('.workspace-title button').disabled`),'localized clear icon and active session');
    const state=await evaluate(sid,`({locale:chrome.i18n.getUILanguage(),lang:document.documentElement.lang,heading:document.querySelector('.keepalive-heading strong').textContent,clear:document.querySelector('.workspace-title button').getAttribute('aria-label'),stats:document.querySelector('.workspace-details').textContent,icon:!!document.querySelector('.workspace-title button svg'),text:document.querySelector('.workspace-title button').textContent})`);
    console.log('LOCALIZED POPUP',JSON.stringify(state));
    assert.equal(state.heading,zh?'保活站点':'Keep Alive Sites');
    assert.equal(state.lang,zh?'zh-CN':'en');
    assert.equal(state.clear,zh?'清理会话':'Clear sessions');
    assert.equal(state.text,'');assert.equal(state.icon,true);
    assert.match(state.stats,zh?/1 个会话/:/1 session/);
    await evaluate(sid,"document.querySelector('.workspace-title button').click()");
    assert.match(await evaluate(sid,"document.querySelector('#confirm-text').textContent"),zh?/停止“WebHelm”中的所有会话/:/Stop all sessions in "WebHelm"/);
    await evaluate(sid,"document.getElementById('cancel').click()");
    assert.equal((await request({op:'list'})).session_count,1);
    const advance=await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/actions.html`});
    const advanceSid=await attach(advance.targetId);
    await waitFor(()=>evaluate(advanceSid,`document.readyState==='complete' && document.getElementById('usage-tab')?.textContent===${JSON.stringify(zh?'用量':'Usage')}`),'localized Advance loaded');
    assert.equal(await evaluate(advanceSid,"document.getElementById('usage-tab').textContent"),zh?'用量':'Usage');
    assert.equal(await evaluate(advanceSid,"document.getElementById('topup').textContent"),zh?'充值':'Top up');
    assert.equal(await evaluate(advanceSid,"document.getElementById('pay').textContent"),zh?'充值':'Top up');
    assert.equal(await evaluate(advanceSid,"document.querySelector('.wallet-label').textContent"),zh?'官方 Actions：':'Official Actions:');
    assert.match(await evaluate(advanceSid,"document.querySelector('[data-i18n=payment_note]').textContent"),zh?/仅限官方 Actions/:/^Official Actions only:/);
    assert.equal(await evaluate(advanceSid,"document.getElementById('search').placeholder"),zh?'搜索平台和操作':'Search platforms and actions');
    console.log('OFFICIAL TOPUP LABEL PASS',zh?'zh-CN':'en');
    if(process.env.WEBHELM_I18N_ADVANCE_ONLY==='1'){
      await request({op:'stop',session_id:first.session_id});
      return;
    }
    const idle=await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/helm.html?workspace=I18n&role=idle`});
    const idleSid=await attach(idle.targetId);
    await waitFor(()=>evaluate(idleSid,`document.title==='WebHelm · Idle' && document.getElementById('reserve-heading')?.textContent===${JSON.stringify(zh?'预订广告位':'Reserve ad space')}`),'localized ad page loaded');
    assert.equal(await evaluate(idleSid,"document.getElementById('reserve-heading').textContent"),zh?'预订广告位':'Reserve ad space');
    assert.equal(await evaluate(idleSid,"document.title"),'WebHelm · Idle');
    const placement=await evaluate(idleSid,`({asset:chrome.i18n.getMessage('placeholder_asset'),alt:chrome.i18n.getMessage('promote_alt')})`);
    assert.equal(placement.asset,zh?'ad-placeholder-zh.svg':'ad-placeholder.svg');
    assert.match(placement.alt,zh?/你浏览，Agent 完成任务。/:/You browse\. Agents deliver\./);
    const svg=await evaluate(idleSid,`fetch(chrome.runtime.getURL(chrome.i18n.getMessage('placeholder_asset'))).then(r=>r.text())`);
    assert.ok(svg.includes(zh?'你浏览，Agent 完成任务。':'You browse. Agents deliver.'));
    console.log('LOCALIZED PROMOTION PASS',placement.asset);

    await request({op:'stop',session_id:first.session_id});
    console.log('I18N E2E PASS',locale||'default');
  }
