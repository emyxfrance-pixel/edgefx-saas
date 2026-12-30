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
const accounts = new Map(); // email -> {prenom, createdAt, source}
const emailLog = [];

const hash = (s) => crypto.createHash('sha256').update(SECRET + s).digest('hex');
const json = (res, code, obj) => { res.writeHead(code, {'Content-Type':'application/json'}); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((ok) => { let d=''; req.on('data',c=>d+=c); req.on('end',()=>{ try{ok(JSON.parse(d||'{}'))}catch{ok({})} }); });
const cookies = (req) => Object.fromEntries((req.headers.cookie||'').split(';').map(s=>s.trim().split('=').map(decodeURIComponent)).filter(p=>p[0]));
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

async function sendBrevo(to, subject, html) {
  if (!BREVO_API_KEY) return {ok:false, error:'BREVO_API_KEY manquante côté serveur'};
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method:'POST',
    headers:{'api-key':BREVO_API_KEY,'Content-Type':'application/json','Accept':'application/json'},
    body: JSON.stringify({sender:{name:SENDER_NAME,email:SENDER_EMAIL}, replyTo:{email:REPLY_TO}, to:[{email:to}], subject, htmlContent:html})
  });
  const data = await r.json().catch(()=>({}));
  emailLog.unshift({at:new Date().toISOString(), to, subject, status:r.ok?'envoyé':'échec', detail:data.messageId||data.message||''});
  return {ok:r.ok, data};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/api/health') return json(res, 200, {ok:true, brevo:!!BREVO_API_KEY, sender:SENDER_EMAIL});
  if (p === '/api/admin/status') {
    if (!adminSessions.has(cookies(req).edgefx_admin)) return json(res, 401, {error:'admin requis'});
    return json(res, 200, {brevo:!!BREVO_API_KEY, sender:SENDER_EMAIL, accounts:[...accounts.entries()].map(([email,a])=>({email,...a})), emailLog:emailLog.slice(0,50)});
  }
  if (req.method === 'POST' && p === '/api/admin/login') {
    const b = await readBody(req);
    if (!ADMIN_PASSWORD || b.password !== ADMIN_PASSWORD) return json(res, 401, {error:'mot de passe incorrect'});
    const t = crypto.randomBytes(24).toString('hex'); adminSessions.add(t);
    res.writeHead(200, {'Content-Type':'application/json','Set-Cookie':`edgefx_admin=${t}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=86400`});
    return res.end(JSON.stringify({ok:true}));
  }
  if (req.method === 'POST' && p === '/api/admin/test-email') {
    if (!adminSessions.has(cookies(req).edgefx_admin)) return json(res, 401, {error:'admin requis'});
    const b = await readBody(req);
    if (!validEmail(b.to)) return json(res, 400, {error:'email invalide'});
    const r = await sendBrevo(b.to, b.subject || 'Email de test EDGEFX', emailHtml(b.title || 'Email de test', b.body || 'Si tu lis ceci, Brevo envoie bien depuis ton domaine.', null));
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
  if (p === '/api/auth/me') {
    const s = sessions.get(cookies(req).edgefx_session);
    if (!s || Date.now() > s.exp) return json(res, 401, {error:'non connecté'});
    return json(res, 200, {email:s.email, prenom:(accounts.get(s.email)||{}).prenom||''});
  }
  if (req.method === 'POST' && p === '/api/auth/logout') {
    sessions.delete(cookies(req).edgefx_session);
    res.writeHead(200, {'Content-Type':'application/json','Set-Cookie':'edgefx_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0'});
    return res.end(JSON.stringify({ok:true}));
  }
  if (p.startsWith('/api/')) return json(res, 404, {error:'route inconnue'});

  fs.readFile(INDEX, (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html introuvable'); }
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache'});
    res.end(data);
  });
});
server.listen(PORT, () => console.log('EDGEFX backend sur le port', PORT, '| Brevo:', BREVO_API_KEY ? 'clé présente' : 'clé absente'));
