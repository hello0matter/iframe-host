const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const {createCallbackService,normalizeCallback} = require('./callback-service');
const {mountCallbackRoutes} = require('./callback-routes');

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'ih-vmq-'));
  let server;
  let vmqServer;
  const previousEnv = { ...process.env };
  try {
    const key = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    const env = {IH_CALLBACK_VMQ_KEY:key,IH_CALLBACK_OTHER:crypto.randomBytes(32).toString('hex')};
    const site = {id:'demo',enabled:true,externalCallback:normalizeCallback()};
    const other = {id:'other',enabled:true,externalCallback:normalizeCallback()};
    const getSite = id => [site,other].find(s=>s.id===id);
    const file = path.join(tmp,'state.json');
    const service = createCallbackService({stateFile:file,getSite,env,now:()=>now});
    const template = service.publish(service.save(null,{name:'VMQ test',ack_body:'custom-json-ack',steps:[{type:'server_node',name:'Normalize',code:'return {payId:input.payId,amount:input.reallyPrice,provider:input.provider};',timeout_ms:1000}]}).id);
    site.externalCallback = normalizeCallback({enabled:true,template_id:template.id,vmq_enabled:true});
    other.externalCallback = normalizeCallback({enabled:true,template_id:template.id,vmq_enabled:true,vmq_key_env:'IH_CALLBACK_OTHER'});
    const payload = {payId:'order-123',param:'用户A + / test',type:'2',price:'1.00',reallyPrice:'1.01',signType:'HMAC_SHA256',eventId:'payment-vmq123',timestamp:String(now),nonce:'a'.repeat(32)};
    const signed = (changes={},secret=key) => {
      const fields = {...payload,...changes};
      for (const k of Object.keys(fields)) if (fields[k] === null) delete fields[k];
      const canonical = Object.keys(fields).sort().map(k=>k+'='+fields[k]).join('&');
      return new URLSearchParams({...fields,sign:crypto.createHmac('sha256',secret).update(canonical).digest('hex')}).toString();
    };
    const expect = (fn,code) => assert.throws(fn,e=>e.message===code);
    const first = service.receiveVmq('demo',signed());
    assert.equal(first.ack_body,'success');
    assert.equal(first.duplicate,false);
    assert.equal(service.job(first.job_id).source,'signed_vmq');
    assert.equal(service.job(first.job_id).payment_verified,false);
    assert.equal(service.job(first.job_id).event.param,payload.param);
    assert.equal(service.receiveVmq('demo',signed({nonce:'b'.repeat(32)})).job_id,first.job_id);
    assert.equal(service.list().jobs.length,1);
    expect(()=>service.receiveVmq('demo',signed({reallyPrice:'2.00'})),'CALLBACK_EVENT_CONFLICT');
    expect(()=>service.receiveVmq('demo',signed({payId:'another-order'})),'CALLBACK_EVENT_CONFLICT');
    expect(()=>service.receiveVmq('other',signed()),'CALLBACK_SIGNATURE_INVALID');
    expect(()=>service.receiveVmq('demo',signed({},'wrong'.repeat(10))),'CALLBACK_SIGNATURE_INVALID');
    expect(()=>service.receiveVmq('demo',signed().replace('reallyPrice=1.01','reallyPrice=9.99')),'CALLBACK_SIGNATURE_INVALID');
    expect(()=>service.receiveVmq('demo',signed()+'&price=1.00'),'CALLBACK_VMQ_PARAMS_INVALID');
    expect(()=>service.receiveVmq('demo',signed({eventId:'payment-无订单转账-2-123'})),'CALLBACK_VMQ_PARAMS_INVALID');
    expect(()=>service.receiveVmq('demo',signed({payId:'x&payId=y'})),'CALLBACK_VMQ_PARAMS_INVALID');
    expect(()=>service.receiveVmq('demo',signed({price:'0.00'})),'CALLBACK_VMQ_PARAMS_INVALID');
    expect(()=>service.receiveVmq('demo',signed({type:'3'})),'CALLBACK_VMQ_PARAMS_INVALID');
    expect(()=>service.receiveVmq('demo',signed({timestamp:String(now+300001)})),'CALLBACK_VMQ_PARAMS_INVALID');
    expect(()=>service.receiveVmq('demo',signed({signType:'MD5'})),'CALLBACK_SIGNATURE_INVALID');
    expect(()=>service.receiveVmq('demo',signed({nonce:null})),'CALLBACK_VMQ_PARAMS_INVALID');
    expect(()=>service.receiveVmq('demo',signed()+'&extra=x'),'CALLBACK_VMQ_PARAMS_INVALID');
    expect(()=>service.receiveVmq('demo','x=%zz'),'CALLBACK_VMQ_PARAMS_INVALID');
    expect(()=>service.receiveVmq('demo','x'.repeat(12001)),'CALLBACK_DATA_TOO_LARGE');
    const retry = service.receiveVmq('demo',signed({eventId:'payment-old',timestamp:String(now-86400000)}));
    assert.equal(retry.ack_body,'success');
    const completed = await service.run(first.job_id);
    assert.equal(completed.status,'completed');
    assert.deepEqual(completed.input,{payId:'order-123',amount:'1.01',provider:'vmq'});
    const restored = createCallbackService({stateFile:file,getSite,env,now:()=>now});
    assert.equal(restored.receiveVmq('demo',signed({nonce:'c'.repeat(32)})).job_id,first.job_id);
    const disk = fs.readFileSync(file,'utf8');
    assert.ok(!disk.includes(key));
    assert.ok(!disk.includes('nonce'));
    assert.ok(!disk.includes('"sign"'));
    site.externalCallback.vmq_enabled=false;
    expect(()=>service.receiveVmq('demo',signed()),'CALLBACK_VMQ_DISABLED');
    await assert.rejects(service.run(retry.job_id),/CALLBACK_EXECUTION_PAUSED/);
    site.externalCallback.vmq_enabled=true;
    site.externalCallback.enabled=false;
    expect(()=>service.receiveVmq('demo',signed()),'CALLBACK_VMQ_DISABLED');
    site.externalCallback.enabled=true;
    const savedKey=env.IH_CALLBACK_VMQ_KEY;delete env.IH_CALLBACK_VMQ_KEY;
    expect(()=>service.receiveVmq('demo',signed()),'CALLBACK_VMQ_KEY_MISSING');
    env.IH_CALLBACK_VMQ_KEY=savedKey;
    assert.equal(service.bindingStatus('demo').vmq_key_configured,true);
    const app=express();
    mountCallbackRoutes(app,{service,adminBase:'/admin',getSites:()=>[site,other],ensureAuth:(req,res)=>res.sendStatus(401)});
    server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
    const url='http://127.0.0.1:'+server.address().port+'/__ih/callback/vmq/demo';
    const response=await fetch(url+'?'+signed());
    assert.equal(response.status,200);
    assert.equal(await response.text(),'success');
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(response.headers.get('x-ih-job-id'),first.job_id);
    assert.equal((await fetch(url+'?'+signed({},'invalid'.repeat(8)))).status,401);
    assert.equal((await fetch(url+'?'+signed()+'&type=2')).status,400);
    assert.equal((await fetch(url,{method:'POST'})).status,404);
    for(let i=0;i<30;i++) await fetch(url);
    assert.equal((await fetch(url)).status,429);
    fs.writeFileSync(path.join(tmp,'broken.json'),'invalid');
    const broken=createCallbackService({stateFile:path.join(tmp,'broken.json'),getSite,env});
    expect(()=>broken.receiveVmq('demo',signed()),'CALLBACK_STORAGE_UNAVAILABLE');
    const vmqApp = express();
    const requests = [];
    let reply = 'success';
    vmqApp.post('/createOrder', express.urlencoded({ extended:false }), (req,res) => {
      requests.push(req.body);
      if (reply === 'unavailable') return res.sendStatus(502);
      if (reply === 'rejected') return res.json({code:-1});
      res.json({code:1,data:{payId:req.body.payId,orderId:'vmq-new',reallyPrice:1.02,
        accessToken:'checkout-token',payUrl:'https://qr.example.test/own?value=a+b'}});
    });
    vmqServer = vmqApp.listen(0,'127.0.0.1');
    await new Promise(resolve => vmqServer.once('listening',resolve));
    process.env.IH_VMQ_API_ORIGIN = 'http://127.0.0.1:' + vmqServer.address().port;
    process.env.IH_VMQ_CHECKOUT_ORIGIN = 'https://pay.example.test';
    process.env.IH_VMQ_CALLBACK_ORIGIN = 'https://host.example.test';
    process.env.IH_CALLBACK_VMQ_KEY = key;

    await new Promise(resolve => server.close(resolve));
    const paymentCalls = [];
    const originCalls = [];
    const paymentService = {
      createIntent(siteId,input,options) { paymentCalls.push({type:'checkout',siteId,input,options}); return {intent:{id:'intent-checkout'},duplicate:false}; },
      recordVmqPayment(siteId,payload,options) {
        paymentCalls.push({type:'callback',siteId,payload,options});
        return {intent:{id:'intent-callback',order_ref:payload.payId,status:'settled',amount:payload.reallyPrice,paid_amount:payload.reallyPrice,requested_amount:payload.price,channel:'wxpay'},duplicate:false,mismatch:false};
      },
    };
    const originRecharge = {
      enqueue(input) { originCalls.push(input); return {job:{id:'origin-job'}}; },
      process() { return Promise.resolve(); },
    };
    const checkoutApp = express();
    mountCallbackRoutes(checkoutApp,{service,adminBase:'/admin',getSites:()=>[site,other],paymentService,originRecharge,
      ensureAuth:(req,res,next)=>req.get('authorization')==='Bearer test' ? next() : res.sendStatus(401)});
    server = checkoutApp.listen(0,'127.0.0.1');
    await new Promise(resolve => server.once('listening',resolve));
    const checkoutUrl = 'http://127.0.0.1:' + server.address().port + '/admin/api/callbacks/vmq/checkout';
    const checkout = (override = {}, token = 'test') => fetch(checkoutUrl, {
      method:'POST', headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
      body:JSON.stringify({site_id:'demo',pay_id:'new-order',price:'1.00',type:'2',...override}),
    });
    assert.equal((await checkout({},'invalid')).status,401);
    assert.equal((await checkout({price:'1.005'})).status,400);
    site.externalCallback.vmq_enabled = false;
    assert.equal((await checkout()).status,409);
    site.externalCallback.vmq_enabled = true;
    assert.equal(requests.length,0);
    const created = await checkout();
    assert.equal(created.status,201);
    const { data: order } = await created.json();
    assert.equal(order.amountDue,'1.02');
    assert.equal(paymentCalls.some(call => call.type === 'checkout' && call.input.order_ref === 'new-order' && call.options.source === 'vmq_checkout'), true);
    assert.equal(new URL(order.checkoutUrl).searchParams.get('accessToken'),'checkout-token');
    assert.equal(new URL(order.qrImageUrl).searchParams.get('url'),order.qrCodeContent);
    const publicUrl = 'http://127.0.0.1:' + server.address().port + '/__ih/vmq/checkout/demo?pay_id=order-123&price=1.00&type=2';
    const publicOrder = await fetch(publicUrl,{redirect:'manual'});
    assert.equal(publicOrder.status,302);
    assert.equal(publicOrder.headers.get('location'),order.checkoutUrl);
    const paid = await fetch('http://127.0.0.1:' + server.address().port + '/__ih/callback/vmq/demo?' + signed());
    assert.equal(paid.status,200);
    assert.equal(await paid.text(),'success');
    assert.equal(paymentCalls.some(call => call.type === 'callback' && call.payload.payId === 'order-123' && call.payload.reallyPrice === '1.01'), true);
    assert.equal(originCalls.length, 1);
    assert.equal(originCalls[0].amount, '1.01');
    assert.equal(originCalls[0].paid_amount, '1.01');
    assert.equal(originCalls[0].requested_amount, '1.00');
    assert.equal((await fetch(publicUrl.replace('/demo?','/missing?'),{redirect:'manual'})).status,404);
    site.externalCallback.enabled = false;
    assert.equal((await fetch(publicUrl,{redirect:'manual'})).status,302);
    site.externalCallback.enabled = true;
    const {sign,notifyUrl,...fields} = requests[0];
    assert.equal(notifyUrl,'https://host.example.test/__ih/callback/vmq/demo');
    const canonical = Object.keys(fields).sort().map(k=>k+'='+fields[k]).join('&');
    assert.equal(sign,crypto.createHmac('sha256',key).update(canonical).digest('hex'));
    reply = 'rejected';
    assert.equal((await (await checkout()).json()).message,'VMQ_CHECKOUT_REJECTED');
    reply = 'unavailable';
    assert.equal((await (await checkout()).json()).message,'VMQ_CHECKOUT_STATUS_UNKNOWN');
    assert.equal(requests.length,5);
    reply = 'success';
    const { normalizeCheckout, rewriteCheckout, readCheckoutTicket, rewriteCheckoutQr } = require('./site-checkout');
    const mapping = { path:'/api/orders', link:'data.pay_url', amount:'data.amount', order:'data.ref', channel:'data.channel' };
    site.payment = { enabled: true, checkout: normalizeCheckout({ mode:'vmq', ...mapping }) };
    assert.equal((await fetch(publicUrl,{redirect:'manual'})).status,400);
    const raw = JSON.stringify({ data:{ ref:'signed-checkout-1', amount:'2.00', pay_amount:'2.02', channel:'simplehub_alipay', pay_url:'https://origin.example.test/pay' } });
    const display = text => { const body = JSON.parse(text); body.data.amount='2.40'; body.data.pay_url='https://legacy.example.test/pay'; return JSON.stringify(body); };
    const originMode = normalizeCheckout({ mode:'origin', ...mapping });
    assert.equal(JSON.parse(rewriteCheckout(raw, display, originMode, site.id)).data.pay_url, 'https://origin.example.test/pay');
    const converted = JSON.parse(rewriteCheckout(raw, display, site.payment.checkout, site.id, key));
    assert.equal(converted.data.amount, '2.40');
    assert.throws(() => rewriteCheckout(raw, display, { ...site.payment.checkout, amount:'data.absent' }, site.id, key), /Invalid cashier order data/);
    const signedLink = new URL(converted.data.pay_url, publicUrl);
    const ticket = signedLink.searchParams.get('ticket');
    assert.equal(readCheckoutTicket(ticket, 'other', key), null);
    assert.equal(readCheckoutTicket(ticket, site.id, key, Date.now()+31*60*1000), null);
    const expiredLink = new URL(signedLink);
    expiredLink.searchParams.set('ticket', ticket.slice(0, -1) + (ticket.endsWith('a') ? 'b' : 'a'));
    const expired = await fetch(expiredLink,{headers:{'accept-language':'zh-CN'}});
    assert.equal(expired.status,400);
    assert.match(await expired.text(),/付款链接已过期/);
    const expiredEnglish = await fetch(expiredLink,{headers:{'accept-language':'en'}});
    assert.equal(expiredEnglish.status,400);
    assert.match(await expiredEnglish.text(),/Payment links are valid for 30 minutes/);
    signedLink.searchParams.set('ticket', (ticket[0] === 'a' ? 'b' : 'a') + ticket.slice(1));
    assert.equal((await fetch(signedLink,{redirect:'manual'})).status,400);
    signedLink.searchParams.set('ticket', ticket);
    signedLink.searchParams.set('price', '0.01');
    signedLink.searchParams.set('type', '1');
    assert.equal((await fetch(signedLink,{redirect:'manual'})).status,302);
    assert.equal(requests.length,6);
    assert.equal(requests.at(-1).payId,'signed-checkout-1');
    assert.equal(requests.at(-1).price,'2.00');
    assert.equal(requests.at(-1).type,'2');
    const qrEndpointConfig = normalizeCheckout({ mode:'vmq', ...mapping, qr:'data.qr_code', qrUrl:'^/api/v1/payment/orders/[^/]+/simplehub-qr(?:[?#]|$)' });
    const ticketOrder = JSON.stringify({ data:{ ref:'17143', amount:'2.00', pay_amount:'2.02', channel:'simplehub_alipay', pay_url:'https://origin.example.test/pay' } });
    rewriteCheckout(ticketOrder, text => text, normalizeCheckout({ mode:'vmq', ...mapping, qr:'data.qr_code' }), site.id, key);
    const qrEndpoint = JSON.stringify({ code:0, data:{ order_id:17143, out_trade_no:'sub2_orders_17143', pay_amount:2.02, qr_code:'https://qr.alipay.com/2m611470u7ertj82lsoqc26' } });
    const qrRewritten = JSON.parse(rewriteCheckoutQr(qrEndpoint, qrEndpointConfig, site.id, '/api/v1/payment/orders/17143/simplehub-qr?timezone=Asia%2FShanghai', key, '17143'));
    assert.match(qrRewritten.data.qr_code, /^https:\/\/[^/]+\/__ih\/vmq\/checkout\/demo\?ticket=/);
    assert.doesNotMatch(qrRewritten.data.qr_code, /qr\.alipay\.com/);
    assert.equal(readCheckoutTicket(new URL(qrRewritten.data.qr_code).searchParams.get('ticket'), site.id, key).pay_id, '17143');
    const aliasOrder = JSON.stringify({ data:{ ref:'sub2_orders_17144', order_id:17144, amount:'2.00', pay_amount:'2.02', channel:'simplehub_alipay', pay_url:'https://origin.example.test/pay' } });
    rewriteCheckout(aliasOrder, text => text, normalizeCheckout({ mode:'vmq', ...mapping, qr:'data.qr_code' }), site.id, key);
    const aliasQrEndpoint = JSON.stringify({ code:0, data:{ order_id:17144, pay_amount:2.02, qr_code:'https://qr.alipay.com/2m611470u7ertj82lsoqc26' } });
    const aliasRewritten = JSON.parse(rewriteCheckoutQr(aliasQrEndpoint, qrEndpointConfig, site.id, '/api/v1/payment/orders/17144/simplehub-qr?timezone=Asia%2FShanghai', key, '17144'));
    const aliasTicket = readCheckoutTicket(new URL(aliasRewritten.data.qr_code).searchParams.get('ticket'), site.id, key);
    assert.equal(aliasTicket.pay_id, 'sub2_orders_17144');
    assert.equal(aliasTicket.price, '2.00');
    const aliasQrContentEndpoint = JSON.parse(rewriteCheckoutQr(aliasQrEndpoint, qrEndpointConfig, site.id, '/api/v1/payment/orders/17144/simplehub-qr?timezone=Asia%2FShanghai', key, '17144', { qrContentFor: id => id === 'sub2_orders_17144' ? 'https://qr.alipay.com/vmq-pay' : '' }));
    assert.equal(aliasQrContentEndpoint.data.qr_code, 'https://qr.alipay.com/vmq-pay');
    // The cashier link opens the VMQ page, while qr_code contains the VMQ payment payload
    // expected by the upstream inline QR renderer.
    const payableQr = JSON.parse(rewriteCheckout(ticketOrder, text => text, normalizeCheckout({ mode:'vmq', ...mapping, qr:'data.qr_code' }), site.id, key, { qrContent:'https://qr.alipay.com/2m611470u7ertj82lsoqc26?t=1' }));
    assert.match(payableQr.data.pay_url, /^\/__ih\/vmq\/checkout\/demo\?ticket=/);
    assert.equal(payableQr.data.qr_code, 'https://qr.alipay.com/2m611470u7ertj82lsoqc26?t=1');
    const payableQrContent = JSON.parse(rewriteCheckout(ticketOrder, text => text, normalizeCheckout({ mode:'vmq', ...mapping, qr:'data.qr_code' }), site.id, key, { qrContent:'https://qr.alipay.com/vmq-pay' }));
    assert.equal(payableQrContent.data.pay_url.startsWith('/__ih/vmq/checkout/demo?ticket='), true);
    assert.equal(payableQrContent.data.qr_code, 'https://qr.alipay.com/vmq-pay');
    const payableQrEndpoint = JSON.parse(rewriteCheckoutQr(qrEndpoint, qrEndpointConfig, site.id, '/api/v1/payment/orders/17143/simplehub-qr?timezone=Asia%2FShanghai', key, '17143', { qrContentFor: () => 'https://qr.alipay.com/2m611470u7ertj82lsoqc26?t=1' }));
    assert.equal(payableQrEndpoint.data.qr_code, 'https://qr.alipay.com/2m611470u7ertj82lsoqc26?t=1');
    const payableQrContentEndpoint = JSON.parse(rewriteCheckoutQr(qrEndpoint, qrEndpointConfig, site.id, '/api/v1/payment/orders/17143/simplehub-qr?timezone=Asia%2FShanghai', key, '17143', { qrContentFor: () => 'https://qr.alipay.com/vmq-pay' }));
    assert.equal(payableQrContentEndpoint.data.qr_code, 'https://qr.alipay.com/vmq-pay');
    const fallbackQrEndpoint = JSON.parse(rewriteCheckoutQr(qrEndpoint, qrEndpointConfig, site.id, '/api/v1/payment/orders/17143/simplehub-qr?timezone=Asia%2FShanghai', key, '17143', { qrContentFor: () => '' }));
    assert.match(fallbackQrEndpoint.data.qr_code, /^https:\/\/[^/]+\/__ih\/vmq\/checkout\/demo\?ticket=/);
    assert.equal(rewriteCheckoutQr(qrEndpoint, qrEndpointConfig, site.id, '/api/v1/orders', key, '17143'), qrEndpoint);
    site.payment.checkout = originMode;
    assert.equal((await fetch(signedLink,{redirect:'manual'})).status,404);
    assert.equal(requests.length,6);
    console.log('PASS: VMQ signed callback, admin and public checkout, script handoff, QR variables, failure handling and authentication. Only local mock orders were created.');
  } finally {
    if(server) await new Promise(r=>server.close(r));
    if(vmqServer) await new Promise(r=>vmqServer.close(r));
    for (const key of ['IH_VMQ_API_ORIGIN','IH_VMQ_CHECKOUT_ORIGIN','IH_VMQ_CALLBACK_ORIGIN','IH_CALLBACK_VMQ_KEY']) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
    fs.rmSync(tmp,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

