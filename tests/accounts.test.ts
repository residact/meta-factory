import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import express from "express";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { accountStore } from "../src/accounts.ts";
import { connectAccount, mountProviderAuth } from "../src/provider-auth.ts";
import { nativeProviders } from "../src/native.ts";
import { createLocalModels, providerId, readProviders, validateProviderModel } from "../src/llm.ts";

test("protocoles natifs et compatibilité avec les anciens identifiants", () => {
  const models = { endpoint: "http://localhost:9000/v1", apiKey: "test", contextWindow: 8192,
    maxTokens: 1024, vision: true, roles: { pilot: { model: "same" } } };
  const registry = createLocalModels({ models });
  for (const [id, entry] of nativeProviders) {
    assert.equal(providerId(id), id);
    const model = entry.provider.getModels()[0]!;
    validateProviderModel(id, model.id);
    assert.equal(registry.getModel(id, model.id)?.api, model.api);
    assert.throws(() => validateProviderModel(id, "invalid-catalog-model"));
  }
  assert.throws(() => readProviders({ openai: { endpoint: "http://localhost" } }, true));
  const providers = readProviders({ openai: { endpoint: "http://localhost" } });
  const legacy = createLocalModels({ models: { ...models, providers, roles: { pilot: { provider: "openai", model: "m" } } } });
  assert.equal(legacy.getModel("openai", "m")?.baseUrl, "http://localhost");
});

test("connexion par appareil pour Copilot et Codex, événements limités au code public", async () => {
  for (const id of ["github-copilot", "openai-codex"]) {
    const models = createModels();
    models.setProvider(nativeProviders.get(id)!.provider);
    models.login = async (target, method, interaction) => {
      assert.equal(target, id);
      assert.equal(method, "oauth");
      const answer = await interaction.prompt(id === "github-copilot"
        ? { type: "text", message: "" }
        : { type: "select", message: "", options: [{ id: "device_code", label: "Device" }] });
      assert.equal(answer, id === "github-copilot" ? "" : "device_code");
      interaction.notify({ type: "device_code", userCode: "TEST", verificationUri: "https://example.org/login" });
      return { type: "oauth", access: "private", refresh: "private", expires: 0 };
    };
    const events: unknown[] = [];
    await connectAccount(models, id, null, new AbortController().signal, e => events.push(e));
    assert.deepEqual(events, [{ type: "device", code: "TEST", url: "https://example.org/login" }]);
  }
});

test("connexion API locale, persistance privée et déconnexion", async t => {
  const home = mkdtempSync(join(tmpdir(), "mf-accounts-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const credentials = accountStore("one", ["openai"], home);
  const models: MutableModels = createModels({ credentials });
  models.setProvider(nativeProviders.get("openai")!.provider);
  const app = express();
  app.use(express.json());
  mountProviderAuth(app, () => ({ models, refresh: async () => {} }));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { server.close(); });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const origin = "http://127.0.0.1:" + addr.port;
  const request = (action: string, source = origin) => fetch(origin + "/api/staff/providers/openai/" + action, {
    method: "POST", headers: { origin: source, "content-type": "application/json" }, body: JSON.stringify({ key: "fake-api-key" }),
  });
  assert.equal((await request("login", "http://example.org")).status, 403);
  assert.deepEqual(await (await request("login")).json(), { type: "done" });
  assert.equal((await models.getAuth("openai"))?.auth.apiKey, "fake-api-key");
  assert.equal((await accountStore("one", ["openai"], home).read("openai"))?.type, "api_key");
  assert.equal(await accountStore("two", ["openai"], home).read("openai"), undefined);
  const file = readdirSync(home, { recursive: true }).find(f => String(f).endsWith(".sqlite"))!;
  assert.equal(statSync(join(home, String(file))).mode & 0o777, 0o600);
  assert.deepEqual(await (await request("logout")).json(), { type: "done" });
  assert.equal(await credentials.read("openai"), undefined);
});
