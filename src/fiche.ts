// Fiche de test de fin de jalon : exhaustive par construction. Le code liste tout ce que l'humain doit vérifier
// (critères de sortie, chaque ticket livré visible dans le produit, critères des jalons déjà validés) ; le pilote écrit les
// scénarios à jouer et l'outil refuse une fiche qui laisse un élément sans scénario.
import type { MilestoneDef } from "./config.ts";
import type { Ticket } from "./tickets.ts";

/** Types de ticket sans effet visible dans le produit : pas de point dédié dans la fiche. */
const INVISIBLE = ["architecture", "contrat", "epic", "test_humain"];

export type VerificationMode = "auto_test" | "auto_video" | "humain";
export type AutoVerdict = "ok" | "ko" | "a_verifier";
export type Scenario = {
  couvre: string[];
  etapes: string;
  attendu: string;
  verification?: VerificationMode;
  verdict?: AutoVerdict;
  preuve?: string;
  medias?: string[];
};
export type AutoUnitReport = {
  checked: boolean;
  ok: boolean;
  command?: string;
  detail?: string;
  at: number;
};
export type AutoVideoReport = {
  scenario: string;
  mp4: string;
  ok: boolean;
  detail?: string;
  at: number;
};
export type AutoCheckReport = {
  at: number;
  unitTests?: AutoUnitReport;
  videos: AutoVideoReport[];
};
export type PrefillItem = {
  id?: string;
  key: string;
  section: string;
  text: string;
  verification: VerificationMode;
  verdict: AutoVerdict;
  preuve?: string;
  medias?: string[];
};
export type PrefillSummary = {
  total: number;
  autoOk: number;
  autoKo: number;
  manual: number;
  autoTest: number;
  autoVideo: number;
};
export type PrefillReport = {
  generatedAt: number;
  autoCheck?: AutoCheckReport | null;
  summary: PrefillSummary;
  items: Record<string, PrefillItem>;
  byId: Record<string, PrefillItem>;
};
export type MilestoneSheet = { scenarios: Scenario[]; at: string };

export interface SheetItem { id: string; text: string }

/** Ce qu'un scénario doit couvrir : les critères de sortie (C1…) et les tickets livrés visibles (T-xxxx). */
export function sheetItems(ms: MilestoneDef, tickets: Ticket[]): { criteres: SheetItem[]; livres: SheetItem[] } {
  const criteres = (ms.sortie ?? []).map((c, i) => ({ id: `C${i + 1}`, text: c.replace(/\s+/g, " ").trim() }));
  const livres = tickets
    .filter((t) => t.milestone === ms.id && t.status === "termine" && !INVISIBLE.includes(t.type))
    .sort((a, b) => a.id.localeCompare(b.id, "fr", { numeric: true }))
    .map((t) => ({ id: t.id, text: `${t.title} (${t.type})` }));
  return { criteres, livres };
}

/** Éléments qu'aucun scénario ne couvre. */
export function uncovered(items: SheetItem[], scenarios: Scenario[] | undefined): SheetItem[] {
  const seen = new Set((scenarios ?? []).flatMap((s) => s.couvre.map((c) => c.trim().toUpperCase())));
  return items.filter((i) => !seen.has(i.id.toUpperCase()));
}

/** Vérifie les scénarios proposés par le pilote ; renvoie les problèmes (vide : fiche acceptée). */
export function sheetProblems(items: SheetItem[], scenarios: Scenario[]): string[] {
  const problems: string[] = [];
  const known = new Set(items.map((i) => i.id.toUpperCase()));
  scenarios.forEach((s, i) => {
    if (!s.couvre?.length) problems.push(`S${i + 1} : « couvre » vide`);
    for (const c of s.couvre ?? []) if (!known.has(c.trim().toUpperCase())) problems.push(`S${i + 1} : « ${c} » n'est pas un élément de la fiche`);
    if ((s.etapes ?? "").trim().length < 15) problems.push(`S${i + 1} : étapes trop vagues (touches, endroit, ordre des gestes)`);
    if ((s.attendu ?? "").trim().length < 10) problems.push(`S${i + 1} : résultat attendu trop vague (ce qu'on voit, valeurs de l'ATH)`);
  });
  const missing = uncovered(items, scenarios);
  if (missing.length) problems.push(`Sans scénario : ${missing.map((m) => `${m.id} (${m.text.slice(0, 80)})`).join(" ; ")}`);
  return problems;
}

