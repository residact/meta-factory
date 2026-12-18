import { createHash } from "node:crypto";
import { existsSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";

/** Comptes du serveur, hors des dépôts. Un verrou SQLite par fournisseur sérialise les renouvellements OAuth. */
export function accountStore(root: string, ids: string[], home = homedir()): CredentialStore {
  const scope = createHash("sha256").update(root).digest("hex").slice(0, 24);
  const dir = join(home, ".config", "meta-factory", scope);
  const path = (id: string) => join(dir, id + ".sqlite");
  function current(db: DatabaseSync) {
    const row = db.prepare("SELECT value FROM account WHERE id=1").get();
    return row ? JSON.parse(String(row.value)) as Credential : undefined;
  }
  async function write(id: string, fn: (previous?: Credential) => Promise<Credential | undefined>,
    remove: boolean, signal?: AbortSignal) {
    if (!ids.includes(id)) throw new Error("Compte inconnu");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const db = new DatabaseSync(path(id));
    try {
      chmodSync(path(id), 0o600);
      const until = Date.now() + 60_000;
      for (;;) {
        signal?.throwIfAborted();
        try { db.exec("BEGIN IMMEDIATE"); break; }
        catch (e) {
          if ((e as { errcode?: number }).errcode !== 5 || Date.now() > until) throw e;
          await sleep(50, undefined, { signal });
        }
      }
      db.exec("CREATE TABLE IF NOT EXISTS account (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
      const before = current(db);
      const next = await fn(before);
      if (remove) db.exec("DELETE FROM account");
      else if (next) db.prepare("INSERT OR REPLACE INTO account VALUES (1, ?)").run(JSON.stringify(next));
      db.exec("COMMIT");
      return next ?? before;
    } finally { db.close(); }
  }
  return {
    async read(id) {
      if (!ids.includes(id) || !existsSync(path(id))) return;
      const db = new DatabaseSync(path(id), { readOnly: true });
      try {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='account'").get()) return current(db);
      } finally { db.close(); }
    },
    async list() {
      const result = [];
      for (const providerId of ids) {
        const entry = await this.read(providerId);
        if (entry) result.push({ providerId, type: entry.type });
      }
      return result;
    },
    modify(id, fn, options) { return write(id, fn, false, options?.signal); },
    async delete(id, options) { await write(id, async () => undefined, true, options?.signal); },
  };
}
