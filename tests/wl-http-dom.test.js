// Tests complémentaires white label — node tests/wl-http-dom.test.js
// A) HTTP local réel : le module wl.js monté sur un vrai serveur http (même
//    branchement que server.js), on vérifie le panel servi et l'API publique.
// B) DOM (stub minimal fidèle à la structure d'index.html : .shell > aside.side
//    + div de panes) : on exécute wl-panel.js et on vérifie que le bouton
//    « White label » est injecté en 2e position, que le pane va dans le vrai
//    conteneur, et que la ligne PWA est ajoutée. Ce n'est PAS un navigateur :
//    le rendu visuel réel reste à valider par Killian après déploiement.
process.env.WL_DATA_FILE = '/tmp/wl-http-test-' + Date.now() + '.json';
process.env.WL_INTERNAL_SECRET = 'test-http-internal-secret-99';
delete process.env.DATABASE_URL;
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { createWhiteLabel } = require('../wl');

let passed = 0;
function ok(cond, label) { assert(cond, label); passed++; console.log('OK -', label); }

async function httpPart() {
  const wl = createWhiteLabel({ secret: 'test-http', getAuth: () => ({ admin: true, email: null }) });
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const handled = await wl.handle(req, res, url.pathname, url.searchParams);
    if (!handled) { res.writeHead(404); res.end('nope'); }
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  try {
    let r = await fetch(base + '/wl-assets/wl-panel.js');
    const js = await r.text();
    ok(r.status === 200 && js.includes('White label'), 'HTTP : panel wl-panel.js servi (200)');
    ok(js.includes('wlNewLang') && js.includes('defaultLang'), 'HTTP : panel servi contient le sélecteur de langue');
    ok(js.includes('slotsLiveAccounts') && js.includes('wlPwaRow'), 'HTTP : panel servi contient slots + ligne PWA');
    r = await fetch(base + '/api/wl/public/monsterea');
    let j = await r.json();
    ok(r.status === 200 && j.defaultLang === 'fr', 'HTTP : branding public Monster EA, langue fr par défaut');
    r = await fetch(base + '/api/wl/admin/tenants', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'HTTP Marque', defaultLang: 'en' }) });
    ok(r.status === 201 && (await r.json()).tenant.defaultLang === 'en', 'HTTP : création tenant langue en');
    r = await fetch(base + '/api/wl/public/http-marque');
    j = await r.json();
    ok(j.defaultLang === 'en', 'HTTP : langue en relue via le branding public');
    ok(typeof j.inviteText === 'string' && j.inviteText.includes('Welcome'),
       'HTTP : branding public expose le texte d\'invitation par défaut EN');
    ok(js.includes('wlInviteText'), 'HTTP : panel servi contient l\'édition du texte d\'invitation');
    r = await fetch(base + '/api/wl/internal/tenants/monsterea/config');
    ok(r.status === 403, 'HTTP : config interne refusée sans secret');
    r = await fetch(base + '/api/wl/internal/tenants/monsterea/config',
      { headers: { 'x-edgefx-internal': process.env.WL_INTERNAL_SECRET } });
    j = await r.json();
    ok(r.status === 200 && j.tenant.slug === 'monsterea' && j.tickerallKey === null
       && j.tickerallKeyConfigured === false, 'HTTP : config interne OK avec secret (aucune clé posée = null)');
    r = await fetch(base + '/wl/monsterea/invite/token-invalide');
    const html = await r.text();
    ok(r.status === 404 && html.includes('Monster EA') && html.includes('invalide'),
       'HTTP : page d\'invitation servie par edgefx.fr (erreur à la marque si token invalide)');
  } finally { srv.close(); }
}

