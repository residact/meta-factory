import type { CompactionSettings, Extension, Registry, ToolRegistration, Tx } from "@earendil-works/pi-durable";
import type { Skills } from "./skills.ts";
import type { ReviewerDef, Role, Thinking } from "./config.ts";
import type { ReviewPoint } from "./state.ts";
export interface AgentSpec { ticketId?: string; reviewer?: ReviewerDef; type?: string }
export interface WorkerReport { fait: string; hypotheses: string[]; incertain: string[]; bloque: string | null }
export interface Verdict { verdict: "accepte" | "correction"; points: ReviewPoint[]; resume: string }

export interface AgentKit {
  registry: Registry;
  extensions: Extension[];
  skills: Skills;
  toolsFor(role: Role, spec?: AgentSpec): ToolRegistration[];
  instructions(role: Role, spec?: AgentSpec): string;
  /** Compaction du pilote : plus tôt et en gardant plus de contexte récent (un petit modèle se perd dans un très long contexte). */
  pilotCompaction(): CompactionSettings;
  configureNew(tx: Tx, cid: number, o: { role: Role; spec?: AgentSpec; cwd: string; thinking?: Thinking | null; provider?: string; model?: string | null; title: string }): Promise<void>;
  apiSize: number;
  close(): Promise<void>;
}
