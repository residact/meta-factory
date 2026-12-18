---
name: usine-debloquer
description: Diagnostiquer et débloquer un ticket de la factory.
---

Depuis le dépôt, lancer ./tools/assist.sh status. Le script contrôle le projet et utilise USINE_URL ou l’adresse publiée dans le dossier Git commun. Arrêter en cas de divergence.

Lire ./tools/assist.sh ticket ID et le guide. Examiner les tentatives, dépendances, contrôles et retours. Escalader au pilote si le périmètre est incorrect. Pour une correction directe utiliser claim ID --agent NOM, respecter le worktree, tester puis complete ID --agent NOM. En cas de blocage utiliser release. Ne jamais modifier SQLite.
