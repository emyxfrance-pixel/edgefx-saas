// EDGEFX backend — sert le site + API codes email via Brevo.
// Secrets uniquement via variables d'environnement Render : BREVO_API_KEY, ADMIN_PASSWORD, SESSION_SECRET.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const BREVO_API_KEY = process.env.BREVO_API_KEY || '';
const SENDER_EMAIL = process.env.SENDER_EMAIL || 'no-reply@edgefx.fr';
const SENDER_NAME = process.env.SENDER_NAME || 'EDGEFX';
const REPLY_TO = process.env.REPLY_TO || 'contact@edgefx.fr';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const INDEX = path.join(__dirname, 'index.html');

const codes = new Map();    // email -> {hash, exp, tries, last}
const sessions = new Map(); // token -> {email, exp}
const adminSessions = new Set();
function signAdmin(){ const exp=Date.now()+180*24*3600*1000; const body='admin.'+exp; const sig=crypto.createHmac('sha256',SECRET).update(body).digest('base64url'); return body+'.'+sig; }
function isAdminToken(t){ if(!t) return false; if(adminSessions.has(t)) return true; const parts=String(t).split('.'); if(parts.length!==3||parts[0]!=='admin') return false; if(Date.now()>Number(parts[1])) return false; const sig=crypto.createHmac('sha256',SECRET).update(parts[0]+'.'+parts[1]).digest('base64url'); try{ return crypto.timingSafeEqual(Buffer.from(sig),Buffer.from(parts[2])); }catch(e){ return false; } }
const accounts = new Map(); // email -> {prenom, createdAt, source}
const emailLog = [];
const WHOP_API_KEY = process.env.WHOP_API_KEY || '';
const WHOP_WEBHOOK_SECRET = process.env.WHOP_WEBHOOK_SECRET || '';
const WHOP_COMPANY_ID = process.env.WHOP_COMPANY_ID || '';
const NOWPAYMENTS_API_KEY = process.env.NOWPAYMENTS_API_KEY || '';
const NOWPAYMENTS_IPN_SECRET = process.env.NOWPAYMENTS_IPN_SECRET || '';
const SITE_URL = process.env.SITE_URL || 'https://edgefx.fr';
const orders = new Map(); const whopPlans = new Map();
const STATE_FILE = path.join(__dirname, 'state.json');
let siteState = null;
const QUOTES_FILE = path.join(__dirname, 'quotes.json');
const REVIEWS_FILE = path.join(__dirname, 'reviews.json');
let reviews = [];
try { reviews = JSON.parse(fs.readFileSync(REVIEWS_FILE, 'utf8')); } catch (e) {}
function saveReviews() { try { fs.writeFileSync(REVIEWS_FILE, JSON.stringify(reviews)); } catch (e) {} if(typeof ghPut==='function') ghPut('reviews.json', reviews); }
let quotes = [];
try { quotes = JSON.parse(fs.readFileSync(QUOTES_FILE, 'utf8')); } catch(e) {}
function saveQuotes(){ fs.writeFile(QUOTES_FILE, JSON.stringify(quotes), ()=>{}); if(typeof ghPut==='function') ghPut('quotes.json', quotes); }
try { siteState = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch(e) {}
if (!siteState) { try { siteState = JSON.parse(fs.readFileSync(path.join(__dirname, 'state-seed.json'), 'utf8')); } catch(e) {} }

// ---- Persistance GitHub (survit aux redéploiements Render) ----
const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const GH_REPO = process.env.GITHUB_REPO || 'emyxfrance-pixel/edgefx-saas';
async function ghGet(file){
  if(!GH_TOKEN) return null;
  try{
    const r=await fetch(`https://api.github.com/repos/${GH_REPO}/contents/data/${file}`,{headers:{Authorization:'Bearer '+GH_TOKEN,Accept:'application/vnd.github+json','User-Agent':'edgefx'}});
    if(!r.ok) return null;
    const d=await r.json();
    return JSON.parse(Buffer.from(d.content,'base64').toString('utf8'));
  }catch(e){ return null; }
}
async function ghPut(file, data){
  if(!GH_TOKEN) return;
  try{
    const url=`https://api.github.com/repos/${GH_REPO}/contents/data/${file}`;
    const H={Authorization:'Bearer '+GH_TOKEN,Accept:'application/vnd.github+json','User-Agent':'edgefx','Content-Type':'application/json'};
    let sha; const g=await fetch(url,{headers:H}); if(g.ok) sha=(await g.json()).sha;
    await fetch(url,{method:'PUT',headers:H,body:JSON.stringify({message:'data: '+file,content:Buffer.from(JSON.stringify(data)).toString('base64'),...(sha?{sha}:{})})});
  }catch(e){}
}
(async()=>{
  const st=await ghGet('state.json'); if(st) siteState=st;
  const q=await ghGet('quotes.json'); if(Array.isArray(q)) quotes=q;
  const rv=await ghGet('reviews.json'); if(Array.isArray(rv)) reviews=rv;
  const ps=await ghGet('push.json'); if(Array.isArray(ps)) pushSubs=ps;
  const os=await ghGet('orders.json'); if(Array.isArray(os)) os.forEach(o=>{ if(o&&o.id) orders.set(o.id,o); });
  const rid='ord_0e0ebbfbc5301cd4'; let ro=orders.get(rid);
  if(!ro){ ro={id:rid,robot:'Expert advisor MT5 Edgefx',plan:'lifetime',price:49.99,email:'lwtstrd@gmail.com',provider:'whop',kind:'service',withLicense:false,licenseMonths:0,delivery:'2027-01-02',status:'pending',createdAt:'2026-12-30T21:23:00.000Z'}; orders.set(rid,ro); }
  if(ro.status!=='paid') makeLicense(ro);
  const to=orders.get('ord_710227fc1fcbd0f6'); if(to && to.status==='paid'){ to.status='failed'; delete to.paidAt; delete to.license; saveOrders(); }
})();

const readRaw = (req) => new Promise((ok)=>{let d='';req.on('data',c=>d+=c);req.on('end',()=>ok(d));});
const sortObj=(o)=>Array.isArray(o)?o.map(sortObj):(o&&typeof o==='object'?Object.keys(o).sort().reduce((r,k)=>(r[k]=sortObj(o[k]),r),{}):o);
function saveOrders(){ try{ fs.writeFile(path.join(__dirname,'orders.json'),JSON.stringify([...orders.values()]),()=>{}); ghPut('orders.json',[...orders.values()]); }catch(e){} }

function markFailed(order){
  if(order.status==='paid') return;
  const first=order.status!=='failed';
  order.status='failed'; saveOrders();
  if(first&&order.email&&!order.failedEmail){
    order.failedEmail=Date.now(); saveOrders();
    const body=`Ton paiement pour <b>${order.robot}</b> (${Number(order.price).toFixed(2).replace('.',',')} €) n'a pas abouti, aucun montant n'a été débité.<br><br>Tu peux retenter ton achat en quelques secondes depuis ton espace client ou la marketplace EDGEFX. Si ta banque bloque, essaie une autre carte ou le paiement en crypto.<br><br>Une question ? Support Telegram : t.me/edgefxsav ou WhatsApp : +33 7 73 33 35 88.`;
    sendBrevo(order.email,'Ton paiement EDGEFX n\'a pas abouti — retente en 1 clic',emailHtml('Paiement non abouti',body,SITE_URL+'/#/espace-client')).catch(()=>{});
  }
}
function makeLicense(order){
  order.status='paid'; order.paidAt=new Date().toISOString(); saveOrders();
  const wantLicense = order.kind!=='service' || order.withLicense;
  if (wantLicense) {
    const part=()=>crypto.randomBytes(2).toString('hex').toUpperCase();
    order.license=`EDGEFX-${part()}-${part()}-${part()}`;
    const months = order.licenseMonths || (order.plan==='monthly'?1:order.plan==='annual'?12:0);
    order.expiresAt = months ? new Date(Date.now()+months*30*24*3600*1000).toISOString() : null;
  }
  sendPushAll('💰 Nouvelle vente EDGEFX',`${order.robot} — ${Number(order.price).toFixed(2).replace('.',',')} € (${order.provider==='whop'?'carte':'crypto'})${order.contact?' · '+order.contact:''}`,'/#/superadmin',true);
  if (!order.email) return;
  const recap = `Merci pour ton achat !<br><br><b>${order.robot}</b><br>Montant payé : <b>${Number(order.price).toFixed(2).replace('.',',')} €</b> (${order.provider==='whop'?'carte bancaire':'cryptomonnaie'})`
    + (order.delivery?`<br>Livraison estimée : <b>${new Date(order.delivery).toLocaleDateString('fr-FR')}</b>`:'')
    + (order.license?`<br><br>Ta clé de licence : <b>${order.license}</b>${order.expiresAt?`<br>Valable jusqu'au ${new Date(order.expiresAt).toLocaleDateString('fr-FR')}`:'<br>Licence à vie.'}<br>Retrouve-la aussi dans ton espace client.`:'')
    + `<br><br>Une question ? Support Telegram : t.me/edgefxsav ou WhatsApp : +33 7 73 33 35 88.`;
  sendBrevo(order.email, order.kind==='service' ? 'Merci pour ton achat EDGEFX — confirmation' : 'Ton robot EDGEFX est prêt', emailHtml('Paiement confirmé ✓', recap, null)).catch(()=>{});
}
let whopCompanyId = WHOP_COMPANY_ID;
async function whopCompany(H){
  if (whopCompanyId) return whopCompanyId;
  for (const u of ['https://api.whop.com/api/v5/me','https://api.whop.com/api/v1/me','https://api.whop.com/api/v1/me/companies','https://api.whop.com/api/v5/companies']){
    try{ const r=await fetch(u,{headers:H}); const d=await r.json().catch(()=>({}));
      const m=JSON.stringify(d).match(/biz_[A-Za-z0-9]+/); if(m){whopCompanyId=m[0];return whopCompanyId;} }catch(e){}
  }
  throw new Error('Whop: company_id introuvable, ajoute WHOP_COMPANY_ID (biz_...) dans Render');
}
async function whopCheckout(order){
  const H={'Authorization':`Bearer ${WHOP_API_KEY}`,'Content-Type':'application/json'};
  const company_id = await whopCompany(H);
  const product={title:String(order.robot).slice(0,80), external_identifier:('edgefx-'+order.robot.toLowerCase().replace(/[^a-z0-9]+/g,'-')).slice(0,80)};
  const variant = order.plan==='monthly'
    ? {billing_type:'renewal', billing_period:30, initial_price:0, renewal_price:order.price, currency:'eur', product}
    : {billing_type:'one_time', initial_price:order.price, currency:'eur', product};
  const r=await fetch('https://api.whop.com/api/v1/checkout_configurations',{method:'POST',headers:H,body:JSON.stringify({account_id:company_id, variant, metadata:{order_id:order.id,robot:order.robot,plan:order.plan,email:order.email}, redirect_url:SITE_URL+'/api/auth/claim?order='+order.id+'&token='+crypto.createHmac('sha256',SECRET).update(order.id).digest('hex')})});
  const d=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error('Whop checkout: '+JSON.stringify(d).slice(0,300));
  return d.purchase_url && d.purchase_url.startsWith('http') ? d.purchase_url : 'https://whop.com'+(d.purchase_url||'');
}
async function nowCheckout(order){
  const r=await fetch('https://api.nowpayments.io/v1/invoice',{method:'POST',headers:{'x-api-key':NOWPAYMENTS_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({price_amount:order.price,price_currency:'eur',order_id:order.id,order_description:`${order.robot} - ${order.plan==='monthly'?'1 mois':'à vie'}`,ipn_callback_url:SITE_URL+'/ipn/nowpayments',success_url:SITE_URL+'/api/auth/claim?order='+order.id+'&token='+crypto.createHmac('sha256',SECRET).update(order.id).digest('hex'),cancel_url:SITE_URL+'/#/marketplace'})});
  const d=await r.json().catch(()=>({})); if(!r.ok) throw new Error('NOWPayments: '+(d.message||r.status));
  return d.invoice_url;
}

const hash = (s) => crypto.createHash('sha256').update(SECRET + s).digest('hex');
const json = (res, code, obj) => { res.writeHead(code, {'Content-Type':'application/json'}); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((ok) => { let d=''; req.on('data',c=>d+=c); req.on('end',()=>{ try{ok(JSON.parse(d||'{}'))}catch{ok({})} }); });
const cookies = (req) => Object.fromEntries((req.headers.cookie||'').split(';').map(s=>s.trim().split('=').map(decodeURIComponent)).filter(p=>p[0]));
// ---- White labels (Monster EA…) : module séparé wl.js, hooks minimaux ----
const { createWhiteLabel } = require('./wl');
const whiteLabel = createWhiteLabel({ secret: SECRET, getAuth: (req) => {
  const c = cookies(req); const sess = sessions.get(c.edgefx_session);
  return { admin: isAdminToken(c.edgefx_admin),
           email: (sess && Date.now() < sess.exp) ? sess.email : null };
}});
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e||'');

function emailHtml(title, body, code) {
  return `<!doctype html><html><body style="margin:0;background:#e9e9e9;font-family:Arial,Helvetica,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
  <table width="520" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:20px;overflow:hidden">
    <tr><td style="background:#0a0a0a;padding:26px 32px;color:#fff;font-size:22px;font-weight:800;letter-spacing:2px">EDGEFX</td></tr>
    <tr><td style="padding:32px;color:#111">
      <h1 style="margin:0 0 14px;font-size:24px">${title}</h1>
      <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#444">${body}</p>
      ${code ? `<div style="font-size:38px;font-weight:800;letter-spacing:10px;text-align:center;background:#f2f2f2;border-radius:14px;padding:20px 0">${code}</div>
      <p style="font-size:13px;color:#888;text-align:center">Ce code expire dans 10 minutes.</p>` : ''}
      <p style="margin-top:26px"><a href="https://edgefx.fr/#/espace-client" style="background:#0a0a0a;color:#fff;text-decoration:none;padding:13px 24px;border-radius:999px;font-weight:700">Ouvrir mon espace client</a></p>
    </td></tr>
    <tr><td style="padding:18px 32px;background:#f6f6f6;font-size:12px;color:#888">EDGEFX — Robots MT5, codage sur mesure, service prestataires. Le trading comporte un risque de perte.</td></tr>
  </table></td></tr></table></body></html>`;
}

async function sendBrevo(to, subject, html, attachments) {
  if (!BREVO_API_KEY) return {ok:false, error:'BREVO_API_KEY manquante côté serveur'};
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method:'POST',
    headers:{'api-key':BREVO_API_KEY,'Content-Type':'application/json','Accept':'application/json'},
    body: JSON.stringify({sender:{name:SENDER_NAME,email:SENDER_EMAIL}, replyTo:{email:REPLY_TO}, to:[{email:to}], subject, htmlContent:html, ...(attachments&&attachments.length?{attachment:attachments}:{})})
  });
  const data = await r.json().catch(()=>({}));
  emailLog.unshift({at:new Date().toISOString(), to, subject, status:r.ok?'envoyé':'échec', detail:data.messageId||data.message||''});
  return {ok:r.ok, data};
}

// ---- Rappels planning -> emyxsav@gmail.com (J-1 et jour J) ----
async function planningReminders(){
  try{
    const items=(siteState&&siteState.planning)||[];
    const today=new Date(); today.setHours(0,0,0,0);
    let changed=false;
    for(const it of items){
      if(!it||!it.deadline||it.done) continue;
      const d=new Date(it.deadline); d.setHours(0,0,0,0);
      const days=Math.round((d-today)/86400000);
      const tag=days===1?'J-1':days===0?'J':days<0?'retard':null;
      if(!tag) continue;
      it.reminded=it.reminded||{};
      if(it.reminded[tag]) continue;
      const when=days===1?'demain':days===0?"aujourd'hui":'en retard de '+Math.abs(days)+' jour(s)';
      const r=await sendBrevo('emyxsav@gmail.com',`Rappel EDGEFX : ${it.title} — livraison ${when}`,
        emailHtml('Rappel de livraison',`<b>${it.title}</b><br>${it.description||''}<br><br>Date maximum de livraison : <b>${d.toLocaleDateString('fr-FR')}</b> (${when}).${it.client?`<br>Client : <b>${it.client}</b>`:''}<br><br>Ouvre ton superadmin, onglet Planning, pour le détail.`,null));
      if(r.ok){ it.reminded[tag]=new Date().toISOString(); changed=true; }
    }
    if(changed){ fs.writeFile(STATE_FILE, JSON.stringify(siteState), ()=>{}); ghPut('state.json', siteState); }
  }catch(e){}
}
setInterval(planningReminders, 3600000);
setTimeout(planningReminders, 30000);

// ---- Fin de journée : récap 17h (samedi 14h), push répétés jusqu'à validation ----
function parisNow(){ return new Date(new Date().toLocaleString('en-US',{timeZone:'Europe/Paris'})); }
let lastRecapDay='';
async function endOfDay(){
  try{
    const p=parisNow(); const day=p.getDay(); // 0 dim, 6 sam
    if(day===0) return;
    const endHour = day===6 ? 14 : 17;
    const key=p.toISOString().slice(0,10);
    const mins=p.getHours()*60+p.getMinutes();
    if(mins < endHour*60) return;
    const acked = siteState && siteState.dayEndAck === key;
    if(lastRecapDay!==key){
      lastRecapDay=key;
      const items=((siteState&&siteState.planning)||[]).filter(it=>it&&!it.done);
      const rel=items.filter(it=>it.type==='relance').length;
      sendPushAll('🛑 Fin de journée EDGEFX',`Récap : CA à lister (virements), ${rel} relance(s) en attente, admin à jour. Clique pour noter ce qui reste pour demain.`,'/#/superadmin');
      await sendBrevo('emyxsav@gmail.com',`Récap de journée EDGEFX — ${p.toLocaleDateString('fr-FR')}`,
        emailHtml('Récap de la journée',`C'est l'heure de couper (${endHour}h).<br><br>• Liste tes encaissements du jour (virements) dans Paiements manuels pour le CA<br>• Relances en attente : <b>${rel}</b><br>• Tâches planning non terminées : <b>${items.length}</b><br>• Mets l'admin à jour, puis note ce qui reste à faire demain dans la PWA.<br><br>Bonne soirée, déconnecte pour de vrai.`,null));
    }
    if(!acked && mins <= endHour*60+30 && p.getMinutes()%5===0){
      sendPushAll('🛑 STOP — déconnecte-toi',`Il est ${p.getHours()}h${String(p.getMinutes()).padStart(2,'0')}. Note ce qui reste pour demain et arrête.`,'/#/superadmin');
    }
  }catch(e){}
}
setInterval(endOfDay, 60000);
setTimeout(endOfDay, 45000);

// ---- Relances paiement : rappel email chaque jour tant que pas fait ----
let lastRelanceDay='';
async function relanceReminders(){
  try{
    const items=((siteState&&siteState.planning)||[]).filter(it=>it&&it.type==='relance'&&!it.done);
    if(!items.length) return;
    const paris=new Date(new Date().toLocaleString('en-US',{timeZone:'Europe/Paris'}));
    const key=paris.toISOString().slice(0,10);
    if(paris.getHours()<9 || lastRelanceDay===key) return;
    lastRelanceDay=key;
    const list=items.map(it=>`<b>${it.title}</b>${it.client?' — '+it.client:''}${it.description?'<br>'+it.description:''}`).join('<br><br>');
    sendPushAll('⚠️ Relances de paiement',`${items.length} client(s) à relancer, ils veulent payer !`);
    await sendBrevo('emyxsav@gmail.com',`URGENT EDGEFX : ${items.length} relance(s) de paiement à faire`,
      emailHtml("N'oublie pas de relancer ces clients, ils veulent payer",list+`<br><br>Marque-les « c'est fait » dans ton superadmin, onglet Planning, pour arrêter ce rappel quotidien.`,null));
  }catch(e){}
}
setInterval(relanceReminders, 1800000);
setTimeout(relanceReminders, 60000);

// ---- PWA + notifications push (superadmin iPhone) ----
let webpush=null; try{ webpush=require('web-push'); }catch(e){}
const VAPID_PUB=process.env.VAPID_PUBLIC_KEY||'', VAPID_PRIV=process.env.VAPID_PRIVATE_KEY||'';
if(webpush&&VAPID_PUB&&VAPID_PRIV){ try{ webpush.setVapidDetails('mailto:emyxsav@gmail.com',VAPID_PUB,VAPID_PRIV); }catch(e){} }
let pushSubs=[];
try{ pushSubs=JSON.parse(fs.readFileSync(path.join(__dirname,'push.json'),'utf8')); }catch(e){}
ghGet('push.json').then(v=>{ if(Array.isArray(v)&&v.length) pushSubs=v; }).catch(()=>{});
function savePushSubs(){ fs.writeFile(path.join(__dirname,'push.json'),JSON.stringify(pushSubs),()=>{}); ghPut('push.json',pushSubs); }
async function sendPushAll(title,body,url,force){
  if(!force&&siteState&&siteState.pushQuietUntil&&Date.now()<siteState.pushQuietUntil) return;
  if(!force){ const pn=parisNow(); if(pn.getDay()===0||pn.getHours()<10||pn.getHours()>=17) return; }
  if(!webpush||!VAPID_PUB||!pushSubs.length) return;
  const payload=JSON.stringify({title,body,url:url||'/#/superadmin'});
  const keep=[];
  for(const sub of pushSubs){
    try{ await webpush.sendNotification(sub,payload); keep.push(sub); }
    catch(e){ if(e.statusCode!==404&&e.statusCode!==410) keep.push(sub); }
  }
  if(keep.length!==pushSubs.length){ pushSubs=keep; savePushSubs(); }
}
const MANIFEST=JSON.stringify({name:'EDGEFX Admin',short_name:'EDGEFX',description:'Superadmin EDGEFX : planning, relances, ventes',start_url:'/#/superadmin',scope:'/',display:'standalone',background_color:'#111215',theme_color:'#111215',icons:[{src:'/icon-192.png',sizes:'192x192',type:'image/png'},{src:'/icon-512.png',sizes:'512x512',type:'image/png',purpose:'any maskable'}]});
const SW=`self.addEventListener('install',e=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(clients.claim()));
self.addEventListener('push',e=>{let d={title:'EDGEFX',body:'',url:'/#/superadmin'};try{d={...d,...e.data.json()}}catch(x){}
e.waitUntil(self.registration.showNotification(d.title,{body:d.body,icon:'/icon-192.png',badge:'/icon-192.png',data:{url:d.url},vibrate:[80,40,80]}));});
self.addEventListener('notificationclick',e=>{e.notification.close();const url=(e.notification.data&&e.notification.data.url)||'/#/superadmin';
e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(cs=>{for(const c of cs){if('focus'in c){c.navigate(url);return c.focus();}}return clients.openWindow(url);}));});`;
function iconPng(size){
  const zlib=require('zlib');
  const raw=Buffer.alloc(size*(size*4+1));
  for(let y=0;y<size;y++){const row=y*(size*4+1);raw[row]=0;
    for(let x=0;x<size;x++){const i=row+1+x*4;const m=size*0.18;
      const bar=(x>m&&x<size-m&&y>m&&y<m+size*0.13)||(x>m&&x<m+size*0.13&&y>m&&y<size-m)||(x>m&&x<size*0.72&&y>size/2-size*0.065&&y<size/2+size*0.065)||(x>m&&x<size-m&&y>size-m-size*0.13&&y<size-m);
      raw[i]=bar?255:17;raw[i+1]=bar?255:18;raw[i+2]=bar?255:21;raw[i+3]=255;}}
  const crcTable=[];for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xEDB88320^(c>>>1):c>>>1;crcTable[n]=c;}
  const crc=buf=>{let c=0xFFFFFFFF;for(const b of buf)c=crcTable[(c^b)&255]^(c>>>8);return (c^0xFFFFFFFF)>>>0;};
  const chunk=(type,data)=>{const len=Buffer.alloc(4);len.writeUInt32BE(data.length);const td=Buffer.concat([Buffer.from(type),data]);const cr=Buffer.alloc(4);cr.writeUInt32BE(crc(td));return Buffer.concat([len,td,cr]);};
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(size,0);ihdr.writeUInt32BE(size,4);ihdr[8]=8;ihdr[9]=6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}