const line = (s: string) => s.replace(/\s*\n\s*/g, " ").trim();

export const sheetKey = (section: string, text: string): string => `${section}|${text.replace(/\*\*/g, "").slice(0, 80)}`;

const uniqStr = (xs: (string | undefined)[]) => [...new Set(xs.filter((x): x is string => Boolean(x && x.trim())))];

export function buildPrefillData(
  ms: MilestoneDef,
  tickets: Ticket[],
  sheet: MilestoneSheet | undefined,
  autoCheck?: AutoCheckReport | null,
  gateTicket?: string,
): PrefillReport {
  const { criteres, livres } = sheetItems(ms, tickets);
  const items: Record<string, PrefillItem> = {};
  const byId: Record<string, PrefillItem> = {};
  const scenarios = sheet?.scenarios ?? [];

  const scenarioItems: PrefillItem[] = scenarios.map((s, i) => {
    const id = `S${i + 1}`;
    const section = "Scénarios à essayer";
    const text = `${id} [${s.couvre.join(", ")}] ${line(s.etapes)} → attendu : ${line(s.attendu)}`;
    const verification: VerificationMode = s.verification === "auto_test" || s.verification === "auto_video" ? s.verification : "humain";
    const verdict: AutoVerdict = s.verdict === "ok" || s.verdict === "ko" ? s.verdict : "a_verifier";
    const medias = s.medias?.length ? uniqStr(s.medias) : undefined;
    const item: PrefillItem = {
      id,
      key: sheetKey(section, text),
      section,
      text,
      verification,
      verdict,
      ...(s.preuve ? { preuve: s.preuve } : {}),
      ...(medias?.length ? { medias } : {}),
    };
    items[item.key] = item;
    byId[id] = item;
    return item;
  });

  const aggregateFor = (id: string, section: string, text: string): PrefillItem => {
    const covering = scenarioItems.filter((_, idx) => scenarios[idx].couvre.includes(id));
    let verification: VerificationMode = "humain";
    let verdict: AutoVerdict = "a_verifier";
    let preuve: string | undefined;
    let medias: string[] | undefined;

    if (covering.length) {
      const preuves = uniqStr(covering.map((c) => c.preuve ? `${c.id} : ${c.preuve}` : undefined));
      if (preuves.length) preuve = preuves.join(" · ");
      const allMedias = uniqStr(covering.flatMap((c) => c.medias ?? []));
      if (allMedias.length) medias = allMedias;
      if (covering.some((c) => c.verdict === "ko")) {
        verdict = "ko";
        verification = covering.find((c) => c.verdict === "ko")?.verification ?? "humain";
      } else if (covering.every((c) => c.verdict === "ok" && (c.verification === "auto_test" || c.verification === "auto_video"))) {
        verdict = "ok";
        verification = covering.some((c) => c.verification === "auto_video") && !covering.every((c) => c.verification === "auto_test")
          ? "auto_video"
          : covering[0].verification;
      } else if (covering.some((c) => c.verification === "auto_video" && c.medias?.length)) {
        verification = "auto_video";
      } else if (covering.some((c) => c.verification === "auto_test")) {
        verification = "auto_test";
      }
    }

    const item: PrefillItem = {
      id,
      key: sheetKey(section, text),
      section,
      text,
      verification,
      verdict,
      ...(preuve ? { preuve } : {}),
      ...(medias?.length ? { medias } : {}),
    };
    items[item.key] = item;
    byId[id] = item;
    return item;
  };

  for (const c of criteres) aggregateFor(c.id, "Critères de sortie", `${c.id} · ${c.text}`);
  for (const l of livres) aggregateFor(l.id, "Fonctionnalités livrées à vérifier", `${l.id} · ${l.text}`);

  const humains = pendingHumanChecks(ms.id, tickets, gateTicket);
  for (const h of humains) {
    const pts = checkPoints(h.body);
    const texts = pts.length ? pts.map((x) => `${h.id} · ${x}`) : [`${h.id} · ${h.title}`];
    for (const t of texts) {
      const k = sheetKey("Validations humaines du jalon à vérifier (validées avec le jalon)", t);
      items[k] = {
        id: h.id,
        key: k,
        section: "Validations humaines du jalon à vérifier (validées avec le jalon)",
        text: t,
        verification: "humain",
        verdict: "a_verifier",
      };
    }
  }

  const allItems = Object.values(items);
  const summary: PrefillSummary = {
    total: allItems.length,
    autoOk: allItems.filter((i) => i.verdict === "ok").length,
    autoKo: allItems.filter((i) => i.verdict === "ko").length,
    manual: allItems.filter((i) => i.verdict === "a_verifier").length,
    autoTest: allItems.filter((i) => i.verification === "auto_test").length,
    autoVideo: allItems.filter((i) => i.verification === "auto_video").length,
  };
  return { generatedAt: Date.now(), autoCheck: autoCheck ?? null, summary, items, byId };
}

