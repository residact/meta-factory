# Créer et étendre une factory spécialisée

Document de référence pour Claude Code, Codex, Gemini CLI, pi.dev et les mainteneurs humains.
Dans une session sans chargement automatique des consignes, fournir explicitement ce fichier à l’agent.
Les entrées AGENTS.md, CLAUDE.md et GEMINI.md renvoient au même guide.

## Première factory en cinq minutes

Depuis le dépôt meta-factory, sous Node 24 ou supérieur et avec Git installé, exécuter les commandes suivantes.

```sh
npm ci
node --import tsx examples/create-factory.ts ../publication-factory
cd ../publication-factory
npm install
npm run check
npm test
npm start
```

Le générateur refuse les chemins existants. Le nom du nouveau dépôt doit finir par `-factory`.
Le lien npm relatif pointe vers le même meta-factory. Conserver les deux dépôts côte à côte sur chaque hôte.
Ouvrir http://127.0.0.1:4910/ et cliquer sur « Charger un exemple » puis « Corriger ».
La factory de publication délègue à sa sous-factory de correction. « Personnel » affiche le correcteur et ses outils.
Changer de port avec PORT. Le projet fourni traite du texte localement et sans modèle. Il ne lance aucune
inférence et ne conserve aucune tâche entre deux démarrages.

Le [gabarit complet](../examples/specialization/factory/) est exécutable. Partir de ce dépôt généré,
modifier ses extensions et supprimer uniquement ses exemples inutilisés. Ne jamais copier le moteur,
le tableau de bord ou les connecteurs dans la spécialisation.

## Où mettre une modification

| Besoin | Emplacement |
| --- | --- |
| Mécanisme partagé entre toutes les factories | meta-factory/src ou web, avec tests |
| Fonction optionnelle réutilisable par plusieurs factories | dépôt autonome, par exemple asset-factory |
| Règle, outil, vue ou instruction d’un domaine | dépôt de la spécialisation |
| Donnée, consigne ou réglage d’un utilisateur | dépôt du projet |
| Identifiants de fournisseurs | magasin de comptes du serveur ou variables d’environnement |

Avant d’écrire, chercher dans le socle et les plugins. Si une seconde factory a besoin de la même logique,
extraire un contrat et une implémentation commune. Orienter les dépendances depuis l’hôte vers le plugin et
le socle. Le socle doit fonctionner lorsque le plugin est absent. Une modification statique devient visible après actualisation.
Redémarrer les processus TypeScript après mise à jour et vérifier la reprise des tâches.

## Ajouter du personnel, des outils et des prompts

1. Dans [domain.ts](../examples/specialization/factory/domain.ts), ajouter un outil nommé avec
   `catalog.add({ name: "majuscules", run: text => text.toUpperCase() })`.
2. Créer une entrée dans staff avec `titre: worker({ tools: ["espaces"], prompt: "prompts/ouvrier.md" }, { tools: ["majuscules"], prompt: "prompts/titre.md" })`.
   Créer le second fichier. worker assemble les instructions et déduplique les outils. Affecter explicitement
   cette personne à un gestionnaire avec `catalog.resolve(staff.titre.tools)`. Pour refuser les noms inconnus,
   passer en second argument une fonction qui lève une erreur. Tester les droits de chaque rôle.
3. Dans [publication.js](../examples/specialization/factory/web/publication.js), ajouter au champ roles
   `titre: { label: "Titrage", desc: "Normalise les titres", now: false }`. Le serveur expose les personnes
   sur GET /api/personnel pour la démonstration. La déclaration visuelle seule ne lance aucun travailleur.
4. Pour une factory avec agents IA, déclarer le même identifiant dans models.roles du manifeste.
   [loadManifest](../src/config.ts) lit les rôles supplémentaires. Si options.roles est spécifié, inclure
   explicitement tous les rôles souhaités. Définir les replis avec options.fallback. Dans le serveur,
   valider la sélection, associer modèle, outils et instructions à la conversation, fournir ce rôle dans
   GET /api/staff et accepter ses changements dans PUT /api/staff. Vérifier les modifications après redémarrage.
   Voir [les fournisseurs et les comptes](../README.md). Utiliser un modèle réellement disponible.

```yaml
# Fragment d’un manifeste complet
models:
  roles:
    titre: { provider: local, model: mon-modele, thinking: low }
```

