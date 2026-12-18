# Conception partagée

Toutes les spécialisations qui utilisent le serveur et l’interface de meta-factory héritent de cet onglet. Chaque projet conserve ses propres documents, annotations et fichiers.

- **Échanges** rassemble les questions et les demandes du concepteur. Une demande peut utiliser un fichier déjà fourni.
- **Documents** ouvre le résumé, les sections déclarées dans le manifeste et les références Markdown. Choisir **Modifier**, écrire puis vérifier l’**Aperçu**. Les autres références restent consultables.
- **Fichiers fournis** accepte plusieurs fichiers par dépôt ou sélection. Chaque ajout est immédiat. Dans l’annotation, indiquer le sujet, l’usage et les contraintes. Par exemple « Palette de l’écran d’accueil, conserver le contraste et ignorer la typographie ». Le retrait reste annulable avant validation.
- **Jalons** gère la planification dans le manifeste. Le fichier généré des jalons reste en dehors de l’éditeur Markdown.
- **Validation** récapitule les changements et permet la décision finale quand le concepteur a soumis le dossier.

**Valider les modifications** enregistre les corrections dans Git. Avant validation, les brouillons restent en mémoire dans la page. Un conflit demande de copier ses corrections, de recharger la dernière version et de les reporter. Une section corrigée est protégée des réécritures automatiques du concepteur pour ce cycle. Les critères de soumission restent applicables, notamment les 300 caractères par section du premier cycle.

**Approuver la conception** enregistre les changements en attente puis demande une confirmation distincte avant de créer le ticket d’architecture. Les agents reçoivent les chemins corrigés et les annotations lors de leurs prochaines requêtes. Les copies de travail existantes ne sont pas resynchronisées de force.

## Contrat HTTP

- GET `/api/conception` comporte `design: { revision, documents, supplied }`. Les documents exposent `{path,titre,chars,revision}` et les fichiers `{path,note,size,revision}`. Pour le contenu utiliser GET `/api/files?path=...`.
- POST `/api/conception/upload?kind=asset&name=...&project=...` reçoit les octets du fichier et renvoie son chemin. Le paramètre facultatif project vérifie le répertoire actif.
- PATCH `/api/conception/design` reçoit le répertoire absolu du projet, le cycle et des modifications portant la révision de chaque élément. Le serveur renvoie la vue actualisée. Exemple de forme du corps à adapter avec les valeurs de la vue courante.

```json
{
  "project": "/projets/exemple",
  "cycle": 1,
  "changes": [
    {"path":"docs/conception/00-resume.md","revision":"…","text":"# Résumé\n\nTexte corrigé"},
    {"path":"assets_utilisateur/palette.png","revision":"…","note":"Couleurs d’accueil"},
    {"path":"assets_utilisateur/ancien.png","revision":"…","remove":true}
  ]
}
```

- POST `/api/conception/approve` accepte `{note,revision}` avec la révision globale de design. Un conflit de révision renvoie HTTP 409.

Les notes sont conservées dans `docs/conception/fichiers-fournis.json` avec une limite de 4 000 caractères par fichier. Les retraits déplacent les originaux dans le dossier de données du projet sous `retraits/<identifiant>/assets_utilisateur/` et détachent les demandes liées. Si une demande obligatoire perd son dernier fichier, il faut lui répondre à nouveau. Les répertoires gérés par l’atelier et la bibliothèque sont exclus.
