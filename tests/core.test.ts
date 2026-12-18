import test from "node:test";
import assert from "node:assert/strict";
import { FactoryNode, Network, PhaseRunner, ToolCatalog, dispatch, scheduleTickets, worker, workshops } from "meta-factory";

test("contrats entre trois usines, validation, déconnexion", async () => {
  const net = new Network();
  const [a, b, c] = ["a", "b", "c"].map(id => new FactoryNode(id, net));
  await assert.rejects(a.request("b", dispatch, 1, "id"), /inconnu/);
  b.handle(dispatch, (slots, m) => b.request("c", dispatch, slots, m.requestId));
  c.handle(dispatch, (slots, m) => {
    assert.equal(m.from, "b");
    assert.equal(m.requestId, "stable");
    return slots - 1;
  });
  assert.equal(await a.request("b", dispatch, 2, "stable"), 1);
  await assert.rejects(a.request("b", dispatch, -1, "stable"), /Quota/);
  await assert.rejects(a.request("b", dispatch, 0, "stable"), /Quota/);
  assert.throws(() => new FactoryNode("b", net), /occupée/);
  c.disconnect();
  await assert.rejects(a.request("b", dispatch, 1, "stable"), /introuvable/);
});

test("sept ateliers, quota local, priorité globale, pause, dépendances et verrou local", async () => {
  const started: string[] = [];
  const node = new FactoryNode("hub");
  const plugin = workshops(() => Array.from({ length: 7 }, (_, i) => ({
    id: String(i), parallel: i === 6 ? 1 : undefined, paused: i === 0,
    tasks: ["a", "b"].map(id => ({ id, priority: i, depends: i === 1 ? ["missing"] : [] })),
    status: () => "ready" as const, resource: () => "shared",
    validate: () => [], reject: async () => {},
    async start(t) { started.push(i + t.id); },
  })));
  node.use(plugin);
  assert.throws(() => node.use(plugin));
  assert.equal(await node.request("hub", dispatch, 2, "tick"), 0);
  assert.deepEqual(started, ["6a", "2a", "3a"]);
});

test("les tickets concurrents ne se partagent pas un dossier", async () => {
  const started: string[] = [];
  await scheduleTickets({
    candidates: ["a/", "a/test", "b"].map((id, priority) => ({ id, priority, files: [id], depends: [] })),
    busyFiles: [], free: 2, validate: () => [], reject() {},
    async start(t) { started.push(t.id); },
  });
  assert.deepEqual(started, ["a/", "b"]);
});

test("une phase interrompue reprend sans doubler une exécution active", async () => {
  const runner = new PhaseRunner();
  let attempts = 0;
  let errors = 0;
  const run = () => runner.drive<"write", { phase: "write" }>("1",
    async () => attempts < 2 ? { phase: "write" } : undefined,
    { write: async () => { if (!attempts++) throw new Error("interruption"); } },
    async () => { errors++; }, () => {});
  await Promise.all([run(), run()]);
  assert.equal(attempts, 1);
  await run();
  assert.equal(attempts, 2);
  assert.equal(errors, 1);
});

test("héritage des outils et des prompts", () => {
  const p = worker({ prompt: "base", tools: ["read"] }, { prompt: "edit", tools: ["write", "read"] });
  const catalog = new ToolCatalog().add({ name: "read" }, { name: "write" });
  assert.deepEqual(catalog.resolve(p.tools).map(t => t.name), ["read", "write"]);
  assert.deepEqual(p.prompts, ["base", "edit"]);
});
