import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {catalog,CUTOFF,validate,verifySignature,resolvePrices} from './orders.mjs';

const env=process.env, live=env.STRIPE_MODE==='live';
const origin=env.SITE_ORIGIN||'http://localhost:8787';
const config={deliveryZips:(env.DELIVERY_ZIPS||'').split(',').filter(Boolean),pickupDetails:env.PICKUP_DETAILS||'',refundPolicy:env.REFUND_POLICY||'',policyVersion:env.POLICY_VERSION||'',taxMode:env.TAX_MODE||''};
const products=Object.fromEntries(Object.entries(catalog).map(([k,v])=>[k,live?v.product:env[`TEST_PRODUCT_${k.toUpperCase()}`]]));
function ready(){
  return env.ORDERS_ENABLED==='true' && (!live||env.LIVE_LAUNCH_APPROVED==='true') &&
    (env.STRIPE_SECRET_KEY||'').startsWith(live?'sk_live_':'sk_test_') &&
    env.STRIPE_WEBHOOK_SECRET && Object.values(products).every(v=>/^prod_\w+$/.test(v||'')) &&
    config.deliveryZips.length>0 && config.pickupDetails && config.refundPolicy && config.policyVersion &&
    ['automatic','none-confirmed'].includes(config.taxMode) && env.BUSINESS_PHONE_VERIFIED==='true' &&
    env.RESEND_API_KEY && env.CONFIRMATION_FROM && env.MERCHANT_EMAIL;
}
const db=new DatabaseSync(env.DATABASE_PATH||'server/orders.sqlite');
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, data TEXT NOT NULL, session TEXT UNIQUE, state TEXT NOT NULL DEFAULT 'pending', total INTEGER NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, recipient TEXT NOT NULL, body TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0);`);
async function stripe(method,path,params,key){
  const r=await fetch(`https://api.stripe.com/v1${path}`,{method,headers:{Authorization:`Bearer ${env.STRIPE_SECRET_KEY}`,'Stripe-Version':'2026-11-18.endive',...(params?{'Content-Type':'application/x-www-form-urlencoded'}:{}),...(key?{'Idempotency-Key':key}:{})},body:params?.toString(),signal:AbortSignal.timeout(20000)});
  const data=await r.json(); if(!r.ok) throw Error('Payment service unavailable. Please try again.'); return data;
}
async function sendMail(){
  if(!env.RESEND_API_KEY) return;
  for(const row of db.prepare('SELECT * FROM outbox WHERE sent=0 LIMIT 20').all()) {
    try{
      const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${env.RESEND_API_KEY}`,'Content-Type':'application/json','Idempotency-Key':row.id},body:JSON.stringify({from:env.CONFIRMATION_FROM,to:[row.recipient],subject:"Zig's Kitchen Christmas order confirmed",text:row.body}),signal:AbortSignal.timeout(15000)});
      if(r.ok) db.prepare('UPDATE outbox SET sent=1 WHERE id=?').run(row.id);
    }catch { console.error('Confirmation delivery pending'); }
  }
}
let mailing=false;
setInterval(async()=>{if(mailing)return; mailing=true;try{await sendMail();}finally{mailing=false;}},15000).unref();
const limits=new Map();
function limit(ip){
  const now=Date.now();
  for(const [key,v] of limits) if(now-v.start>60000) limits.delete(key);
  const entry=limits.get(ip)||{start:now,count:0}; entry.count++; limits.set(ip,entry);
  if(entry.count>20) throw Error('Too many requests. Please wait a minute.');
}
async function body(req){let bytes=0,chunks=[];for await(const c of req){bytes+=c.length;if(bytes>16384)throw Error('Request too large');chunks.push(c);}return Buffer.concat(chunks).toString('utf8');}
const server=createServer(async(req,res)=>{
  res.setHeader('Access-Control-Allow-Origin',origin); res.setHeader('Vary','Origin');
  res.setHeader('Access-Control-Allow-Headers','Content-Type');res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
  const reply=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
  try{
    const url=new URL(req.url,'http://localhost');
    if(req.method==='OPTIONS') return reply(204,{});
    if(url.pathname==='/api/config'&&req.method==='GET')return reply(200,{enabled:!!ready()&&Date.now()<CUTOFF-31*60000,testMode:!live,catalog:Object.fromEntries(Object.entries(catalog).map(([k,{product,...item}])=>[k,item])),...config,cutoff:'December 20, 2026, 11:59 p.m. Eastern',checkoutCloses:'December 20, 2026, 11:29 p.m. Eastern'});
    if(url.pathname==='/api/checkout'&&req.method==='POST'){
      if(req.headers.origin!==origin)return reply(403,{error:'Invalid origin'});
      limit(req.socket.remoteAddress);
      if(!ready())return reply(503,{error:'Ordering is not open yet. Payment setup and policies are being verified.'});
      const order={...validate(JSON.parse(await body(req)),config),pickupDetails:config.pickupDetails,refundPolicy:config.refundPolicy};
      const prices=await resolvePrices(stripe,products,live);
      const id=randomUUID(), items=Object.entries(order.quantities).filter(([,q])=>q>0).map(([key,quantity])=>({key,quantity}));
      items.push({key:order.fulfillment,quantity:1});
      const subtotal=items.reduce((n,i)=>n+catalog[i.key].amount*i.quantity,0);
      db.prepare('INSERT INTO orders(id,data,total,created) VALUES(?,?,?,?)').run(id,JSON.stringify(order),subtotal,Date.now());
      const p=new URLSearchParams({mode:'payment',customer_email:order.email,client_reference_id:id,'metadata[order_id]':id,'payment_method_types[0]':'card',success_url:`${origin}/christmas-orders/?session_id={CHECKOUT_SESSION_ID}`,cancel_url:`${origin}/christmas-orders/?canceled=1`,expires_at:String(Math.min(Math.floor(Date.now()/1000)+1800,Math.floor(CUTOFF/1000)-1)),'payment_intent_data[receipt_email]':order.email,'billing_address_collection':'required','automatic_tax[enabled]':String(config.taxMode==='automatic')});
      if(order.address){p.set('payment_intent_data[shipping][name]',order.name);p.set('payment_intent_data[shipping][phone]',order.phone);for(const [k,v]of Object.entries(order.address))if(v)p.set(`payment_intent_data[shipping][address][${k}]`,v);}
      // Stripe Tax uses an existing Customer's shipping address for delivery.
      // Keep the server-approved address rather than asking for a second address.
      if(order.address&&config.taxMode==='automatic'){
        const customerParams=new URLSearchParams({email:order.email,name:order.name,phone:order.phone,'shipping[name]':order.name,'shipping[phone]':order.phone});
        for(const [k,v]of Object.entries(order.address))if(v)customerParams.set(`shipping[address][${k}]`,v);
        const customer=await stripe('POST','/customers',customerParams,`${id}-customer`);
        p.delete('customer_email');p.set('customer',customer.id);p.set('customer_update[address]','auto');
      }
      items.forEach((i,n)=>{p.set(`line_items[${n}][price]`,prices[i.key]);p.set(`line_items[${n}][quantity]`,String(i.quantity));});
      const session=await stripe('POST','/checkout/sessions',p,id);
      if(session.livemode!==live||!session.url?.startsWith('https://checkout.stripe.com/'))throw Error('Unexpected payment session');
      db.prepare('UPDATE orders SET session=? WHERE id=?').run(session.id,id);
      return reply(200,{url:session.url});
    }
    if(url.pathname==='/api/webhook'&&req.method==='POST'){
      let event;try{event=verifySignature(await body(req),req.headers['stripe-signature'],env.STRIPE_WEBHOOK_SECRET||'');}catch{return reply(400,{error:'Invalid signature'});}
      if(event.livemode!==live)return reply(400,{error:'Wrong payment mode'});
      if(db.prepare('SELECT id FROM events WHERE id=?').get(event.id))return reply(200,{received:true});
      if(['checkout.session.completed','checkout.session.async_payment_succeeded'].includes(event.type)){
        const s=await stripe('GET',`/checkout/sessions/${encodeURIComponent(event.data.object.id)}?expand[]=line_items`);
        const row=db.prepare('SELECT * FROM orders WHERE id=?').get(s.client_reference_id);
        if(!row||s.metadata?.order_id!==row.id||s.livemode!==live)throw Error('Unrecognized order');
        if(s.payment_status!=='paid')return reply(200,{received:true});
        if(s.currency!=='usd'||s.amount_subtotal!==row.total||s.mode!=='payment'||s.status!=='complete'||s.amount_total<row.total)throw Error('Payment mismatch');
        if(row.session&&row.session!==s.id)throw Error('Session mismatch');
        const order=JSON.parse(row.data);
        const expected=Object.entries(order.quantities).filter(([,q])=>q>0).map(([k,q])=>[products[k],q]);expected.push([products[order.fulfillment],1]);
        const lines=s.line_items;
        if(!lines||lines.has_more||lines.data.length!==expected.length||expected.some(([product,q])=>!lines.data.some(l=>l.price?.product===product&&l.quantity===q&&l.price.currency==='usd'&&l.price.unit_amount===catalog[Object.keys(products).find(k=>products[k]===product)].amount)))throw Error('Order lines mismatch');
        const message=`Order ${row.id}\nPayment confirmed: $${(s.amount_total/100).toFixed(2)} USD\n${order.name}\n${order.email}\n${order.phone}\n${expected.map(([product,q])=>`${q} x ${catalog[Object.keys(products).find(k=>products[k]===product)].name}`).join('\n')}\n${order.date} — ${order.fulfillment}\n${order.address?Object.values(order.address).filter(Boolean).join(', '):order.pickupDetails}\nRefund policy: ${order.refundPolicy}\nPolicy version: ${order.policyVersion}`;
        db.exec('BEGIN IMMEDIATE');try{
          db.prepare("UPDATE orders SET state='paid',session=? WHERE id=?").run(s.id,row.id);
          for(const [suffix,email]of [['customer',order.email],['merchant',env.MERCHANT_EMAIL]])db.prepare('INSERT OR IGNORE INTO outbox(id,recipient,body) VALUES(?,?,?)').run(`${row.id}-${suffix}`,email,message);
          db.prepare('INSERT OR IGNORE INTO events VALUES(?)').run(event.id);db.exec('COMMIT');
        }catch(e){db.exec('ROLLBACK');throw e;}
      }
      return reply(200,{received:true});
    }
    if(url.pathname==='/api/order'&&req.method==='GET'){
      limit(req.socket.remoteAddress);
      const session=url.searchParams.get('session_id')||'';
      if(!/^cs_(test_|live_)?[A-Za-z0-9_]{20,250}$/.test(session))return reply(400,{error:'Invalid session'});
      const row=db.prepare('SELECT id,state,data FROM orders WHERE session=?').get(session);
      return reply(200,row?.state==='paid'?{status:'paid',orderId:row.id,date:JSON.parse(row.data).date,fulfillment:JSON.parse(row.data).fulfillment}:{status:'pending'});
    }
    // Local preview only. Production frontend stays on GitHub Pages.
    if(env.LOCAL_PREVIEW==='true'&&req.method==='GET'&&['/christmas-orders','/christmas-orders/','/christmas-orders/app.js','/christmas-orders/style.css','/christmas-orders/settings.js'].includes(url.pathname)){
      const file=url.pathname.split('/').at(-1)||'index.html';
      const name=file==='christmas-orders'?'index.html':file;
      res.writeHead(200,{'Content-Type':name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':'text/html'});return res.end(await readFile(new URL(`../christmas-orders/${name}`,import.meta.url)));
    }
    reply(404,{error:'Not found'});
  }catch(e){console.error('Order request failed:',e.message);reply(400,{error:e.message?.startsWith('Payment service')?e.message:'Unable to process this request. Check your selections or try again.'});}
});
server.listen(Number(env.PORT||8787),env.HOST||'127.0.0.1',()=>console.log('Christmas order service listening'));
export {server,db};
