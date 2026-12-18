import { nativeProviders } from "./native.ts";
import type { Manifest } from "./manifest.ts";

export type ProviderConfig = { endpoint: string; apiKey: string; native?: boolean; type?: "local" | "api" };
export const PROVIDER = "local";

export function readProviders(raw: unknown, fromUI = false): Record<string, ProviderConfig> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Liste de providers invalide");
  const result: Record<string, ProviderConfig> = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!/^[a-z][a-z0-9_-]{0,47}$/.test(id) || id === PROVIDER || (fromUI && nativeProviders.has(id)) || id in Object.prototype)
      throw new Error("Identifiant de provider invalide ou réservé");
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).some(k => k !== "endpoint" && k !== "type" && (fromUI || k !== "api_key_env")))
      throw new Error(`Configuration de provider invalide pour ${id}`);
    const { endpoint, api_key_env, type } = value as Record<string, unknown>;
    if (type !== undefined && type !== "local" && type !== "api") throw new Error("Type de provider inconnu");
    const url = typeof endpoint === "string" ? URL.parse(endpoint) : null;
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error(`URL HTTP(S) sans identifiants ni paramètres attendue pour ${id}`);
    if (api_key_env !== undefined && (typeof api_key_env !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(api_key_env)))
      throw new Error(`Variable de clé invalide pour ${id}`);
    result[id] = {
      type: type ?? (api_key_env ? "api" : "local"),
      endpoint: url.href.replace(/\/+$/, ""),
      apiKey: typeof api_key_env === "string" ? process.env[api_key_env] ?? "" : "not-needed",
    };
  }
  return result;
}

export function providerId(id: unknown, providers?: Record<string, ProviderConfig>) {
  if (id === undefined || id === PROVIDER) return PROVIDER;
  if (typeof id !== "string" || (!nativeProviders.has(id) && !Object.hasOwn(providers ?? {}, id))) throw new Error("Provider inconnu");
  return id;
}

export function providerConfigs(m: Pick<Manifest, "models">): Record<string, ProviderConfig> {
  const { endpoint, apiKey, providers } = m.models;
  const configs: Record<string, ProviderConfig> = { [PROVIDER]: { endpoint, apiKey, type: "local" }, ...providers };
  // Un ancien serveur personnalisé nommé "openai" garde son URL et ses identifiants.
  for (const [id, entry] of nativeProviders) {
    configs[id] ??= { native: true, endpoint: entry.provider.baseUrl!, apiKey: "" };
  }
  return configs;
}

export function validateProviderModel(id: string, model: string, configured?: Record<string, ProviderConfig>) {
  const entry = nativeProviders.get(id);
  if (entry && !Object.hasOwn(configured ?? {}, id) && !entry.provider.getModels().some(m => m.id === model))
    throw new Error(`Modèle inconnu pour ${entry.label} : ${model}`);
}
