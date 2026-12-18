import express from "express";
import { mountUI } from "meta-factory/ui";
import { correction, createPublication } from "./domain.ts";

const { publisher, editor, roles } = createPublication();
const app = express();
app.use(express.json({ limit: "64kb" }));
app.get("/api/personnel", (_, res) => res.json(roles.map(({ id, tools }) => ({ id, tools }))));
app.post("/api/correction", async (req, res) => {
  try {
    const result = await publisher.request(editor.address, correction, req.body?.text, req.body?.requestId);
    res.json({ result });
  } catch { res.status(400).json({ error: "Texte ou identifiant de requête invalide" }); }
});
const dir = import.meta.dirname + "/web";
mountUI(app, { dir, app: "standalone.js", plugins: [{ dir, entry: "publication.js" }] });
const port = Number(process.env.PORT ?? 4910);
const server = app.listen(port, "127.0.0.1", () => console.log("http://127.0.0.1:" + port));
const stop = () => server.close(() => { editor.disconnect(); publisher.disconnect(); });
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
