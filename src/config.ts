// Lecture et validation de usine.yaml, le manifeste d'un projet. Tout ce qui est propre au projet vient d'ici ;
// le code de l'usine est générique. Prompts et skills se cherchent d'abord dans le projet (surcharge), puis dans l'usine.
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { readProviders, providerId, validateProviderModel, type ProviderConfig } from "meta-factory/providers";
import YAML from "yaml";

export type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type Role = string;
export const ROLES = ["concepteur", "pilote", "ouvrier", "relecteur", "doctor"];

/** maxTokens : plafond de jetons de réponse propre au rôle ; absent, celui de models.max_tokens. */
export interface RoleModel { provider?: string; model: string; thinking: Thinking; maxTokens?: number }

/** Jetons de réponse d'un rôle : son réglage, sinon le réglage global. */
export const roleMaxTokens = (m: Manifest, role: Role) => m.models.roles[role].maxTokens ?? m.models.maxTokens;
export interface TicketType { id: string; label: string; description: string }
export interface MilestoneDef { id: string; title: string; objectif?: string; sortie?: string[] }
export interface GateDef { id: string; label: string; run: string; timeout_s: number; when?: "captures"; produces?: string }
export interface ReviewerDef {
  id: string; label: string; prompt: string; tools: string[];
  types?: string[]; labels?: string[]; when?: "captures";
}
export interface Specialty { prompt?: string; tools: string[]; skills: string[]; thinking?: Thinking }
export interface AgentDef { prompt: string; tools: string[] }

export interface Manifest {
  pluginRoots?: readonly string[];
  sections?: readonly { id: string; titre: string; aide: string }[];
  root: string;                     // dossier du projet (absolu)
  usine: string;                    // dossier de l'usine (absolu)
  file: string;
  project: { name: string; description: string; language: string; brief: string[]; references: string[] };
  models: {
    endpoint: string; apiKey: string; contextWindow: number; maxTokens: number; vision: boolean;
    /** Taille de contexte à laquelle le pilote résume sa conversation (défaut 128 k, plafonné à 85 % de la fenêtre). */
    pilotCompactAt?: number;
    providers?: Record<string, ProviderConfig>;
    roles: Record<Role, RoleModel>;
  };
  factory: {
    parallel: number; worktrees: string; data: string;
    workerTimeoutMin: number; reviewerTimeoutMin: number; maxAttempts: number;
    maxLlmConcurrency: number; autoSnapshotEvery: number;
    autoMerge: boolean; milestoneGate: boolean; commitTickets: boolean;
  };
  budgets: Record<string, Record<string, number>>;
  tickets: { dir: string; prefix: string; types: TicketType[]; milestones: MilestoneDef[] };
  workspace: { prepare: string[]; reserved: string[]; reservedOverrideTypes: string[] };
  gates: GateDef[];
  toolpacks: Record<string, Record<string, string>>;
  agents: {
    concepteur: AgentDef;
    pilote: AgentDef;
    ouvrier: AgentDef;
    specialites: Record<string, Specialty>;
    relecteurs: ReviewerDef[];
    reviewPolicy: "bloquant" | "unanime";
  };
  ui: { links: { label: string; url: string }[] };
}

const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh"];

class ManifestError extends Error {}
function need<T>(value: T | undefined | null, path: string): T {
  if (value === undefined || value === null || value === "") throw new ManifestError(`usine.yaml : « ${path} » manquant`);
  return value;
}
const arr = <T>(v: unknown, path: string): T[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new ManifestError(`usine.yaml : « ${path} » doit être une liste`);
  return v as T[];
};

import { resolveAsset } from "./prompts.ts";
export { resolveAsset };
import { expandVars } from "meta-factory/manifest";
export { expandVars };

export interface ManifestOptions {
  roles?: readonly string[];
  fallback?: Record<string, string>;
  pluginRoots?: readonly string[];
  sections?: Manifest["sections"];
  budgets?(raw: any): Manifest["budgets"];
}

