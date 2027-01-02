// EDGEFX White Labels — module séparé (Phase 1, 2027-01-02)
// Centre de contrôle des marques white label (Monster EA en premier) :
// tenants, utilisateurs, comptes MT5 (métadonnées seulement, jamais de mot de
// passe), invitations, usage, factures, audit. Persistance Postgres via
// DATABASE_URL, repli fichier local explicite pour le dev.
// Aucun secret en dur : clé TickerAll chiffrée AES-256-GCM avec un secret serveur.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COLLECTIONS = ['tenants','tenant_users','mt5_accounts','invitations','usage_daily','invoices','audit_log','app_kv'];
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
  // Pas de fonction de déchiffrement exposée par l'API : la clé ne ressort jamais.
  // L'app-core la récupérera via l'endpoint interne authentifié (Phase 2).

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
      defaultLang: 'fr',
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
    if (!p.startsWith('/api/wl/')) return false;

    // ---- public : branding d'une marque (page d'installation PWA) ----
    let m = p.match(/^\/api\/wl\/public\/([a-z0-9-]+)$/);
    if (m && method === 'GET') {
      const t = findTenant(m[1]);
      if (!t) { send(res, 404, {error:'application introuvable'}); return true; }
      send(res, 200, { slug: t.slug, name: t.name, color: t.color, logoUrl: t.logoUrl,
        logoDataUrl: t.logoDataUrl || null, status: t.status, strategies: t.strategies,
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
      send(res, 200, { ok: true, tenant: { slug: t.slug, name: t.name, color: t.color, logoUrl: t.logoUrl,
          defaultLang: validLang(t.defaultLang) || 'fr' },
        next: 'connecter le compte MT5 dans l\'application ' + t.name });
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
          inviteUrl: 'https://' + t.slug + '.edgefx.fr/invite/' + token,
          note: 'lien affiché une seule fois, seul son empreinte est stockée' });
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
