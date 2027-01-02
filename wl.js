// EDGEFX White Labels — module séparé (Phase 1, 2027-01-02)
// Centre de contrôle des marques white label (Monster EA en premier) :
// tenants, utilisateurs, comptes MT5 (métadonnées seulement, jamais de mot de
// passe), invitations, usage, factures, audit. Persistance Postgres via
// DATABASE_URL, repli fichier local explicite pour le dev.
// Aucun secret en dur : clé TickerAll chiffrée AES-256-GCM avec un secret serveur.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COLLECTIONS = ['tenants','tenant_users','mt5_accounts','invitations','usage_daily','invoices','audit_log','app_kv','access_codes'];
const DEMO_CAP = 5;
const STATUSES = ['preparation','trial','active','suspended'];
const LANGS = ['fr','en'];
function validLang(v){ return LANGS.includes(v) ? v : null; }
// Slots = comptes live max CHOISIS par le propriétaire, toujours ≤ quotaLiveAccounts
// (plafond fixé par le superadmin). Sans choix explicite, slots = quota.
function slotsOf(t){
  const q = Math.max(0, parseInt(t.quotaLiveAccounts, 10) || 0);
  if (t.slotsLiveAccounts === undefined || t.slotsLiveAccounts === null) return q;
  return Math.min(q, Math.max(0, parseInt(t.slotsLiveAccounts, 10) || 0));
}

function nowIso(){ return new Date().toISOString(); }
function uid(prefix){ return prefix + '_' + crypto.randomBytes(8).toString('hex'); }
function sha256(s){ return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function validEmail(e){ return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(e||'')); }
function slugify(s){ return String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,40); }
function maskLogin(login){
  const s = String(login||'').trim(); if(!s) return '';
  return s.length <= 4 ? '••••' : '••••' + s.slice(-4);
}

