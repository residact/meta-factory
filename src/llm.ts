// Modèles locaux via un serveur compatible OpenAI (Basalt, vLLM, SGLang, llama.cpp…), déclarés dans pi-ai.
import type { Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import type { Manifest } from "./manifest.ts";

export const PROVIDER = "local";

export interface ModelStatus { url: string; ok: boolean; models: string[]; videoModels?: string[]; error: string | null }

const videoModels = new Set<string>();

/** Indique si le modèle accepte les blocs `video_url` d'après `/v1/models`. */
export function modelSupportsVideo(modelId: string): boolean {
  return videoModels.has(modelId);
}

/** Utilisé par les tests unitaires pour simuler la détection `/v1/models`. */
export function setVideoModelsForTest(ids: Iterable<string>) {
  videoModels.clear();
  for (const id of ids) if (id) videoModels.add(id);
}

/**
 * Réécrit dans un payload OpenAI `chat/completions` les `image_url` contenant `data:video/...` en `video_url`
 * lorsque le modèle déclare la modalité vidéo, ou en note texte de repli sinon. Retourne l'objet tel quel si inchangé.
 */
export function rewriteVideoPayload(payload: unknown, supportsVideo: boolean): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const body = payload as Record<string, unknown>;
  const messages = body.messages;
  if (!Array.isArray(messages)) return payload;

  let anyChanged = false;
  const nextMessages = messages.map((msg) => {
    if (!msg || typeof msg !== "object") return msg;
    const m = msg as Record<string, unknown>;
    if (!Array.isArray(m.content)) return msg;
    let msgChanged = false;
    const nextContent = m.content.map((part) => {
      if (!part || typeof part !== "object") return part;
      const p = part as Record<string, unknown>;
      if (p.type !== "image_url") return part;
      const imgObj = p.image_url;
      const url =
        typeof imgObj === "string"
          ? imgObj
          : (imgObj && typeof imgObj === "object" ? (imgObj as Record<string, unknown>).url : undefined);
      if (typeof url !== "string" || !url.startsWith("data:video/")) return part;
      msgChanged = true;
      anyChanged = true;
      if (supportsVideo) {
        return { type: "video_url", video_url: { url } };
      }
      return {
        type: "text",
        text: "(vidéo jointe non prise en charge par ce modèle : utilise les captures d'images)",
      };
    });
    return msgChanged ? { ...m, content: nextContent } : msg;
  });

  return anyChanged ? { ...body, messages: nextMessages } : payload;
}

/** Liste des modèles servis, ou l'erreur lisible si le serveur ne répond pas. */
export async function probeModels(m: Pick<Manifest, "models">): Promise<ModelStatus> {
  try {
    const res = await fetch(`${m.models.endpoint}/models`, {
      headers: { Authorization: `Bearer ${m.models.apiKey}` },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return { url: m.models.endpoint, ok: false, models: [], error: `HTTP ${res.status}` };
    const data = ((await res.json()) as {
      data?: { id: string; architecture?: { input_modalities?: unknown } }[];
    }).data ?? [];
    const nextVideo: string[] = [];
    for (const d of data) {
      const mods = d.architecture?.input_modalities;
      if (Array.isArray(mods) && mods.includes("video")) nextVideo.push(d.id);
    }
    videoModels.clear();
    for (const id of nextVideo) videoModels.add(id);
    return { url: m.models.endpoint, ok: true, models: data.map((d) => d.id), videoModels: nextVideo, error: null };
  } catch (e) {
    return { url: m.models.endpoint, ok: false, models: [], error: e instanceof Error ? e.message : String(e) };
  }
}

/** Déclare chaque modèle cité par un rôle de usine.yaml sous le fournisseur « local ». */
export function createLocalModels(m: Pick<Manifest, "models">): MutableModels {
  const models = createModels();
  applyLocalModels(models, m);
  return models;
}

/** (Re)déclare les modèles d'après le manifeste : appelé aussi quand l'humain change le personnel (modèles, limites). */
export function applyLocalModels(models: MutableModels, m: Pick<Manifest, "models">) {
  const ids = [...new Set(Object.values(m.models.roles).map((r) => r.model))];
  // Le plafond déclaré est le plus grand des rôles : chaque requête est ensuite réduite au plafond de son rôle (hook).
  const maxTokens = Math.max(m.models.maxTokens, ...Object.values(m.models.roles).map((r) => r.maxTokens ?? 0));
  const chat: Model<"openai-completions">[] = ids.map((id) => ({
    id,
    name: `${id} (local)`,
    api: "openai-completions",
    provider: PROVIDER,
    baseUrl: m.models.endpoint,
    input: m.models.vision ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: true,
    contextWindow: m.models.contextWindow,
    maxTokens,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      // Basalt lit `reasoning_effort` (low/medium/high/xhigh) : la réflexion se règle par rôle et par ticket.
      supportsReasoningEffort: true,
      maxTokensField: "max_tokens",
    },
  }));
  models.setProvider(
    createProvider({
      id: PROVIDER,
      name: "Serveur local",
      baseUrl: m.models.endpoint,
      auth: { apiKey: { name: "Clé du serveur local", resolve: async () => ({ auth: { apiKey: m.models.apiKey }, source: "usine.yaml" }) } },
      models: chat,
      api: openAICompletionsApi(),
    }),
  );
}
