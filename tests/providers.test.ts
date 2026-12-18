import test from "node:test";
import assert from "node:assert/strict";
import { limitResponse, createLocalModels, readProviders, providerId, probeProviders, modelSupportsVideo } from "../src/llm.ts";

test("deux providers servent le même modèle avec des capacités distinctes", async t => {
  const providers = readProviders({ calcul: { endpoint: "http://localhost:9001/v1/" } });
  const m = { models: {
    endpoint: "http://localhost:9000/v1", apiKey: "test", contextWindow: 8192, maxTokens: 1024, vision: true,
    providers, roles: { pilot: { model: "same" }, worker: { model: "same", provider: "calcul" } },
  } };
  const registry = createLocalModels(m);
  assert.equal(registry.getModel("local", "same")?.baseUrl, m.models.endpoint);
  assert.equal(registry.getModel("calcul", "same")?.baseUrl, "http://localhost:9001/v1");
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const local = url.includes("9000");
    assert.equal(new Headers(init.headers).get("authorization"), local ? "Bearer test" : "Bearer not-needed");
    return Response.json({ data: [{ id: "same", architecture: { input_modalities: local ? [] : ["video"] } }] });
  });
  const statuses = await probeProviders(m);
  assert.equal(statuses.calcul.ok, true);
  assert.equal(modelSupportsVideo("same", "calcul"), true);
  assert.equal(modelSupportsVideo("same"), false);
});

test("validation des identifiants, des URL et des clés", () => {
  assert.equal(providerId(undefined), "local");
  assert.throws(() => providerId("absent"));
  assert.throws(() => readProviders({ local: { endpoint: "http://localhost" } }));
  assert.throws(() => readProviders({ a: { endpoint: "http://name:secret@localhost" } }));
  assert.throws(() => readProviders({ a: { endpoint: "https://example.org", api_key_env: "SECRET" } }, true));
});

test("les limites par rôle restent compatibles avec les différents protocoles", () => {
  const limit = (api: string, body: Record<string, unknown>) => limitResponse(body, { api, maxTokens: 4096 }, 2048);
  assert.deepEqual(limit("openai-codex-responses", {}), {});
  assert.deepEqual(limit("openai-responses", { max_output_tokens: 3000 }), { max_output_tokens: 2048 });
  assert.deepEqual(limit("anthropic-messages", { max_tokens: 1024 }), { max_tokens: 1024 });
  assert.deepEqual(limit("google-generative-ai", { config: { temperature: 1 } }), { config: { temperature: 1, maxOutputTokens: 2048 } });
});