export function loadManifest(file: string, usine: string, options: ManifestOptions = {}): Manifest {
  // biome-ignore lint: forme libre validée champ par champ ci-dessous
  const raw = YAML.parse(readFileSync(file, "utf8")) as any;
  if (raw?.version !== 1) throw new ManifestError("usine.yaml : « version: 1 » attendu");
  const root = dirname(resolve(file));
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(root, p));

  const providers = readProviders(raw.models?.providers);
  const roles = need(raw.models?.roles, "models.roles");
  const roleModel = (role: Role): RoleModel => {
    const fallback = options.fallback?.[role] ?? (["concepteur", "doctor"].includes(role) ? "pilote" : undefined);
    const r = roles[role] ?? (fallback ? roles[fallback] : undefined);
    need(r, `models.roles.${role}`);
    const thinking = (r.thinking ?? "medium") as Thinking;
    if (!THINKING.includes(thinking)) throw new ManifestError(`usine.yaml : réflexion inconnue pour ${role} : ${thinking}`);
    const max = r.max_tokens !== undefined ? Number(r.max_tokens) : undefined;
    if (max !== undefined && (!Number.isInteger(max) || max < 1024)) throw new ManifestError(`usine.yaml : models.roles.${role}.max_tokens invalide`);
    const provider = providerId(r.provider, providers);
    const model = need<string>(r.model, `models.roles.${role}.model`);
    validateProviderModel(provider, model, providers);
    return { provider, model, thinking, ...(max !== undefined ? { maxTokens: max } : {}) };
  };

  const reviewers: ReviewerDef[] = arr<Record<string, unknown>>(raw.agents?.relecteurs, "agents.relecteurs").map((r, i) => ({
    id: need(r.id as string, `agents.relecteurs[${i}].id`),
    label: (r.label as string) ?? (r.id as string),
    prompt: need(r.prompt as string, `agents.relecteurs[${i}].prompt`),
    tools: arr<string>(r.tools, `agents.relecteurs[${i}].tools`),
    types: r.types ? arr<string>(r.types, "types") : undefined,
    labels: r.labels ? arr<string>(r.labels, "labels") : undefined,
    when: r.when === "captures" ? "captures" : undefined,
  }));

  const specialites: Record<string, Specialty> = {};
  for (const [type, def] of Object.entries((raw.agents?.specialites ?? {}) as Record<string, Record<string, unknown>>)) {
    const thinking = def.thinking as Thinking | undefined;
    if (thinking && !THINKING.includes(thinking)) throw new ManifestError(`usine.yaml : réflexion inconnue pour la spécialité ${type}`);
    specialites[type] = {
      prompt: def.prompt as string | undefined,
      tools: arr<string>(def.tools, `agents.specialites.${type}.tools`),
      skills: arr<string>(def.skills, `agents.specialites.${type}.skills`),
      thinking,
    };
  }

  const agentDef = (key: string, fallback?: AgentDef): AgentDef => {
    const a = raw.agents?.[key];
    if (!a && fallback) return fallback;
    return { prompt: need(a?.prompt, `agents.${key}.prompt`), tools: arr(a?.tools, `agents.${key}.tools`) };
  };

  const m: Manifest = {
    root,
    usine,
    pluginRoots: options.pluginRoots,
    sections: options.sections,
    file: resolve(file),
    project: {
      name: need(raw.project?.name, "project.name"),
      description: raw.project?.description ?? "",
      language: raw.project?.language ?? "fr",
      brief: arr<string>(raw.project?.brief, "project.brief"),
      references: arr<string>(raw.project?.references, "project.references"),
    },
    models: {
      providers,
      endpoint: need(raw.models?.endpoint, "models.endpoint").replace(/\/$/, ""),
      apiKey: process.env[raw.models?.api_key_env ?? "USINE_LLM_KEY"] ?? "not-needed",
      contextWindow: Number(raw.models?.context_window ?? 131072),
      maxTokens: Number(raw.models?.max_tokens ?? 16384),
      pilotCompactAt: raw.models?.pilot_compact_at ? Number(raw.models.pilot_compact_at) : undefined,
      vision: raw.models?.vision !== false,
      roles: Object.fromEntries((options.roles ?? [...new Set([...ROLES, ...Object.keys(roles)])]).map(id => [id, roleModel(id)])),
    },
    factory: {
      parallel: Math.max(1, Math.min(8, Number(raw.factory?.parallel ?? 2))),
      worktrees: abs(raw.factory?.worktrees ?? `../${root.split("/").pop()}-wt`),
      data: abs(raw.factory?.data ?? ".usine"),
      workerTimeoutMin: Number(raw.factory?.worker_timeout_min ?? 45),
      reviewerTimeoutMin: Number(raw.factory?.reviewer_timeout_min ?? 15),
      maxAttempts: Number(raw.factory?.max_attempts ?? 3),
      maxLlmConcurrency: Math.max(1, Math.min(16, Math.round(Number(raw.factory?.max_llm_concurrency ?? 3)) || 3)),
      autoSnapshotEvery: Math.max(0, Math.min(100, Math.round(Number(raw.factory?.auto_snapshot_every ?? 5)))),
      autoMerge: raw.factory?.auto_merge !== false,
      milestoneGate: raw.factory?.milestone_gate !== false,
      commitTickets: raw.factory?.commit_tickets !== false,
    },
    budgets: options.budgets?.(raw.budgets) ?? {},
    tickets: {
      dir: abs(raw.tickets?.dir ?? "tickets"),
      prefix: raw.tickets?.prefix ?? "T",
      types: arr<TicketType>(raw.tickets?.types, "tickets.types"),
      milestones: arr<MilestoneDef>(raw.tickets?.milestones, "tickets.milestones"),
    },
    workspace: {
      prepare: arr<string>(raw.workspace?.prepare, "workspace.prepare"),
      reserved: arr<string>(raw.workspace?.reserved, "workspace.reserved"),
      reservedOverrideTypes: arr<string>(raw.workspace?.reserved_override_types, "workspace.reserved_override_types"),
    },
    gates: arr<Record<string, unknown>>(raw.gates, "gates").map((g, i) => ({
      id: need(g.id as string, `gates[${i}].id`),
      label: (g.label as string) ?? (g.id as string),
      run: need(g.run as string, `gates[${i}].run`),
      timeout_s: Number(g.timeout_s ?? 600),
      when: g.when === "captures" ? "captures" : undefined,
      produces: g.produces as string | undefined,
    })),
    toolpacks: raw.toolpacks ?? {},
    agents: {
      pilote: agentDef("pilote"),
      concepteur: agentDef("concepteur", { prompt: "prompts/concepteur.md", tools: ["read", "bash_lecture", "skill", "conception"] }),
      ouvrier: agentDef("ouvrier"),
      specialites,
      relecteurs: reviewers,
      reviewPolicy: raw.agents?.review_policy === "unanime" ? "unanime" : "bloquant",
    },
    ui: { links: arr(raw.ui?.links, "ui.links") },
  };
  const prompts = [
    m.agents.pilote.prompt, m.agents.ouvrier.prompt, m.agents.concepteur.prompt, "prompts/relecteur-commun.md",
    ...reviewers.map((r) => r.prompt), ...Object.values(specialites).flatMap((s) => (s.prompt ? [s.prompt] : [])),
  ];
  for (const p of prompts) if (!resolveAsset(m, p)) throw new ManifestError(`usine.yaml : prompt introuvable (ni dans le projet, ni dans l'usine) : ${p}`);
  return m;
}

/** Réécrit la liste des jalons dans usine.yaml en gardant le reste du fichier (commentaires compris). */
export function withMilestones(file: string, milestones: MilestoneDef[]): string {
  const doc = YAML.parseDocument(readFileSync(file, "utf8"));
  const clean = milestones.map((x) => ({
    id: x.id, title: x.title, ...(x.objectif ? { objectif: x.objectif } : {}), ...(x.sortie?.length ? { sortie: x.sortie } : {}),
  }));
  doc.setIn(["tickets", "milestones"], doc.createNode(clean));
  return doc.toString({ lineWidth: 140 });
}

export { ManifestError };