// ---- Relances : notification à l'heure choisie (push et/ou email) ----
async function relanceScheduled(){
  try{
    const p=parisNow(); const key=p.toISOString().slice(0,10);
    const nowHM=String(p.getHours()).padStart(2,'0')+':'+String(p.getMinutes()).padStart(2,'0');
    const items=((siteState&&siteState.planning)||[]).filter(it=>it&&it.type==='relance'&&!it.done&&it.notifyTime&&nowHM>=it.notifyTime);
    let changed=false;
    for(const it of items){
      it.notifiedAt=it.notifiedAt||{};
      if(it.notifiedAt[key]) continue;
      it.notifiedAt[key]=new Date().toISOString(); changed=true;
      const chans=it.notifyChannels||['push','email'];
      if(chans.includes('push')) sendPushAll('⚠️ Relance de paiement',`${it.title}${it.client?' — '+it.client:''}${it.amount?' · '+it.amount+' €':''}`,'/#/superadmin');
      if(chans.includes('email')) await sendBrevo('emyxsav@gmail.com',`Relance à faire : ${it.title}`,
        emailHtml('Relance de paiement',`<b>${it.title}</b>${it.client?'<br>Client : '+it.client:''}${it.description?'<br>'+it.description:''}<br><br>Marque « C\'est fait » dans la PWA quand c\'est relancé.`,null));
    }
    if(changed){ fs.writeFile(STATE_FILE,JSON.stringify(siteState),()=>{}); ghPut('state.json',siteState); }
  }catch(e){}
}
setInterval(relanceScheduled, 60000);
setTimeout(relanceScheduled, 50000);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/manifest.webmanifest') { res.writeHead(200,{'Content-Type':'application/manifest+json'}); return res.end(MANIFEST); }
  if (p === '/sw.js') { res.writeHead(200,{'Content-Type':'application/javascript','Service-Worker-Allowed':'/'}); return res.end(SW); }
  if (p === '/icon-192.png' || p === '/icon-512.png') { res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'public,max-age=86400'}); return res.end(iconPng(p.includes('512')?512:192)); }
  if (p === '/api/push/key' && req.method === 'GET') return json(res,200,{key:VAPID_PUB||null});
  if (p === '/api/push/subscribe' && req.method === 'POST') {
    if (!isAdminToken(cookies(req).edgefx_admin)) return json(res,401,{error:'admin requis'});
    const b=await readBody(req);
    if(!b||!b.endpoint) return json(res,400,{error:'abonnement invalide'});
    if(!pushSubs.some(x=>x.endpoint===b.endpoint)){ pushSubs.push(b); savePushSubs(); }
    sendPushAll('EDGEFX Admin connecté','Notifications activées sur cet appareil. Tu recevras ventes, relances et rappels ici.');
    return json(res,200,{ok:true,count:pushSubs.length});
  }

  // Vérification de licence pour les produits EDGEFX externes (ex. EDGEFX Signals
  // en location mensuelle/annuelle/achat). Réutilise les licences automatiques de
  // la marketplace : e-mail du compte edgefx.fr + clé EDGEFX-XXXX-XXXX-XXXX.
  // Protégé par secret partagé serveur-à-serveur, jamais utilisable depuis un navigateur.
  if (p === '/api/licence/verify' && req.method === 'POST') {
    const secret = process.env.LICENCE_VERIFY_SECRET || '';
    const given = String(req.headers['x-edgefx-secret'] || '');
    const okSecret = secret.length >= 16 && given.length === secret.length &&
      crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret));
    if (!okSecret) return json(res, 403, {ok:false, error:'secret invalide'});
    const b = await readBody(req);
    const email = String((b && b.email) || '').toLowerCase().trim();
    const key = String((b && b.key) || '').toUpperCase().trim();
    const product = String((b && b.product) || '').toLowerCase().trim();
    const order = [...orders.values()].find(o =>
      o.status === 'paid' && o.license === key &&
      String(o.email || '').toLowerCase() === email &&
      (!product || String(o.robot || '').toLowerCase().includes(product.replace(/^edgefx\s+/, ''))));
    if (!order) return json(res, 403, {ok:false,
      error:"Licence introuvable pour cet e-mail, ou produit différent. Vérifie l'e-mail de ton compte edgefx.fr et la clé dans ton espace client."});
    if (order.expiresAt && new Date(order.expiresAt) < new Date())
      return json(res, 403, {ok:false,
        error:"Licence expirée le " + new Date(order.expiresAt).toLocaleDateString('fr-FR') +
              ". Renouvelle ta location sur edgefx.fr."});
    return json(res, 200, {ok:true, email, plan:order.plan, product:order.robot,
      expiresAt:order.expiresAt || null});
  }
  if (p === '/api/health') return json(res, 200, {ok:true, brevo:!!BREVO_API_KEY, sender:SENDER_EMAIL, whop:!!WHOP_API_KEY, nowpayments:!!NOWPAYMENTS_API_KEY, webhookWhop:SITE_URL+'/webhooks/whop', ipnNowpayments:SITE_URL+'/ipn/nowpayments', github:!!GH_TOKEN, licenceVerify:!!process.env.LICENCE_VERIFY_SECRET, ...whiteLabel.health()});
  if (p === '/api/admin/status') {
    if (!isAdminToken(cookies(req).edgefx_admin)) return json(res, 401, {error:'admin requis'});
    return json(res, 200, {brevo:!!BREVO_API_KEY, sender:SENDER_EMAIL, accounts:[...accounts.entries()].map(([email,a])=>({email,...a})), emailLog:emailLog.slice(0,50), payments:{whop:!!WHOP_API_KEY,nowpayments:!!NOWPAYMENTS_API_KEY,webhookWhop:SITE_URL+'/webhooks/whop',ipnNowpayments:SITE_URL+'/ipn/nowpayments'}, orders:[...orders.values()].slice(-50), dayEndAck:siteState?siteState.dayEndAck:null, dayEndChecklist:siteState?siteState.dayEndChecklist:null, pushQuietUntil:siteState?siteState.pushQuietUntil:null});
  }
  if (req.method === 'POST' && p === '/api/admin/login') {
    const b = await readBody(req);
    if (!ADMIN_PASSWORD || b.password !== ADMIN_PASSWORD) return json(res, 401, {error:'mot de passe incorrect'});
    const t = signAdmin();
    res.writeHead(200, {'Content-Type':'application/json','Set-Cookie':`edgefx_admin=${t}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=15552000`});
    return res.end(JSON.stringify({ok:true}));
  }
  if (req.method === 'POST' && p === '/api/admin/test-email') {
    if (!isAdminToken(cookies(req).edgefx_admin)) return json(res, 401, {error:'admin requis'});
    const b = await readBody(req);
    if (!validEmail(b.to)) return json(res, 400, {error:'email invalide'});
    const atts = Array.isArray(b.attachments) ? b.attachments.filter(a=>a&&a.name&&a.content).slice(0,5).map(a=>({name:String(a.name).slice(0,120), content:String(a.content)})) : [];
    if (atts.some(a=>a.content.length > 14000000)) return json(res, 413, {error:'fichier trop volumineux (10 Mo max par fichier)'});
    const r = await sendBrevo(b.to, b.subject || 'Email de test EDGEFX', emailHtml(b.title || 'Email de test', b.body || 'Si tu lis ceci, Brevo envoie bien depuis ton domaine.', null), atts);
    return json(res, r.ok?200:502, r);
  }
  if (req.method === 'POST' && p === '/api/auth/request-code') {
    const b = await readBody(req);
    const email = String(b.email||'').trim().toLowerCase();
    if (!validEmail(email)) return json(res, 400, {error:'email invalide'});
    const prev = codes.get(email);
    if (prev && Date.now() - prev.last < 30000) return json(res, 429, {error:'attends 30 secondes avant de renvoyer un code'});
    const code = String(crypto.randomInt(100000, 1000000));
    codes.set(email, {hash:hash(email+code), exp:Date.now()+10*60*1000, tries:0, last:Date.now(), prenom:b.prenom||'', mode:b.mode||'login'});
    const r = await sendBrevo(email, 'Ton code de connexion EDGEFX : ' + code,
      emailHtml('Ton code de connexion', `Voici ton code pour ${b.mode==='signup'?'créer ton compte':'te connecter à ton espace client'} EDGEFX. Ne le partage avec personne.`, code));
    if (!r.ok) return json(res, 502, {error:"envoi email impossible", detail:r.data&&r.data.message});
    return json(res, 200, {ok:true, exists:accounts.has(email)});
  }
  if (req.method === 'POST' && p === '/api/auth/verify-code') {
    const b = await readBody(req);
    const email = String(b.email||'').trim().toLowerCase();
    const rec = codes.get(email);
    if (!rec || Date.now() > rec.exp) return json(res, 400, {error:'code expiré, demande un nouveau code'});
    if (++rec.tries > 5) { codes.delete(email); return json(res, 429, {error:'trop de tentatives, demande un nouveau code'}); }
    if (hash(email+String(b.code||'')) !== rec.hash) return json(res, 400, {error:'code incorrect'});
    codes.delete(email);
    if (!accounts.has(email)) accounts.set(email, {prenom:rec.prenom||'', createdAt:new Date().toISOString(), source:rec.mode==='signup'?'inscription libre':'connexion'});
    const t = crypto.randomBytes(24).toString('hex');
    sessions.set(t, {email, exp:Date.now()+30*24*3600*1000});
    res.writeHead(200, {'Content-Type':'application/json','Set-Cookie':`edgefx_session=${t}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${30*24*3600}`});
    return res.end(JSON.stringify({ok:true, email, prenom:accounts.get(email).prenom}));
  }
  if (p === '/api/auth/claim') {
    const u=new URL(req.url,'http://x'); const o=orders.get(u.searchParams.get('order'));
    if (o && u.searchParams.get('token')===crypto.createHmac('sha256',SECRET).update(o.id).digest('hex') && o.status!=='failed') {
      if(!accounts.has(o.email)) accounts.set(o.email,{prenom:o.name||'',createdAt:Date.now(),source:'achat'});
      const t=crypto.randomBytes(24).toString('hex'); sessions.set(t,{email:o.email,exp:Date.now()+30*24*3600*1000});
      res.writeHead(302,{Location:'/#/espace-client','Set-Cookie':`edgefx_session=${t}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${30*24*3600}`});
      return res.end();
    }
    res.writeHead(302,{Location:'/#/espace-client'}); return res.end();
  }
  if (p === '/api/auth/me') {
    const s = sessions.get(cookies(req).edgefx_session);
    if (!s || Date.now() > s.exp) return json(res, 401, {error:'non connecté'});
    return json(res, 200, {email:s.email, prenom:(accounts.get(s.email)||{}).prenom||'', orders:[...orders.values()].filter(o=>o.email===s.email)});
  }
  if (req.method === 'POST' && p === '/api/auth/logout') {
    sessions.delete(cookies(req).edgefx_session);
    res.writeHead(200, {'Content-Type':'application/json','Set-Cookie':'edgefx_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0'});
    return res.end(JSON.stringify({ok:true}));
  }

  if (req.method === 'POST' && p === '/api/checkout') {
    const b = await readBody(req);
    const price = Number(b.price);
    if (!b.robot || !['monthly','lifetime'].includes(b.plan) || !(price > 0)) return json(res, 400, {error:'commande invalide'});
    if (!validEmail(b.email||'')) return json(res, 400, {error:'connecte-toi avec ton email avant de payer'});
    const order = {id:'ord_'+crypto.randomBytes(8).toString('hex'), robot:String(b.robot), plan:b.plan, price, email:String(b.email).toLowerCase(), provider:b.provider, contact:String(b.contact||'').slice(0,120), name:String(b.name||'').slice(0,80), kind:String(b.kind||'robot').slice(0,20), withLicense:!!b.withLicense, licenseMonths:parseInt(b.licenseMonths,10)||0, delivery:String(b.delivery||'').slice(0,20), status:'pending', at:new Date().toISOString()};
    orders.set(order.id, order); saveOrders();
    try {
      let payment_url;
      if (b.provider === 'whop') { if (!WHOP_API_KEY) return json(res, 501, {error:'Whop pas encore configuré côté serveur'}); payment_url = await whopCheckout(order); }
      else if (b.provider === 'nowpayments') { if (!NOWPAYMENTS_API_KEY) return json(res, 501, {error:'NOWPayments pas encore configuré côté serveur'}); payment_url = await nowCheckout(order); }
      else return json(res, 400, {error:'moyen de paiement inconnu'});
      return json(res, 200, {ok:true, order_id:order.id, payment_url});
    } catch(e) { order.status='error'; order.error=e.message; return json(res, 502, {error:e.message}); }
  }
  if (req.method === 'POST' && p === '/webhooks/whop') {
    const raw = await readRaw(req);
    if (WHOP_WEBHOOK_SECRET) {
      const wid=req.headers['webhook-id']||''; const wts=req.headers['webhook-timestamp']||'';
      const wsig=String(req.headers['webhook-signature']||req.headers['whop-signature']||req.headers['x-whop-signature']||'');
      let ok=false;
      try{
        const key=WHOP_WEBHOOK_SECRET.startsWith('whsec_')?Buffer.from(WHOP_WEBHOOK_SECRET.slice(6),'base64'):Buffer.from(WHOP_WEBHOOK_SECRET);
        const exp=crypto.createHmac('sha256',key).update(wid+'.'+wts+'.'+raw).digest('base64');
        ok=wsig.split(' ').some(part=>part.replace(/^v1,/,'')===exp);
      }catch(e){}
      if(!ok){ const expected=crypto.createHmac('sha256',WHOP_WEBHOOK_SECRET).update(raw).digest('hex'); ok=wsig.includes(expected); }
      if(!ok) return json(res,401,{error:'signature invalide'});
    }
    let evt={}; try{evt=JSON.parse(raw)}catch{}
    const meta = (evt.data&&evt.data.metadata)||evt.metadata||{};
    const order = orders.get(meta.order_id);
    const type = evt.action||evt.type||'';
    const t=String(type).toLowerCase();
    if (order && /fail|declin|refus|expired|cancel/.test(t)) markFailed(order);
    else if (order && /(payment[._]succeeded|invoice[._]paid|payment[._]paid|membership[._]went_valid)/.test(t) && order.status!=='paid') makeLicense(order);
    return json(res, 200, {ok:true});
  }
  if (req.method === 'POST' && p === '/ipn/nowpayments') {
    const raw = await readRaw(req);
    let body={}; try{body=JSON.parse(raw)}catch{}
    if (NOWPAYMENTS_IPN_SECRET) {
      const sig = crypto.createHmac('sha512', NOWPAYMENTS_IPN_SECRET).update(JSON.stringify(sortObj(body))).digest('hex');
      if (sig !== String(req.headers['x-nowpayments-sig']||'').toLowerCase()) return json(res, 401, {error:'signature invalide'});
    }
    const order = orders.get(body.order_id);
    if (order && body.payment_status==='finished' && order.status!=='paid') makeLicense(order);
    else if (order && ['failed','expired','refunded'].includes(body.payment_status)) markFailed(order);
    return json(res, 200, {ok:true});
  }

  if (p === '/api/state' && req.method === 'GET') {
    if (isAdminToken(cookies(req).edgefx_admin)) return json(res, 200, {state: siteState});
    const pub = siteState ? {...siteState} : null; if (pub) { delete pub.planning; delete pub.manualPayments; delete pub.dayEndAck; delete pub.dayEndChecklist; delete pub.pushQuietUntil; }
    return json(res, 200, {state: pub});
  }
  if (p === '/api/state' && req.method === 'PUT') {
    if (!isAdminToken(cookies(req).edgefx_admin)) return json(res, 401, {error:'admin requis'});
    const raw = await readRaw(req);
    if (raw.length > 8000000) return json(res, 413, {error:'état trop volumineux'});
    let incoming; try { incoming = JSON.parse(raw); } catch(e) { return json(res, 400, {error:'JSON invalide'}); }
    if (incoming && !Array.isArray(incoming.planning) && siteState && Array.isArray(siteState.planning)) incoming.planning = siteState.planning;
    if (incoming && !Array.isArray(incoming.manualPayments) && siteState && Array.isArray(siteState.manualPayments)) incoming.manualPayments = siteState.manualPayments;
    for (const key of ['dayEndAck','dayEndChecklist','pushQuietUntil']) {
      if (incoming && siteState && siteState[key] && !incoming[key]) incoming[key]=siteState[key];
    }
    for (const key of ['planning','manualPayments']) {
      if (incoming && siteState && Array.isArray(siteState[key])) {
        const inc=Array.isArray(incoming[key])?incoming[key]:[];
        const ids=new Set(inc.map(x=>x&&x.id));
        incoming[key]=[...inc, ...siteState[key].filter(x=>x&&!ids.has(x.id))];
      }
    }
    if (incoming && siteState && Array.isArray(siteState.payLinks)) {
      const inc=Array.isArray(incoming.payLinks)?incoming.payLinks:[];
      const ids=new Set(inc.map(l=>l.id));
      incoming.payLinks=[...inc, ...siteState.payLinks.filter(l=>!ids.has(l.id))];
    }
    siteState = incoming;
    fs.writeFile(STATE_FILE, JSON.stringify(siteState), ()=>{}); ghPut('state.json', siteState);
    return json(res, 200, {ok:true});
  }

  if (p === '/api/paylinks' && req.method === 'GET') {
    return json(res,200,{payLinks:(siteState&&siteState.payLinks)||[]});
  }
  if (p === '/api/paylinks' && req.method === 'POST') {
    if (!isAdminToken(cookies(req).edgefx_admin)) return json(res,401,{error:'admin requis, reconnecte-toi au superadmin'});
    const b=await readBody(req);
    if(!b||!b.id||!b.title) return json(res,400,{error:'lien invalide'});
    siteState=siteState||{}; siteState.payLinks=Array.isArray(siteState.payLinks)?siteState.payLinks:[];
    const i=siteState.payLinks.findIndex(l=>l.id===b.id);
    if(i>=0) siteState.payLinks[i]=b; else siteState.payLinks.push(b);
    fs.writeFile(STATE_FILE,JSON.stringify(siteState),()=>{}); ghPut('state.json',siteState);
    return json(res,200,{ok:true,count:siteState.payLinks.length});
  }
  if (p.startsWith('/api/paylinks/') && req.method === 'DELETE') {
    if (!isAdminToken(cookies(req).edgefx_admin)) return json(res,401,{error:'admin requis'});
    const id=decodeURIComponent(p.slice('/api/paylinks/'.length));
    if(siteState&&Array.isArray(siteState.payLinks)) siteState.payLinks=siteState.payLinks.filter(l=>l.id!==id);
    fs.writeFile(STATE_FILE,JSON.stringify(siteState),()=>{}); ghPut('state.json',siteState);
    return json(res,200,{ok:true});
  }
  if ((p === '/api/planning' || p === '/api/manual-payments') && req.method === 'POST') {
    if (!isAdminToken(cookies(req).edgefx_admin)) return json(res,401,{error:'admin requis, reconnecte-toi au superadmin'});
    const key = p === '/api/planning' ? 'planning' : 'manualPayments';
    const b=await readBody(req);
    const items=Array.isArray(b)?b:[b];
    siteState=siteState||{}; siteState[key]=Array.isArray(siteState[key])?siteState[key]:[];
    for(const it of items){ if(!it||!it.id) continue; const i=siteState[key].findIndex(x=>x.id===it.id); if(i>=0) siteState[key][i]=it; else siteState[key].push(it); }
    fs.writeFile(STATE_FILE,JSON.stringify(siteState),()=>{}); ghPut('state.json',siteState);
    return json(res,200,{ok:true,count:siteState[key].length});
  }
  if ((p.startsWith('/api/planning/') || p.startsWith('/api/manual-payments/')) && req.method === 'DELETE') {
    if (!isAdminToken(cookies(req).edgefx_admin)) return json(res,401,{error:'admin requis'});
    const key = p.startsWith('/api/planning/') ? 'planning' : 'manualPayments';
    const id=decodeURIComponent(p.split('/').pop());
    if(siteState&&Array.isArray(siteState[key])) siteState[key]=siteState[key].filter(x=>x.id!==id);
    fs.writeFile(STATE_FILE,JSON.stringify(siteState),()=>{}); ghPut('state.json',siteState);
    return json(res,200,{ok:true});
  }
  if (p === '/api/day-end' && req.method === 'POST') {
    if (!isAdminToken(cookies(req).edgefx_admin)) return json(res,401,{error:'admin requis'});
    const b=await readBody(req);
    siteState=siteState||{};
    siteState.dayEndAck=parisNow().toISOString().slice(0,10);
    if(b&&b.checklist) siteState.dayEndChecklist=b.checklist;
    { const d=parisNow(); do{ d.setDate(d.getDate()+1); }while(d.getDay()===0); d.setHours(10,0,0,0);
      // convert Paris wall time to UTC approx via offset
      const off=new Date(d.toLocaleString('en-US',{timeZone:'Europe/Paris'})).getTime()-d.getTime();
      siteState.pushQuietUntil=d.getTime()-off; }
    if(b&&b.tomorrow){
      siteState.planning=Array.isArray(siteState.planning)?siteState.planning:[];
      const d=new Date(parisNow()); d.setDate(d.getDate()+(d.getDay()===6?2:1));
      siteState.planning.push({id:'plan_'+crypto.randomBytes(6).toString('hex'),type:'livraison',title:'À reprendre demain',description:String(b.tomorrow).slice(0,2000),deadline:d.toISOString().slice(0,10),done:false});
    }
    fs.writeFile(STATE_FILE,JSON.stringify(siteState),()=>{}); ghPut('state.json',siteState);
    return json(res,200,{ok:true});
  }
  if (p === '/api/reviews' && req.method === 'GET') return json(res, 200, {reviews});
  if (p === '/api/reviews' && req.method === 'POST') {
    const sess = sessions.get(cookies(req).edgefx_session);
    if (!sess) return json(res, 401, {error:'connexion requise'});
    const b = await readBody(req);
    const review = {id:'rev_'+crypto.randomBytes(6).toString('hex'), email:sess.email,
      name:String(b.name||'').slice(0,80), product:String(b.product||'').slice(0,160),
      kind:String(b.kind||'service').slice(0,40),
      rating:Math.max(1,Math.min(5,parseInt(b.rating,10)||5)),
      text:String(b.text||'').slice(0,2000), date:new Date().toISOString()};
    if (!review.product || !review.text) return json(res, 400, {error:'avis incomplet'});
    reviews.unshift(review); saveReviews();
    return json(res, 200, {ok:true, review});
  }
  if (p.startsWith('/api/reviews/') && req.method === 'DELETE') {
    if (!isAdminToken(cookies(req).edgefx_admin)) return json(res, 401, {error:'admin requis'});
    reviews = reviews.filter(r=>r.id!==p.split('/')[3]); saveReviews();
    return json(res, 200, {ok:true});
  }

  if (p === '/api/quotes' && req.method === 'POST') {
    const b = await readBody(req);
    if (!b || !b.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(b.email)) return json(res, 400, {error:'email invalide'});
    const q = {id:'dev_'+crypto.randomBytes(6).toString('hex'), created_at:new Date().toISOString(), status:'pending', ...b};
    quotes.push(q); saveQuotes();
    sendPushAll('📩 Nouveau devis EDGEFX',`${q.section||'Demande'} — ${q.email}${q.telegram||q.whatsapp?' · '+(q.telegram||q.whatsapp):''}`);
    return json(res, 200, {ok:true, id:q.id});
  }
  if (p === '/api/quotes' && req.method === 'GET') {
    if (isAdminToken(cookies(req).edgefx_admin)) return json(res, 200, {quotes});
    const sess = sessions.get(cookies(req).edgefx_session);
    if (!sess) return json(res, 401, {error:'connexion requise'});
    return json(res, 200, {quotes: quotes.filter(q=>q.email===sess.email)});
  }
  if (p.startsWith('/api/quotes/') && req.method === 'PATCH') {
    if (!isAdminToken(cookies(req).edgefx_admin)) return json(res, 401, {error:'admin requis'});
    const id = p.split('/')[3]; const b = await readBody(req);
    const q = quotes.find(x=>x.id===id); if (!q) return json(res, 404, {error:'devis introuvable'});
    if (b.status) q.status = b.status;
    if (b.price !== undefined) q.price = b.price;
    if (b.reply !== undefined) q.reply = b.reply;
    saveQuotes();
    return json(res, 200, {ok:true, quote:q});
  }
  if (p.startsWith('/api/wl/') || p.startsWith('/wl-assets/') || p.startsWith('/wl/')) {
    try { if (await whiteLabel.handle(req, res, p, url.searchParams)) return; }
    catch(e) { return json(res, 500, {error:'erreur white label'}); }
  }
  if (p.startsWith('/api/')) return json(res, 404, {error:'route inconnue'});

  fs.readFile(INDEX, (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html introuvable'); }
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache'});
    res.end(data);
  });
});
server.listen(PORT, () => console.log('EDGEFX backend sur le port', PORT, '| Brevo:', BREVO_API_KEY ? 'clé présente' : 'clé absente'));
