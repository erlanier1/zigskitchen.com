import {createHmac,timingSafeEqual} from 'node:crypto';
export const CUTOFF = Date.parse('2026-12-21T00:00:00-05:00');
export const catalog = {
  jerk:{name:'Jerk Turkey',description:'Whole turkey · 17–20 lbs',amount:15000,product:'prod_Vmjze7MeKE7P1B'},
  smoked:{name:'Smoked Turkey',description:'Whole turkey · 17–20 lbs',amount:10000,product:'prod_Vmk1wFqV7iChHU'},
  ribs:{name:'Dry Rub Ribs',description:'Full pan · No BBQ sauce',amount:15000,product:'prod_Vmk2tR3IuyYRIP'},
  pickup:{name:'Free Pickup',amount:0,product:'prod_Vmk9ZK2FhzN8fw'},
  delivery:{name:'Delivery',amount:2500,product:'prod_Vmk74mOxdznl6w'}
};
export function validate(input, config, now=Date.now()) {
  // Stop new sessions 31 minutes early: Stripe requires a 30-minute minimum expiry.
  if(now >= CUTOFF-31*60000) throw Error('Online checkout has closed.');
  if(!input || !['pickup','delivery'].includes(input.fulfillment)) throw Error('Choose pickup or delivery.');
  if(!['2026-12-23','2026-12-24'].includes(input.date)) throw Error('Choose December 23 or 24, 2026.');
  const quantities={}; let count=0;
  for(const key of ['jerk','smoked','ribs']) {
    const q=input.quantities?.[key];
    if(!Number.isInteger(q)||q<0||q>10) throw Error('Quantities must be whole numbers from 0 to 10.');
    quantities[key]=q; count+=q;
  }
  if(!count) throw Error('Select at least one food item.');
  const clean=(v,max)=>typeof v==='string'&&v.trim().length<=max?v.trim():'';
  const name=clean(input.name,100),email=clean(input.email,200),phone=clean(input.phone,30);
  if(!name||!/^\S+@\S+\.\S+$/.test(email)||!/^\+?[\d ()-]{10,30}$/.test(phone)) throw Error('Enter your name, email and phone.');
  if(input.policyAccepted!==true) throw Error('Accept the order policies.');
  let address=null;
  if(input.fulfillment==='delivery') {
    const a=input.address||{};
    address=Object.fromEntries(['line1','line2','city','state','postal_code'].map(k=>[k,clean(a[k],k==='line1'||k==='line2'?150:80)]));
    address.state=address.state.toUpperCase();
    if(!address.line1||!address.city||!/^[A-Z]{2}$/.test(address.state)||!/^\d{5}$/.test(address.postal_code)||!config.deliveryZips.includes(address.postal_code)) throw Error('Enter an address in the confirmed delivery ZIP codes.');
    address.country='US';
  }
  return {quantities,fulfillment:input.fulfillment,date:input.date,name,email,phone,address,policyVersion:config.policyVersion};
}
export function verifySignature(raw,header,secret,now=Date.now()) {
  const parts=(header||'').split(',').map(p=>p.split('='));
  const t=parts.find(p=>p[0]==='t')?.[1];
  if(!/^\d+$/.test(t||'')||Math.abs(now/1000-Number(t))>300) throw Error('Invalid webhook timestamp');
  const expected=createHmac('sha256',secret).update(`${t}.${raw}`).digest();
  if(!parts.some(([k,v])=>k==='v1'&&/^[a-f0-9]{64}$/.test(v||'')&&timingSafeEqual(Buffer.from(v,'hex'),expected))) throw Error('Invalid webhook signature');
  return JSON.parse(raw);
}
export async function resolvePrices(stripe,products,live) {
  const result={};
  for(const [key,item] of Object.entries(catalog)) {
    const product=await stripe('GET',`/products/${products[key]}`);
    if(!product.active||product.livemode!==live) throw Error(`Product unavailable: ${key}`);
    let after='',prices=[];
    for(;;){
      const page=await stripe('GET',`/prices?active=true&type=one_time&limit=100&product=${encodeURIComponent(products[key])}${after}`);
      prices.push(...page.data);
      if(!page.has_more) break;
      after=`&starting_after=${encodeURIComponent(page.data.at(-1).id)}`;
    }
    const matches=prices.filter(p=>p.active&&p.type==='one_time'&&p.currency==='usd'&&p.unit_amount===item.amount&&p.livemode===live&&p.product===products[key]&&!p.custom_unit_amount&&p.billing_scheme==='per_unit');
    if(matches.length!==1) throw Error(`Expected exactly one active USD price for ${key}`);
    result[key]=matches[0].id;
  }
  return result;
}
