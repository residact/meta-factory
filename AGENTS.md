# Instructions aux agents

Codex, Claude Code, Gemini CLI et pi.dev doivent lire [docs/FACTORY.md](docs/FACTORY.md).
Cette règle vaut aussi pour tout agent à qui le guide est fourni manuellement.

- Conserver les mécanismes réutilisables dans meta-factory. Placer les extensions métier dans un dépôt spécialisé et les sous-factories réutilisables dans un paquet distinct.
- Garder le planning, les contrôles, les permissions et la persistance dans le code. Les agents traitent les tâches ouvertes.
- Préserver les contrats versionnés et la reprise des phases. Ne jamais mettre les clés dans le dépôt, le navigateur ou les journaux.
- Exécuter npm run check et npm test dans les paquets affectés. Vérifier les scénarios du guide.