export function buildAtelierPrefill(
  criteres: string[],
  autoCheck: AutoCheckReport | null,
  extra?: { id?: string; text: string; verification: VerificationMode; verdict: AutoVerdict; preuve?: string; medias?: string[] }[],
): PrefillReport {
  const items: Record<string, PrefillItem> = {};
  const byId: Record<string, PrefillItem> = {};
  const unit = autoCheck?.unitTests;
  const videos = autoCheck?.videos ?? [];
  const allMedias = uniqStr(videos.filter((v) => v.ok).map((v) => v.mp4));

  for (const raw of criteres) {
    const text = String(raw || "").trim();
    if (!text) continue;
    const section = "Critères d'acceptation";
    const match = extra?.find((e) => e.text === text);
    const isAnimOrVisual = /anim|vid[eé]o|mouvement|flottement|pivot|rotation|pouss[eé]e|turntable|aper[cç]u|visuel|assemblage|gabarit|taille|bbox/i.test(text);
    const verification: VerificationMode = match?.verification
      ?? (unit?.checked && !isAnimOrVisual ? "auto_test" : allMedias.length && isAnimOrVisual ? "auto_video" : "humain");
    const verdict: AutoVerdict = match?.verdict
      ?? (verification === "auto_test" && unit?.checked ? (unit.ok ? "ok" : "ko") : "a_verifier");
    const preuve = match?.preuve ?? (verification === "auto_test" ? unit?.detail : verification === "auto_video" ? videos.map((v) => v.detail || v.scenario).filter(Boolean).join(" · ") : undefined);
    const medias = match?.medias ?? (verification === "auto_video" && allMedias.length ? allMedias : undefined);
    const item: PrefillItem = {
      key: sheetKey(section, text),
      section,
      text,
      verification,
      verdict,
      ...(preuve ? { preuve } : {}),
      ...(medias?.length ? { medias } : {}),
    };
    items[item.key] = item;
  }

  for (const e of extra ?? []) {
    const section = "Critères d'acceptation";
    const k = sheetKey(section, e.text);
    if (!items[k]) {
      items[k] = {
        ...(e.id ? { id: e.id } : {}),
        key: k,
        section,
        text: e.text,
        verification: e.verification,
        verdict: e.verdict,
        ...(e.preuve ? { preuve: e.preuve } : {}),
        ...(e.medias?.length ? { medias: e.medias } : {}),
      };
    }
    if (e.id) byId[e.id] = items[k];
  }

  const allItems = Object.values(items);
  return {
    generatedAt: Date.now(),
    autoCheck,
    summary: {
      total: allItems.length,
      autoOk: allItems.filter((i) => i.verdict === "ok").length,
      autoKo: allItems.filter((i) => i.verdict === "ko").length,
      manual: allItems.filter((i) => i.verdict === "a_verifier").length,
      autoTest: allItems.filter((i) => i.verification === "auto_test").length,
      autoVideo: allItems.filter((i) => i.verification === "auto_video").length,
    },
    items,
    byId,
  };
}

/**
 * Corps du ticket de test du jalon. Les titres de section sont ceux que lit la feuille de test de l'interface
 * (« essayer », « critères », « vérifier ») : chaque ligne de liste y devient un point à juger.
 */
