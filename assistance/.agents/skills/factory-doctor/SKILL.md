---
name: factory-doctor
description: Analyser en lecture seule les tickets d'une factory et proposer des améliorations de son organisation et de ses outils.
---

# Factory Doctor

Établir d'abord l'adresse de la factory du projet courant : utiliser `USINE_URL` si elle est renseignée, sinon lire `factory-url` dans le dossier retourné par `git rev-parse --git-common-dir` ou consulter la configuration de lancement de cette factory. Ne pas supposer que toutes les factories utilisent le même port. Consulter `GET /api/assist/context` et vérifier que le projet renvoyé est le projet attendu avant toute analyse. En cas de doute, demander l'adresse ; ne pas essayer de modifier une autre factory.

Depuis le projet, utiliser `./tools/assist.sh status`, puis `./tools/assist.sh ticket ID`. Lister les tickets avec `GET /api/state`. Lire les tickets et leurs détails via `GET /api/assist/tickets/:id`, notamment les échecs et journaux. Chercher les causes récurrentes et distinguer les observations des hypothèses. Proposer des améliorations de structure, de processus ou des outils, en citant les tickets concernés, les bénéfices et les limites. Signaler les données manquantes. La mission est exclusivement consultative : ne pas modifier les tickets, le code, la configuration ou lancer de commandes d'écriture. Une recherche web nécessite l'autorisation de l'humain ; citer les sources et demander sa validation avant de considérer les informations comme fiables.
