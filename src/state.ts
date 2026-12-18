// État durable de l'usine, dans la base pi-durable (SQLite) à côté des conversations des agents.
// Chaque passage d'un ticket dans l'usine est un « run » ; sa phase est enregistrée avant chaque étape, si bien qu'un
// redémarrage reprend le run à sa phase (les conversations d'agents, elles, se retrouvent par requestId).
import { defineDoc } from "@earendil-works/pi-durable";

/** Petits documents réécrits souvent : une base complète toutes les 20 modifications. */
export const checkpointWhen = (_v: unknown, _ops: readonly unknown[], info: { deltasSinceBase?: number }) => (info.deltasSinceBase ?? 0) >= 20;

export type RunPhase = "preparation" | "travail" | "controles" | "relecture" | "integration" | "fini" | "echec";

export type GateResult = { name: string; ok: boolean; durationMs: number; excerpt: string; logPath: string };

export type ReviewPoint = { ok: boolean; bloquant: boolean; texte: string; fichier?: string };

export type ReviewResult = {
  reviewer: string;
  label: string;
  conversationId: number | null;
  status: "running" | "done" | "failed";
  verdict: "accepte" | "correction" | null;
  points: ReviewPoint[];
  summary: string | null;
};

export type Run = {
  id: string;                     // "T-0012#2"
  ticketId: string;
  attempt: number;
  phase: RunPhase;
  status: "running" | "ok" | "ko" | "aborted";
  startedAt: number;
  endedAt: number | null;
  phaseTimes: Partial<Record<RunPhase, number>>;
  base: string;                   // commit de départ
  branch: string;
  worktree: string;
  worker: { conversationId: number | null; model: string; thinking: string };
  workerOutcome: string | null;   // "done" | "unanswered: …" | "timeout"
  gates: GateResult[];
  scope: { changed: string[]; outOfScope: string[] } | null;
  reviews: ReviewResult[];
  captures: string[];             // chemins absolus des PNG
  error: string | null;
  feedback: string | null;        // retour de revue transmis à la tentative suivante
  tokens: { input: number; output: number };
  stopRequested: boolean;
  /** En pause : le run garde sa phase et reprendra exactement là (voir Factory.setPaused). */
  paused?: boolean;
  /** Nombre de tours de l'ouvrier interrompus par une pause : la reprise envoie « reprends où tu en étais ». */
  resumes?: number;
  /** Relances après une panne du moteur du modèle (RAM, GPU, crash) : ne comptent pas comme tentative. */
  engineRetries?: number;
  /** Phase à reprendre sur « Relancer » après une erreur de l'usine (évite de refaire le travail déjà validé). */
  resumePhase?: RunPhase | null;
};

export const Runs = defineDoc<{ items: Record<string, Run> }>({
  kind: "usine.runs",
  version: 1,
  scope: "session",
  checkpointWhen,
  initial: () => ({ items: {} }),
});

export type TimelineEvent = { at: number; ticketId: string | null; kind: string; level: "info" | "ok" | "warn" | "error"; message: string };

export const Timeline = defineDoc<{ items: TimelineEvent[] }>({
  kind: "usine.timeline",
  version: 1,
  scope: "session",
  checkpointWhen,
  initial: () => ({ items: [] }),
});

export type Settings = { paused: boolean; parallel: number | null; pilotConversationId: number | null; doctorConversationId?: number | null; controlConversationId: number | null };

export const FactorySettings = defineDoc<Settings>({
  kind: "usine.settings",
  version: 1,
  scope: "session",
  checkpointWhen,
  initial: () => ({ paused: false, parallel: null, pilotConversationId: null, controlConversationId: null }),
});

export type InferenceStat = { requests: number; ms: number; input: number; output: number; cacheRead: number; errors: number };
export type Metrics = { since: number; byRole: Record<string, InferenceStat>; byDay: Record<string, InferenceStat> };

export const MetricsDoc = defineDoc<Metrics>({
  kind: "usine.mesures",
  version: 1,
  scope: "session",
  checkpointWhen,
  initial: () => ({ since: Date.now(), byRole: {}, byDay: {} }),
});

import type { AutoCheckReport, MilestoneSheet } from "./fiche.ts";

export type MilestoneGate = {
  id: string; status: "a_venir" | "en_cours" | "test_humain" | "valide"; ticketId: string | null;
  /** Scénarios de la fiche de test, écrits par le pilote (rediger_fiche_test) et vérifiés par le code. */
  sheet?: MilestoneSheet;
  /** Résultats bruts des pré-vérifications automatiques (tests unitaires + vidéos de gameplay). */
  autoCheck?: AutoCheckReport;
};

export const Milestones = defineDoc<{ items: Record<string, MilestoneGate> }>({
  kind: "usine.milestones",
  version: 1,
  scope: "session",
  checkpointWhen,
  initial: () => ({ items: {} }),
});

/** Conversations d'agents connues de l'usine, pour l'affichage (rôle, titre, ticket). */
export type AgentInfo = { conversationId: number; role: string; title: string; ticketId: string | null };

export const Agents = defineDoc<{ items: Record<string, AgentInfo> }>({
  kind: "usine.agents",
  version: 1,
  scope: "session",
  checkpointWhen,
  initial: () => ({ items: {} }),
});

/** Mesures d'inférence par rôle (durée des requêtes au modèle et jetons), accumulées par un hook de génération. */
