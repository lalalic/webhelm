import test from 'node:test';
import assert from 'node:assert/strict';
import {BASE,LEGACY_BASE,LIVE_RECEIPT_PUBLIC_KEY,LIVE_PAYMENTS_CONFIGURED,productionBilling} from '../../runtime/extension/commerce-config.mjs';

test('production signer and endpoints are independently configured',()=>{
 assert.equal(Buffer.from(LIVE_RECEIPT_PUBLIC_KEY,'base64').length,32);
 assert.equal(LIVE_PAYMENTS_CONFIGURED,true);
 assert.match(BASE,/webhelm-commerce-production/);
 assert.match(LEGACY_BASE,/webhelm-commerce-v2-staging/);
 assert.notEqual(BASE,LEGACY_BASE);
});
test('checkout stays disabled unless verified production service enables live mode',()=>{
 for(const health of [null,{}, {billingEnabled:true,paymentMode:'test',environment:'staging'}, {billingEnabled:false,paymentMode:'live',environment:'production'},{billingEnabled:true,paymentMode:'test',environment:'production'},{billingEnabled:true,paymentMode:'live',environment:'staging'}])assert.equal(productionBilling(health),false);
 assert.equal(productionBilling({billingEnabled:true,paymentMode:'live',environment:'production'}),true);
});