export function renderSheet(
  ms: MilestoneDef,
  tickets: Ticket[],
  validated: MilestoneDef[],
  sheet: MilestoneSheet | undefined,
  gateTicket?: string,
  autoCheck?: AutoCheckReport,
): string {
  const { criteres, livres } = sheetItems(ms, tickets);
  const all = [...criteres, ...livres];
  const missing = uncovered(all, sheet?.scenarios);
  const prefill = buildPrefillData(ms, tickets, sheet, autoCheck, gateTicket);
  const out: string[] = [`## Fiche de test du jalon ${ms.id}`];
  if (!sheet) out.push("", "_Fiche en préparation : le pilote rédige les scénarios et lance les vérifications automatiques possibles._");
  else if (missing.length) out.push("", `_Fiche à compléter : ${missing.map((m) => m.id).join(", ")} sans scénario (le pilote la met à jour)._`);
  else {
    const { autoOk, autoKo, manual } = prefill.summary;
    out.push(
      "",
      `_Fiche complète : ${sheet.scenarios.length} scénarios couvrent ${criteres.length} critères et ${livres.length} tickets livrés` +
        (autoOk || autoKo ? ` · pré-vérifiés : ${autoOk} OK, ${autoKo} KO, ${manual} humain` : "") +
        ". Donne un verdict à chaque point._",
    );
  }

  if (sheet?.scenarios.length) {
    out.push("", "### Scénarios à essayer");
    sheet.scenarios.forEach((s, i) => {
      const mark = s.verdict === "ok" ? "x" : " ";
      out.push(`- [${mark}] S${i + 1} [${s.couvre.join(", ")}] ${line(s.etapes)} → attendu : ${line(s.attendu)}`);
    });
  }
  out.push("", "### Critères de sortie");
  out.push(...(criteres.length
    ? criteres.map((c) => `- [${prefill.byId[c.id]?.verdict === "ok" ? "x" : " "}] ${c.id} · ${c.text}`)
    : ["_Aucun critère chiffré : voir docs/conception/11-jalons.md_"]));
  if (livres.length) {
    out.push("", "### Fonctionnalités livrées à vérifier");
    out.push(...livres.map((t) => `- [${prefill.byId[t.id]?.verdict === "ok" ? "x" : " "}] ${t.id} · ${t.text}`));
  }
  // Les autres validations humaines du jalon sont jugées ici et validées avec lui.
  const humains = pendingHumanChecks(ms.id, tickets, gateTicket);
  if (humains.length) {
    out.push("", "### Validations humaines du jalon à vérifier (validées avec le jalon)");
    for (const h of humains) {
      const pts = checkPoints(h.body);
      out.push(...(pts.length ? pts.map((x) => `- [ ] ${h.id} · ${x}`) : [`- [ ] ${h.id} · ${h.title}`]));
    }
  }
  const reg = validated.flatMap((v) => (v.sortie ?? []).map((c, i) => `- [ ] ${v.id}/C${i + 1} · ${line(c)}`));
  if (reg.length) out.push("", "### Non-régression : vérifier les jalons déjà validés", ...reg);
  out.push("", "## Objectif", ms.objectif ?? ms.title);
  return out.join("\n") + "\n";
}

/** Remplace la fiche d'un ticket en gardant les retours humains et le journal. */
export function replaceSheet(body: string, sheet: string): string {
  const j = body.search(/^## Journal\s*$/m);
  const head = j >= 0 ? body.slice(0, j) : body;
  const tail = j >= 0 ? body.slice(j) : "## Journal\n";
  const retours = [...head.matchAll(/^## Retour humain du [^\n]*\n[\s\S]*?(?=^## |$(?![\s\S]))/gm)].map((m) => m[0].trimEnd());
  return [sheet.trimEnd(), ...retours, tail.trimEnd()].join("\n\n") + "\n";
}

/** Tickets en attente de l'humain dans ce jalon, hors ticket de test du jalon lui-même. */
export function pendingHumanChecks(msId: string, tickets: Ticket[], gateTicket?: string): Ticket[] {
  return tickets
    .filter((t) => t.milestone === msId && t.status === "test_humain" && t.id !== gateTicket)
    .sort((a, b) => a.id.localeCompare(b.id, "fr", { numeric: true }));
}

/** Points à essayer d'un ticket : les listes de ses sections « à tester », « à essayer », « vérifier », « critères ». */
function checkPoints(body: string): string[] {
  const out: string[] = [];
  let on = false;
  for (const l of body.split("\n")) {
    const h = /^#{2,3}\s+(.+)/.exec(l);
    if (h) { on = /tester|essayer|v[ée]rifi|crit[eè]res|sortie|question/i.test(h[1]) && !/journal/i.test(h[1]); continue; }
    const m = on && /^\s*(?:\d+[.)]|[-*+])\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/.exec(l);
    if (m && !/journal/i.test(m[1]) && !/:\s*$/.test(m[1])) out.push(line(m[1].replace(/\*\*/g, "")));
  }
  return out.slice(0, 20);
}