/* ---------- stub DOM minimal ---------- */
const registry = {};
class El {
  constructor(tag) {
    this.tagName = (tag || 'div').toUpperCase();
    this.children = []; this.parentElement = null;
    this.attributes = {}; this._id = ''; this.innerHTML = '';
    this.hidden = false; this.className = ''; this.onclick = null; this.style = {};
    this.classList = { contains: () => false, toggle: () => {}, add: () => {}, remove: () => {} };
  }
  set id(v) { this._id = v; if (v) registry[v] = this; }
  get id() { return this._id; }
  setAttribute(k, v) { this.attributes[k] = v; }
  getAttribute(k) { return this.attributes[k] || null; }
  appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
  insertBefore(c, ref) { c.parentElement = this; const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c; }
  querySelectorAll(sel) { if (sel === 'button') return this.children.filter(c => c.tagName === 'BUTTON'); return []; }
  querySelector() { return null; }
  addEventListener() {}
}
const KNOWN_IDS = ['wlCreateForm', 'wlAdminList', 'wlAdminMsg', 'wlClientPanel'];

function domPart() {
  // structure fidèle à index.html : .shell > aside.side + div(panes)
  const adminShell = new El('div');
  const adminAside = new El('aside');
  ['a-quotes', 'a-orders', 'a-clients'].forEach(t => {
    const b = new El('button'); b.setAttribute('data-tab', t); adminAside.appendChild(b);
  });
  const adminPanes = new El('div');
  adminShell.appendChild(adminAside); adminShell.appendChild(adminPanes);
  const clientAside = new El('aside');
  const clientShell = new El('div');
  const cBtn = new El('button'); cBtn.setAttribute('data-tab', 'c-home'); clientAside.appendChild(cBtn);
  const cBtn2 = new El('button'); cBtn2.setAttribute('data-tab', 'c-orders'); clientAside.appendChild(cBtn2);
  clientShell.appendChild(clientAside); clientShell.appendChild(new El('div'));

  // écran PWA « Plus » simulé
  const pwaApp = new El('div'); pwaApp.id = 'pwaApp';
  const pwaList = new El('div');
  pwaApp.querySelectorAll = sel => (sel === '.pwa-list' ? [pwaList] : []);
  pwaApp.appendChild(pwaList);
  const body = new El('body');
  body.classList = { contains: c => c === 'pwa-app', toggle: () => {}, add: () => {}, remove: () => {} };

  const tabCalls = []; const pwaCalls = [];
  global.window = globalThis;
  global.document = {
    readyState: 'complete',
    documentElement: new El('html'),
    body,
    querySelector(sel) {
      if (sel === '#view-admin .side') return adminAside;
      if (sel === '#view-client .side') return clientAside;
      return null;
    },
    getElementById(id) {
      if (registry[id]) return registry[id];
      if (KNOWN_IDS.includes(id)) { const e = new El('div'); e.id = id; return e; }
      return null;
    },
    createElement(tag) { return new El(tag); },
    addEventListener() {},
  };
  global.addEventListener = () => {};
  global.tab = btn => tabCalls.push(btn.getAttribute('data-tab'));
  global.pwaOpenSection45 = id => pwaCalls.push(id);
  global.MutationObserver = class { observe() {} disconnect() {} };
  global.fetch = () => Promise.resolve({ ok: true,
    json: () => Promise.resolve({ tenants: [] }) });
  const realInterval = global.setInterval;
  global.setInterval = () => 0;

  const code = fs.readFileSync(path.join(__dirname, '..', 'wl-assets', 'wl-panel.js'), 'utf8');
  eval(code);
  global.setInterval = realInterval;

  const wlBtn = adminAside.children.find(c => c.getAttribute && c.getAttribute('data-tab') === 'a-whitelabel');
  ok(!!wlBtn, 'DOM : bouton white label injecté dans la side superadmin');
  ok(adminAside.children.indexOf(wlBtn) === 1, 'DOM : bouton en 2e position (haut de liste, impossible à manquer)');
  ok(wlBtn.innerHTML.includes('White label'), 'DOM : libellé clair « White label »');
  const pane = registry['a-whitelabel'];
  ok(!!pane && pane.parentElement === adminPanes, 'DOM : pane ajouté au vrai conteneur des tabpanes (shell.children[1])');
  wlBtn.onclick();
  ok(tabCalls.includes('a-whitelabel'), 'DOM : clic sur le bouton → tab() appelé avec a-whitelabel');
  const row = registry['wlPwaRow'];
  ok(!!row && row.parentElement === pwaList, 'DOM PWA : ligne « White label » ajoutée à l\'écran Plus (#pwaApp)');
  row.onclick();
  ok(pwaCalls.includes('a-whitelabel'), 'DOM PWA : clic sur la ligne → pwaOpenSection45(a-whitelabel)');
}

