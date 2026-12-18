import type { Express } from "express";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { nativeProviders } from "./native.ts";

export type LoginEvent = { type: "device"; code: string; url: string } | { type: "done" | "failed" };

export async function connectAccount(models: MutableModels, id: string, key: unknown, signal: AbortSignal,
  send: (event: LoginEvent) => void) {
  const entry = nativeProviders.get(id);
  if (!entry || models.getProvider(id) !== entry.provider) throw new Error("Fournisseur natif requis");
  const oauth = entry.type === "oauth";
  await models.login(id, oauth ? "oauth" : "api_key", {
    signal,
    async prompt(p) {
      if (!oauth && p.type === "secret" && typeof key === "string" && key.trim()) return key.trim();
      if (id === "github-copilot" && p.type === "text") return ""; // github.com
      if (id === "openai-codex" && p.type === "select" && p.options.some(o => o.id === "device_code")) return "device_code";
      throw new Error("Mode de connexion non pris en charge");
    },
    notify(e) {
      if (e.type !== "device_code") return;
      const url = new URL(e.verificationUri);
      if (url.protocol !== "https:") throw new Error("Adresse de validation invalide");
      send({ type: "device", code: e.userCode, url: url.href });
    },
  });
}

/** Flux NDJSON à usage local. La fermeture de la boîte de connexion interrompt la demande. */
export function mountProviderAuth(app: Express, current: () => { models: MutableModels; refresh(): Promise<void> }) {
  const pending = new Set<string>();
  app.post("/api/staff/providers/:id/:action", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const { id, action } = req.params;
    if (!["localhost", "127.0.0.1", "[::1]"].includes(req.hostname) ||
        req.get("origin") !== req.protocol + "://" + req.get("host") || !req.is("application/json")) {
      res.status(403).json({ error: "Connexion depuis l’interface locale requise" });
      return;
    }
    const { models, refresh } = current();
    const entry = nativeProviders.get(id);
    if (!entry || models.getProvider(id) !== entry.provider || !["login", "logout"].includes(action)) {
      res.status(400).json({ error: "Compte ou opération inconnu" });
      return;
    }
    if (pending.has(id)) {
      res.status(409).json({ error: "Une connexion est déjà en cours" });
      return;
    }
    pending.add(id);
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    res.type("application/x-ndjson");
    const send = (event: LoginEvent) => { if (!res.destroyed) res.write(JSON.stringify(event) + "\n"); };
    try {
      if (action === "logout") await models.logout(id);
      else await connectAccount(models, id, req.body?.key,
        AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60_000)]), send);
      await refresh();
      send({ type: "done" });
    } catch {
      send({ type: "failed" });
    } finally {
      pending.delete(id);
      res.end();
    }
  });
}
