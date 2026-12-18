// Modèles natifs pi-ai et serveurs compatibles OpenAI.
import type { Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { nativeProviders } from "./native.ts";
import { accountStore } from "./accounts.ts";
import type { Manifest } from "./manifest.ts";

import { PROVIDER, providerConfigs, type ProviderConfig } from "./providers.ts";
export * from "./providers.ts";

export interface ModelStatus { stored?: boolean; url: string; ok: boolean; models: string[]; videoModels?: string[]; error: string | null }

const videoModels = new Set<string>();

/** Indique si le modèle accepte les blocs `video_url` d'après `/v1/models`. */
export function modelSupportsVideo(modelId: string, provider: string = PROVIDER): boolean {
  return videoModels.has(provider + "/" + modelId);
}

/** Utilisé par les tests unitaires pour simuler la détection `/v1/models`. */
export function setVideoModelsForTest(ids: Iterable<string>) {
  videoModels.clear();
  for (const id of ids) if (id) videoModels.add(PROVIDER + "/" + id);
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
export async function probeProvider(provider: string, config: ProviderConfig): Promise<ModelStatus> {
  try {
    if (!config.apiKey) throw new Error("Clé API absente de l’environnement");
    const res = await fetch(`${config.endpoint}/models`, {
      redirect: "error",
      headers: { Authorization: `Bearer ${config.apiKey}` },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return { url: config.endpoint, ok: false, models: [], error: `HTTP ${res.status}` };
    const data = ((await res.json()) as {
      data?: { id: string; architecture?: { input_modalities?: unknown } }[];
    }).data ?? [];
    const nextVideo: string[] = [];
    for (const d of data) {
      const mods = d.architecture?.input_modalities;
      if (Array.isArray(mods) && mods.includes("video")) nextVideo.push(d.id);
    }
    for (const key of videoModels) if (key.startsWith(provider + "/")) videoModels.delete(key);
    for (const id of nextVideo) videoModels.add(provider + "/" + id);
    return { url: config.endpoint, ok: true, models: data.map((d) => d.id), videoModels: nextVideo, error: null };
  } catch (e) {
    return { url: config.endpoint, ok: false, models: [], error: e instanceof Error ? e.message : String(e) };
  }
}

type Settings = Pick<Manifest, "models"> & Partial<Pick<Manifest, "usine">>;

async function nativeStatus(models: MutableModels, id: string, url: string): Promise<ModelStatus> {
  const entry = nativeProviders.get(id)!;
  const catalog = entry.provider.getModels().map(m => m.id);
  try {
    const authenticated = await models.checkAuth(id);
    const available = authenticated ? (await models.getAvailable(id)).map(m => m.id) : catalog;
    const ok = !!authenticated && available.length > 0;
    return { url, models: available, ok, stored: authenticated?.source === "OAuth" || authenticated?.source === "stored credential", error: ok ? null : authenticated ? "Aucun modèle autorisé"
      : entry.type === "oauth" ? "Connexion requise" : "Clé API requise" };
  } catch {
    return { url, models: catalog, ok: false, error: "Compte indisponible" };
  }
}

export function providerViews(m: Settings, statuses: Record<string, ModelStatus>) {
  return Object.entries(providerConfigs(m)).map(([id, config]) => {
    const status = statuses[id];
    const native = config.native ? nativeProviders.get(id) : undefined;
    return { id, label: native?.label ?? (id === PROVIDER ? "Local" : id), type: native?.type ?? config.type ?? "local",
      native: !!native, stored: status?.stored ?? false, env: native?.env, endpoint: config.endpoint, models: status?.models ?? [],
      ok: status?.ok ?? false, error: status?.error ?? null };
  });
}

export async function probeProviders(m: Settings, models = createLocalModels(m)): Promise<Record<string, ModelStatus>> {
  return Object.fromEntries(await Promise.all(Object.entries(providerConfigs(m)).map(async ([id, config]) =>
    [id, await (config.native ? nativeStatus(models, id, config.endpoint) : probeProvider(id, config))] as const)));
}

export function probeModels(m: Pick<Manifest, "models">) {
  return probeProvider(PROVIDER, m.models);
}

/** Déclare chaque modèle cité par un rôle de usine.yaml auprès de son fournisseur. */
export function createLocalModels(m: Settings): MutableModels {
  const ids = [...nativeProviders.keys()].filter(id => !Object.hasOwn(m.models.providers ?? {}, id));
  const models = createModels({ credentials: m.usine ? accountStore(m.usine, ids) : undefined });
  applyLocalModels(models, m);
  return models;
}

/** (Re)déclare les modèles d'après le manifeste : appelé aussi quand l'humain change le personnel (modèles, limites). */
export function applyLocalModels(models: MutableModels, m: Pick<Manifest, "models">) {
  for (const [provider, config] of Object.entries(providerConfigs(m))) {
    if (config.native) {
      if (!models.getProvider(provider)) models.setProvider(nativeProviders.get(provider)!.provider);
      continue;
    }
    // Conserver les anciens modèles pour les conversations encore actives.
    const ids = new Set(models.getProvider(provider)?.getModels().map(model => model.id));
    for (const role of Object.values(m.models.roles)) if ((role.provider ?? PROVIDER) === provider) ids.add(role.model);
    register(models, m, provider, config, [...ids]);
  }
}

function register(models: MutableModels, m: Pick<Manifest, "models">, provider: string, config: ProviderConfig, ids: string[]) {
  // Le plafond déclaré est le plus grand des rôles : chaque requête est ensuite réduite au plafond de son rôle (hook).
  const maxTokens = Math.max(m.models.maxTokens, ...Object.values(m.models.roles).map((r) => r.maxTokens ?? 0));
  const chat: Model<"openai-completions">[] = ids.map((id) => ({
    id,
    name: `${id} (${provider})`,
    api: "openai-completions",
    provider,
    baseUrl: config.endpoint,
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
      id: provider,
      name: provider,
      baseUrl: config.endpoint,
      auth: { apiKey: { name: "Clé du provider", resolve: async () => ({ auth: { apiKey: config.apiKey }, source: "usine.yaml" }) } },
      models: chat,
      api: openAICompletionsApi(),
    }),
  );
}

/** Préserver les plafonds plus bas choisis par le SDK, notamment sur une fenêtre presque pleine. */
export function limitResponse(body: Record<string, unknown>, model: { api: string; maxTokens: number }, limit: number) {
  const max = Math.min(model.maxTokens, limit);
  function cap(target: Record<string, unknown>, field: string) {
    const current = target[field];
    if (typeof current === "number" && current <= max) return target;
    return { ...target, [field]: max };
  }
  switch (model.api) {
    case "openai-completions": return cap(body, "max_completion_tokens" in body ? "max_completion_tokens" : "max_tokens");
    case "anthropic-messages": return cap(body, "max_tokens");
    case "openai-codex-responses":
    case "openai-responses": return "max_output_tokens" in body ? cap(body, "max_output_tokens") : body;
    case "google-generative-ai": {
      const config = (body.config ?? {}) as Record<string, unknown>;
      return { ...body, config: cap(config, "maxOutputTokens") };
    }
    default: return body;
  }
}
