# EDGEFX SaaS

Site EDGEFX (marketplace de robots MT5, service de codage, service prestataires)
avec backend Node zéro dépendance pour les vrais emails via Brevo.

## Déploiement Render (Web Service, pas Static Site)

1. Render → New → Web Service → connecter ce dépôt GitHub.
2. Runtime : Node. Build Command : `npm install`. Start Command : `node server.js`.
3. Variables d'environnement (Environment) :
   - `BREVO_API_KEY` : clé API Brevo (jamais dans le code ni dans GitHub)
   - `ADMIN_PASSWORD` : mot de passe superadmin serveur
   - `SESSION_SECRET` : longue chaîne aléatoire
   - `SENDER_EMAIL` : no-reply@edgefx.fr
   - `SENDER_NAME` : EDGEFX
   - `REPLY_TO` : contact@edgefx.fr
4. Domaine edgefx.fr : Settings → Custom Domains (enregistrements DNS chez Amen,
   sans toucher aux enregistrements Brevo TXT/DKIM/DMARC).

Vérification : ouvrir https://edgefx.fr/api/health → {"ok":true,"brevo":true,...}

## API

- POST /api/auth/request-code {email, prenom, mode} — envoie le code 6 chiffres par Brevo
- POST /api/auth/verify-code {email, code} — session cookie HttpOnly
- GET /api/auth/me · POST /api/auth/logout
- POST /api/admin/login {password} · GET /api/admin/status · POST /api/admin/test-email
- POST /api/checkout {robot, plan: monthly|lifetime, price, email, provider: whop|nowpayments}
- Webhook Whop à configurer chez Whop : https://edgefx.fr/webhooks/whop
- IPN NOWPayments à configurer chez NOWPayments : https://edgefx.fr/ipn/nowpayments
- Variables paiements Render : WHOP_API_KEY, WHOP_WEBHOOK_SECRET, NOWPAYMENTS_API_KEY, NOWPAYMENTS_IPN_SECRET

Comptes et journal en mémoire pour l'instant : base de données à brancher ensuite.
