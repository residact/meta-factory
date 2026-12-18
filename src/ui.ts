import express, { type Express } from "express";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const web = fileURLToPath(new URL("../web", import.meta.url));

/** Fragments HTML fournis par le code de l'usine uniquement. Les modules du projet sont prioritaires. */
export function mountUI(app: Express, options: { dir: string; head?: string; actions?: string; app?: string; plugins?: { dir: string; entry: string }[] }) {
  const entries = options.plugins?.map(p => p.entry) ?? [];
  const main = options.app ?? "app.js";
  for (const path of [main, ...entries]) {
    if (!/^[a-zA-Z0-9_/-]+[.]js$/.test(path) || path.startsWith("/")) throw new Error("Module web invalide : " + path);
  }
  const marked = fileURLToPath(import.meta.resolve("marked"));
  app.get("/vendor/marked.esm.js", (_req, res) => res.type("text/javascript").sendFile(marked));
  const shell: express.RequestHandler = (_req, res) => {
    res.type("html").send(readFileSync(join(web, "index.html"), "utf8")
      .replace('src="app.js"', () => `src="${main}" data-factory-plugins="${entries.join(" ")}"`)
      .replace("<!-- head -->", () => options.head ?? "")
      .replace("<!-- actions -->", () => options.actions ?? ""));
  };
  app.get(["/", "/index.html"], shell);
  // Le projet peut remplacer une vue entière sans recopier le tableau de bord.
  const dirs = [options.dir, ...(options.plugins ?? []).map(p => p.dir).reverse(), web];
  for (const dir of new Set(dirs)) app.use(express.static(dir, { index: false }));
  app.get(/^\/(?!api\/).*/, shell);
}
