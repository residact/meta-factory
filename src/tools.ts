import { renderBody } from "meta-factory/tickets";
export { renderBody };
// Outils génériques des agents (indépendants du moteur) : vérification, rapport, verdict de relecture, tickets du
// pilote, shell en lecture seule, garde-fous de bash. Les schémas stricts font le travail de structure à la place du
// modèle : une erreur de validation lui revient avec le champ fautif, il corrige.
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, hook, ToolTask, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Manifest } from "./config.ts";
import type { AgentInfo, Run } from "./state.ts";
import { FACTORY_STATUSES, type Ticket, type TicketStore } from "./tickets.ts";
import { covered, run, type RunResult, tail } from "./util.ts";
import type { WorkerReport, Verdict } from "./agents.ts";
import { searchUsagesInDir } from "./search.ts";

export type { WorkerReport, Verdict } from "./agents.ts";
/** Ce que les outils demandent à la factory. */
export interface ToolHost {
  ticketHistory?(id: string): string;
  research?(cid: number, query: string): Promise<string>;
  m: Manifest;
  tickets: TicketStore;
  agentOf(conversationId: number): AgentInfo | undefined;
  runOf(conversationId: number): Run | undefined;
  recordReport(conversationId: number, report: WorkerReport, context: Context): Promise<void>;
  recordVerdict(conversationId: number, verdict: Verdict, context: Context): Promise<void>;
  event(ticketId: string | null, kind: string, level: "info" | "ok" | "warn" | "error", message: string): void;
  /** Jalon en cours (défaut d'un ticket créé sans jalon). */
  currentMilestone?(): string | null;
  /** Tableau de bord du pilote, recalculé par le code avant chaque requête (undefined pour les autres agents). */
  pilotBoard?(conversationId: number): string | undefined;
  conversationSupportsVideo?(conversationId: number): boolean;
  /** Fiche de test de fin de jalon : le code vérifie qu'elle couvre tout, puis la publie dans le ticket de test. */
  writeMilestoneSheet?(
    jalon: string,
    scenarios: {
      couvre: string[];
      etapes: string;
      attendu: string;
      verification?: "auto_test" | "auto_video" | "humain";
      verdict?: "ok" | "ko" | "a_verifier";
      preuve?: string;
      medias?: string[];
    }[],
  ): Promise<string>;
  /** Plafond de jetons de réponse du rôle de cette conversation (undefined : celui du modèle). */
  maxTokensFor?(conversationId: number): number | undefined;
  recordInference?(conversationId: number, ms: number, usage: { input?: number; output?: number; cacheRead?: number } | undefined, error: boolean): void;
  runCachedCheck?(cwd: string, cmd: string, timeoutMs: number, logFile?: string): Promise<RunResult & { cached?: boolean }>;
  hasWorktreeChanges?(conversationId: number, cwd: string): Promise<boolean>;
}

const text = (t: string) => ({ output: [{ type: "text" as const, text: t }] });
const fail = (t: string) => ({ output: [{ type: "text" as const, text: t }], isError: true });
export async function cwdOf(api: ToolExecutionApi, context: Context): Promise<string> {
  return (await api.agent(context)).cwd ?? process.cwd();
}

// ------------------------------------------------------------------ garde-fous

/** Commandes refusées aux ouvriers, avec la raison donnée au modèle. */
const FORBIDDEN: [RegExp, string][] = [
  [/\bgit\s+(commit|push|reset|checkout|switch|merge|rebase|stash|clean|branch|worktree|tag)\b/, "la factory gère git : ne fais ni commit ni changement de branche"],
  [/\bsudo\b/, "sudo est interdit"],
  [/\b(npm|pnpm|yarn|bun|pip|pip3|uv|apt|apt-get|cargo)\s+(i|install|add|remove)\b/, "installer une dépendance est interdit"],
  [/\b(curl|wget)\b/, "le réseau est interdit"],
  [/\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+(\/|~|\$HOME|\.\.)/, "suppression hors du worktree interdite"],
  [/(^|[\s;&|])\.\.\/|\bcd\s+\.\./, "reste dans ton worktree (pas de ../)"],
  [/(^|[;&|]\s*)(\S*\/)?(chrome|chromium|chrome-headless-shell)\s/, "le navigateur headless passe par run_check ou les outils de capture"],
];

