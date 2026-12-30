# EDGEFX SaaS

Prototype interactif de la plateforme EDGEFX : marketplace de robots MT5, service de codage sur mesure (prototypes white label) et service pour prestataires (support Telegram, contrats IB, campagnes publicitaires).

- Site bilingue FR/EN avec auto-détection de la langue
- Thèmes clair (gris premium) et sombre
- Espace client et superadmin (lien direct `#/superadmin`)
- Parcours de paiement simulés Whop Payments et NOWPayments
- Mode test guidé intégré au prototype

## Déploiement Render

Ce dépôt contient un site statique (`index.html` autonome, assets intégrés).

1. Sur Render, créer un **Static Site** connecté à ce dépôt GitHub.
2. Build command : laisser vide.
3. Publish directory : `.` (racine du dépôt).
4. Déployer.

Le fichier `render.yaml` décrit la même configuration en Blueprint.

## Notes avant production

- Le verrou superadmin du prototype est côté navigateur uniquement : avant ouverture publique, mettre en place une vraie authentification serveur.
- Les paiements Whop / NOWPayments sont simulés : brancher les vraies clés API côté serveur (secrets Render), jamais dans le code client.
- Les données du prototype vivent le temps de la session : brancher une base de données pour la persistance.