Pour changer les instructions, utiliser `loadPrompt` de `meta-factory/prompts` avec un chemin relatif.
Le fichier gagnant est cherché dans le projet, puis dans le répertoire factory de la spécialisation, puis
dans les racines de plugins selon leur ordre, enfin dans meta-factory. Un fichier remplace intégralement
le parent. La balise `{{super}}` insère le contenu du parent à son emplacement et fonctionne sur plusieurs niveaux.
Le [prompt fourni](../examples/specialization/factory/prompts/ouvrier.md) montre comment conserver les évolutions du socle.
Tester une surcharge de projet avec `PROJECT_DIR=/chemin/projet npm test` et un fichier prompts/ouvrier.md.
Pour les guides de compétences, utiliser Skills de meta-factory/skills. Ne placer aucune clé dans les prompts.

## Ajouter un bouton, un onglet ou un style

Le [serveur de départ](../examples/specialization/factory/main.ts) enregistre ses routes avant mountUI.
Chaque entrée de plugins déclare un répertoire public et un nom de module ES distinct. Le module exporte
un objet par défaut. Ajouter par exemple ce bouton au tableau buttons de publication.js.

```js
{ id: "voir-personnel", label: "Voir le personnel", icon: "users",
  onClick() { location.hash = "#/personnel" } }
```

Un onglet déclare un id, un label et une fonction `mount(root, { arg, query, api, store })`.
Retourner un objet avec unmount pour retirer les écouteurs, les temporisateurs et les ressources.
Déclarer les appels au serveur dans api, inscrire les chemins CSS dans styles et documenter les routes.
Un bouton modifiant les données doit appeler un endpoint validé côté serveur. Les définitions chargées
en dernier remplacent les entrées de même identifiant. Le répertoire de l’hôte a priorité pour les fichiers
statiques. Ne publier que les fichiers web.

Le point d’entrée standalone.js est une interface minimale. Omettre l’option app de mountUI pour utiliser
le tableau de bord de production. Il requiert des routes de projet, configuration, état, flux SSE et personnel
compatibles avec [le client partagé](../web/api.js). Lire le contrat HTTP de l’hôte avant de brancher ces vues.
Le point d’entrée complet peut afficher des sous-onglets via parent et conditionner un onglet via enabled.

## Ajouter une sous-factory

1. Pour un composant partagé, créer un dépôt npm TypeScript autonome avec son propre package.json.
   Déclarer meta-factory comme dépendance locale et installer le nouveau paquet dans les hôtes.
2. Partager un Contract comportant un nom versionné, un validateur input et un validateur output.
   Les validateurs sont rejoués aux frontières. La correction de domain.ts montre le trajet complet.
3. Connecter un FactoryNode par enfant avec une adresse distincte sur le Network du parent.
   Enregistrer ses opérations dans install(node) par node.handle. Appeler node.use une fois par plugin.
   Le même réseau accepte plusieurs enfants, qui peuvent eux-mêmes déléguer des demandes.
4. Avec `publisher.request(editor.address, correction, text, requestId)`, propager un identifiant stable
   pour chaque opération métier, y compris les reprises. Le transport local copie les données structurées.
   Il ne garantit ni la livraison après arrêt ni la déduplication. Enregistrer les effets de bord une seule
   fois par opération et fermer les adresses avec disconnect.
5. Pour des tâches en attente, installer `workshops(() => groupes)` sur le nœud enfant et envoyer
   `dispatch` avec le nombre de places libres. Chaque groupe donne son quota, ses dépendances,
   sa ressource exclusive, sa validation et ses callbacks de démarrage et de rejet. Voir
   [document.ts](../examples/document.ts) et [les tests de concurrence](../tests/core.test.ts).
6. Pour l’atelier 3D, consulter le dépôt voisin asset-factory, son module atelier-plugin et son
   [plugin web](../../asset-factory/web/plugin.js). Réutiliser les contrats delegate et progress.
   L’hôte fournit les services métier nécessaires à la production, monte ses routes et enregistre le
   répertoire web du paquet avec entry égal à plugin.js. Désactiver ensemble les tâches, les routes,
   les outils des agents et les vues non applicables. Vérifier avec et sans l’extension.

## Passage en production et contrôle final

- Le [Hub](../src/hub.ts) reçoit le répertoire des projets, la lecture du manifeste et la construction
  de la factory. Séparer chaque projet et chaque base SQLite. Pour les tâches durables, employer openFactory
  de meta-factory/durable et les documents de meta-factory/state. Une mutation passe par un commit.
- Piloter les phases par PhaseRunner et les périmètres de fichiers par scheduleTickets et Git.
  Le code gère les contrôles, les limites, la fusion et les tentatives. Chaque phase doit être rejouable.
  Préserver l’identité de service pour les commits dans les projets.
- Tester la sélection des rôles et les outils interdits, les prompts avec et sans parent, les erreurs
  de contrat, les dépendances, les quotas, le redémarrage et la déconnexion des enfants.
