import type { ProviderConfig } from "./providers.ts";

/** Configuration minimale des services. Chaque spécialisation valide son propre manifeste. */
export interface Manifest {
  root: string;
  usine: string;
  models: {
    endpoint: string; apiKey: string; contextWindow: number; maxTokens: number; vision: boolean;
    providers?: Record<string, ProviderConfig>;
    roles: Record<string, { provider?: string; model: string; maxTokens?: number }>;
  };
  factory: { worktrees: string; commitTickets: boolean };
  tickets: { dir: string; prefix: string; types: { id: string }[]; milestones: { id: string }[] };
  workspace: { prepare: string[]; reserved: string[]; reservedOverrideTypes: string[] };
}

/** Remplace {usine}, {main} (et {wt} quand donné) dans une commande ou un chemin du manifeste. */
export function expandVars(s: string, m: Pick<Manifest, "root" | "usine">, wt?: string): string {
  return s.replaceAll("{usine}", m.usine).replaceAll("{main}", m.root).replaceAll("{wt}", wt ?? "{wt}");
}

