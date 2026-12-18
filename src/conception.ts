// Phase de conception : l'agent concepteur interroge l'humain (formulaires de questions, demandes d'assets), écrit le
// document de conception section par section et définit les jalons. Le code vérifie que tout est complet avant de
// soumettre la conception à l'humain ; après son approbation, la factory passe à l'architecture puis à la production.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { defineDoc, defineTool } from "@earendil-works/pi-durable";
import { arr, bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { type MilestoneDef, type Manifest, withMilestones } from "./config.ts";

export type Phase = "conception" | "validation_conception" | "architecture" | "production";

export type SectionId = string;
const defaults = [
  { id: "objectifs", titre: "Objectifs", aide: "Public, besoins et résultats attendus." },
  { id: "contraintes", titre: "Contraintes", aide: "Interfaces, exigences et limites." },
  { id: "validation", titre: "Validation", aide: "Critères et méthode de vérification." },
];
const sections = (m: Manifest) => m.sections ?? defaults;

export type Question = {
  id: string; question: string; type: "choix" | "choix_multiple" | "texte" | "nombre" | "oui_non";
  options: string[] | null; recommande: string | null; aide: string | null;
};
export type AssetRequest = {
  id: string; categorie: string; description: string; usage: string; obligatoire: boolean;
  decision: "fichier" | "generer" | "inutile" | null; fichiers: string[]; note: string | null;
};

export type ProjectState = {
  manualDocs?: string[];
  phase: Phase;
  conceptionConversationId: number | null;
  questions: { intro: string; items: Question[]; askedAt: number } | null;
  assets: AssetRequest[];
  submittedAt: number | null;
  approvedAt: number | null;
  rejections: string[];
  architectureTicket: string | null;
  rounds: number;               // formulaires de questions posés (l'entretien doit être réel)
  /** Cycle de conception : 1 = création du projet ; 2, 3… = suites (« continuer le projet ») lancées depuis la production. */
  cycle?: number;
  /** Début du cycle courant et jalons figés (commencés ou validés : le concepteur ne peut plus les changer). */
  cycleStartedAt?: number | null;
  lockedMilestones?: string[];
  /** Jalons existants au début du cycle (un cycle de suite doit en ajouter ou en reprendre au moins un). */
  cycleMilestones?: string[];
  /** Historique des cycles de suite : l'intention donnée par l'humain. */
  cycles?: { n: number; intent: string; startedAt: number; approvedAt: number | null; architectureTicket?: string | null }[];
  /** Cycle d'origine de chaque jalon (absent = cycle 1). */
  milestoneCycles?: Record<string, number>;
};

const checkpointWhen = (_v: unknown, _o: readonly unknown[], info: { deltasSinceBase?: number }) => (info.deltasSinceBase ?? 0) >= 20;

export const initialProject = (): ProjectState => ({
  phase: "conception", conceptionConversationId: null, questions: null, assets: [], submittedAt: null, approvedAt: null,
  rejections: [], architectureTicket: null, rounds: 0,
});

export const ProjectDoc = defineDoc<ProjectState>({
  kind: "usine.projet",
  version: 1,
  scope: "session",
  checkpointWhen,
  initial: () => initialProject(),
});

export interface ConceptionHost {
  withDesignLock?<T>(fn: () => Promise<T>): Promise<T>;
  m: Manifest;
  state(): ProjectState;
  save(mut: (s: ProjectState) => void): Promise<void>;
  event(kind: string, level: "info" | "ok" | "warn" | "error", message: string): void;
}

const text = (t: string) => ({ output: [{ type: "text" as const, text: t }] });
const fail = (t: string) => ({ output: [{ type: "text" as const, text: t }], isError: true });

export const conceptionDir = (m: Manifest) => join(m.root, "docs", "conception");
const sectionFile = (m: Manifest, id: string) => {
  const i = sections(m).findIndex((s) => s.id === id);
  return join(conceptionDir(m), `${String(i + 1).padStart(2, "0")}-${id.replace(/_/g, "-")}.md`);
};

export function sectionStatus(m: Manifest) {
  return sections(m).map((s) => {
    const f = sectionFile(m, s.id);
    const content = existsSync(f) ? readFileSync(f, "utf8") : "";
    return { id: s.id, titre: s.titre, path: relative(m.root, f), chars: content.length, done: content.trim().length >= 300 };
  });
}

/** Ce qui manque pour soumettre la conception (vide = prête). Le code décide, pas l'agent. */
export function conceptionProblems(m: Manifest, s: ProjectState): string[] {
  if ((s.cycle ?? 1) > 1) return continuationProblems(m, s);
  const p: string[] = [];
  for (const sec of sectionStatus(m)) if (!sec.done) p.push(`section « ${sec.titre} » ${sec.chars ? "trop courte (300 caractères minimum)" : "pas écrite"} (ecrire_section ${sec.id})`);
  const ms = m.tickets.milestones;
  if (ms.length < 2) p.push("jalons : au moins 2 (definir_jalons), le premier jouable le plus tôt possible");
  for (const x of ms) if (!x.sortie?.length) p.push(`jalon ${x.id} : critères de sortie manquants`);
  for (const a of s.assets) if (a.obligatoire && !a.decision) p.push(`asset « ${a.id} » : l'humain n'a pas encore répondu`);
  if (s.questions) p.push("des questions attendent encore la réponse de l'humain");
  if ((s.rounds ?? 0) < 2) p.push("entretien trop court : au moins 2 formulaires de questions (poser_questions) ; l'humain en sait plus que les documents");
  if (!s.assets.length)
    p.push("aucune demande d'assets : appelle demander_assets (modèles, textures, sons, images de référence du style…), même si la factory peut tout générer : l'humain a peut-être des fichiers");
  for (const sec of sectionStatus(m)) {
    if (!sec.chars) continue;
    const c = readFileSync(join(m.root, sec.path), "utf8");
    if (/\b(TODO|TBD|à définir|à compléter)\b/i.test(c)) p.push(`section « ${sec.titre} » contient encore « à définir » : tranche ou demande à l'humain`);
  }
  return p;
}

/** Cycle de suite : le projet existe ; il faut un vrai entretien, une conception mise à jour et du travail à faire. */
function continuationProblems(m: Manifest, s: ProjectState): string[] {
  const p: string[] = [];
  for (const sec of sectionStatus(m)) if (!sec.done) p.push(`section « ${sec.titre} » ${sec.chars ? "trop courte (300 caractères minimum)" : "pas écrite"} (ecrire_section ${sec.id})`);
  if ((s.rounds ?? 0) < 1) p.push("entretien : au moins 1 formulaire de questions (poser_questions) sur la suite du projet");
  if (s.questions) p.push("des questions attendent encore la réponse de l'humain");
  for (const a of s.assets) if (a.obligatoire && !a.decision) p.push(`asset « ${a.id} » : l'humain n'a pas encore répondu`);
  const locked = new Set(s.lockedMilestones ?? []);
  const open = m.tickets.milestones.filter((x) => !locked.has(x.id));
  if (!open.length) p.push("aucun jalon à réaliser : ajoute au moins un nouveau jalon pour la suite (definir_jalons)");
  for (const x of open) if (!x.sortie?.length) p.push(`jalon ${x.id} : critères de sortie manquants`);
  const since = s.cycleStartedAt ?? 0;
  const touched = sectionStatus(m).filter((sec) => sec.chars && statSync(join(m.root, sec.path)).mtimeMs > since);
  const before = new Set(s.cycleMilestones ?? []);
  if (!touched.length && !m.tickets.milestones.some((x) => !before.has(x.id)))
    p.push("rien n'a changé depuis le début du cycle : mets à jour les sections concernées (ecrire_section) et les jalons");
  for (const sec of sectionStatus(m)) {
    if (!sec.chars) continue;
    const c = readFileSync(join(m.root, sec.path), "utf8");
    if (/\b(TODO|TBD|à définir|à compléter)\b/i.test(c)) p.push(`section « ${sec.titre} » contient encore « à définir » : tranche ou demande à l'humain`);
  }
  return p;
}

export const MILESTONE_ID_RE = /^[A-Za-z][\w-]{0,7}$/;

/** Génère le contenu de docs/conception/11-jalons.md depuis la liste ordonnée des jalons. */
export function formatJalonsMd(ms: MilestoneDef[]): string {
  return `# Jalons\n\n${ms.map((x) => `## ${x.id} — ${x.title}\n\n${x.objectif ?? ""}\n\nSortie :\n${(x.sortie ?? []).map((c) => `- ${c}`).join("\n")}\n`).join("\n")}`;
}

/** Met à jour usine.yaml, la liste en mémoire et docs/conception/11-jalons.md. */
export function writeMilestonesFiles(m: Manifest, ms: MilestoneDef[]): void {
  writeFileSync(m.file, withMilestones(m.file, ms));
  m.tickets.milestones = ms;
  mkdirSync(conceptionDir(m), { recursive: true });
  writeFileSync(join(conceptionDir(m), "11-jalons.md"), formatJalonsMd(ms));
}

/**
 * Insère un nouveau jalon dans la liste après `afterId` (ou en tête si `afterId` est null),
 * en refusant toute insertion avant un jalon déjà commencé ou validé (`startedIds`).
 */
export function insertMilestoneInList(
  list: MilestoneDef[],
  ms: MilestoneDef,
  afterId: string | null,
  startedIds: ReadonlySet<string>,
): MilestoneDef[] {
  const id = ms.id.trim();
  const title = ms.title.trim();
  const objectif = ms.objectif?.trim() || undefined;
  const sortie = (ms.sortie ?? []).map((s) => s.trim()).filter(Boolean);
  if (!MILESTONE_ID_RE.test(id)) throw new Error("Identifiant de jalon invalide (lettre suivie d'au plus 7 caractères alphanumériques, _ ou - ; ex. M1b).");
  if (!title) throw new Error("Titre du jalon obligatoire.");
  if (list.some((x) => x.id.toLowerCase() === id.toLowerCase())) throw new Error(`Identifiant de jalon déjà utilisé : ${id}.`);

  let idx = 0;
  if (afterId !== null && afterId !== "") {
    const pos = list.findIndex((x) => x.id === afterId);
    if (pos < 0) throw new Error(`Jalon de référence introuvable : ${afterId}.`);
    idx = pos + 1;
  }

  const blocking = list.slice(idx).find((x) => startedIds.has(x.id));
  if (blocking) {
    throw new Error(`Impossible d'insérer avant ${blocking.id} : ce jalon est déjà commencé ou validé. Insère plutôt après le jalon en cours.`);
  }

  const cleanMs: MilestoneDef = {
    id,
    title,
    ...(objectif ? { objectif } : {}),
    ...(sortie.length ? { sortie } : {}),
  };
  return [...list.slice(0, idx), cleanMs, ...list.slice(idx)];
}

/** Propose un identifiant disponible pour un jalon inséré après `afterId` (ou en tête si null). */
export function suggestMilestoneId(list: MilestoneDef[], afterId: string | null): string {
  const used = new Set(list.map((x) => x.id.toLowerCase()));
  if (!list.length) return "M1";
  if (afterId === null || afterId === "") {
    if (!used.has("m0")) return "M0";
    for (let code = 97; code <= 122; code++) {
      const cand = `M1${String.fromCharCode(code)}`;
      if (!used.has(cand.toLowerCase()) && MILESTONE_ID_RE.test(cand)) return cand;
    }
    for (let k = 2; ; k++) {
      const cand = `M0_${k}`;
      if (!used.has(cand.toLowerCase())) return cand;
    }
  }
  const pos = list.findIndex((x) => x.id === afterId);
  const isLast = pos === list.length - 1;
  if (isLast) {
    const m = /^([A-Za-z]+)(\d+)$/.exec(afterId);
    if (m) {
      let n = Number(m[2]) + 1;
      for (;;) {
        const cand = `${m[1]}${n}`;
        if (!used.has(cand.toLowerCase()) && MILESTONE_ID_RE.test(cand)) return cand;
        n++;
      }
    }
  }
  const stripped = /^([A-Za-z]+\d+)[a-z]$/i.exec(afterId)?.[1] ?? afterId;
  for (let code = 98; code <= 122; code++) {
    const cand = `${stripped}${String.fromCharCode(code)}`;
    if (!used.has(cand.toLowerCase()) && MILESTONE_ID_RE.test(cand)) return cand;
  }
  const root = stripped.slice(0, 6);
  for (let k = 2; ; k++) {
    const cand = `${root}${k}`;
    if (!used.has(cand.toLowerCase()) && MILESTONE_ID_RE.test(cand)) return cand;
  }
}

export function conceptionTools(host: ConceptionHost) {
  const locked = host.withDesignLock ?? (<T>(fn: () => Promise<T>) => fn());
  const { m } = host;
  const sectionIds = sections(m).map((s) => s.id) as unknown as [SectionId, ...SectionId[]];

  const poser = defineTool({
    name: "poser_questions",
    description:
      "Pose 1 à 8 questions à l'humain sous forme de formulaire (choix, choix multiples, texte, nombre, oui/non). Ton tour s'arrête : ses réponses te reviendront dans un message. Propose des options concrètes et une recommandation. Ne demande JAMAIS de fichier ici (le formulaire ne permet pas d'en envoyer) : pour tout modèle, image, son, utilise demander_assets.",
    parameters: obj({
      intro: str({ description: "Une phrase : de quoi parlent ces questions." }),
      questions: arr(
        obj({
          id: str({ description: "Identifiant court, ex. camera" }),
          question: str(),
          type: oneOf(["choix", "choix_multiple", "texte", "nombre", "oui_non"] as const),
          options: opt(arr(str(), { description: "Pour choix / choix_multiple : 2 à 6 options concrètes." })),
          recommande: opt(str({ description: "L'option que tu recommandes, et pourquoi en quelques mots." })),
          aide: opt(str({ description: "Une phrase d'explication si la question est technique." })),
        }),
        { minItems: 1, maxItems: 8 },
      ),
    }),
    execute: async (a) => {
      const bad = a.questions.filter((q) => (q.type === "choix" || q.type === "choix_multiple") && (!q.options || q.options.length < 2));
      if (bad.length) return fail(`Questions à choix sans options : ${bad.map((q) => q.id).join(", ")}. Donne 2 à 6 options.`);
      const files = a.questions.filter((q) => /\b(envoie|envoyer|envoyez|joindre|joins|fichiers?|upload|glisse)\b/i.test(`${q.question} ${(q.options ?? []).join(" ")}`));
      if (files.length)
        return fail(`Le formulaire ne permet pas d'envoyer de fichier (${files.map((q) => q.id).join(", ")}). Pour un modèle, une image, un son : demander_assets.`);
      await host.save((s) => {
        s.questions = {
          intro: a.intro,
          items: a.questions.map((q) => ({ id: q.id, question: q.question, type: q.type, options: q.options ?? null, recommande: q.recommande ?? null, aide: q.aide ?? null })),
          askedAt: Date.now(),
        };
        s.rounds = (s.rounds ?? 0) + 1;
      });
      host.event("question", "warn", `concepteur : ${a.questions.length} question(s) pour l'humain — ${a.intro}`);
      return { ...text("Questions affichées à l'humain. Attends ses réponses."), control: { terminate: true } };
    },
  });

  const demanderAssets = defineTool({
    name: "demander_assets",
    description:
      "Demande à l'humain des assets (documents, fichiers, images de référence…). Pour chacun il choisit : envoyer un fichier, le faire générer par la factory, ou s'en passer. Ne termine pas ton tour : continue (sections, questions) ; ses réponses arriveront dans un message.",
    parameters: obj({
      assets: arr(
        obj({
          id: str({ description: "Identifiant court, ex. document_source" }),
          categorie: oneOf(["modele_3d", "texture", "materiau", "effet", "son", "musique", "image_reference", "interface", "police", "autre"] as const),
          description: str({ description: "Ce que c'est, à quoi ça ressemble, contraintes (taille, polygones, durée…)." }),
          usage: str({ description: "Où il sert dans le projet." }),
          obligatoire: bool({ description: "Vrai si le projet ne peut pas s'en passer (une réponse est alors exigée)." }),
        }),
        { minItems: 1, maxItems: 20 },
      ),
    }),
    execute: async (a) => {
      await host.save((s) => {
        for (const x of a.assets) {
          const prev = s.assets.find((y) => y.id === x.id);
          if (prev) Object.assign(prev, { ...x, decision: prev.decision, fichiers: prev.fichiers, note: prev.note });
          else s.assets.push({ ...x, decision: null, fichiers: [], note: null });
        }
      });
      host.event("assets", "warn", `concepteur : ${a.assets.length} asset(s) demandé(s) à l'humain`);
      // Pas de fin de tour : l'agent peut continuer (écrire, poser des questions) ; les réponses arriveront par message.
      return text("Demande d'assets affichée à l'humain (avec envoi de fichiers). Ses réponses t'arriveront dans un message ; continue en attendant.");
    },
  });

  const ecrire = defineTool({
    name: "ecrire_section",
    description:
      "Écrit (ou réécrit entièrement) une section du document de conception, en Markdown. Sois concret et chiffré : un ouvrier devra coder à partir de ça. Ce que l'humain a dit fait foi ; ce que tu as décidé seul, marque-le « (proposition) ».",
    parameters: obj({ section: oneOf(sectionIds), contenu: str({ description: "Markdown, sans le titre de la section (ajouté par la factory)." }) }),
    execute: (a) => locked(async () => {
      const sec = sections(m).find((s) => s.id === a.section)!;
      if (host.state().manualDocs?.includes(relative(m.root, sectionFile(m, sec.id))))
        return fail("Section corrigée par l’humain. Conserve sa version et propose tes changements dans la conversation.");
      mkdirSync(conceptionDir(m), { recursive: true });
      writeFileSync(sectionFile(m, sec.id), `# ${sec.titre}\n\n${a.contenu.trim()}\n`);
      const left = sectionStatus(m).filter((x) => !x.done).map((x) => x.id);
      host.event("conception", "info", `concepteur : section « ${sec.titre} » écrite`);
      return text(`Section « ${sec.titre} » enregistrée (${a.contenu.length} caractères).${left.length ? ` Restent : ${left.join(", ")}.` : " Toutes les sections sont écrites."}`);
    }),
  });

  const jalons = defineTool({
    name: "definir_jalons",
    description:
      "Définit les jalons du projet, dans l'ordre (remplace la liste). Le premier doit donner quelque chose de jouable vite (ex. se déplacer dans un décor minimal). Chaque jalon : objectif en une phrase et critères de sortie vérifiables (par un test, une capture ou l'humain). " +
      "Pendant une suite du projet, les jalons déjà commencés ou validés sont figés : la factory les garde tels quels en tête de liste, donne seulement les jalons à venir (nouveaux ou à reprendre), avec de nouveaux identifiants pour les nouveaux.",
    parameters: obj({
      jalons: arr(
        obj({
          id: str({ description: "M1, M2, …" }),
          titre: str(),
          objectif: str(),
          sortie: arr(str(), { minItems: 1, description: "Critères de sortie vérifiables, chiffrés." }),
        }),
        { minItems: 1, maxItems: 20 },
      ),
    }),
    execute: async (a) => {
      const ids = a.jalons.map((j) => j.id);
      if (new Set(ids).size !== ids.length) return fail("Identifiants de jalons en double.");
      if (ids.some((id) => !MILESTONE_ID_RE.test(id))) return fail("Identifiants de jalons : courts, ex. M1, M2.");
      const locked = new Set(host.state().lockedMilestones ?? []);
      const kept = m.tickets.milestones.filter((x) => locked.has(x.id));
      const given = a.jalons.filter((j) => !locked.has(j.id));
      const ignored = a.jalons.filter((j) => locked.has(j.id)).map((j) => j.id);
      const ms: MilestoneDef[] = [...kept, ...given.map((j) => ({ id: j.id, title: j.titre, objectif: j.objectif, sortie: j.sortie }))];
      if (new Set(ms.map((x) => x.id)).size !== ms.length) return fail("Identifiants de jalons en double.");
      // Chaque jalon garde son cycle d'origine ; un nouveau jalon appartient au cycle en cours.
      const cycle = host.state().cycle ?? 1;
      await host.save((s) => {
        const map = { ...(s.milestoneCycles ?? {}) };
        for (const x of ms) map[x.id] ??= cycle;
        for (const id of Object.keys(map)) if (!ms.some((x) => x.id === id)) delete map[id];
        s.milestoneCycles = map;
      });
      writeMilestonesFiles(m, ms);
      host.event("conception", "info", `concepteur : ${ms.length} jalons définis`);
      return text(
        `${ms.length} jalons enregistrés dans usine.yaml et docs/conception/11-jalons.md.` +
          (kept.length ? ` Figés (déjà commencés ou validés, gardés tels quels) : ${kept.map((x) => x.id).join(", ")}.` : "") +
          (ignored.length ? ` Ignorés car figés : ${ignored.join(", ")}.` : ""),
      );
    },
  });

  const etat = defineTool({
    name: "etat_conception",
    description: "Où en est la conception : sections écrites, jalons, assets et leurs réponses, ce qui manque encore pour la soumettre.",
    parameters: obj({}),
    execute: async () => {
      const s = host.state();
      const secs = sectionStatus(m).map((x) => `- ${x.done ? "✔" : "✘"} ${x.id} (${x.titre}) — ${x.chars} car.`).join("\n");
      const assets = s.assets.map((a) => `- ${a.id} [${a.categorie}] : ${a.decision ?? "sans réponse"}${a.fichiers.length ? ` → ${a.fichiers.join(", ")}` : ""}${a.note ? ` (« ${a.note} »)` : ""}`).join("\n") || "(aucun)";
      const refs = existsSync(join(m.root, "docs", "reference")) ? readdirSync(join(m.root, "docs", "reference")).filter((f) => !f.startsWith(".")) : [];
      const problems = conceptionProblems(m, s);
      return text(
        `Phase : ${s.phase}\n\nSections :\n${secs}\n\nJalons : ${m.tickets.milestones.map((x) => `${x.id} ${x.title}`).join(" · ") || "(aucun)"}\n\nAssets :\n${assets}\n\n` +
          `Documents de référence (docs/reference/) : ${refs.join(", ") || "aucun"}\n\n` +
          (problems.length ? `Manque pour soumettre :\n- ${problems.join("\n- ")}` : "Tout est prêt : tu peux appeler soumettre_conception."),
      );
    },
  });

  const soumettre = defineTool({
    name: "soumettre_conception",
    description: "Soumet la conception à l'humain pour approbation. Refusé par la factory s'il manque quelque chose (la liste te revient). Ton tour s'arrête.",
    parameters: obj({ resume: str({ description: "Le projet en 5 lignes, et les décisions que tu as prises seul (à valider par l'humain)." }) }),
    execute: (a) => locked(async () => {
      const problems = conceptionProblems(m, host.state());
      if (problems.length) return fail(`Conception pas encore complète :\n- ${problems.join("\n- ")}`);
      if (!host.state().manualDocs?.includes("docs/conception/00-resume.md")) writeFileSync(join(conceptionDir(m), "00-resume.md"), `# Résumé\n\n${a.resume.trim()}\n`);
      await host.save((s) => {
        s.phase = "validation_conception";
        s.submittedAt = Date.now();
      });
      host.event("conception", "ok", "conception soumise : en attente d'approbation humaine");
      return { ...text("Conception soumise à l'humain. Attends sa décision."), control: { terminate: true } };
    }),
  });

  return [poser, demanderAssets, ecrire, jalons, etat, soumettre];
}

/** Message envoyé au concepteur quand l'humain répond au formulaire. */
export function answersMessage(q: NonNullable<ProjectState["questions"]>, answers: Record<string, unknown>): string {
  const lines = q.items.map((it) => {
    const v = answers[it.id];
    const shown = Array.isArray(v) ? v.join(", ") : v === undefined || v === "" ? "(pas de réponse : décide toi-même et note-le « (proposition) »)" : String(v);
    return `- ${it.question}\n  → ${shown}`;
  });
  const extra = typeof answers._remarque === "string" && answers._remarque.trim() ? `\n\nRemarque libre de l'humain : ${answers._remarque.trim()}` : "";
  return `Réponses de l'humain (${q.intro}) :\n${lines.join("\n")}${extra}\n\nIntègre-les (ecrire_section), puis continue l'entretien ou passe à la suite.`;
}

/** Message envoyé au concepteur quand l'humain a traité la demande d'assets. */
export function assetsMessage(assets: AssetRequest[]): string {
  const lines = assets.map((a) => {
    const d = a.decision === "fichier" ? `fichier(s) fourni(s) : ${a.fichiers.join(", ")}` : a.decision === "generer" ? "à générer par la factory" : a.decision === "inutile" ? "pas besoin" : "sans réponse";
    return `- ${a.id} (${a.categorie}) : ${d}${a.note ? ` — « ${a.note} »` : ""}`;
  });
  return `Réponses de l'humain sur les assets :\n${lines.join("\n")}\n\nRegarde les fichiers fournis (read, images comprises), mets à jour la section assets (source de chacun), puis continue.`;
}
