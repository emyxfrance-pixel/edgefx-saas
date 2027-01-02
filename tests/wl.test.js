// Tests locaux white label — node tests/wl.test.js
// Module testé directement avec une auth factice (mêmes règles que les cookies
// serveur : admin booléen + e-mail de session). Aucun secret réel.
process.env.WL_DATA_FILE = '/tmp/wl-test-' + Date.now() + '.json';
process.env.WL_INTERNAL_SECRET = 'test-internal-secret-1234';
delete process.env.DATABASE_URL;
const { EventEmitter } = require('events');
const assert = require('assert');
const { createWhiteLabel } = require('../wl');

const wl = createWhiteLabel({ secret: 'test-secret-local', getAuth: (req) => ({
  admin: req.headers['x-test-admin'] === '1',
  email: req.headers['x-test-email'] || null }) });

function call(method, path, { admin, email, body, internal } = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    req.method = method; req.headers = {};
    if (admin) req.headers['x-test-admin'] = '1';
    if (email) req.headers['x-test-email'] = email;
    if (internal) req.headers['x-edgefx-internal'] = internal === true
      ? process.env.WL_INTERNAL_SECRET : internal;
    const url = new URL(path, 'http://x');
    const res = { code: 0, body: '',
      writeHead(c) { this.code = c; },
      end(d) { this.body = d || ''; let j = null;
        try { j = JSON.parse(this.body); } catch(e) {}
        resolve({ code: this.code, json: j, raw: this.body }); } };
    wl.handle(req, res, url.pathname, url.searchParams);
    setTimeout(() => { if (body !== undefined) req.emit('data', JSON.stringify(body)); req.emit('end'); }, 5);
  });
}
let passed = 0;
function ok(cond, label) { assert(cond, label); passed++; console.log('OK -', label); }