export function guardExtension() {
  return defineExtension({
    name: "usine-garde",
    hooks: [
      hook(ToolTask, {
        beforeTool: (call) => {
          if (call.name !== "bash") return undefined;
          const command = String((call.arguments as { command?: string })?.command ?? "");
          for (const [re, why] of FORBIDDEN) if (re.test(command)) return { block: `Commande refusée : ${why}.` };
          return undefined;
        },
      }),
    ],
  });
}

// ------------------------------------------------------------------ shell en lecture seule (pilote, relecteurs)

const READ_ONLY = /^\s*(ls|cat|head|tail|wc|grep|rg|find|tree|stat|file|diff|sort|uniq|cut|git\s+(log|show|diff|status|blame|ls-files))\b/;

export function shellReadTool() {
  return defineTool({
    name: "shell_lecture",
    description:
      "Commande shell en LECTURE SEULE dans ton dossier de travail : ls, cat, head, tail, wc, grep, rg, find, tree, diff, git log/show/diff/status/blame. Pas de redirection vers un fichier.",
    parameters: obj({ command: str({ description: "La commande (une seule, tubes autorisés entre commandes de lecture)" }) }),
    replay: "safe",
    execute: async (args, api, context) => {
      const parts = args.command.split("|");
      if (/[;&`$]|>\s*\S/.test(args.command) || !parts.every((p) => READ_ONLY.test(p)))
        return fail("Refusé : seules les commandes de lecture listées sont permises, sans ; & ` $ ni redirection.");
      const r = await run(args.command, { cwd: await cwdOf(api, context), timeoutMs: 30_000 });
      return text(`${r.out.slice(0, 30_000) || "(sortie vide)"}${r.code ? `\n[code ${r.code}]` : ""}`);
    },
  });
}

// ------------------------------------------------------------------ ouvrier

export function workerTools(host: ToolHost) {
  const check = host.m.gates.find((g) => g.id === "check");
  const runCheck = defineTool({
    name: "run_check",
    description:
      "Lance la vérification complète du projet dans ton worktree (la même que la factory lancera après toi). Réponse : OK, ou les erreurs. Tu as fini seulement quand elle passe.",
    parameters: obj({}),
    execute: async (_args, api, context) => {
      if (!check) return fail("Aucune vérification « check » n'est définie dans usine.yaml.");
      const cwd = await cwdOf(api, context);
      api.output(`$ ${check.run}\n`);
      const r: RunResult & { cached?: boolean } = host.runCachedCheck
        ? await host.runCachedCheck(cwd, check.run, check.timeout_s * 1000)
        : await run(check.run, { cwd, timeoutMs: check.timeout_s * 1000 });
      if (r.timedOut) return fail(`Délai de ${check.timeout_s} s dépassé. Une boucle infinie dans un test ? Dernières lignes :\n${tail(r.out, 30)}`);
      const tag = r.cached ? " (en cache)" : "";
      return r.code === 0 ? text(`OK (${Math.round(r.durationMs / 1000)} s)${tag}\n${tail(r.out, 8)}`) : fail(`ÉCHEC (code ${r.code})\n${tail(r.out, 60)}`);
    },
  });

  const rapport = defineTool({
    name: "rapport",
    description:
      "Termine ton travail, en dernier. La factory relance la vérification complète : le rapport est REFUSÉ tant qu'elle échoue ou si aucun fichier n'est modifié (sauf si tu déclares « bloque »). Après un rapport accepté tu t'arrêtes.",
    parameters: obj({
      fait: str({ description: "Ce que tu as fait, 2 à 6 phrases." }),
      hypotheses: arr(str(), { description: "Hypothèses prises faute d'information dans le ticket." }),
      incertain: arr(str(), { description: "Ce qui reste incertain ou non testé." }),
      bloque: opt(str({ description: "Seulement si tu n'as pas pu finir : l'erreur exacte et ce que tu as essayé." })),
    }),
    execute: async (args, api, context) => {
      // Le code décide : sans blocage déclaré, il faut au moins un fichier modifié ET une vérification verte.
      if (!args.bloque) {
        const cwd = await cwdOf(api, context);
        if (host.hasWorktreeChanges && !(await host.hasWorktreeChanges(Number(api.conversationId), cwd)))
          return fail(
            "Rapport REFUSÉ : aucun fichier n'a été modifié dans ton worktree. Implémente le ticket (ou corrige les fichiers autorisés) puis relance run_check et rapport.\n" +
              "Si c'est impossible dans le périmètre donné, rappelle rapport avec « bloque ».",
          );
        if (check) {
          api.output(`$ ${check.run}  (vérification avant d'accepter le rapport)\n`);
          const r = host.runCachedCheck
            ? await host.runCachedCheck(cwd, check.run, check.timeout_s * 1000)
            : await run(check.run, { cwd, timeoutMs: check.timeout_s * 1000 });
          if (r.code !== 0)
            return fail(
              `Rapport REFUSÉ : la vérification échoue encore (code ${r.code}). Corrige, relance run_check, puis rappelle rapport.\n` +
                `Si tu ne peux pas corriger, rappelle rapport avec « bloque » (l'erreur exacte et ce que tu as essayé).\n\n${tail(r.out, 50)}`,
            );
        }
      }
      await host.recordReport(Number(api.conversationId), { ...args, bloque: args.bloque ?? null }, context);
      return { ...text("Rapport enregistré. Arrête-toi maintenant."), control: { terminate: true } };
    },
  });
  return { runCheck, rapport };
}

// ------------------------------------------------------------------ relecteur

export function verdictTool(host: ToolHost) {
  return defineTool({
    name: "verdict",
    description:
      "Rends ton verdict de relecture, UNE fois, en dernier. Chaque point de ta grille : ok vrai/faux, bloquant vrai si le défaut doit être corrigé avant fusion.",
    parameters: obj({
      verdict: oneOf(["accepte", "correction"] as const),
      points: arr(
        obj({
          ok: bool(),
          bloquant: bool({ description: "Vrai si le défaut empêche la fusion." }),
          texte: str({ description: "Le point vérifié ; si KO : le défaut précis et la correction attendue." }),
          fichier: opt(str({ description: "fichier:ligne concerné" })),
        }),
        { minItems: 1 },
      ),
      resume: str({ description: "Une ou deux phrases." }),
    }),
    execute: async (args, api, context) => {
      const verdict: Verdict = { verdict: args.verdict, points: args.points.map((p) => ({ ...p })), resume: args.resume };
      if (verdict.verdict === "accepte" && verdict.points.some((p) => !p.ok && p.bloquant))
        return fail("Incohérent : un point bloquant est KO, le verdict doit être « correction ». Rappelle verdict.");
      await host.recordVerdict(Number(api.conversationId), verdict, context);
      return { ...text("Verdict enregistré."), control: { terminate: true } };
    },
  });
}

// ------------------------------------------------------------------ pilote : tickets



/** Vérifie qu'un ticket peut passer « prêt » : un petit modèle doit pouvoir le faire seul. */
/** Les « <…> » du gabarit de ticket : leur présence signale un ticket pas rempli. */
export function readinessProblems(m: Manifest, t: Pick<Ticket, "type" | "files" | "body" | "depends">, tickets: TicketStore): string[] {
  const problems: string[] = [];
  if (["epic", "test_humain"].includes(t.type)) return problems;
  if (t.files.length === 0) problems.push("« files » vide : liste chaque fichier que l'ouvrier pourra créer ou modifier.");
  const archi = t.type === "architecture";
  if (t.files.length > 4 && !archi) problems.push(`${t.files.length} fichiers : 4 au maximum, découpe le ticket.`);
  const overrides = m.workspace.reservedOverrideTypes.includes(t.type);
  if (!archi) for (const f of t.files)
    if (covered(f, m.workspace.reserved) && !(overrides && !f.endsWith("/")))
      problems.push(`${f} est réservé${overrides ? " (cite le fichier exact, pas un dossier)" : ` : un ticket « ${t.type} » ne peut pas le modifier`}.`);
  if (!/- \[ \]/.test(t.body)) problems.push("Aucun critère d'acceptation (« - [ ] … »).");
  const left = [...tickets.template.matchAll(/<[^>\n]+>/g)].map(x => x[0]).filter((ph) => t.body.includes(ph));
  if (left.length) problems.push(`Le corps contient encore des parties du gabarit à remplir : ${left.join(", ")}.`);
  for (const d of t.depends) if (!tickets.get(d)) problems.push(`Dépendance inconnue : ${d}.`);
  return problems;
}

export function pilotTools(host: ToolHost, dirs = ["tests", "src"]) {
  const { m, tickets } = host;
  const typeIds = m.tickets.types.map((t) => t.id) as [string, ...string[]];

  const summary = (t: Ticket) =>
    `${t.id} [${t.status}] (${t.type}${t.milestone ? `, ${t.milestone}` : ""}, p${t.priority}) ${t.title}` +
    `${t.depends.length ? ` — dépend de ${t.depends.join(", ")}` : ""}${t.parent ? ` — parent ${t.parent}` : ""}`;

  const lister = defineTool({
    name: "lister_tickets",
    description: "Liste les tickets (filtrables par statut, jalon, type, texte).",
    parameters: obj({
      statut: opt(str()),
      jalon: opt(str()),
      type: opt(str()),
      texte: opt(str()),
    }),
    replay: "safe",
    execute: async (a) => {
      const found = tickets
        .list()
        .filter((t) => (!a.statut || t.status === a.statut) && (!a.jalon || t.milestone === a.jalon) && (!a.type || t.type === a.type))
        .filter((t) => !a.texte || `${t.title}\n${t.body}`.toLowerCase().includes(a.texte.toLowerCase()));
      return text(found.length ? found.slice(0, 200).map(summary).join("\n") : "Aucun ticket.");
    },
  });

  const lire = defineTool({
    name: "lire_ticket",
    description: "Lit un ticket complet (en-tête et corps).",
    parameters: obj({ id: str() }),
    replay: "safe",
    execute: async (a, api) => {
      const t = tickets.get(a.id);
      if (!t) return fail(`Ticket inconnu : ${a.id}`);
      const history = host.agentOf(Number(api.conversationId))?.role === "doctor" ? host.ticketHistory?.(t.id) : "";
      return text(`${summary(t)}\nfichiers : ${t.files.join(", ") || "—"}\ncaptures : ${t.captures.join(", ") || "—"}\ntentatives : ${t.attempts}\n\n${t.body}${history || ""}`);
    },
  });

  const ticketFields = {
    titre: str({ description: "Titre court (≤ 70 caractères), commence par un verbe ou le module." }),
    type: oneOf(typeIds),
    priorite: opt(int({ minimum: 1, maximum: 3 })),
    jalon: opt(str({ description: "Identifiant d'un jalon défini dans usine.yaml (ex. M1, M1b, M2)." })),
    labels: opt(arr(str())),
    dependances: opt(arr(str(), { description: "Ids des tickets qui doivent être terminés avant (contrats d'abord)." })),
    fichiers: arr(str(), { description: "Fichiers autorisés, chemins depuis la racine du dépôt (1 à 4). Les tests en font partie." }),
    parent: opt(str()),
    reflexion: opt(oneOf(["low", "medium", "high"] as const)),
    captures: opt(arr(str(), { description: "Scénarios de capture (scenarios/x.json) à faire relire par la vision." })),
    contexte: str(),
    contrats: str({ description: "Fichiers de contrat à lire, signatures EXACTES (JavaScript ES2023 + JSDoc typé), clés Cfg." }),
    comportement: arr(str(), { minItems: 1, description: "Étapes numérotées avec exemples chiffrés et cas limites." }),
    contraintes: arr(str()),
    criteres: arr(str(), { minItems: 1, description: "Critères vérifiables (sans « - [ ] »)." }),
    tests: arr(str(), { description: "Cas de test node --test attendus." }),
    pieces_jointes: arr(str()),
    statut: opt(oneOf(["brouillon", "pret"] as const)),
  };

  const creer = defineTool({
    name: "creer_ticket",
    description:
      "Crée un ticket au format ouvrier. Statut « pret » seulement s'il est autonome : fichiers listés, contrats écrits, exemples chiffrés, critères testables. La factory refuse un ticket « pret » incomplet et te dit pourquoi.",
    parameters: obj(ticketFields),
    execute: async (a, api) => {
      const files = a.fichiers.map((f) => f.replace(/^\.\//, ""));
      if (a.jalon && !m.tickets.milestones.some((x) => x.id === a.jalon)) {
        return fail(`Jalon inconnu : ${a.jalon}. Jalons disponibles : ${m.tickets.milestones.map((x) => x.id).join(", ") || "aucun"}.`);
      }
      const body = renderBody(a);
      const depends = (a.dependances ?? []).map((d) => d.toUpperCase());
      // Un ticket « test_humain » attend l'humain, jamais un ouvrier : il va directement dans sa colonne.
      const status = a.type === "test_humain" ? "test_humain" : (a.statut ?? "pret");
      if (status === "pret") {
        const problems = readinessProblems(m, { type: a.type, files, body, depends }, tickets);
        if (problems.length) return fail(`Ticket non créé, corrige :\n- ${problems.join("\n- ")}\n(ou crée-le en « brouillon »)`);
      }
      const t = tickets.create(
        {
          title: a.titre, type: a.type, priority: (a.priorite ?? 2) as 1, milestone: a.jalon ?? (a.type === "epic" ? null : (host.currentMilestone?.() ?? m.tickets.milestones[0]?.id ?? null)), labels: a.labels ?? [],
          depends, files, parent: a.parent ?? null, thinking: a.reflexion ?? null, captures: a.captures ?? [], body, status,
          assignee: status === "test_humain" ? "humain" : "ouvrier",
        },
        "pilote",
      );
      host.event(t.id, "ticket", "info", `pilote : ticket créé (${status}) « ${t.title} »`);
      void api;
      return text(`Créé : ${t.id} (${status}).`);
    },
  });

  const modifier = defineTool({
    name: "modifier_ticket",
    description:
      "Modifie un ticket qui n'est pas dans la factory. Pour réécrire un brouillon au format ouvrier, donne TOUTES les sections (contexte… pieces_jointes) : le corps est alors remplacé. Le journal est conservé.",
    parameters: obj({
      id: str(),
      titre: opt(str()),
      type: opt(oneOf(typeIds)),
      priorite: opt(int({ minimum: 1, maximum: 3 })),
      jalon: opt(str({ description: "Identifiant d'un jalon défini dans usine.yaml (ex. M1, M1b, M2)." })),
      labels: opt(arr(str())),
      dependances: opt(arr(str())),
      fichiers: opt(arr(str())),
      parent: opt(str()),
      reflexion: opt(oneOf(["low", "medium", "high"] as const)),
      captures: opt(arr(str())),
      contexte: opt(str()),
      contrats: opt(str()),
      comportement: opt(arr(str())),
      contraintes: opt(arr(str())),
      criteres: opt(arr(str())),
      tests: opt(arr(str())),
      pieces_jointes: opt(arr(str())),
      statut: opt(oneOf(["brouillon", "pret", "bloque", "abandonne", "termine"] as const)),
      note: opt(str({ description: "Pourquoi (va dans le journal)." })),
    }),
    execute: async (a) => {
      const t = tickets.get(a.id);
      if (!t) return fail(`Ticket inconnu : ${a.id}`);
      if (FACTORY_STATUSES.includes(t.status)) return fail(`${t.id} est dans la factory (${t.status}) : attends la fin du run.`);
      if (a.jalon && !m.tickets.milestones.some((x) => x.id === a.jalon)) {
        return fail(`Jalon inconnu : ${a.jalon}. Jalons disponibles : ${m.tickets.milestones.map((x) => x.id).join(", ") || "aucun"}.`);
      }
      if (a.statut === "termine" && t.type !== "epic") return fail("Seule la factory (après fusion) ou l'humain termine un ticket. Un epic peut être terminé.");
      let body = t.body;
      const sections = [a.contexte, a.contrats, a.comportement, a.contraintes, a.criteres, a.tests, a.pieces_jointes];
      if (sections.some((s) => s !== undefined)) {
        if (sections.some((s) => s === undefined)) return fail("Pour réécrire le corps, donne les 7 sections (contexte, contrats, comportement, contraintes, criteres, tests, pieces_jointes).");
        const journal = /\n## Journal\s*\n[\s\S]*$/.exec(t.body)?.[0] ?? "";
        body = `${renderBody(a as Parameters<typeof renderBody>[0])}${journal}`;
      }
      const next = {
        title: a.titre ?? t.title, type: a.type ?? t.type, priority: (a.priorite ?? t.priority) as 1, milestone: a.jalon ?? t.milestone,
        labels: a.labels ?? t.labels, depends: (a.dependances ?? t.depends).map((d) => d.toUpperCase()),
        files: (a.fichiers ?? t.files).map((f) => f.replace(/^\.\//, "")), parent: a.parent ?? t.parent,
        thinking: a.reflexion ?? t.thinking, captures: a.captures ?? t.captures, body, status: a.statut ?? t.status,
      };
      if (next.status === "pret") {
        const problems = readinessProblems(m, next, tickets);
        if (problems.length) return fail(`Pas « pret », corrige :\n- ${problems.join("\n- ")}`);
      }
      tickets.update(t.id, { ...next, assignee: next.status === "pret" ? "ouvrier" : t.assignee }, "pilote", a.note);
      host.event(t.id, "ticket", "info", `pilote : ${t.id} modifié${a.statut ? ` → ${a.statut}` : ""}`);
      return text(`${t.id} modifié.`);
    },
  });

  const commenter = defineTool({
    name: "commenter_ticket",
    description: "Ajoute une ligne au journal d'un ticket (décision, explication).",
    parameters: obj({ id: str(), texte: str() }),
    execute: async (a) => {
      if (!tickets.get(a.id)) return fail(`Ticket inconnu : ${a.id}`);
      tickets.appendJournal(a.id, "pilote", a.texte);
      return text("Noté.");
    },
  });

  const demander = defineTool({
    name: "demander_humain",
    description:
      "Pose une question de design à l'humain (seulement si aucune spec ne tranche). Crée un ticket « test_humain » assigné à l'humain ; sa réponse te reviendra.",
    parameters: obj({ question: str(), contexte: str(), ticket_lie: opt(str()) }),
    execute: async (a) => {
      const t = tickets.create(
        {
          title: `Question : ${a.question.slice(0, 60)}`, type: "test_humain", status: "test_humain", assignee: "humain",
          depends: [], body: `## Question\n${a.question}\n\n## Contexte\n${a.contexte}\n${a.ticket_lie ? `\nTicket lié : ${a.ticket_lie}\n` : ""}`,
        },
        "pilote",
      );
      host.event(t.id, "question", "warn", `pilote : question à l'humain (${t.id})`);
      return text(`Question posée dans ${t.id}. Continue avec le reste en attendant.`);
    },
  });

  const fiche = defineTool({
    name: "rediger_fiche_test",
    description:
      "Écrit (ou réécrit en entier) la fiche de test d'un jalon terminé. Chaque scénario dit quoi faire en jeu (touches, endroit, ordre des gestes) " +
      "et ce qu'on doit voir (valeurs de l'ATH, effets) ; « couvre » liste les éléments de la fiche qu'il vérifie : critères de sortie (C1, C2…) " +
      "et tickets livrés (T-xxxx). Privilégie la vérification automatique quand c'est possible via « verification » ('auto_test' après le test, " +
      "'auto_video' après la vidéo, sinon 'humain'), « verdict » ('ok' | 'ko' | 'a_verifier'), « preuve » (résumé court de la sortie) " +
      "et « medias » (chemins .mp4 produits). Refusée tant qu'un élément n'est couvert par aucun scénario.",
    parameters: obj({
      jalon: str(),
      scenarios: arr(obj({
        couvre: arr(str()),
        etapes: str(),
        attendu: str(),
        verification: opt(str({ description: "auto_test | auto_video | humain (défaut : humain)" })),
        verdict: opt(str({ description: "ok | ko | a_verifier (défaut : a_verifier)" })),
        preuve: opt(str({ description: "Extrait factuel du test unitaire ou description de la vidéo enregistrée" })),
        medias: opt(arr(str(), { description: "Chemins relatifs vers des captures/vidéos (.mp4, .png) vérifiées" })),
      })),
    }),
    execute: async (a) => {
      if (!host.writeMilestoneSheet) return fail("Fiche de test indisponible.");
      try {
        return text(await host.writeMilestoneSheet(a.jalon, a.scenarios as Parameters<NonNullable<ToolHost["writeMilestoneSheet"]>>[1]));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  });

  const chercherUsages = defineTool({
    name: "chercher_usages",
    description:
      "Cherche toutes les références d'un symbole, constante ou méthode dans les dossiers du projet. " +
      "Appelle-le AVANT de modifier un contrat ou une constante existante afin d'inclure les tests impactés dans « fichiers ».",
    parameters: obj({
      symbole: str({ description: "Nom exact du symbole, constante ou méthode (ex. REVEAL_END, Cfg.Planet.PLANETS)" }),
      dossiers: opt(arr(str(), { description: "Dossiers relatifs au dépôt" })),
    }),
    replay: "safe",
    execute: async (a) => {
      const res = searchUsagesInDir(m.root, a.symbole, a.dossiers?.length ? a.dossiers : dirs);
      if (!res.tests.length && !res.code.length) return text(`Aucune occurrence de « ${a.symbole} ».`);
      return text(
        `Usages de « ${a.symbole} »${res.truncated ? " (tronqué à 60 résultats)" : ""} :\n\n` +
          `## Tests impactés (${res.tests.length})\n${res.tests.join("\n") || "(aucun)"}\n\n` +
          `## Code impacté (${res.code.length})\n${res.code.join("\n") || "(aucun)"}`,
      );
    },
  });
  const web = defineTool({
    name: "recherche_web",
    description: "Recherche des solutions ou ressources publiques. Ne transmets aucune donnée privée. Attends la décision humaine.",
    parameters: obj({ requete: str() }),
    execute: async (a, api) => {
      if (!host.research) return fail("Recherche indisponible");
      try { return text(await host.research(Number(api.conversationId), a.requete)); }
      catch (e) { return fail((e as Error).message); }
    },
  });
  return [web, lister, lire, creer, modifier, commenter, demander, fiche, chercherUsages];
}
