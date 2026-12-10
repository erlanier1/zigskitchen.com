import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {once} from 'node:events';
import {catalog} from './orders.mjs';

test('checkout to verified webhook confirmation, retries and fail-closed gates',async()=>{
  const saved={...process.env}, realFetch=globalThis.fetch;
  Object.assign(process.env,{PORT:'0',DATABASE_PATH:':memory:',SITE_ORIGIN:'https://zigskitchen.com',STRIPE_MODE:'test',ORDERS_ENABLED:'true',STRIPE_SECRET_KEY:'sk_test_fixture',STRIPE_WEBHOOK_SECRET:'whsec_fixture',DELIVERY_ZIPS:'20774',PICKUP_DETAILS:'Fixture location and hours',REFUND_POLICY:'Fixture refund terms',POLICY_VERSION:'fixture-v1',TAX_MODE:'none-confirmed',BUSINESS_PHONE_VERIFIED:'true',RESEND_API_KEY:'fixture',CONFIRMATION_FROM:'test@example.com',MERCHANT_EMAIL:'merchant@example.com'});
  for(const k of Object.keys(catalog))process.env[`TEST_PRODUCT_${k.toUpperCase()}`]=`prod_test_${k}`;
  process.env.TAX_MODE='automatic';
  let session, sentParams, customerParams, serial=0;
  globalThis.fetch=async(url,options={})=>{
    if(!String(url).startsWith('https://api.stripe.com/'))return realFetch(url,options);
    const u=new URL(url);let response;
    if(u.pathname.startsWith('/v1/products/'))response={active:true,livemode:false};
    else if(u.pathname==='/v1/prices'){const product=u.searchParams.get('product'),k=Object.keys(catalog).find(k=>product===`prod_test_${k}`);response={data:[{id:`price_${k}`,active:true,type:'one_time',currency:'usd',unit_amount:catalog[k].amount,livemode:false,product,billing_scheme:'per_unit'}],has_more:false};}
    else if(u.pathname==='/v1/customers'){customerParams=new URLSearchParams(options.body);response={id:'cus_fixture'};}
    else if(options.method==='POST'){
      sentParams=new URLSearchParams(options.body);const id=`cs_test_${String(++serial).padStart(30,'0')}`;
      const lines=[];for(let n=0;sentParams.has(`line_items[${n}][price]`);n++){const k=sentParams.get(`line_items[${n}][price]`).slice(6);lines.push({quantity:Number(sentParams.get(`line_items[${n}][quantity]`)),price:{product:`prod_test_${k}`,currency:'usd',unit_amount:catalog[k].amount}});}
      session={id,url:`https://checkout.stripe.com/c/pay/${id}`,livemode:false,metadata:{order_id:sentParams.get('metadata[order_id]')},client_reference_id:sentParams.get('client_reference_id'),currency:'usd',mode:'payment',status:'complete',payment_status:'paid',amount_subtotal:lines.reduce((n,l)=>n+l.quantity*l.price.unit_amount,0),line_items:{data:lines,has_more:false}};session.amount_total=session.amount_subtotal;response=session;
    }else response=session;
    return new Response(JSON.stringify(response),{status:200,headers:{'Content-Type':'application/json'}});
  };
  const {server,db}=await import('./http.mjs');await once(server,'listening');const base=`http://127.0.0.1:${server.address().port}`;
  const call=(path,options)=>realFetch(base+path,options);
  const input={quantities:{jerk:2,smoked:1,ribs:1},fulfillment:'delivery',date:'2026-12-24',name:'Test Customer',email:'customer@example.com',phone:'301-555-0100',policyAccepted:true,address:{line1:'123 Fixture St',city:'Fixture',state:'MD',postal_code:'20774'},amount:1};
  const checkout=()=>call('/api/checkout',{method:'POST',headers:{Origin:'https://zigskitchen.com','Content-Type':'application/json'},body:JSON.stringify(input)});
  async function webhook(id='evt_fixture',signature=true){const raw=JSON.stringify({id,livemode:false,type:'checkout.session.completed',data:{object:{id:session.id}}});const t=String(Math.floor(Date.now()/1000));const sig=createHmac('sha256','whsec_fixture').update(`${t}.${raw}`).digest('hex');return call('/api/webhook',{method:'POST',headers:{'Stripe-Signature':signature?`t=${t},v1=${sig}`:'bad'},body:raw});}
  try{
    assert.equal((await (await call('/api/config')).json()).enabled,true);
    assert.equal((await checkout()).status,200);assert.equal(session.amount_total,57500);assert.equal(sentParams.get('line_items[3][quantity]'),'1');assert.equal(sentParams.get('line_items[3][price]'),'price_delivery');assert.equal(sentParams.get('payment_intent_data[shipping][address][postal_code]'),'20774');
    assert.equal(sentParams.get('customer'),'cus_fixture');assert.equal(sentParams.has('customer_email'),false);assert.equal(customerParams.get('shipping[address][postal_code]'),'20774');assert.equal(sentParams.get('automatic_tax[enabled]'),'true');
    assert.deepEqual(await (await call(`/api/order?session_id=${session.id}`)).json(),{status:'pending'});
    assert.equal((await webhook('evt_bad',false)).status,400);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM orders WHERE state='paid'").get().n,0);
    const total=session.amount_subtotal;session.amount_subtotal=1;assert.equal((await webhook('evt_wrong')).status,400);session.amount_subtotal=total;
    session.payment_status='unpaid';assert.equal((await webhook('evt_unpaid')).status,200);assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox').get().n,0);session.payment_status='paid';
    assert.equal((await webhook()).status,200);assert.equal((await webhook()).status,200);assert.equal((await webhook('evt_same_session')).status,200);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox').get().n,2);
    const confirmed=await (await call(`/api/order?session_id=${session.id}`)).json();assert.equal(confirmed.status,'paid');assert.equal(confirmed.date,'2026-12-24');assert.equal(confirmed.email,undefined);
    input.fulfillment='pickup';input.date='2026-12-23';assert.equal((await checkout()).status,200);assert.equal(session.amount_total,55000);assert.equal(sentParams.get('line_items[3][price]'),'price_pickup');assert.equal(sentParams.has('payment_intent_data[shipping][address][postal_code]'),false);assert.equal((await webhook('evt_pickup')).status,200);
    process.env.ORDERS_ENABLED='false';assert.equal((await checkout()).status,503);
    assert.equal((await call('/api/checkout',{method:'POST',headers:{Origin:'https://attacker.test'},body:'{}'})).status,403);
  }finally{await new Promise(resolve=>server.close(resolve));db.close();globalThis.fetch=realFetch;for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved);}
});