(async () => {
  await wl.ready;
  // seed Monster EA
  let r = await call('GET', '/api/wl/public/monsterea');
  ok(r.code === 200 && r.json.name === 'Monster EA' && r.json.status === 'preparation'
     && r.json.color === '#22e06c', 'seed Monster EA en préparation, branding public');
  ok(r.json.defaultLang === 'fr', 'branding public : langue par défaut fr (seed/migration douce)');
  ok(!JSON.stringify(r.json).includes('tickerall'), 'branding public sans aucune clé');

  // admin requis
  r = await call('GET', '/api/wl/admin/tenants');
  ok(r.code === 401, 'liste tenants refusée sans superadmin');
  r = await call('GET', '/api/wl/admin/tenants', { admin: true });
  const monster = r.json.tenants.find(t => t.slug === 'monsterea');
  ok(!!monster && monster.pricePerAccountEur === 7 && monster.tickerallKeyConfigured === false,
     'superadmin voit Monster EA à 7 €/compte, clé non configurée');

  // activation impossible sans propriétaire ni clé
  r = await call('PATCH', '/api/wl/admin/tenants/' + monster.id,
    { admin: true, body: { status: 'active' } });
  ok(r.code === 409 && /propriétaire/.test(r.json.error), 'activation bloquée sans propriétaire/clé');

  // liaison propriétaire + clé chiffrée jamais réaffichée
  r = await call('PATCH', '/api/wl/admin/tenants/' + monster.id,
    { admin: true, body: { ownerEmail: 'Client@Exemple.fr', quotaLiveAccounts: 3 } });
  ok(r.code === 200 && r.json.tenant.ownerEmail === 'client@exemple.fr', 'propriétaire lié');
  r = await call('POST', '/api/wl/admin/tenants/' + monster.id + '/tickerall-key',
    { admin: true, body: { key: 'cle-de-test-locale-123456' } });
  ok(r.code === 200 && r.json.tickerallKeyConfigured === true, 'clé TickerAll enregistrée');
  r = await call('GET', '/api/wl/admin/tenants', { admin: true });
  ok(!JSON.stringify(r.json).includes('cle-de-test'), 'clé jamais réaffichée dans les réponses');
  const stored = wl._store.tenants.get(monster.id).tickerallKeyEnc;
  ok(stored && stored.startsWith('v1.') && !stored.includes('cle-de-test'), 'clé chiffrée au repos (AES-GCM)');

  r = await call('PATCH', '/api/wl/admin/tenants/' + monster.id,
    { admin: true, body: { status: 'active' } });
  ok(r.code === 200 && r.json.tenant.status === 'active', 'activation après propriétaire + clé');

  // ---- endpoint interne config : la clé ne sort QUE là, avec le secret ----
  r = await call('GET', '/api/wl/internal/tenants/monsterea/config');
  ok(r.code === 403, 'config interne refusée sans secret interne');
  r = await call('GET', '/api/wl/internal/tenants/monsterea/config', { internal: 'mauvais-secret-123456' });
  ok(r.code === 403, 'config interne refusée avec un mauvais secret');
  r = await call('GET', '/api/wl/internal/tenants/monsterea/config', { admin: true });
  ok(r.code === 403, 'config interne refusée même en superadmin (secret serveur exigé)');
  r = await call('GET', '/api/wl/internal/tenants/monsterea/config', { internal: true });
  ok(r.code === 200 && r.json.tickerallKey === 'cle-de-test-locale-123456'
     && r.json.tickerallKeyConfigured === true, 'config interne : clé TickerAll déchiffrée via le secret');
  ok(r.json.tenant.slug === 'monsterea' && r.json.tenant.defaultLang === 'fr'
     && r.json.tenant.slotsLiveAccounts === 3 && r.json.tenant.quotaMaxLiveAccounts === 3
     && Array.isArray(r.json.tenant.strategies) && r.json.tenant.newOpensBlocked === false,
     'config interne complète : branding, langue, statut, stratégies, slots, plafond');
  r = await call('GET', '/api/wl/internal/config?host=monsterea.edgefx.fr', { internal: true });
  ok(r.code === 200 && r.json.tenant.slug === 'monsterea', 'config interne résolue par sous-domaine (host)');
  r = await call('GET', '/api/wl/internal/config?slug=inconnu', { internal: true });
  ok(r.code === 404, 'config interne : tenant inconnu = 404 propre');
  r = await call('GET', '/api/wl/internal/tenants/inconnu/config', { internal: true });
  ok(r.code === 404, 'config interne par chemin : tenant inconnu = 404');

  // deuxième tenant pour l'isolation
  r = await call('POST', '/api/wl/admin/tenants',
    { admin: true, body: { name: 'Autre Marque', ownerEmail: 'autre@exemple.fr', pricePerAccountEur: 7 } });
  const autre = r.json.tenant;
  ok(r.code === 201 && autre.slug === 'autre-marque', 'création 2e tenant');
  ok(autre.defaultLang === 'fr' && autre.slotsLiveAccounts === autre.quotaLiveAccounts,
     'tenant sans choix explicite : langue fr, slots = quota max');

  // langue par défaut : création superadmin en anglais + validations strictes
  r = await call('POST', '/api/wl/admin/tenants',
    { admin: true, body: { name: 'Marque EN', defaultLang: 'en' } });
  ok(r.code === 201 && r.json.tenant.defaultLang === 'en', 'création tenant avec langue en');
  r = await call('GET', '/api/wl/public/marque-en');
  ok(r.json.defaultLang === 'en', 'branding public expose la langue en');
  r = await call('POST', '/api/wl/admin/tenants',
    { admin: true, body: { name: 'Marque XX', defaultLang: 'xx' } });
  ok(r.code === 400, 'création refusée si langue invalide');
  r = await call('PATCH', '/api/wl/admin/tenants/' + monster.id,
    { admin: true, body: { defaultLang: 'de' } });
  ok(r.code === 400 && wl._store.tenants.get(monster.id).defaultLang === 'fr',
     'PATCH superadmin langue invalide refusé, valeur intacte');

  // langue modifiable par le propriétaire (sa marque seulement)
  r = await call('PATCH', '/api/wl/me/tenants/' + monster.id,
    { email: 'client@exemple.fr', body: { defaultLang: 'en' } });
  ok(r.code === 200 && r.json.tenant.defaultLang === 'en', 'propriétaire change la langue de sa marque');
  r = await call('GET', '/api/wl/public/monsterea');
  ok(r.json.defaultLang === 'en', 'langue propriétaire visible dans le branding public');
  r = await call('PATCH', '/api/wl/me/tenants/' + monster.id,
    { email: 'client@exemple.fr', body: { defaultLang: 'es' } });
  ok(r.code === 400 && wl._store.tenants.get(monster.id).defaultLang === 'en',
     'propriétaire : langue invalide refusée, valeur intacte');
  r = await call('PATCH', '/api/wl/me/tenants/' + monster.id,
    { email: 'client@exemple.fr', body: { defaultLang: 'fr' } });
  ok(r.code === 200 && r.json.tenant.defaultLang === 'fr', 'propriétaire remet le français');

  // texte d'invitation : défaut par langue, édition propriétaire, limites
  r = await call('GET', '/api/wl/public/monsterea');
  ok(typeof r.json.inviteText === 'string' && r.json.inviteText.includes('Bienvenue'),
     'branding public : texte d\'invitation par défaut (FR)');
  r = await call('PATCH', '/api/wl/me/tenants/' + monster.id,
    { email: 'client@exemple.fr', body: { inviteText: 'Rejoins mon équipe, installe l\'app et branche ton MT5.' } });
  ok(r.code === 200 && r.json.tenant.inviteText.includes('Rejoins mon équipe'),
     'propriétaire personnalise le texte d\'invitation');
  r = await call('GET', '/api/wl/public/monsterea');
  ok(r.json.inviteText.includes('Rejoins mon équipe'), 'texte personnalisé visible dans le branding public');
  r = await call('PATCH', '/api/wl/me/tenants/' + monster.id,
    { email: 'client@exemple.fr', body: { inviteText: 'x'.repeat(2001) } });
  ok(r.code === 400 && wl._store.tenants.get(monster.id).inviteText.includes('Rejoins'),
     'texte d\'invitation trop long refusé, valeur intacte');
  r = await call('PATCH', '/api/wl/me/tenants/' + monster.id,
    { email: 'client@exemple.fr', body: { inviteText: '' } });
  ok(r.code === 200 && r.json.tenant.inviteText === null, 'texte vidé = retour au défaut');

  // isolation propriétaire
  r = await call('GET', '/api/wl/me/tenants', { email: 'client@exemple.fr' });
  ok(r.json.tenants.length === 1 && r.json.tenants[0].slug === 'monsterea',
     'propriétaire ne voit que son tenant');
  r = await call('GET', '/api/wl/me/tenants/' + autre.id, { email: 'client@exemple.fr' });
  ok(r.code === 404, 'lecture autre tenant par ID direct refusée (404)');
  r = await call('PATCH', '/api/wl/me/tenants/' + autre.id,
    { email: 'client@exemple.fr', body: { name: 'Piraté' } });
  ok(r.code === 404 && wl._store.tenants.get(autre.id).name === 'Autre Marque',
     'modification autre tenant refusée, donnée intacte');
  r = await call('GET', '/api/wl/me/tenants/' + monster.id + '/accounts',
    { email: 'autre@exemple.fr' });
  ok(r.code === 404, 'comptes Monster inaccessibles à l\'autre propriétaire');
  r = await call('GET', '/api/wl/me/tenants');
  ok(r.code === 401, 'panel client refusé sans connexion');

  // branding propriétaire (et pas le prix)
  r = await call('PATCH', '/api/wl/me/tenants/' + monster.id,
    { email: 'client@exemple.fr', body: { name: 'Monster EA Pro', color: '#ff8800', pricePerAccountEur: 0 } });
  ok(r.code === 200 && r.json.tenant.name === 'Monster EA Pro'
     && r.json.tenant.pricePerAccountEur === 7, 'branding modifiable, prix non modifiable par le client');

  // invitation + acceptation
  r = await call('POST', '/api/wl/me/tenants/' + monster.id + '/invitations',
    { email: 'client@exemple.fr', body: { email: 'ami@exemple.fr' } });
  ok(r.code === 201 && r.json.inviteUrl.includes('edgefx.fr/wl/monsterea/invite/'), 'invitation créée avec lien (page servie par edgefx.fr)');
  const token = r.json.inviteUrl.split('/invite/')[1];
  const invId = r.json.invitation.id;
  ok(!JSON.stringify([...wl._store.invitations.values()]).includes(token), 'token invitation stocké haché seulement');
  r = await call('POST', '/api/wl/invitations/accept',
    { body: { token, email: 'ami@exemple.fr', consent: true } });
  ok(r.code === 200 && r.json.tenant.slug === 'monsterea', 'invitation acceptée, utilisateur créé');
  r = await call('POST', '/api/wl/invitations/accept',
    { body: { token, email: 'ami@exemple.fr' } });
  ok(r.code === 404, 'invitation à usage unique');

  // ---- page d'invitation à la marque (HTML servie par edgefx.fr) ----
  r = await call('POST', '/api/wl/me/tenants/' + monster.id + '/invitations',
    { email: 'client@exemple.fr', body: {} });
  const token2 = r.json.inviteUrl.split('/invite/')[1];
  r = await call('GET', '/wl/monsterea/invite/' + token2);
  ok(r.code === 200 && r.raw.includes('Monster EA Pro') && r.raw.includes('Bienvenue'),
     'page d\'invitation : marque + texte par défaut affichés');
  ok(!r.raw.includes('cle-de-test'), 'page d\'invitation sans aucun secret');
  r = await call('GET', '/wl/monsterea/invite/token-invalide');
  ok(r.code === 404 && r.raw.includes('invalide'), 'page d\'invitation : token invalide = page d\'erreur à la marque');
  r = await call('GET', '/wl/inconnu/invite/' + token2);
  ok(r.code === 404, 'page d\'invitation : tenant inconnu = 404');

  // ---- code d'accès moteur à usage unique (flux de connexion app-core) ----
  r = await call('POST', '/api/wl/me/access-code', { body: { tenant: 'monsterea' } });
  ok(r.code === 401, 'émission de code refusée sans connexion edgefx.fr');
  r = await call('POST', '/api/wl/me/access-code',
    { email: 'etranger@exemple.fr', body: { tenant: 'monsterea' } });
  ok(r.code === 403, 'émission de code refusée pour un compte sans accès au tenant');
  r = await call('POST', '/api/wl/me/access-code',
    { email: 'ami@exemple.fr', body: { tenant: 'monsterea' } });
  ok(r.code === 201 && r.json.role === 'member' && !!r.json.accessCode.code,
     'membre accepté : code d\'accès émis');
  const codeAmi = r.json.accessCode.code;
  ok(!JSON.stringify([...wl._store.access_codes.values()]).includes(codeAmi),
     'code d\'accès stocké haché seulement');
  r = await call('POST', '/api/wl/internal/session/exchange',
    { body: { slug: 'monsterea', code: codeAmi } });
  ok(r.code === 403, 'échange refusé sans secret interne');
  r = await call('POST', '/api/wl/internal/session/exchange',
    { internal: true, body: { slug: 'autre-marque', code: codeAmi } });
  ok(r.code === 403, 'échange refusé pour un mauvais tenant');
  r = await call('POST', '/api/wl/internal/session/exchange',
    { internal: true, body: { slug: 'monsterea', code: codeAmi } });
  ok(r.code === 200 && r.json.email === 'ami@exemple.fr' && r.json.role === 'member'
     && r.json.access.granted === true, 'échange réussi après le refus mauvais tenant (code non consommé)');
  r = await call('POST', '/api/wl/internal/session/exchange',
    { internal: true, body: { slug: 'monsterea', code: codeAmi } });
  ok(r.code === 409, 'code à usage unique : réutilisation refusée');
  r = await call('POST', '/api/wl/me/access-code',
    { email: 'client@exemple.fr', body: { tenant: 'monsterea' } });
  ok(r.code === 201 && r.json.role === 'owner', 'propriétaire : code émis avec rôle owner');
  const codeOwner = r.json.accessCode.code;
  r = await call('POST', '/api/wl/internal/session/exchange',
    { internal: true, body: { slug: 'monsterea', code: codeOwner } });
  ok(r.code === 200 && r.json.role === 'owner', 'échange propriétaire : rôle owner confirmé');
  // vérification interne rôle/accès
  r = await call('POST', '/api/wl/internal/access',
    { internal: true, body: { slug: 'monsterea', email: 'client@exemple.fr' } });
  ok(r.json.role === 'owner' && r.json.access === true, 'interne access : propriétaire reconnu');
  r = await call('POST', '/api/wl/internal/access',
    { internal: true, body: { slug: 'monsterea', email: 'ami@exemple.fr' } });
  ok(r.json.role === 'member' && r.json.access === true, 'interne access : membre reconnu');
  r = await call('POST', '/api/wl/internal/access',
    { internal: true, body: { slug: 'monsterea', email: 'personne@exemple.fr' } });
  ok(r.json.role === 'none' && r.json.access === false, 'interne access : inconnu = aucun accès');

  // comptes MT5 + compteur facture 7 €
  for (let i = 0; i < 3; i++) {
    r = await call('POST', '/api/wl/admin/tenants/' + monster.id + '/accounts',
      { admin: true, body: { userEmail: 'ami@exemple.fr', broker: 'BrokerTest',
        login: '5012345' + i, kind: 'live', equityEur: 1000 } });
    assert(r.code === 201, 'compte live ' + i);
  }
  ok(r.json.account.loginMasked === '••••3452', 'login MT5 masqué');
  r = await call('POST', '/api/wl/admin/tenants/' + monster.id + '/accounts',
    { admin: true, body: { kind: 'live', login: '9999' } });
  ok(r.code === 409, 'quota 3 comptes live appliqué');
  r = await call('POST', '/api/wl/admin/tenants/' + monster.id + '/accounts',
    { admin: true, body: { kind: 'demo', login: '7777' } });
  ok(r.code === 201, 'compte démo gratuit accepté');
  r = await call('POST', '/api/wl/admin/tenants/' + monster.id + '/accounts',
    { admin: true, body: { kind: 'live', login: '1', password: 'ne-doit-pas-passer' } });
  ok(r.code === 400, 'mot de passe MT5 refusé par l\'API panel');
  r = await call('GET', '/api/wl/me/tenants/' + monster.id + '/billing', { email: 'client@exemple.fr' });
  ok(r.json.estimate.peakLiveAccounts === 3 && r.json.estimate.totalEur === 21,
     'facture estimée = 3 comptes × 7 € = 21 €, démo gratuit');

  // facture idempotente + marquage payée
  r = await call('POST', '/api/wl/admin/tenants/' + monster.id + '/invoices/generate',
    { admin: true, body: {} });
  const inv = r.json.invoice;
  ok(inv.amountEur === 21 && inv.status === 'pending', 'facture du mois générée (21 €)');
  r = await call('POST', '/api/wl/admin/tenants/' + monster.id + '/invoices/generate',
    { admin: true, body: {} });
  ok(r.json.invoice.id === inv.id, 'facture idempotente (pas de doublon)');
  r = await call('PATCH', '/api/wl/admin/tenants/' + monster.id + '/invoices/' + inv.id,
    { admin: true, body: { status: 'paid', paymentProvider: 'whop' } });
  ok(r.json.invoice.status === 'paid' && !!r.json.invoice.paidAt, 'facture marquée payée');

  // slots choisis par le propriétaire (≤ quota max superadmin = 3)
  r = await call('PATCH', '/api/wl/me/tenants/' + monster.id,
    { email: 'client@exemple.fr', body: { slotsLiveAccounts: 99 } });
  ok(r.code === 400, 'slots au-dessus du quota max refusés au propriétaire');
  r = await call('PATCH', '/api/wl/me/tenants/' + monster.id,
    { email: 'client@exemple.fr', body: { slotsLiveAccounts: 2 } });
  ok(r.code === 200 && r.json.tenant.slotsLiveAccounts === 2
     && r.json.tenant.quotaMaxLiveAccounts === 3, 'propriétaire choisit 2 slots (plafond 3)');
  r = await call('POST', '/api/wl/admin/tenants/' + monster.id + '/accounts',
    { admin: true, body: { kind: 'live', login: '4242' } });
  ok(r.code === 409 && /slots/.test(r.json.error), 'nouveau compte live bloqué quand les slots sont pleins (3 actifs ≥ 2 slots)');
  r = await call('POST', '/api/wl/me/tenants/' + monster.id + '/invitations',
    { email: 'client@exemple.fr', body: {} });
  ok(r.code === 409 && /slots/.test(r.json.error), 'invitations bloquées au-delà des slots');
  r = await call('PATCH', '/api/wl/me/tenants/' + monster.id,
    { email: 'client@exemple.fr', body: { slotsLiveAccounts: 3 } });
  ok(r.code === 200 && r.json.tenant.slotsLiveAccounts === 3, 'propriétaire remonte ses slots à 3');
  r = await call('GET', '/api/wl/me/tenants/' + monster.id + '/billing', { email: 'client@exemple.fr' });
  ok(r.json.estimate.totalEur === 21 && r.json.estimate.slotsLiveAccounts === 3,
     'facturation inchangée par les slots : toujours le pic réel × 7 € = 21 €');
  r = await call('PATCH', '/api/wl/admin/tenants/' + monster.id,
    { admin: true, body: { slotsLiveAccounts: 50 } });
  ok(r.code === 200 && r.json.tenant.slotsLiveAccounts === 3,
     'superadmin : slots plafonnés au quota max (50 → 3)');

  // suspension = nouvelles ouvertures bloquées seulement
  r = await call('PATCH', '/api/wl/admin/tenants/' + monster.id,
    { admin: true, body: { status: 'suspended' } });
  ok(r.json.tenant.newOpensBlocked === true, 'suspension : newOpensBlocked');
  r = await call('POST', '/api/wl/admin/tenants/' + monster.id + '/accounts',
    { admin: true, body: { kind: 'live', login: '5555', force: true } });
  ok(r.code === 403, 'nouveau compte live bloqué en suspension');
  r = await call('POST', '/api/wl/me/tenants/' + monster.id + '/invitations',
    { email: 'client@exemple.fr', body: {} });
  ok(r.code === 403, 'invitations bloquées en suspension');
  r = await call('GET', '/api/wl/me/tenants/' + monster.id + '/accounts', { email: 'client@exemple.fr' });
  ok(r.code === 200 && r.json.accounts.length === 4, 'comptes existants toujours lisibles en suspension');
  r = await call('GET', '/api/wl/internal/tenants/monsterea/config', { internal: true });
  ok(r.code === 200 && r.json.tenant.status === 'suspended' && r.json.tenant.newOpensBlocked === true
     && r.json.tickerallKey === 'cle-de-test-locale-123456',
     'config interne en suspension : statut + blocage nouvelles ouvertures transmis, clé toujours fournie au moteur (positions gérées)');
  r = await call('POST', '/api/wl/me/access-code',
    { email: 'ami@exemple.fr', body: { tenant: 'monsterea' } });
  const codeSusp = r.json.accessCode && r.json.accessCode.code;
  r = await call('POST', '/api/wl/internal/session/exchange',
    { internal: true, body: { slug: 'monsterea', code: codeSusp } });
  ok(r.code === 200 && r.json.access.granted === true && r.json.access.newOpensBlocked === true,
     'échange en suspension : accès accordé (gestion des positions), nouvelles ouvertures signalées bloquées');

  // audit
  r = await call('GET', '/api/wl/admin/tenants/' + monster.id + '/audit', { admin: true });
  ok(r.json.audit.length >= 5 && !JSON.stringify(r.json).includes('cle-de-test'),
     'journal d\'audit présent, sans secret');

  // health sans secret
  const h = wl.health();
  ok(h.db === 'file-fallback' && h.databaseConfigured === false && !!h.dbWarning,
     'health : repli fichier signalé sans DATABASE_URL');

  console.log('\n' + passed + ' tests white label OK');
})().catch(e => { console.error('ÉCHEC:', e.message); process.exit(1); });