/* ---------- DOM : confirmation de sauvegarde superadmin ----------
   Simule une carte tenant (champs + boutons factices, car le stub ne parse
   pas innerHTML) et un fetch scénarisé : succès, statut non appliqué par le
   serveur, et erreur serveur 409. Vérifie le retour visuel exigé par
   Killian : toast de confirmation nommé, bouton « Enregistré ✓ », et
   erreur affichée en rouge — jamais d'échec silencieux. */
async function domSavePart() {
  for (const k of Object.keys(registry)) delete registry[k];
  const flush = () => new Promise(r => setTimeout(r, 30));

  const adminShell = new El('div');
  const adminAside = new El('aside');
  ['a-quotes', 'a-orders', 'a-clients'].forEach(t => {
    const b = new El('button'); b.setAttribute('data-tab', t); adminAside.appendChild(b);
  });
  adminShell.appendChild(adminAside); adminShell.appendChild(new El('div'));
  const clientAside = new El('aside');
  const body = new El('body');
  body.classList = { contains: () => false, toggle: () => {}, add: () => {}, remove: () => {} };

  const fields = {};
  ['ownerEmail', 'status', 'pricePerAccountEur', 'quotaLiveAccounts', 'slotsLiveAccounts',
   'defaultLang', 'minMonthlyEur', 'tickerallKey'].forEach(f => { fields[f] = { value: '1' }; });
  fields.ownerEmail.value = 'client@exemple.fr';
  fields.status.value = 'active'; // statut demandé au serveur
  fields.defaultLang.value = 'fr';
  fields.tickerallKey.value = ''; // pas de nouvelle clé dans ce scénario
  const saveBtn = { textContent: 'Enregistrer', disabled: false, style: {}, onclick: null };
  const invBtn = { textContent: 'Générer la facture du mois', disabled: false, style: {}, onclick: null };
  const fakeCard = {
    getAttribute: () => 'ten_test1',
    querySelector(sel) {
      if (sel === '[data-act="save"]') return saveBtn;
      if (sel === '[data-act="invoice"]') return invBtn;
      if (sel === '[data-act="delkey"]') return null;
      const m = sel.match(/\[data-f="(.+)"\]/);
      return m ? fields[m[1]] : null;
    },
  };
  const tenant = { id: 'ten_test1', name: 'Marque Test', publicUrl: 'https://marque-test.edgefx.fr',
    status: 'trial', liveAccounts: 0, slotsLiveAccounts: 1, quotaLiveAccounts: 5, demoAccounts: 0,
    users: 0, defaultLang: 'fr', billing: { totalEur: 0, peakLiveAccounts: 0 },
    pricePerAccountEur: 7, minMonthlyEur: 0, ownerEmail: 'client@exemple.fr',
    tickerallKeyConfigured: true };

  let patchMode = 'ok';
  const toastCalls = [];
  global.window = globalThis;
  global.document = {
    readyState: 'complete',
    documentElement: new El('html'),
    body,
    querySelector(sel) {
      if (sel === '#view-admin .side') return adminAside;
      if (sel === '#view-client .side') return clientAside;
      return null;
    },
    getElementById(id) {
      if (registry[id]) return registry[id];
      if (KNOWN_IDS.includes(id)) { const e = new El('div'); e.id = id; return e; }
      return null;
    },
    createElement(tag) { return new El(tag); },
    addEventListener() {},
  };
  global.addEventListener = () => {};
  global.tab = () => {};
  global.toast = m => toastCalls.push(m);
  global.MutationObserver = class { observe() {} disconnect() {} };
  global.fetch = (p, opts) => {
    const method = (opts && opts.method) || 'GET';
    const resp = (okRes, status, data) => Promise.resolve({ ok: okRes, status,
      json: () => Promise.resolve(data) });
    if (p === '/api/wl/admin/tenants' && method === 'GET') return resp(true, 200, { tenants: [tenant] });
    if (p.indexOf('/api/wl/admin/tenants/') === 0 && method === 'PATCH') {
      if (patchMode === 'ok')
        return resp(true, 200, { ok: true, tenant: Object.assign({}, tenant, { status: fields.status.value }) });
      if (patchMode === 'mismatch') // 200 mais le statut renvoyé n'est pas celui demandé
        return resp(true, 200, { ok: true, tenant: Object.assign({}, tenant, { status: 'trial' }) });
      return resp(false, 409, { error: 'activation impossible : il manque la clé TickerAll' });
    }
    return resp(true, 200, { tenants: [] });
  };
  const listEl = global.document.getElementById('wlAdminList');
  listEl.querySelectorAll = sel => (sel === '[data-wl-tenant]' ? [fakeCard] : []);
  const realInterval = global.setInterval;
  global.setInterval = () => 0;
  const code = fs.readFileSync(path.join(__dirname, '..', 'wl-assets', 'wl-panel.js'), 'utf8');
  eval(code);
  global.setInterval = realInterval;

  const wlBtn = adminAside.children.find(c => c.getAttribute && c.getAttribute('data-tab') === 'a-whitelabel');
  ok(!!wlBtn, 'DOM save : bouton white label injecté');
  wlBtn.onclick(); // → loadAdmin() : la carte factice reçoit ses handlers
  await flush();
  ok(typeof saveBtn.onclick === 'function', 'DOM save : handler « Enregistrer » attaché à la carte tenant');

  // 1) Succès : toast nommé + bouton « Enregistré ✓ »
  saveBtn.onclick();
  await flush();
  ok(toastCalls.some(t => t.includes('✅') && t.includes('Marque Test')),
     'DOM save : sauvegarde réussie → toast « ✅ Tenant enregistré : Marque Test »');
  ok(saveBtn.textContent.includes('Enregistré ✓'),
     'DOM save : bouton passé à « Enregistré ✓ » après la réponse serveur');

  // 2) Statut non appliqué par le serveur : traité comme une erreur, en rouge
  saveBtn.textContent = 'Enregistrer'; saveBtn.disabled = false;
  patchMode = 'mismatch';
  saveBtn.onclick();
  await flush();
  const errEl1 = registry['wlToast'];
  ok(!!errEl1 && errEl1.textContent.includes('n\'a pas appliqué le statut'),
     'DOM save : statut renvoyé différent du demandé → erreur affichée, pas de confirmation');
  ok(errEl1 && errEl1.style.background === '#c81e25',
     'DOM save : erreur de statut affichée en rouge');
  ok(saveBtn.textContent === 'Enregistrer' && saveBtn.disabled === false,
     'DOM save : bouton restauré après l\'erreur de statut');

  // 3) Erreur serveur 409 : message exact affiché en rouge, jamais silencieux
  const successesBefore = toastCalls.length;
  patchMode = 'err';
  saveBtn.onclick();
  await flush();
  const errEl2 = registry['wlToast'];
  ok(!!errEl2 && errEl2.textContent.includes('activation impossible : il manque la clé TickerAll'),
     'DOM save : erreur serveur 409 affichée en clair avec son message exact');
  ok(errEl2 && errEl2.style.background === '#c81e25',
     'DOM save : erreur serveur affichée en rouge');
  ok(toastCalls.length === successesBefore,
     'DOM save : aucun toast de succès émis quand le serveur refuse');
  ok(saveBtn.textContent === 'Enregistrer' && saveBtn.disabled === false,
     'DOM save : bouton restauré après l\'erreur serveur');

  for (const k of Object.keys(registry)) delete registry[k];
}

(async () => {
  await httpPart();
  await domSavePart();
  domPart();
  console.log('\n' + passed + ' tests HTTP/DOM white label OK');
})().catch(e => { console.error('ÉCHEC:', e.message); process.exit(1); });