- Lancer npm run check et npm test dans chaque paquet modifié et dans ses hôtes. Charger la page dans
  un navigateur, essayer chaque bouton et vérifier que les autres factories fonctionnent sans le plugin.
  Signaler les limites des tests, les changements de configuration et les redémarrages nécessaires.

## Brancher le moteur de production complet

L’exemple généré lance une démonstration sans LLM. Pour exploiter le tableau de bord complet avec
un projet durable, appliquer les étapes suivantes dans le dépôt spécialisé.

1. Définir un gabarit dans `template/` à la racine. Le Hub lit `factory.yaml` en priorité et accepte
   les anciens projets en `usine.yaml`. Conserver les chemins existants vers SQLite et les worktrees.
   Passer à `loadManifest(file, root, options)` les sections de conception, les rôles et les racines
   des plugins. Le paramètre root désigne la racine de la spécialisation.
2. Étendre [ProductionFactory](../src/production.ts) et fournir les trois décisions métier.
   `createArchitecture` crée le ticket initial, `runSmokeGate` contrôle une livraison isolée et
   `runMilestoneAutoChecks` collecte les preuves de validation du jalon. Instancier TicketStore
   avec le manifeste et le texte du gabarit des tickets. L’ordonnancement, la restauration, les
   conversations, les mesures et la gestion du personnel sont hérités.
3. Pour ajouter des outils, redéfinir `buildAgents` et renvoyer
   `createAgentKit(this.m, this.toolHost(), this.conceptionHost(), plugin)` de
   [meta-factory/agent-kit](../src/agent-kit.ts). Dans AgentPlugin, tools enregistre les outils,
   ticketTools enrichit le groupe du pilote et searchDirs choisit les dossiers de recherche.
   Pour chaque rôle ajouté, toolsFor renvoie la liste autorisée et instructions appelle le chargeur
   de prompt fourni. Renvoyer undefined pour conserver les valeurs héritées des autres rôles.
   Définir aussi le moment où le code crée la conversation et lui attribue le travail.
4. Fournir au [Hub](../src/hub.ts) root, projectsDir, paused, loadManifest et createFactory.
   Appeler `createServer(hub, options)` de [meta-factory/server](../src/server.ts).
   Passer root, les répertoires publiables dans publicDirs, les indicateurs du projet dans plugins,
   les routes métier dans routes et `ui: app => mountUI(app, { dir, plugins })` pour activer le
   tableau de bord et Personnel → Provider. Chaque entrée web contient dir et entry. Le dernier
   module peut surcharger un bouton ou un onglet par identifiant. Documenter les nouvelles routes.
5. Pour reprendre la création 3D, installer asset-factory et étendre AssetFactory à la place de
   ProductionFactory. Voir [le raccordement de l’atelier](../../asset-factory/README.md).
   Pour d’autres enfants, partager le Network du parent et choisir une adresse par instance.
   Le transport fourni relie les nœuds du même processus. Des processus séparés nécessitent
   un adaptateur de transport et une gestion explicite des reprises.
6. Tester la création d’un projet temporaire, la reconnexion, les options désactivées et les
   changements de provider. Après une évolution du socle, tester tous les hôtes liés. Si le
   fichier de verrouillage change, installer les dépendances du socle avant celles des hôtes.

## Doctor, validation web et assistance

Dans le tableau de bord de production, Doctor relit les tickets et leurs cinq dernières tentatives.
Cliquer sur Analyser sans consigne lance un diagnostic général. Le rôle doctor reprend le modèle du
pilote si models.roles.doctor est absent. Inclure doctor dans toute liste explicite options.roles.
Le réglage peut ensuite être personnalisé dans Personnel.

L’outil recherche_web interroge Bing RSS par défaut. Pour utiliser SearXNG, définir FACTORY_SEARXNG
sur l’URL complète du point de recherche acceptant format=json. Seule la requête est envoyée au moteur.
Doctor attend une autorisation par requête avant tout accès. Pilote attend une décision sur les cinq
premiers résultats au maximum avant de recevoir les extraits. Les demandes restent dans la base du projet
jusqu’à leur traitement dans l’onglet concerné. GET /api/research liste les demandes, POST /api/research/:id
attend un booléen accept. Une erreur réseau côté Doctor laisse la possibilité de réessayer ou de refuser.

Le Hub installe usine-assist, usine-debloquer et factory-doctor dans les nouveaux projets.
Au démarrage et au changement de projet, le serveur publie son adresse dans .git/factory-url.
Depuis le dépôt, lancer ./tools/assist.sh status. Le script accepte USINE_URL en priorité, puis
l’adresse publiée ou FACTORY_PORT / USINE_PORT. Il vérifie le chemin du projet actif avant l’intervention.
Pour un serveur ancien lancé sur un autre port, préciser son adresse avec USINE_URL.
