---
name: usine-assist
description: Assister une factory et intervenir sur ses tickets.
---

Depuis le dépôt, lancer ./tools/assist.sh status. Le script contrôle le projet et utilise USINE_URL ou l’adresse publiée dans le dossier Git commun. Arrêter en cas de divergence.

Consulter le guide avec ./tools/assist.sh guide et le détail avec ./tools/assist.sh ticket ID. Respecter les verrous et les fichiers réservés. Pour un travail simple créer un ticket --assign worker. Pour une intervention complexe utiliser claim et travailler dans le worktree indiqué, vérifier puis utiliser complete ou release.
