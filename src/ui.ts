import express, { type Express } from "express";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const web = fileURLToPath(new URL("../web", import.meta.url));

/** Fragments HTML fournis par le code de l'usine uniquement. Les modules communs sont prioritaires. */
export function mountUI(app: Express, options: { dir: string; head?: string; actions?: string }) {
  const marked = fileURLToPath(import.meta.resolve("marked"));
  app.get("/vendor/marked.esm.js", (_req, res) => res.type("text/javascript").sendFile(marked));
  const shell: express.RequestHandler = (_req, res) => {
    res.type("html").send(readFileSync(join(web, "index.html"), "utf8")
      .replace("<!-- head -->", () => options.head ?? "")
      .replace("<!-- actions -->", () => options.actions ?? ""));
  };
  app.get(["/", "/index.html"], shell);
  app.use(express.static(web, { index: false }));
  app.use(express.static(options.dir, { index: false }));
  app.get(/^\/(?!api\/).*/, shell);
}