function createWhiteLabel(opts){
  const secret = opts.secret || '';
  const getAuth = opts.getAuth;                 // (req) => {admin:bool, email:string|null}
  const dataFile = process.env.WL_DATA_FILE || path.join(__dirname, 'wl-data.json');
  const databaseUrl = process.env.DATABASE_URL || '';
  const internalSecret = process.env.WL_INTERNAL_SECRET || '';

  // ---------- chiffrement clé TickerAll ----------
  const encKey = crypto.createHash('sha256').update('edgefx-wl:' + secret).digest();
  function encryptSecret(plain){
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
    const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), enc.toString('base64url')].join('.');
  }
  // Déchiffrement INTERNE uniquement : utilisé par le seul endpoint interne
  // app-core (secret serveur WL_INTERNAL_SECRET). Aucune route publique ou
  // admin ne renvoie jamais la clé en clair (l'admin ne voit qu'un booléen).
  function decryptSecret(enc){
    try {
      const parts = String(enc || '').split('.');
      if (parts.length !== 4 || parts[0] !== 'v1') return null;
      const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, Buffer.from(parts[1], 'base64url'));
      decipher.setAuthTag(Buffer.from(parts[2], 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64url')), decipher.final()]).toString('utf8');
    } catch(e) { return null; }
  }

  // ---------- stockage ----------
  const db = { mode: databaseUrl ? 'postgres' : 'file-fallback', error: null, pool: null };
  const store = {}; COLLECTIONS.forEach(c => store[c] = new Map());

  function fileSave(){
    const obj = {}; COLLECTIONS.forEach(c => obj[c] = [...store[c].values()]);
    const tmp = dataFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj), {mode: 0o600});
    fs.renameSync(tmp, dataFile);
  }
  function fileLoad(){
    try {
      const obj = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      COLLECTIONS.forEach(c => { if (Array.isArray(obj[c])) obj[c].forEach(r => r && r.id && store[c].set(r.id, r)); });
    } catch(e) { /* premier démarrage */ }
  }

  async function pgInit(){
    const { Pool } = require('pg');
    db.pool = new Pool({ connectionString: databaseUrl,
      ssl: /localhost|127\.0\.0\.1/.test(databaseUrl) ? false : { rejectUnauthorized: false },
      max: 5 });
    for (const c of COLLECTIONS) {
      await db.pool.query(`CREATE TABLE IF NOT EXISTS wl_${c} (
        id TEXT PRIMARY KEY, tenant_id TEXT, owner_email TEXT, slug TEXT, status TEXT,
        data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await db.pool.query(`CREATE INDEX IF NOT EXISTS wl_${c}_tenant_idx ON wl_${c} (tenant_id)`);
    }
    await db.pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS wl_tenants_slug_uidx ON wl_tenants (slug) WHERE slug IS NOT NULL`);
    for (const c of COLLECTIONS) {
      const r = await db.pool.query(`SELECT data FROM wl_${c}`);
      r.rows.forEach(row => { const rec = row.data; if (rec && rec.id) store[c].set(rec.id, rec); });
    }
  }
  async function persist(collection, rec){
    if (db.mode === 'postgres' && db.pool) {
      await db.pool.query(
        `INSERT INTO wl_${collection} (id, tenant_id, owner_email, slug, status, data, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,now())
         ON CONFLICT (id) DO UPDATE SET tenant_id=$2, owner_email=$3, slug=$4, status=$5, data=$6, updated_at=now()`,
        [rec.id, rec.tenantId || null, rec.ownerEmail || null, rec.slug || null, rec.status || null, JSON.stringify(rec)]);
    } else fileSave();
  }
  async function persistDelete(collection, id){
    if (db.mode === 'postgres' && db.pool) await db.pool.query(`DELETE FROM wl_${collection} WHERE id=$1`, [id]);
    else fileSave();
  }
  async function put(collection, rec){ rec.updatedAt = nowIso(); store[collection].set(rec.id, rec); await persist(collection, rec); return rec; }
  async function del(collection, id){ store[collection].delete(id); await persistDelete(collection, id); }

  async function audit(actor, action, tenantId, detail){
    const rec = { id: uid('aud'), tenantId: tenantId || null, actor: actor || 'system',
      action, detail: String(detail || '').slice(0, 300), at: nowIso() };
    store.audit_log.set(rec.id, rec);
    try { await persist('audit_log', rec); } catch(e) {}
  }

  // ---------- vues publiques (jamais la clé) ----------
  function tenantView(t){
    if (!t) return null;
    const { tickerallKeyEnc, ...rest } = t;
    return { ...rest, tickerallKeyConfigured: !!tickerallKeyEnc,
      defaultLang: validLang(t.defaultLang) || 'fr', // migration douce : 'fr' si absent (données existantes)
      slotsLiveAccounts: slotsOf(t),
      quotaMaxLiveAccounts: Math.max(0, parseInt(t.quotaLiveAccounts, 10) || 0),
      newOpensBlocked: t.status === 'suspended' || t.status === 'preparation',
      publicUrl: 'https://' + t.slug + '.edgefx.fr' };
  }
  function findTenant(idOrSlug){
    return store.tenants.get(idOrSlug) ||
      [...store.tenants.values()].find(t => t.slug === idOrSlug) || null;
  }
  // Résolution par sous-domaine : « monsterea.edgefx.fr » → slug « monsterea »
  function findTenantByHost(host){
    const label = String(host || '').split('.')[0].toLowerCase();
    return label ? findTenant(label) : null;
  }
  // Texte d'invitation : personnalisé par le propriétaire, sinon défaut par langue
  const INVITE_TEXT_DEFAULTS = {
    fr: 'Bienvenue ! Installe l\'application, connecte-toi avec ton adresse e-mail, puis branche ton compte MT5 (serveur, login et mot de passe de ton broker). Tes identifiants MT5 ne sont jamais visibles par le propriétaire de l\'application. Le trading comporte un risque de perte.',
    en: 'Welcome! Install the app, sign in with your email address, then connect your MT5 account (your broker\'s server, login and password). Your MT5 credentials are never visible to the app owner. Trading involves a risk of loss.' };
  function inviteTextOf(t){
    const custom = String(t.inviteText || '').trim();
    if (custom) return custom;
    return INVITE_TEXT_DEFAULTS[validLang(t.defaultLang) || 'fr'];
  }
  function validInviteText(v){
    if (v === null || v === '') return null; // retour au texte par défaut
    const s = String(v);
    return s.length <= 2000 ? s : undefined; // undefined = invalide
  }
  // Rôle d'un e-mail vis-à-vis d'un tenant : propriétaire / membre / aucun
  function roleOf(t, email){
    const e = String(email || '').toLowerCase();
    if (!e) return 'none';
    if (t.ownerEmail && t.ownerEmail === e) return 'owner';
    const u = [...store.tenant_users.values()].find(x => x.tenantId === t.id && x.email === e);
    if (u && u.status === 'active') return 'member';
    return 'none';
  }
  // Code d'accès moteur à usage unique (voir flux documenté plus bas) :
  // seul le hash est stocké, expiration 10 minutes.
  async function issueAccessCode(t, email, role){
    const code = crypto.randomBytes(24).toString('base64url');
    const rec = { id: uid('acc'), tenantId: t.id, email: String(email).toLowerCase(), role,
      codeHash: sha256(code), status: 'pending', createdAt: nowIso(),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(), usedAt: null };
    await put('access_codes', rec);
    return { code, expiresAt: rec.expiresAt,
      appUrl: 'https://' + t.slug + '.edgefx.fr/wl-auth?code=' + code };
  }
  function tenantAccounts(tenantId){ return [...store.mt5_accounts.values()].filter(a => a.tenantId === tenantId); }
  function liveCount(tenantId){ return tenantAccounts(tenantId).filter(a => a.kind === 'live' && a.status !== 'disabled').length; }
  function demoCount(tenantId){ return tenantAccounts(tenantId).filter(a => a.kind === 'demo' && a.status !== 'disabled').length; }

  function billingEstimate(t, month){
    const m = /^\d{4}-\d{2}$/.test(month || '') ? month : nowIso().slice(0, 7);
    const usage = [...store.usage_daily.values()].filter(u => u.tenantId === t.id && String(u.day).startsWith(m));
    let peak = usage.reduce((mx, u) => Math.max(mx, Number(u.liveAccounts) || 0), 0);
    const current = liveCount(t.id);
    if (m === nowIso().slice(0, 7)) peak = Math.max(peak, current);
    const price = Number(t.pricePerAccountEur) || 0;
    const subtotal = Math.round(peak * price * 100) / 100;
    const minimum = Number(t.minMonthlyEur) || 0;
    const total = t.status === 'active' || t.status === 'trial'
      ? Math.max(subtotal, minimum) : subtotal;
    return { tenantId: t.id, month: m, peakLiveAccounts: peak, currentLiveAccounts: current,
      slotsLiveAccounts: slotsOf(t), quotaMaxLiveAccounts: Math.max(0, parseInt(t.quotaLiveAccounts, 10) || 0),
      demoAccounts: demoCount(t.id), demoCap: DEMO_CAP, pricePerAccountEur: price,
      subtotalEur: subtotal, minMonthlyEur: minimum, totalEur: Math.round(total * 100) / 100,
      currency: 'EUR', rule: 'pic de comptes live actifs dans le mois × prix par compte, démo gratuit plafonné' };
  }

  async function seedMonster(){
    if ([...store.tenants.values()].some(t => t.slug === 'monsterea')) return;
    const t = { id: uid('ten'), slug: 'monsterea', name: 'Monster EA', color: '#22e06c',
      logoUrl: '/wl-assets/monster-ea-logo.webp', ownerEmail: null,
      pricePerAccountEur: 7, minMonthlyEur: 0, quotaLiveAccounts: 10, slotsLiveAccounts: 10,
      defaultLang: 'fr', inviteText: null,
      strategies: ['burst-gold','aura','forex-burst'], status: 'preparation',
      tickerallKeyEnc: null, createdAt: nowIso(), note: 'En préparation : propriétaire et clé TickerAll à renseigner dans le superadmin.' };
    await put('tenants', t);
    await audit('system', 'tenant.seed', t.id, 'Monster EA créé en préparation');
  }

  const ready = (async () => {
    if (db.mode === 'postgres') {
      try { await pgInit(); }
      catch(e) { db.mode = 'file-fallback'; db.error = 'postgres indisponible, repli fichier local'; fileLoad(); }
    } else fileLoad();
    await seedMonster();
  })();

  // ---------- HTTP ----------
  function send(res, code, obj){
    res.writeHead(code, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
    res.end(JSON.stringify(obj));
  }
  function readBody(req){
    return new Promise(resolve => {
      let d = ''; let tooBig = false;
      req.on('data', c => { d += c; if (d.length > 1200000) tooBig = true; });
      req.on('end', () => { if (tooBig) return resolve(null);
        try { resolve(d ? JSON.parse(d) : {}); } catch(e){ resolve(null); } });
    });
  }
  function escHtml(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
  function sendHtml(res, code, html){
    res.writeHead(code, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
    res.end(html);
  }
  // Page d'invitation publique à la marque, servie par edgefx.fr
  // (route /wl/:slug/invite/:token) : c'est edgefx.fr qui connaît le branding,
  // le texte du propriétaire et l'état de l'invitation ; app-core ne sert que
  // l'app elle-même, rejointe via le code d'accès à usage unique émis à
  // l'acceptation.
  function invitePageHtml(t, inv, token){
    const lang = validLang(t.defaultLang) || 'fr';
    const L = lang === 'en' ? {
      install: 'You are invited to join', email: 'Your email address', consent: 'I agree that my MT5 account will be connected to this app and managed according to its settings.',
      accept: 'Accept the invitation and open the app', open: 'Open the app', invalid: 'This invitation link is invalid, expired or already used.',
      done: 'Invitation accepted. Use this button right away (link valid 10 minutes):' }
    : { install: 'Tu es invité à rejoindre', email: 'Ton adresse e-mail', consent: 'J\'accepte que mon compte MT5 soit connecté à cette application et géré selon ses réglages.',
      accept: 'Accepter l\'invitation et ouvrir l\'application', open: 'Ouvrir l\'application', invalid: 'Ce lien d\'invitation est invalide, expiré ou déjà utilisé.',
      done: 'Invitation acceptée. Utilise ce bouton tout de suite (lien valable 10 minutes) :' };
    const head = '<!doctype html><html lang="' + lang + '"><head><meta charset="utf-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<title>' + escHtml(t.name) + '</title></head>'
      + '<body style="margin:0;background:#0b0b0d;color:#f2f2f2;font-family:Arial,Helvetica,sans-serif">'
      + '<main style="max-width:520px;margin:0 auto;padding:36px 20px;text-align:center">';
    const logo = t.logoDataUrl || t.logoUrl;
    const brand = (logo ? '<img src="' + escHtml(logo) + '" alt="" style="width:96px;height:96px;object-fit:cover;border-radius:24px">' : '')
      + '<h1 style="margin:16px 0 4px;font-size:30px">' + escHtml(t.name) + '</h1>'
      + '<p style="color:#aaa;margin:0 0 20px">' + escHtml(L.install) + ' ' + escHtml(t.name) + '</p>'
      + '<p style="line-height:1.6;color:#ddd;text-align:left;background:#151518;border-radius:14px;padding:16px">'
      + escHtml(inviteTextOf(t)).replace(/\n/g, '<br>') + '</p>';
    if (!inv) return head + brand
      + '<p style="background:#2a1215;border-radius:14px;padding:16px;color:#ffb3ba">' + escHtml(L.invalid) + '</p></main></body></html>';
    return head + brand
      + '<form id="f" style="text-align:left;margin-top:20px">'
      + '<label style="display:block;font-size:13px;color:#aaa;margin-bottom:6px">' + escHtml(L.email) + '</label>'
      + '<input id="em" type="email" required value="' + escHtml(inv.email || '') + '" style="width:100%;box-sizing:border-box;padding:13px;border-radius:12px;border:1px solid #333;background:#151518;color:#fff;font-size:16px">'
      + '<label style="display:flex;gap:10px;align-items:flex-start;margin:16px 0;font-size:13px;color:#ccc;line-height:1.5">'
      + '<input id="cs" type="checkbox" required style="margin-top:3px"><span>' + escHtml(L.consent) + '</span></label>'
      + '<button type="submit" style="width:100%;padding:15px;border:0;border-radius:13px;background:' + escHtml(t.color || '#22e06c')
      + ';color:#04150a;font-weight:800;font-size:16px;cursor:pointer">' + escHtml(L.accept) + '</button>'
      + '<p id="msg" style="font-weight:700"></p></form>'
      + '<script>document.getElementById("f").addEventListener("submit",function(e){e.preventDefault();'
      + 'fetch("/api/wl/invitations/accept",{method:"POST",headers:{"Content-Type":"application/json"},'
      + 'body:JSON.stringify({token:' + JSON.stringify(token) + ',email:document.getElementById("em").value,consent:document.getElementById("cs").checked})})'
      + '.then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.error||r.status);return d;});})'
      + '.then(function(d){document.getElementById("f").innerHTML="<p>" + ' + JSON.stringify(L.done) + ' + "</p>"'
      + '+"<a href=\\""+d.appAccess.appUrl+"\\" style=\\"display:block;padding:15px;border-radius:13px;background:'
      + escHtml(t.color || '#22e06c') + ';color:#04150a;font-weight:800;text-decoration:none\\">" + ' + JSON.stringify(L.open) + ' + "</a>";})'
      + '.catch(function(err){document.getElementById("msg").textContent=err.message;});});</script>'
      + '</main></body></html>';
  }

  function isInternal(req){
    if (!internalSecret || internalSecret.length < 16) return false;
    const given = String(req.headers['x-edgefx-internal'] || '');
    return given.length === internalSecret.length &&
      crypto.timingSafeEqual(Buffer.from(given), Buffer.from(internalSecret));
  }

  async function registerAccount(t, b, actor){
    if (b && ('password' in b || 'mt5Password' in b || 'motDePasse' in b))
      return { code: 400, error: 'mot de passe MT5 refusé ici : il ne transite jamais par ce panel' };
    const kind = b.kind === 'demo' ? 'demo' : 'live';
    if (kind === 'live') {
      if (t.status === 'suspended') return { code: 403, error: 'application suspendue : nouvelles ouvertures bloquées, positions ouvertes toujours gérées' };
      if (t.status === 'preparation') return { code: 403, error: 'application en préparation' };
      if (!b.force && liveCount(t.id) >= slotsOf(t))
        return { code: 409, error: 'slots de comptes live pleins (' + slotsOf(t) + ' choisi(s), plafond ' +
          (Number(t.quotaLiveAccounts) || 0) + ') : le propriétaire peut augmenter ses slots jusqu\'au plafond fixé par EDGEFX' };
    } else if (!b.force && demoCount(t.id) >= DEMO_CAP) {
      return { code: 409, error: 'plafond de comptes démo atteint (' + DEMO_CAP + ')' };
    }
    const acc = { id: uid('acc'), tenantId: t.id,
      userEmail: validEmail(b.userEmail) ? String(b.userEmail).toLowerCase() : null,
      broker: String(b.broker || '').slice(0, 80),
      server: String(b.server || '').slice(0, 80),
      loginMasked: maskLogin(b.loginMasked || b.login),
      kind, status: ['connected','disconnected','disabled'].includes(b.status) ? b.status : 'connected',
      equityEur: Number.isFinite(Number(b.equityEur)) ? Number(b.equityEur) : null,
      robotActive: !!b.robotActive, createdAt: nowIso() };
    await put('mt5_accounts', acc);
    // usage du jour (pic facturable)
    const day = nowIso().slice(0, 10);
    const uId = 'use_' + t.id + '_' + day;
    const prev = store.usage_daily.get(uId);
    await put('usage_daily', { id: uId, tenantId: t.id, day,
      liveAccounts: Math.max(prev ? prev.liveAccounts : 0, liveCount(t.id)),
      demoAccounts: demoCount(t.id) });
    await audit(actor, 'account.register', t.id, kind + ' ' + acc.loginMasked);
    return { code: 201, account: acc };
  }

  async function handle(req, res, pathname, query){
    await ready;
    const p = pathname;
    const method = req.method;
    const auth = getAuth(req) || {};
    const actor = auth.admin ? 'superadmin' : (auth.email || 'anonymous');

    // logo Monster EA (asset public de marque, embarqué en base64 : le dépôt
    // ne contient que du texte, pas de binaire .webp)
    if (p === '/wl-assets/monster-ea-logo.webp' && method === 'GET') {
      try {
        const data = Buffer.from(require('./wl-assets/monster-logo'), 'base64');
        res.writeHead(200, {'Content-Type':'image/webp', 'Cache-Control':'public, max-age=86400'});
        res.end(data);
      } catch(e) { res.writeHead(404); res.end('asset introuvable'); }
      return true;
    }
    if (p === '/wl-assets/wl-panel.js' && method === 'GET') {
      fs.readFile(path.join(__dirname, 'wl-assets', 'wl-panel.js'), (err, data) => {
        if (err) { res.writeHead(404); return res.end('asset introuvable'); }
        res.writeHead(200, {'Content-Type':'application/javascript; charset=utf-8', 'Cache-Control':'no-cache'});
        res.end(data);
      });
      return true;
    }
    // ---- public : page d'invitation à la marque (HTML, servie par edgefx.fr) ----
    const pm = p.match(/^\/wl\/([a-z0-9-]+)\/invite\/([A-Za-z0-9_-]+)$/);
    if (pm && method === 'GET') {
      const t = findTenant(pm[1]);
      if (!t) { res.writeHead(404, {'Content-Type':'text/plain; charset=utf-8'}); res.end('application introuvable'); return true; }
      let inv = [...store.invitations.values()].find(i => i.tokenHash === sha256(pm[2]) && i.tenantId === t.id);
      if (inv && (inv.status !== 'pending' || new Date(inv.expiresAt) < new Date())) inv = null;
      sendHtml(res, inv ? 200 : 404, invitePageHtml(t, inv, pm[2]));
      return true;
    }
    if (!p.startsWith('/api/wl/')) return false;

    // ---- public : branding d'une marque (page d'installation PWA) ----
    let m = p.match(/^\/api\/wl\/public\/([a-z0-9-]+)$/);
    if (m && method === 'GET') {
      const t = findTenant(m[1]);
      if (!t) { send(res, 404, {error:'application introuvable'}); return true; }
      send(res, 200, { slug: t.slug, name: t.name, color: t.color, logoUrl: t.logoUrl,
        logoDataUrl: t.logoDataUrl || null, status: t.status, strategies: t.strategies,
        inviteText: inviteTextOf(t),
        defaultLang: validLang(t.defaultLang) || 'fr' });
      return true;
    }
    // ---- public : acceptation d'invitation (crée l'utilisateur tenant) ----
    if (p === '/api/wl/invitations/accept' && method === 'POST') {
      const b = await readBody(req);
      if (!b || !b.token || !validEmail(b.email)) { send(res, 400, {error:'token et e-mail valides requis'}); return true; }
      const inv = [...store.invitations.values()].find(i => i.tokenHash === sha256(b.token));
      if (!inv || inv.status !== 'pending') { send(res, 404, {error:'invitation introuvable ou déjà utilisée'}); return true; }
      if (new Date(inv.expiresAt) < new Date()) { send(res, 410, {error:'invitation expirée'}); return true; }
      const t = findTenant(inv.tenantId);
      if (!t || t.status === 'suspended' || t.status === 'preparation') { send(res, 403, {error:'application non disponible'}); return true; }
      const email = String(b.email).toLowerCase();
      let user = [...store.tenant_users.values()].find(u => u.tenantId === t.id && u.email === email);
      if (!user) {
        user = { id: uid('usr'), tenantId: t.id, email, role: 'member', status: 'active',
          consentAt: b.consent ? nowIso() : null, createdAt: nowIso() };
        await put('tenant_users', user);
      } else if (user.status === 'revoked') { send(res, 403, {error:'accès révoqué par le propriétaire'}); return true; }
      inv.status = 'accepted'; inv.acceptedBy = email; inv.acceptedAt = nowIso();
      await put('invitations', inv);
      await audit(email, 'invitation.accept', t.id, email);
      // L'acceptation émet directement le code d'accès moteur à usage unique :
      // la page d'invitation s'en sert pour le bouton « Ouvrir l'application ».
      const appAccess = await issueAccessCode(t, email, 'member');
      send(res, 200, { ok: true, tenant: { slug: t.slug, name: t.name, color: t.color, logoUrl: t.logoUrl,
          defaultLang: validLang(t.defaultLang) || 'fr' },
        appAccess,
        next: 'connecter le compte MT5 dans l\'application ' + t.name });
      return true;
    }

    // ---- interne app-core : CONFIG COMPLÈTE d'un tenant (secret serveur
    // WL_INTERNAL_SECRET uniquement, en-tête x-edgefx-internal). C'est le SEUL
    // endroit où la clé TickerAll ressort, déchiffrée, pour le moteur. ----
    function tenantConfig(t){
      return { tenant: { id: t.id, slug: t.slug, name: t.name, color: t.color,
          logoUrl: t.logoUrl, logoDataUrl: t.logoDataUrl || null,
          defaultLang: validLang(t.defaultLang) || 'fr', inviteText: inviteTextOf(t),
          status: t.status, newOpensBlocked: t.status === 'suspended' || t.status === 'preparation',
          strategies: t.strategies, slotsLiveAccounts: slotsOf(t),
          quotaMaxLiveAccounts: Math.max(0, parseInt(t.quotaLiveAccounts, 10) || 0),
          ownerEmail: t.ownerEmail, publicUrl: 'https://' + t.slug + '.edgefx.fr' },
        tickerallKey: t.tickerallKeyEnc ? decryptSecret(t.tickerallKeyEnc) : null,
        tickerallKeyConfigured: !!t.tickerallKeyEnc };
    }
    m = p.match(/^\/api\/wl\/internal\/tenants\/([^/]+)\/config$/);
    if (m && method === 'GET') {
      if (!isInternal(req)) { send(res, 403, {error:'secret interne invalide'}); return true; }
      const t = findTenant(decodeURIComponent(m[1]));
      if (!t) { send(res, 404, {error:'tenant introuvable'}); return true; }
      send(res, 200, tenantConfig(t));
      return true;
    }
    if (p === '/api/wl/internal/config' && method === 'GET') {
      if (!isInternal(req)) { send(res, 403, {error:'secret interne invalide'}); return true; }
      const t = (query && query.get('slug')) ? findTenant(query.get('slug'))
        : findTenantByHost(query && (query.get('host') || query.get('subdomain')));
      if (!t) { send(res, 404, {error:'tenant introuvable'}); return true; }
      send(res, 200, tenantConfig(t));
      return true;
    }
    // ---- interne app-core : rôle/accès d'un e-mail pour un tenant ----
    if (p === '/api/wl/internal/access' && method === 'POST') {
      if (!isInternal(req)) { send(res, 403, {error:'secret interne invalide'}); return true; }
      const b = await readBody(req);
      const t = b && findTenant(b.slug || b.tenantId);
      if (!t) { send(res, 404, {error:'tenant introuvable'}); return true; }
      const role = roleOf(t, b.email);
      send(res, 200, { email: String(b.email || '').toLowerCase(), role,
        access: role !== 'none' && t.status !== 'preparation',
        tenantStatus: t.status, newOpensBlocked: t.status === 'suspended' || t.status === 'preparation' });
      return true;
    }
    // ---- interne app-core : échange d'un code d'accès à usage unique ----
    // Flux de connexion retenu (la session edgefx.fr est un cookie hôte-seul
    // adossé à une Map mémoire de server.js : non transportable vers le
    // sous-domaine/domaine d'app-core, et non signée) :
    //  1. l'utilisateur connecté sur edgefx.fr (ou venant d'accepter une
    //     invitation) obtient un code à usage unique, 10 min, hash stocké ;
    //  2. l'app du tenant reçoit le code (lien /wl-auth?code=…) ;
    //  3. app-core appelle cet endpoint serveur-à-serveur, le code est
    //     consommé, edgefx.fr renvoie e-mail + rôle + statut d'accès ;
    //  4. app-core crée SA session moteur à partir de cette réponse.
    if (p === '/api/wl/internal/session/exchange' && method === 'POST') {
      if (!isInternal(req)) { send(res, 403, {error:'secret interne invalide'}); return true; }
      const b = await readBody(req);
      if (!b || !b.code) { send(res, 400, {error:'code requis'}); return true; }
      const rec = [...store.access_codes.values()].find(c => c.codeHash === sha256(b.code));
      if (!rec) { send(res, 404, {error:'code introuvable'}); return true; }
      const t = findTenant(rec.tenantId);
      const asked = b.slug || b.tenantId;
      if (asked && (!t || (asked !== t.slug && asked !== t.id))) {
        send(res, 403, {error:'code émis pour un autre tenant'}); return true; } // non consommé
      if (!t) { send(res, 404, {error:'tenant introuvable'}); return true; }
      if (rec.status !== 'pending') { send(res, 409, {error:'code déjà utilisé'}); return true; }
      if (new Date(rec.expiresAt) < new Date()) { send(res, 410, {error:'code expiré'}); return true; }
      if (t.status === 'preparation') { send(res, 403, {error:'application en préparation'}); return true; }
      const role = roleOf(t, rec.email); // revérifié au moment de l'échange (révocation entre-temps)
      if (role === 'none') { send(res, 403, {error:'accès révoqué ou inexistant pour ce tenant'}); return true; }
      rec.status = 'used'; rec.usedAt = nowIso();
      await put('access_codes', rec);
      await audit(rec.email, 'access-code.exchange', t.id, 'rôle ' + role);
      send(res, 200, { ok: true, email: rec.email, role,
        tenant: { slug: t.slug, name: t.name, color: t.color, logoUrl: t.logoUrl,
          defaultLang: validLang(t.defaultLang) || 'fr', status: t.status,
          newOpensBlocked: t.status === 'suspended', strategies: t.strategies,
          slotsLiveAccounts: slotsOf(t) },
        access: { granted: true, tenantStatus: t.status,
          newOpensBlocked: t.status === 'suspended' } });
      return true;
    }

    // ---- interne app-core : usage + comptes (secret serveur) ----
    if (p === '/api/wl/internal/accounts' && method === 'POST') {
      if (!isInternal(req) && !auth.admin) { send(res, 403, {error:'secret interne invalide'}); return true; }
      const b = await readBody(req);
      const t = b && findTenant(b.tenantId || b.slug);
      if (!t) { send(res, 404, {error:'tenant introuvable'}); return true; }
      const r = await registerAccount(t, b, 'app-core');
      send(res, r.code, r.error ? {error: r.error} : {ok: true, account: r.account});
      return true;
    }

    // ---- superadmin ----
    if (p.startsWith('/api/wl/admin/')) {
      if (!auth.admin) { send(res, 401, {error:'superadmin requis'}); return true; }
      if (p === '/api/wl/admin/tenants' && method === 'GET') {
        send(res, 200, { tenants: [...store.tenants.values()].map(t => ({
          ...tenantView(t), liveAccounts: liveCount(t.id), demoAccounts: demoCount(t.id),
          users: [...store.tenant_users.values()].filter(u => u.tenantId === t.id && u.status === 'active').length,
          billing: billingEstimate(t) })) });
        return true;
      }
      if (p === '/api/wl/admin/tenants' && method === 'POST') {
        const b = await readBody(req);
        const slug = slugify(b && (b.slug || b.name));
        if (!slug || !b.name) { send(res, 400, {error:'nom et slug requis'}); return true; }
        if ([...store.tenants.values()].some(t => t.slug === slug)) { send(res, 409, {error:'slug déjà pris'}); return true; }
        if (b.defaultLang !== undefined && !validLang(b.defaultLang)) { send(res, 400, {error:'langue par défaut invalide (fr ou en)'}); return true; }
        const quotaNew = Math.max(0, parseInt(b.quotaLiveAccounts, 10) || 10);
        const t = { id: uid('ten'), slug, name: String(b.name).slice(0, 60),
          color: /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : '#111111',
          logoUrl: String(b.logoUrl || '').slice(0, 500) || null, logoDataUrl: null,
          ownerEmail: validEmail(b.ownerEmail) ? String(b.ownerEmail).toLowerCase() : null,
          pricePerAccountEur: Number.isFinite(Number(b.pricePerAccountEur)) ? Number(b.pricePerAccountEur) : 7,
          minMonthlyEur: Number.isFinite(Number(b.minMonthlyEur)) ? Number(b.minMonthlyEur) : 0,
          quotaLiveAccounts: quotaNew,
          slotsLiveAccounts: b.slotsLiveAccounts !== undefined
            ? Math.min(quotaNew, Math.max(0, parseInt(b.slotsLiveAccounts, 10) || 0)) : quotaNew,
          defaultLang: validLang(b.defaultLang) || 'fr',
          inviteText: b.inviteText !== undefined && validInviteText(b.inviteText) !== undefined
            ? validInviteText(b.inviteText) : null,
          strategies: Array.isArray(b.strategies) ? b.strategies.slice(0, 12).map(String) : [],
          status: 'preparation', tickerallKeyEnc: null, createdAt: nowIso() };
        await put('tenants', t);
        await audit(actor, 'tenant.create', t.id, slug);
        send(res, 201, { ok: true, tenant: tenantView(t) });
        return true;
      }
      m = p.match(/^\/api\/wl\/admin\/tenants\/([^/]+)(\/.*)?$/);
      if (m) {
        const t = findTenant(decodeURIComponent(m[1]));
        if (!t) { send(res, 404, {error:'tenant introuvable'}); return true; }
        const sub = m[2] || '';
        if (sub === '' && method === 'PATCH') {
          const b = await readBody(req); if (!b) { send(res, 400, {error:'JSON invalide'}); return true; }
          if (b.ownerEmail !== undefined) t.ownerEmail = validEmail(b.ownerEmail) ? String(b.ownerEmail).toLowerCase() : null;
          if (b.pricePerAccountEur !== undefined && Number.isFinite(Number(b.pricePerAccountEur))) t.pricePerAccountEur = Number(b.pricePerAccountEur);
          if (b.minMonthlyEur !== undefined && Number.isFinite(Number(b.minMonthlyEur))) t.minMonthlyEur = Number(b.minMonthlyEur);
          if (b.quotaLiveAccounts !== undefined) t.quotaLiveAccounts = Math.max(0, parseInt(b.quotaLiveAccounts, 10) || 0);
          if (b.defaultLang !== undefined) {
            const l = validLang(b.defaultLang);
            if (!l) { send(res, 400, {error:'langue par défaut invalide (fr ou en)'}); return true; }
            t.defaultLang = l;
          }
          if (b.slotsLiveAccounts !== undefined) // jamais au-dessus du plafond superadmin
            t.slotsLiveAccounts = Math.min(Math.max(0, parseInt(t.quotaLiveAccounts, 10) || 0),
              Math.max(0, parseInt(b.slotsLiveAccounts, 10) || 0));
          if (b.inviteText !== undefined) {
            const it = validInviteText(b.inviteText);
            if (it === undefined) { send(res, 400, {error:'texte d\'invitation trop long (2000 caractères max)'}); return true; }
            t.inviteText = it;
          }
          if (Array.isArray(b.strategies)) t.strategies = b.strategies.slice(0, 12).map(String);
          if (b.status !== undefined) {
            if (!STATUSES.includes(b.status)) { send(res, 400, {error:'statut invalide'}); return true; }
            if (b.status === 'active' && (!t.ownerEmail || !t.tickerallKeyEnc)) {
              send(res, 409, {error:'activation impossible : il manque ' +
                [!t.ownerEmail && 'l\'e-mail du propriétaire', !t.tickerallKeyEnc && 'la clé TickerAll'].filter(Boolean).join(' et ')});
              return true;
            }
            t.status = b.status;
          }
          await put('tenants', t);
          await audit(actor, 'tenant.update', t.id, 'statut=' + t.status + ' proprio=' + (t.ownerEmail || '-'));
          send(res, 200, { ok: true, tenant: tenantView(t) });
          return true;
        }
        if (sub === '/tickerall-key' && method === 'POST') {
          const b = await readBody(req);
          if (!b || !b.key || String(b.key).length < 8) { send(res, 400, {error:'clé TickerAll invalide'}); return true; }
          t.tickerallKeyEnc = encryptSecret(String(b.key).trim());
          await put('tenants', t);
          await audit(actor, 'tenant.tickerall-key.set', t.id, 'clé configurée (valeur jamais journalisée)');
          send(res, 200, { ok: true, tickerallKeyConfigured: true });
          return true;
        }
        if (sub === '/tickerall-key' && method === 'DELETE') {
          t.tickerallKeyEnc = null; await put('tenants', t);
          await audit(actor, 'tenant.tickerall-key.delete', t.id, '');
          send(res, 200, { ok: true, tickerallKeyConfigured: false });
          return true;
        }
        if (sub === '/accounts' && method === 'POST') {
          const b = await readBody(req);
          const r = await registerAccount(t, b || {}, actor);
          send(res, r.code, r.error ? {error: r.error} : {ok: true, account: r.account});
          return true;
        }
        if (sub === '/invoices/generate' && method === 'POST') {
          const b = await readBody(req) || {};
          const est = billingEstimate(t, b.month);
          let inv = [...store.invoices.values()].find(i => i.tenantId === t.id && i.month === est.month && i.status !== 'cancelled');
          if (!inv) {
            inv = { id: uid('inv'), tenantId: t.id, month: est.month, amountEur: est.totalEur,
              peakLiveAccounts: est.peakLiveAccounts, pricePerAccountEur: est.pricePerAccountEur,
              status: 'pending', createdAt: nowIso(), paidAt: null, paymentProvider: null };
            await put('invoices', inv);
            await audit(actor, 'invoice.generate', t.id, est.month + ' ' + est.totalEur + ' €');
          }
          send(res, 200, { ok: true, invoice: inv, estimate: est });
          return true;
        }
        m = sub.match(/^\/invoices\/([^/]+)$/);
        if (m && method === 'PATCH') {
          const inv = store.invoices.get(m[1]);
          if (!inv || inv.tenantId !== t.id) { send(res, 404, {error:'facture introuvable'}); return true; }
          const b = await readBody(req) || {};
          if (['pending','paid','cancelled'].includes(b.status)) {
            inv.status = b.status;
            inv.paidAt = b.status === 'paid' ? nowIso() : null;
            if (b.paymentProvider) inv.paymentProvider = String(b.paymentProvider).slice(0, 30);
          }
          await put('invoices', inv);
          await audit(actor, 'invoice.' + inv.status, t.id, inv.month);
          send(res, 200, { ok: true, invoice: inv });
          return true;
        }
        if (sub === '/audit' && method === 'GET') {
          send(res, 200, { audit: [...store.audit_log.values()].filter(a => a.tenantId === t.id).slice(-100).reverse() });
          return true;
        }
      }
      send(res, 404, {error:'route white label inconnue'});
      return true;
    }

    // ---- propriétaire (espace client) : isolation stricte par ownerEmail ----
    if (p.startsWith('/api/wl/me/')) {
      if (!auth.email) { send(res, 401, {error:'connexion requise'}); return true; }
      // émission d'un code d'accès moteur (propriétaire OU membre accepté) :
      // l'utilisateur connecté sur edgefx.fr l'utilise pour ouvrir l'app du
      // tenant, app-core l'échange via /api/wl/internal/session/exchange.
      if (p === '/api/wl/me/access-code' && method === 'POST') {
        const b = await readBody(req);
        const t = b && findTenant(b.tenant || b.slug || b.tenantId);
        if (!t) { send(res, 404, {error:'application introuvable'}); return true; }
        const role = roleOf(t, auth.email);
        if (role === 'none') { send(res, 403, {error:'aucun accès à cette application pour ce compte'}); return true; }
        if (t.status === 'preparation') { send(res, 403, {error:'application en préparation'}); return true; }
        const ac = await issueAccessCode(t, auth.email, role);
        await audit(auth.email, 'access-code.issue', t.id, 'rôle ' + role);
        send(res, 201, { ok: true, accessCode: ac, tenant: { slug: t.slug, name: t.name }, role });
        return true;
      }
      const mine = [...store.tenants.values()].filter(t => t.ownerEmail === auth.email);
      if (p === '/api/wl/me/tenants' && method === 'GET') {
        send(res, 200, { tenants: mine.map(t => ({ ...tenantView(t),
          liveAccounts: liveCount(t.id), demoAccounts: demoCount(t.id), billing: billingEstimate(t) })) });
        return true;
      }
      m = p.match(/^\/api\/wl\/me\/tenants\/([^/]+)(\/.*)?$/);
      if (!m) { send(res, 404, {error:'route inconnue'}); return true; }
      const t = mine.find(x => x.id === decodeURIComponent(m[1]) || x.slug === decodeURIComponent(m[1]));
      if (!t) { // autre tenant ou inexistant : même réponse, aucune fuite
        send(res, 404, {error:'application introuvable pour ce compte'}); return true; }
      const sub = m[2] || '';
      if (sub === '' && method === 'GET') { send(res, 200, { tenant: tenantView(t), billing: billingEstimate(t) }); return true; }
      if (sub === '' && method === 'PATCH') { // branding seulement
        const b = await readBody(req); if (!b) { send(res, 400, {error:'JSON invalide'}); return true; }
        if (b.name !== undefined) t.name = String(b.name).slice(0, 60) || t.name;
        if (b.color !== undefined && /^#[0-9a-f]{6}$/i.test(b.color)) t.color = b.color;
        if (b.logoUrl !== undefined) t.logoUrl = String(b.logoUrl).slice(0, 500) || null;
        if (b.logoDataUrl !== undefined) {
          if (b.logoDataUrl && (!/^data:image\/(png|jpeg|webp);base64,/.test(b.logoDataUrl) || b.logoDataUrl.length > 400000)) {
            send(res, 400, {error:'logo invalide ou trop lourd (300 Ko max)'}); return true; }
          t.logoDataUrl = b.logoDataUrl || null;
        }
        if (Array.isArray(b.strategies)) t.strategies = b.strategies.slice(0, 12).map(String);
        if (b.defaultLang !== undefined) { // langue de SA marque : page d'invitation + app installée
          const l = validLang(b.defaultLang);
          if (!l) { send(res, 400, {error:'langue invalide (fr ou en)'}); return true; }
          t.defaultLang = l;
        }
        if (b.slotsLiveAccounts !== undefined) { // slots choisis par le propriétaire, ≤ plafond superadmin
          const q = Math.max(0, parseInt(t.quotaLiveAccounts, 10) || 0);
          const s = parseInt(b.slotsLiveAccounts, 10);
          if (!Number.isInteger(s) || s < 0 || s > q) {
            send(res, 400, {error:'slots invalides : choisis entre 0 et ' + q + ' (plafond fixé par EDGEFX)'}); return true; }
          t.slotsLiveAccounts = s;
        }
        if (b.inviteText !== undefined) { // texte de SA page d'invitation
          const it = validInviteText(b.inviteText);
          if (it === undefined) { send(res, 400, {error:'texte d\'invitation trop long (2000 caractères max)'}); return true; }
          t.inviteText = it;
        }
        await put('tenants', t);
        await audit(actor, 'tenant.branding', t.id, t.name);
        send(res, 200, { ok: true, tenant: tenantView(t), appliedImmediately: true });
        return true;
      }
      if (sub === '/accounts' && method === 'GET') {
        send(res, 200, { accounts: tenantAccounts(t.id) }); return true;
      }
      if (sub === '/users' && method === 'GET') {
        send(res, 200, { users: [...store.tenant_users.values()].filter(u => u.tenantId === t.id) }); return true;
      }
      m = sub.match(/^\/users\/([^/]+)$/);
      if (m && method === 'DELETE') {
        const u = store.tenant_users.get(m[1]);
        if (!u || u.tenantId !== t.id) { send(res, 404, {error:'utilisateur introuvable'}); return true; }
        u.status = 'revoked'; await put('tenant_users', u);
        for (const a of tenantAccounts(t.id).filter(a => a.userEmail === u.email && a.status !== 'disabled')) {
          a.status = 'disabled'; await put('mt5_accounts', a);
        }
        await audit(actor, 'user.revoke', t.id, u.email);
        send(res, 200, { ok: true }); return true;
      }
      if (sub === '/invitations' && method === 'GET') {
        send(res, 200, { invitations: [...store.invitations.values()]
          .filter(i => i.tenantId === t.id)
          .map(({tokenHash, ...rest}) => rest) });
        return true;
      }
      if (sub === '/invitations' && method === 'POST') {
        if (t.status === 'suspended' || t.status === 'preparation') {
          send(res, 403, {error: t.status === 'suspended'
            ? 'application suspendue : invitations bloquées, positions ouvertes toujours gérées'
            : 'application en préparation : activation par EDGEFX requise avant les invitations'});
          return true;
        }
        if (liveCount(t.id) >= slotsOf(t)) {
          send(res, 409, {error:'slots pleins (' + liveCount(t.id) + '/' + slotsOf(t) +
            ' comptes live) : augmente tes slots dans « Mon application » pour inviter plus de monde'});
          return true;
        }
        const b = await readBody(req) || {};
        const token = crypto.randomBytes(24).toString('base64url');
        const inv = { id: uid('invit'), tenantId: t.id, tokenHash: sha256(token),
          email: validEmail(b.email) ? String(b.email).toLowerCase() : null,
          status: 'pending', createdAt: nowIso(),
          expiresAt: new Date(Date.now() + 14 * 24 * 3600 * 1000).toISOString() };
        await put('invitations', inv);
        await audit(actor, 'invitation.create', t.id, inv.email || 'lien libre');
        send(res, 201, { ok: true, invitation: { id: inv.id, email: inv.email, expiresAt: inv.expiresAt },
          inviteUrl: 'https://edgefx.fr/wl/' + t.slug + '/invite/' + token,
          note: 'page d\'invitation à la marque servie par edgefx.fr ; lien affiché une seule fois, seul son empreinte est stockée' });
        return true;
      }
      m = sub.match(/^\/invitations\/([^/]+)$/);
      if (m && method === 'DELETE') {
        const inv = store.invitations.get(m[1]);
        if (!inv || inv.tenantId !== t.id) { send(res, 404, {error:'invitation introuvable'}); return true; }
        inv.status = 'revoked'; await put('invitations', inv);
        await audit(actor, 'invitation.revoke', t.id, inv.id);
        send(res, 200, { ok: true }); return true;
      }
      if (sub === '/billing' && method === 'GET') {
        send(res, 200, { estimate: billingEstimate(t, query && query.get('month')),
          invoices: [...store.invoices.values()].filter(i => i.tenantId === t.id)
            .sort((a, b) => String(b.month).localeCompare(String(a.month))) });
        return true;
      }
      if (sub === '/stats' && method === 'GET') {
        const accs = tenantAccounts(t.id);
        send(res, 200, { users: [...store.tenant_users.values()].filter(u => u.tenantId === t.id && u.status === 'active').length,
          liveAccounts: liveCount(t.id), demoAccounts: demoCount(t.id),
          connectedAccounts: accs.filter(a => a.status === 'connected').length,
          equityTotalEur: Math.round(accs.reduce((s, a) => s + (Number(a.equityEur) || 0), 0) * 100) / 100,
          note: 'chiffres réels des comptes connectés, aucune promesse de gains' });
        return true;
      }
      send(res, 404, {error:'route inconnue'});
      return true;
    }
    send(res, 404, {error:'route white label inconnue'});
    return true;
  }

  function health(){
    return { whiteLabel: true, db: db.mode, databaseConfigured: !!databaseUrl,
      dbWarning: db.mode !== 'postgres' ? 'DATABASE_URL absente ou base indisponible : repli fichier local, non permanent sur Render' : null,
      tenants: store.tenants.size,
      tickerallEncryptionStable: !!process.env.SESSION_SECRET,
      internalApiConfigured: internalSecret.length >= 16 };
  }

  return { handle, health, ready, _store: store, _billingEstimate: billingEstimate };
}

module.exports = { createWhiteLabel };
