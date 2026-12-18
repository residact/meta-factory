import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Harness, type Registry } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { MutableModels } from "@earendil-works/pi-ai/models";

export async function openFactory(root: string, data: string, models: MutableModels, registry: Registry) {
  return Harness.open(
    await openNodeSqliteStorage(join(data, "usine.sqlite")),
    {
      models,
      registry,
      env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? root }),
      settings: {
        progress: { partialIntervalMs: 250, outputIntervalMs: 250 },
        toolExecution: "sequential",
        retry: { maxRetries: 4 },
        stream: { timeoutMs: 600_000 },
      },
      onReport: (r) => console.error("[durable]", r.kind, r.error instanceof Error ? r.error.message : r.error),
    },
    ctx,
  );
}
