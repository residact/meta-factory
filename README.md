# meta-factory

Socle TypeScript partagé entre les usines. Node 24 ou supérieur, exécution directe par tsx.
Chaque spécialisation conserve son dépôt, ses données, ses outils métier et son interface complémentaire.

## Essayer

```sh
npm ci
npm run check
npm test
npm start
```

La démonstration [document.ts](examples/document.ts) fait coopérer une publication, une correction et une typographie.
Elle fonctionne sans modèle, serveur ou dépôt de travail. Elle termine après le traitement de deux chapitres.

## Créer une spécialisation

1. Installer ce dépôt à côté de la nouvelle usine. Dans le paquet de l'usine, déclarer une dépendance npm
   `"meta-factory": "file:../meta-factory"` (adapter selon la profondeur du paquet). Installer les dépendances des deux dépôts.
2. Instancier ou étendre `FactoryNode` avec une adresse unique et un `Network` commun. Fermer chaque adresse avec
   `disconnect()` à l'arrêt. Enregistrer ses opérations par `handle`, ses plugins par `use`.
3. Définir les contrats dans un module importé des deux côtés. Chaque nom contient la version, par exemple
   `document.edit/v1`. Les fonctions input et output valident les deux sens et doivent être idempotentes.
   `request(destination, contrat, données, requestId)` transmet une copie structurée et retourne une promesse.
   Le gestionnaire reçoit les données et le message complet (from, to, contract, requestId, payload).
   Propager un identifiant stable dérivé du travail pour les sous-requêtes. Les erreurs remontent à l'appelant.
4. Composer les profils par `worker(base, spécialité)` et enregistrer les outils avec `ToolCatalog.add`.
   `group` définit les raccourcis et `resolve` sélectionne les outils autorisés par profil.
5. Pour les mini-usines, installer `workshops(() => groupes)`. Chaque groupe fournit état, dépendances, ressource
   exclusive, validation et callbacks de démarrage et de rejet. Le contrat `dispatch` reçoit le nombre de places
   partagées disponibles et renvoie le solde. Un quota local positif est indépendant. Les callbacks doivent
   enregistrer la réservation avant de rendre la main. Le pilote recalcule les places à chaque cycle.
6. Pour l'interface, importer `mountUI` depuis `meta-factory/ui` et appeler `mountUI(app, { dir })` après les routes API.
   Fournir un répertoire public avec app.js. Les fragments optionnels head et actions acceptent du HTML de confiance.
   Les modules communs ui.js, icons.js, client.js, runs.js, base.css et fonts/ sont servis directement.
   Les vues peuvent utiliser h, fill, toast et les composants de ui.js, et compléter baseApi de client.js.
   Définir les routes métier correspondantes dans l'usine.

## Services au choix

- `scheduleTickets` réserve les fichiers par priorité. `PhaseRunner` empêche le double lancement d'un run et relit sa phase entre les étapes.
- `meta-factory/durable` ouvre pi-durable et usine.sqlite. Les documents réutilisables sont dans `meta-factory/state`.
  Chaque transition doit passer par un commit. La spécialisation définit les étapes rejouables et la politique de reprise.
- `meta-factory/tickets`, `meta-factory/git`, `meta-factory/skills` et `meta-factory/llm` fournissent les tickets Markdown,
  les worktrees et snapshots, les guides avec surcharge projet et les modèles compatibles OpenAI.
  Les services prennent chacun un sous-ensemble de la configuration de src/manifest.ts.

Le réseau est local au processus et réservé aux plugins de confiance. Il ne persiste ni les messages ni les réponses.
Le destinataire reste responsable de l'idempotence des effets de bord. Plusieurs processus nécessiteraient un transport supplémentaire.

## Propagation

Un lien npm local pointe vers le même arbre de sources pour toutes les usines de la machine.
Vérifier avec `realpath node_modules/meta-factory` depuis chaque paquet consommateur.
Les fichiers statiques sont relus à chaque chargement. Redémarrer proprement les serveurs après un changement
TypeScript et actualiser les navigateurs. Si les dépendances changent, réinstaller celles du socle avant le redémarrage.
Pour plusieurs machines, déployer la même révision Git de ce dépôt sur chaque hôte.
Valider les tests de chaque spécialisation avant déploiement. Conserver les anciens contrats pendant une migration.
